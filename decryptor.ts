// 隐藏解密器页面：原生把加密封面 base64 送进来，网页 JS 解密后 base64 返回。
// （原 reader.ts 里的 AES 段 + decryptorHtml，阅读器删除后独立保留）
const AES_JS = `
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
`

export function decryptorHtml(): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><script>
${AES_JS}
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
