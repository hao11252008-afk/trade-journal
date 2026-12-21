// Trade Journal subscription checker ("检查站") — Cloudflare Pages Function.
//
// Why: Creem keeps a license key "active" even after its subscription is canceled,
// so the app asks this endpoint whether the subscription behind a key is still paid up.
//
// Routes
//   POST /api/lic            {key}  -> {configured, access, reason, status, periodEnd}
//   POST /api/creem-webhook  Creem webhook (signed with CREEM_WEBHOOK_SECRET)
//
// Cloudflare settings (Pages project -> Settings)
//   CREEM_API_KEY         secret  Creem API key (creem_test_… in test mode, creem_… live)
//   CREEM_WEBHOOK_SECRET  secret  signing secret of the Creem webhook
//   TJ_KV                 KV namespace binding (remembers which subscription each key belongs to)
//   CREEM_API_BASE        optional, overrides the API host
//
// Until CREEM_API_KEY is set, /api/lic answers {configured:false} and the app keeps
// relying on Creem's own key check, so deploying this file changes nothing by itself.
//
// Rule of thumb: never lock out someone who paid. Anything unclear (unknown key,
// unknown status, missing data) answers access:true; only a clear "this subscription
// has ended" answers access:false.

const DAY = 864e5;
const CACHE_TTL = 6 * 3600;        // seconds a check result is reused
const SCAN_BUDGET = 40;            // max Creem calls when a key has no stored mapping (CF limit is 50)

const json = (o, s = 200) => new Response(JSON.stringify(o), {
  status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const sha = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const idOf = v => (v && typeof v === 'object' ? v.id : v) || null;
const ts = v => { const n = typeof v === 'number' ? v : Date.parse(v || ''); return isFinite(n) && n > 0 ? n : null; };

function apiBase(env) {
  if (env.CREEM_API_BASE) return env.CREEM_API_BASE.replace(/\/+$/, '');
  return /^creem_test_/.test(env.CREEM_API_KEY || '') ? 'https://test-api.creem.io' : 'https://api.creem.io';
}

class Upstream extends Error {}
async function creem(env, path, budget) {
  if (budget) { if (budget.n <= 0) throw new Upstream('budget'); budget.n--; }
  let r;
  try { r = await fetch(apiBase(env) + path, { headers: { 'x-api-key': env.CREEM_API_KEY, accept: 'application/json' } }); }
  catch (e) { throw new Upstream('network'); }
  if (r.status === 404) return null;
  if (!r.ok) throw new Upstream('http ' + r.status);
  return r.json();
}
const items = j => (j && Array.isArray(j.items) ? j.items : []);
const hasNext = j => !!(j && j.pagination && j.pagination.next_page);

// ---- decide from a Creem subscription object ----
function decide(sub) {
  const st = sub.status, end = ts(sub.current_period_end_date), now = Date.now();
  const out = (access, reason) => ({ access, reason, status: st, periodEnd: end });
  if (st === 'active' || st === 'trialing') return out(true, 'active');
  if (st === 'past_due') return out(!end || now < end + 14 * DAY, 'past_due');      // card retry window
  if (st === 'scheduled_cancel') return out(!end || now < end + DAY, 'until_end');   // canceled, paid until period end
  if (st === 'canceled' || st === 'expired' || st === 'unpaid' || st === 'paused') return out(false, 'ended');
  return out(true, 'unknown_status');
}

// ---- KV helpers ----
// k:<hash(key)> -> {sub,cus,prod}   s:<sub> -> [hash,…]   c:<hash> -> cached result
async function mapKey(kv, key, m) {
  const h = await sha(key);
  await kv.put('k:' + h, JSON.stringify(m));
  const list = (await kv.get('s:' + m.sub, 'json')) || [];
  if (!list.includes(h)) { list.push(h); await kv.put('s:' + m.sub, JSON.stringify(list)); }
  await kv.delete('c:' + h);
  return h;
}
async function forgetChecks(kv, sub) {
  const list = (await kv.get('s:' + sub, 'json')) || [];
  await Promise.all(list.map(h => kv.delete('c:' + h)));
  return list.length;
}

// pick the subscription a license belongs to: same product, created closest to the license
function pickSub(subs, lic) {
  const prodOf = s => idOf(s.product);
  let c = subs.filter(s => prodOf(s) === lic.product_id);
  if (!c.length) c = subs;
  const lt = ts(lic.created_at) || 0;
  c.sort((a, b) => Math.abs((ts(a.created_at) || 0) - lt) - Math.abs((ts(b.created_at) || 0) - lt));
  return c[0] || null;
}

// map every license of one customer to its subscription
async function mapCustomer(env, cus, budget) {
  const lic = await creem(env, `/v1/customers/${encodeURIComponent(cus)}/licenses?page_size=50`, budget);
  const subs = items(await creem(env, `/v1/customers/${encodeURIComponent(cus)}/subscriptions?page_size=50`, budget));
  const out = [];
  for (const l of items(lic)) {
    const s = pickSub(subs, l);
    if (l.key && s) out.push({ key: l.key, m: { sub: s.id, cus, prod: l.product_id } });
  }
  if (env.TJ_KV) for (const x of out) await mapKey(env.TJ_KV, x.key, x.m);
  return out;
}

// fallback for keys bought before the webhook existed: look through customers (bounded)
async function scanFor(env, key, budget) {
  for (let p = 1; p <= 10; p++) {
    const page = await creem(env, `/v1/customers/list?page_number=${p}&page_size=50`, budget);
    for (const c of items(page)) {
      const lic = await creem(env, `/v1/customers/${encodeURIComponent(c.id)}/licenses?page_size=50`, budget);
      if (items(lic).some(l => l.key === key)) {
        const found = (await mapCustomer(env, c.id, budget)).find(x => x.key === key);
        return found ? found.m : null;
      }
    }
    if (!hasNext(page)) break;
  }
  return null;
}

// ---- POST /api/lic ----
async function handleLic(request, env) {
  let body; try { body = await request.json(); } catch (e) { return json({ error: 'bad_request' }, 400); }
  const key = typeof body?.key === 'string' ? body.key.trim() : '';
  if (!key || key.length > 200) return json({ error: 'bad_request' }, 400);
  if (!env.CREEM_API_KEY) return json({ configured: false });

  const kv = env.TJ_KV, h = await sha(key);
  if (kv) { const c = await kv.get('c:' + h, 'json'); if (c) return json({ configured: true, ...c }); }

  let res, ttl = CACHE_TTL;
  try {
    let m = kv ? await kv.get('k:' + h, 'json') : null;
    if (!m) { try { m = await scanFor(env, key, { n: SCAN_BUDGET }); } catch (e) { if (!(e instanceof Upstream) || e.message !== 'budget') throw e; } }
    if (!m) { res = { access: true, reason: 'unmapped' }; ttl = 3600; }
    else {
      const sub = await creem(env, '/v1/subscriptions?subscription_id=' + encodeURIComponent(m.sub));
      if (!sub) { res = { access: true, reason: 'no_subscription' }; ttl = 3600; }
      else {
        res = decide(sub);
        // don't keep an "allowed" answer past the moment it would flip
        if (res.access && res.periodEnd) {
          const limit = res.status === 'past_due' ? res.periodEnd + 14 * DAY : res.periodEnd + DAY;
          ttl = Math.min(ttl, Math.max(60, Math.floor((limit - Date.now()) / 1000)));
        }
      }
    }
  } catch (e) {
    if (e instanceof Upstream) return json({ error: 'upstream' }, 502);   // app treats this like being offline
    throw e;
  }
  if (kv) await kv.put('c:' + h, JSON.stringify(res), { expirationTtl: Math.max(60, ttl) });
  return json({ configured: true, ...res });
}

// ---- POST /api/creem-webhook ----
async function verify(raw, sig, secret) {
  if (!sig || !secret) return false;
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const want = hex(await crypto.subtle.sign('HMAC', k, enc.encode(raw)));
  sig = sig.trim().toLowerCase();
  if (sig.length !== want.length) return false;
  let d = 0; for (let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return d === 0;
}

async function handleWebhook(request, env) {
  if (!env.CREEM_WEBHOOK_SECRET) return json({ error: 'not_configured' }, 503);
  const raw = await request.text();
  if (!(await verify(raw, request.headers.get('creem-signature'), env.CREEM_WEBHOOK_SECRET))) return json({ error: 'bad_signature' }, 401);
  let ev; try { ev = JSON.parse(raw); } catch (e) { return json({ error: 'bad_json' }, 400); }
  const kv = env.TJ_KV, type = String(ev.eventType || ''), o = ev.object || {};
  if (!kv) return json({ ok: true, note: 'no_kv' });

  if (type === 'checkout.completed') {
    const sub = idOf(o.subscription), cus = idOf(o.customer) || idOf(o.order && o.order.customer);
    let n = 0;
    if (sub) for (const l of o.license_keys || []) if (l && l.key) { await mapKey(kv, l.key, { sub, cus, prod: l.product_id || idOf(o.product) }); n++; }
    return json({ ok: true, mapped: n });
  }
  if (type.startsWith('subscription.')) {
    const sub = o.id, cus = idOf(o.customer);
    const known = sub ? await forgetChecks(kv, sub) : 0;
    // a subscription we have never seen (e.g. its checkout webhook was missed): map its keys now
    if (sub && !known && cus && env.CREEM_API_KEY) { try { await mapCustomer(env, cus, { n: 4 }); } catch (e) { return json({ error: 'upstream' }, 502); } }
    return json({ ok: true });
  }
  if (type === 'refund.created' || type === 'dispute.created') {
    const sub = idOf(o.subscription) || (o.transaction && o.transaction.subscription);
    if (sub) await forgetChecks(kv, sub);   // the next check reads the subscription fresh
    return json({ ok: true });
  }
  return json({ ok: true, ignored: type });
}

export async function onRequest({ request, env, params }) {
  const p = [].concat(params.path || []).join('/');
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  if (p === 'lic') return handleLic(request, env);
  if (p === 'creem-webhook') return handleWebhook(request, env);
  return json({ error: 'not_found' }, 404);
}
