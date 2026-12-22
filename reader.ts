// 漫画阅读页：WebView 实现（白底滚动、懒加载、网页 JS 解密、章尾自动接下一章）
// 原生层通过 bridge 提供章节图片列表、保存进度、关闭页面。
export function readerHtml(data: {
  title: string
  kind: string
  chapters: { n: number; label: string }[]
  current: number
}): string {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<style>
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;padding:0;scrollbar-width:none;background:#fff;color:#222;font-family:-apple-system,sans-serif}
#pages{padding-top:env(safe-area-inset-top)}
.page{position:relative;width:100%;min-height:55vh;background:#f4f4f5}
.page img{display:block;width:100%;height:auto}
.page .st{position:absolute;inset:0;display:flex;flex-direction:column;gap:10px;align-items:center;justify-content:center;color:#999;font-size:14px}
.page.done{min-height:0;background:#fff}
.page.done .st{display:none}
.text{padding:calc(env(safe-area-inset-top) + 14px) 20px 8px;font-size:18px;line-height:1.65;white-space:pre-wrap;word-break:break-word}
.text h2{font-size:20px;margin:0 0 14px}
.text p{margin:0 0 10px;text-indent:2em;text-align:justify;text-justify:inter-ideograph}
.spin{width:26px;height:26px;border:3px solid #ddd;border-top-color:#e93d82;border-radius:50%;animation:r .8s linear infinite}
@keyframes r{to{transform:rotate(360deg)}}
button{font:inherit;border:0;background:none;color:inherit}
.retry{padding:8px 18px;border:1px solid #ccc;border-radius:999px;background:#fff;color:#333}
.bar{position:fixed;left:12px;right:12px;z-index:10;display:flex;align-items:center;gap:6px;
 background:rgba(255,255,255,.88);backdrop-filter:blur(14px);border:1px solid rgba(0,0,0,.08);
 border-radius:999px;padding:8px 10px;box-shadow:0 4px 18px rgba(0,0,0,.12);transition:opacity .25s,transform .25s}
#top{top:calc(env(safe-area-inset-top) + 10px)}
#bottom{bottom:calc(env(safe-area-inset-bottom) + 12px);justify-content:space-around}
.bar.hide{opacity:0;pointer-events:none}
#top.hide{transform:translateY(-14px)}#bottom.hide{transform:translateY(14px)}
#title{flex:1;text-align:center;font-size:15px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bar button{padding:8px 14px;font-size:15px;border-radius:999px}
.bar button:active{background:rgba(0,0,0,.08)}
.bar button:disabled{opacity:.3}
#tail{padding:26px 16px calc(env(safe-area-inset-bottom) + 90px);text-align:center;color:#999;font-size:14px}
#pages.paged{display:flex;overflow-x:auto;overflow-y:hidden;scroll-snap-type:x mandatory;height:100dvh;padding-top:0;scrollbar-width:none}
#pages.paged::-webkit-scrollbar{display:none}
#pages.paged .page{flex:0 0 100vw;width:100vw;height:100dvh;min-height:0;scroll-snap-align:start;overflow-y:auto;display:flex;align-items:center}
#pages.paged .page img{width:100%}
#pages.paged .text{flex:0 0 100vw;width:100vw;height:100dvh;scroll-snap-align:start;overflow:hidden;padding:calc(env(safe-area-inset-top) + 14px) 20px 14px}
body.paged #tail{display:none}
#edge{position:fixed;left:0;top:0;width:28px;height:100dvh;z-index:15;touch-action:none}
#catalog{position:fixed;inset:0;z-index:20;background:#fff;display:none;flex-direction:column}
#catalog.open{display:flex}
#catHead{display:flex;align-items:center;padding:calc(env(safe-area-inset-top) + 12px) 16px 12px;border-bottom:1px solid #eee;font-weight:600}
#catList{flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch}
#catList button{display:block;width:100%;text-align:left;padding:13px 16px;font-size:15px;border-bottom:1px solid #f2f2f2}
#catList button.cur{color:#e93d82;font-weight:600}
</style></head><body>
<div id="edge"></div><div id="pages"></div><div id="tail">正在加载章节…</div>
<div class="bar" id="top"><button id="back">‹ 返回</button><div id="title"></div><div style="width:64px"></div></div>
<div class="bar" id="bottom"><button id="prev">上一章</button><button id="catBtn">目录</button><button id="modeBtn"></button><button id="next">下一章</button></div>
<div id="catalog"><div id="catHead"><span style="flex:1">目录</span><button id="catClose" style="font-size:16px;padding:6px 10px">关闭</button></div><div id="catList"></div></div>
<script>
var DATA=${JSON.stringify(data)};
var chapters=DATA.chapters, cur=DATA.current, loadedTo=cur-1, loading=false, bars=true;
var mode=DATA.kind==='novel'?'paged':'scroll';
var $=function(id){return document.getElementById(id)};
// ---- bridge ----
var seq=0, waiters={};
window.__reply=function(id,res){var w=waiters[id];if(w){delete waiters[id];w(res)}};
function bridge(op,extra){return new Promise(function(resolve){
  var id='m'+(++seq);waiters[id]=resolve;
  var msg=Object.assign({id:id,op:op},extra||{});
  try{window.webkit.messageHandlers.reader.postMessage(msg)}catch(e){resolve({error:String(e)})}
})}
// ---- AES-128 解密（.bnc=ECB+PKCS7，老图床=CBC+NoPadding）----
var SBOX=[],INV=[],RCON=[1,2,4,8,16,32,64,128,27,54];
function mul(a,b){var r=0;while(b){if(b&1)r^=a;a=(a<<1)^(a&128?27:0);a&=255;b>>=1}return r}
for(var i0=0;i0<256;i0++){var inv=0;
 if(i0!==0){inv=1;for(var e=0;e<254;e++)inv=mul(inv,i0)}
 var sb=inv;for(var r0=0;r0<4;r0++){inv=((inv<<1)|(inv>>7))&255;sb^=inv}
 sb=(sb^99)&255;SBOX[i0]=sb;INV[sb]=i0}
function expandKey(key){var w=Array.from(key);for(var i=4;i<44;i++){var t=w.slice((i-1)*4,i*4);
 if(i%4===0){t=[SBOX[t[1]]^RCON[i/4-1],SBOX[t[2]],SBOX[t[3]],SBOX[t[0]]]}
 for(var j=0;j<4;j++)w.push(w[(i-4)*4+j]^t[j])}return w}
function decBlock(w,block,out,off){var s=Array.from(block);
 function addRK(r){for(var i=0;i<16;i++)s[i]^=w[r*16+i]}
 function invShiftSub(){var t=s.slice();
  for(var c=0;c<4;c++)for(var row=0;row<4;row++)s[c*4+row]=INV[t[((c-row+4)%4)*4+row]]}
 function invMix(){for(var c=0;c<4;c++){var a=s.slice(c*4,c*4+4);
  s[c*4]=mul(a[0],14)^mul(a[1],11)^mul(a[2],13)^mul(a[3],9);
  s[c*4+1]=mul(a[0],9)^mul(a[1],14)^mul(a[2],11)^mul(a[3],13);
  s[c*4+2]=mul(a[0],13)^mul(a[1],9)^mul(a[2],14)^mul(a[3],11);
  s[c*4+3]=mul(a[0],11)^mul(a[1],13)^mul(a[2],9)^mul(a[3],14)}}
 addRK(10);
 for(var r=9;r>=1;r--){invShiftSub();addRK(r);invMix()}
 invShiftSub();addRK(0);
 for(var k=0;k<16;k++)out[off+k]=s[k]}
function strBytes(s){var b=new Uint8Array(s.length);for(var i=0;i<s.length;i++)b[i]=s.charCodeAt(i);return b}
var ECB_W=expandKey(strBytes('525202f9149e061d'));
var CBC_W=expandKey(strBytes('f5d965df75336270'));
var CBC_IV=strBytes('97b60394abc2fbe1');
function sniff(b){if(b[0]===0xFF&&b[1]===0xD8)return'image/jpeg';
 if(b[0]===0x89&&b[1]===0x50)return'image/png';
 if(b[0]===0x47&&b[1]===0x49)return'image/gif';
 if(b[0]===0x52&&b[8]===0x57)return'image/webp';return null}
function decodeImage(url,buf){var bytes=new Uint8Array(buf);
 var mime=sniff(bytes);if(mime)return new Blob([bytes],{type:mime});
 var len=bytes.length-(bytes.length%16);if(len<=0)throw new Error('数据太短');
 var out=new Uint8Array(len);
 if(/\\.bnc(\\?|$)/.test(url)){for(var i=0;i<len;i+=16)decBlock(ECB_W,bytes.subarray(i,i+16),out,i);
  var pad=out[len-1];if(pad>0&&pad<=16)out=out.subarray(0,len-pad)}
 else{var prev=CBC_IV;for(var j=0;j<len;j+=16){var blk=bytes.slice(j,j+16);
   decBlock(CBC_W,blk,out,j);for(var k=0;k<16;k++)out[j+k]^=prev[k];prev=blk}}
 mime=sniff(out);if(!mime)throw new Error('解密失败');
 return new Blob([out],{type:mime})}
// ---- 图片懒加载 ----
var queue=[],active=0;
function pump(){while(active<4&&queue.length){
 // 离当前屏幕最近的先加载，快速滑到底时底部的图不用等上面排队
 var best=0,bestDist=1e18;
 queue.forEach(function(job,i){
  var rect=job.wrap.getBoundingClientRect();
  var dist=Math.abs(rect.top+rect.height/2-window.innerHeight/2);
  if(dist<bestDist){bestDist=dist;best=i}});
 var job=queue.splice(best,1)[0];active++;
 job.run().then(function(){active--;pump()},function(){active--;pump()})}}
var io=new IntersectionObserver(function(entries){
 entries.forEach(function(e){if(e.isIntersecting){io.unobserve(e.target);loadPage(e.target)}})
},{rootMargin:'500px'});
function loadPage(wrap){queue.push({wrap:wrap,run:function(){return fetchPage(wrap)}});pump()}
function fetchPage(wrap){
 var url=wrap.dataset.url,st=wrap.querySelector('.st');
 st.innerHTML='<div class="spin"></div><div>加载中</div>';
 return fetch(url).then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.arrayBuffer()})
 .then(function(buf){var blob=decodeImage(url,buf);
  var img=wrap.querySelector('img');img.src=URL.createObjectURL(blob);
  return new Promise(function(res){img.onload=function(){wrap.classList.add('done');res()};
   img.onerror=function(){fail(wrap,'图片无法显示');res()}})})
 .catch(function(e){fail(wrap,String(e&&e.message||e))});
}
function fail(wrap,msg){var st=wrap.querySelector('.st');
 st.innerHTML='<div>加载失败</div>';
 var b=document.createElement('button');b.className='retry';b.textContent='重试';
 b.onclick=function(ev){ev.stopPropagation();loadPage(wrap)};st.appendChild(b)}
// ---- 章节 ----
function appendChapter(idx,urls,text){
 var pages=$('pages');
 if(DATA.kind==='novel'){
  var paras=(text||'').split(/\\n\\n+/).filter(function(p){return p.trim()});
  function norm(s){return s.replace(/\\s+/g,'').replace(/^第[0-9一二三四五六七八九十百千]+[章话回节]/,'').replace(/^[0-9一二三四五六七八九十百千]+[、.．:：]/,'')}
  if(paras.length&&norm(paras[0])&&norm(paras[0])===norm(chapters[idx].label))paras.shift();
  function makePage(withTitle){
   var d=document.createElement('div');d.className='text';d.dataset.chapter=idx;
   if(withTitle){var h=document.createElement('h2');h.textContent=chapters[idx].label;d.appendChild(h)}
   pages.appendChild(d);return d}
  function addPara(page,text){
   var p=document.createElement('p');p.textContent=text;page.appendChild(p);return p}
  if(mode==='paged'){
   // 实测分页：逐段塞进页面，超出页高就换下一页，上下留白每页一致
   var page=makePage(true);
   paras.forEach(function(para){
    var rest=para;
    while(rest){
     var p=addPara(page,rest);
     if(page.scrollHeight<=page.clientHeight)break;
     page.removeChild(p);
     if(page.querySelectorAll('p').length===0){
      // 单段比一页还长：按行高估算切开
      var lines=Math.max(1,Math.floor((page.clientHeight-40)/30));
      var perLine=Math.max(10,Math.floor((window.innerWidth-40)/18));
      var cut=lines*perLine;
      addPara(page,rest.slice(0,cut));
      rest=rest.slice(cut);
      page=makePage(false);
     }else{
      page=makePage(false);
     }
    }
   });
  }else{
   var div=makePage(true);
   paras.forEach(function(para){addPara(div,para)});
  }
  loadedTo=idx;updateTail();return;
 }
 urls.forEach(function(url,i){
  var wrap=document.createElement('div');wrap.className='page';
  wrap.dataset.url=url;wrap.dataset.chapter=idx;
  wrap.innerHTML='<img alt="第 '+(i+1)+' 页"><div class="st"><div class="spin"></div><div>加载中</div></div>';
  pages.appendChild(wrap);io.observe(wrap)});
 loadedTo=idx;updateTail();
}
function updateTail(){
 $('tail').textContent=loadedTo>=chapters.length-1?'已经是最后一章':'';
}
function requestChapter(idx,append){
 if(idx<0||idx>=chapters.length||loading)return Promise.resolve();
 loading=true;
 if(!append){$('pages').innerHTML='';window.scrollTo(0,0);$('pages').scrollLeft=0;loadedTo=idx-1;cur=idx;
  $('tail').textContent='正在加载章节…';syncBars()}
 else $('tail').textContent='正在加载下一章…';
 return bridge('chapter',{n:chapters[idx].n}).then(function(res){
  loading=false;
  if(res&&((res.urls&&res.urls.length)||res.text)){appendChapter(idx,res.urls||[],res.text);
   if(!append){cur=idx;syncBars();bridge('progress',{n:chapters[idx].n})}}
  else{$('tail').textContent='章节加载失败';
   var b=document.createElement('button');b.className='retry';b.textContent='重试';
   b.onclick=function(){requestChapter(idx,append)};$('tail').appendChild(b)}
 });
}
function applyMode(){
 $('pages').classList.toggle('paged',mode==='paged');
 document.body.classList.toggle('paged',mode==='paged');
 $('modeBtn').textContent=mode==='paged'?'下拉':'翻页';
}
$('modeBtn').onclick=function(){
 mode=mode==='paged'?'scroll':'paged';applyMode();requestChapter(cur,false)};
$('pages').addEventListener('scroll',function(){
 if(mode!=='paged')return;
 var el=$('pages');
 if(!loading&&loadedTo<chapters.length-1&&el.scrollLeft+el.clientWidth>el.scrollWidth-1400)
  requestChapter(loadedTo+1,true);
 var mid=el.scrollLeft+80,found=cur;
 document.querySelectorAll('.page,.text').forEach(function(p){
  if(p.offsetLeft<=mid)found=Number(p.dataset.chapter)});
 if(found!==cur){cur=found;syncBars();bridge('progress',{n:chapters[cur].n})}
},{passive:true});
function syncBars(){
 $('title').textContent=chapters[cur]?chapters[cur].label:'';
 $('prev').disabled=cur<=0;$('next').disabled=cur>=chapters.length-1;
}
// 滚动：章尾自动接下一章 + 更新当前章
var ticking=false;
function hideBars(){if(bars){bars=false;$('top').classList.add('hide');$('bottom').classList.add('hide')}}
window.addEventListener('scroll',function(){hideBars();
 if(ticking)return;ticking=true;
 requestAnimationFrame(function(){ticking=false;
  var y=window.scrollY+window.innerHeight;
  if(!loading&&loadedTo<chapters.length-1&&y>document.body.scrollHeight-1400)
   requestChapter(loadedTo+1,true);
  var mid=window.scrollY+80,found=cur;
  document.querySelectorAll('.page,.text').forEach(function(p){
   if(p.offsetTop<=mid)found=Number(p.dataset.chapter)});
  if(found!==cur){cur=found;syncBars();bridge('progress',{n:chapters[cur].n})}
 });
},{passive:true});
// 点按切换上下栏（移动>10px 算滑动）
var tap=null;
document.addEventListener('pointerdown',function(e){
 if(e.target.closest('.bar,#catalog,button')){tap=null;return}
 tap={x:e.clientX,y:e.clientY}});
document.addEventListener('pointermove',function(e){
 if(tap&&Math.hypot(e.clientX-tap.x,e.clientY-tap.y)>10)tap=null});
document.addEventListener('pointerup',function(e){
 if(!tap)return;var x=tap.x;tap=null;
 if(mode==='paged'&&!bars||mode==='paged'&&bars){
  var w=window.innerWidth,el=$('pages');
  if(x<w*0.3){el.scrollBy({left:-w,behavior:'smooth'});return}
  if(x>w*0.7){el.scrollBy({left:w,behavior:'smooth'});return}
 }
 bars=!bars;
 $('top').classList.toggle('hide',!bars);
 $('bottom').classList.toggle('hide',!bars)});
// 左边缘右滑返回目录：页面跟随手指，松手决定去留
var edge=null;
document.addEventListener('pointerdown',function(e){
 edge=bars&&e.clientX<28?{x:e.clientX,y:e.clientY,dx:0}:null},{capture:true});
document.addEventListener('pointermove',function(e){
 if(!edge)return;
 var dx=Math.max(0,e.clientX-edge.x);
 if(Math.abs(e.clientY-edge.y)>80&&dx<20){edge=null;document.body.style.transform='';return}
 edge.dx=dx;
 document.body.style.transition='none';
 document.body.style.transform='translateX('+dx+'px)';
 document.body.style.boxShadow='-8px 0 24px rgba(0,0,0,0.18)'},{capture:true});
function edgeEnd(){
 if(!edge)return;
 var dx=edge.dx;edge=null;
 document.body.style.transition='transform .22s ease';
 if(dx>window.innerWidth*0.35){
  document.body.style.transform='translateX(100%)';
  setTimeout(function(){bridge('close')},200);
 }else{
  document.body.style.transform='';
  document.body.style.boxShadow='';
 }}
document.addEventListener('pointerup',edgeEnd,{capture:true});
document.addEventListener('pointercancel',edgeEnd,{capture:true});
var edgeEl=$('edge');
edgeEl.addEventListener('touchstart',function(e){
 var t=e.touches[0];edge=bars?{x:t.clientX,y:t.clientY,dx:0}:null},{passive:true});
edgeEl.addEventListener('touchmove',function(e){
 if(!edge)return;
 var t=e.touches[0];
 var dx=Math.max(0,t.clientX-edge.x);
 if(Math.abs(t.clientY-edge.y)>80&&dx<20){edge=null;document.body.style.transform='';return}
 edge.dx=dx;
 document.body.style.transition='none';
 document.body.style.transform='translateX('+dx+'px)';
 document.body.style.boxShadow='-8px 0 24px rgba(0,0,0,0.18)';
 e.preventDefault()},{passive:false});
edgeEl.addEventListener('touchend',edgeEnd);
edgeEl.addEventListener('touchcancel',edgeEnd);
// 按钮
$('back').onclick=function(){bridge('close')};
$('prev').onclick=function(){requestChapter(cur-1,false)};
$('next').onclick=function(){requestChapter(cur+1,false)};
$('catBtn').onclick=function(){
 var list=$('catList');list.innerHTML='';
 chapters.forEach(function(ch,i){
  var b=document.createElement('button');
  b.textContent=(i===cur?'▶ ':'')+ch.label;
  if(i===cur)b.className='cur';
  b.onclick=function(){$('catalog').classList.remove('open');requestChapter(i,false)};
  list.appendChild(b)});
 $('catalog').classList.add('open');
 var curEl=list.querySelector('.cur');if(curEl)curEl.scrollIntoView({block:'center'})};
$('catClose').onclick=function(){$('catalog').classList.remove('open')};
$('pages').addEventListener('scroll',function(){hideBars()},{passive:true});
applyMode();syncBars();
requestChapter(cur,false);
</script></body></html>`
}

// 隐藏解密器页面：原生把加密图片 base64 送进来，网页 JS 解密后 base64 返回。
export function decryptorHtml(): string {
  const page = readerHtml({ title: "", kind: "comic", chapters: [], current: 0 })
  const aes = page.slice(page.indexOf("// ---- AES"), page.indexOf("// ---- 图片懒加载"))
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><script>
${aes}
function b64ToBytes(b64){var bin=atob(b64);var b=new Uint8Array(bin.length);
 for(var i=0;i<bin.length;i++)b[i]=bin.charCodeAt(i);return b}
function bytesToB64(bytes){var s='';for(var i=0;i<bytes.length;i+=8192)
 s+=String.fromCharCode.apply(null,bytes.subarray(i,i+8192));return btoa(s)}
window.__decrypt=function(id,url,b64){
 try{
  var bytes=b64ToBytes(b64);
  var blob=decodeImage(url,bytes.buffer);
  blob.arrayBuffer().then(function(buf){
   window.webkit.messageHandlers.decryptor.postMessage(
    {id:id,data:bytesToB64(new Uint8Array(buf))});
  },function(e){
   window.webkit.messageHandlers.decryptor.postMessage({id:id,error:String(e)});
  });
 }catch(e){
  window.webkit.messageHandlers.decryptor.postMessage({id:id,error:String(e&&e.message||e)});
 }
};
window.webkit.messageHandlers.decryptor.postMessage({ready:true});
</script></body></html>`
}
