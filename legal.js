// language switch shared by terms / privacy / refund pages; remembers the same choice as the download page
(function(){
  const L={zh:{brand:'交易日志',terms:'服务条款',privacy:'隐私政策',refund:'退款政策',dl:'下载',contact:'联系'},
           en:{brand:'Trading journal',terms:'Terms',privacy:'Privacy',refund:'Refunds',dl:'Download',contact:'Contact'}};
  let lang;
  const q=new URLSearchParams(location.search).get('lang');
  try{lang=q||localStorage.getItem('tj_dl_lang')}catch(e){}
  if(lang!=='zh'&&lang!=='en')lang=/^zh/i.test(navigator.language)?'zh':'en';
  const $$=s=>document.querySelectorAll(s);
  function render(){
    document.documentElement.lang=lang==='zh'?'zh-Hans':'en';
    $$('article').forEach(a=>a.classList.toggle('on',a.dataset.lang===lang));
    $$('[data-t]').forEach(el=>{el.textContent=L[lang][el.dataset.t]});
    $$('.lang button').forEach(b=>b.classList.toggle('on',b.dataset.l===lang));
    const a=document.querySelector('article.on h1');if(a)document.title=a.textContent+' · Trade Journal';
  }
  $$('.lang button').forEach(b=>b.onclick=()=>{lang=b.dataset.l;try{localStorage.setItem('tj_dl_lang',lang)}catch(e){}render()});
  render();
})();
