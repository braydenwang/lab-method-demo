// The static host receives ciphertext requests only. Plaintext and CryptoKey
// objects stay in this browser; no third-party services are contacted by the reader.
const form=document.querySelector('#gate form'),notice=document.querySelector('#notice');
const field=document.querySelector('#access'),submit=form.querySelector('button');
const enc=new TextEncoder(),dec=new TextDecoder();
const url=p=>new URL(p,import.meta.url).href;
function fromBase64(text){
  const s=text.replaceAll('-','+').replaceAll('_','/');
  return Uint8Array.from(atob(s+'='.repeat((4-s.length%4)%4)),c=>c.charCodeAt(0));
}
function toBase64(bytes){
  let raw='';
  for(let i=0;i<bytes.length;i+=8192)raw+=String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(raw);
}
async function read(asset,signal,cache='default'){
  const r=await fetch(url(asset),{signal,cache,credentials:'omit',referrerPolicy:'no-referrer'});
  if(!r.ok)throw Error('network');
  return new Uint8Array(await r.arrayBuffer());
}
async function decrypt(key,data,label){
  return new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:data.subarray(0,12),
    additionalData:enc.encode(label)},key,data.subarray(12)));
}
async function records(key){
  const prefix='reading:'+new URL('./',import.meta.url).pathname+':';
  const values=new Map(),versions=new Map(),listeners=new Set(),pending=new Set();
  async function restore(id,raw){
    const rev=(versions.get(id)||0)+1;versions.set(id,rev);
    try{
      const value=raw&&dec.decode(await decrypt(key,fromBase64(raw),prefix+id));
      if(rev===versions.get(id))values.set(id,value);
    }catch{}
  }
  await Promise.all(['handbook-502:v2','handbook-502:favorites'].map(async id=>{
    try{await restore(id,localStorage.getItem(prefix+id))}catch{}
  }));
  window.addEventListener('storage',async e=>{
    if(!e.key?.startsWith(prefix))return;
    const id=e.key.slice(prefix.length);
    await restore(id,e.newValue);
    for(const f of listeners)f({key:id});
  });
  return {
    subscribe(f){listeners.add(f)},
    flush(){return Promise.allSettled([...pending])},
    getItem(id){return values.get(id)||null},
    setItem(id,s){
      if(values.get(id)===s)return;
      values.set(id,s);
      const version=(versions.get(id)||0)+1;versions.set(id,version);
      const iv=crypto.getRandomValues(new Uint8Array(12));
      const saving=crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode(prefix+id)},key,enc.encode(s)).then(raw=>{
        if(versions.get(id)!==version)return;
        const data=new Uint8Array(12+raw.byteLength);
        data.set(iv);data.set(new Uint8Array(raw),12);
        localStorage.setItem(prefix+id,toBase64(data));
      }).catch(()=>{if(typeof toast==='function')toast('本次阅读记录仅在当前窗口保留')});
      pending.add(saving);
      saving.finally(()=>pending.delete(saving));
    }
  };
}

let modulePromise;
async function pdfLib(){
  if(!modulePromise)modulePromise=import('./pdfjs/pdf.min.mjs').then(lib=>{
    lib.GlobalWorkerOptions.workerSrc=url('./pdfjs/pdf.worker.min.mjs');
    return lib;
  });
  return modulePromise;
}

function resources(data,key){
  async function asset(id,signal){
    const path='vault/'+id+'.bin';
    return decrypt(key,await read(path,signal),path);
  }
  const info=k=>data.parts[k==='book'?'book':data.sources[Number(k)]];
  const layout=k=>info(k).layout;
  async function figure(img,path){
    const [id,type]=data.figures[path];
    const stamp=img.generation=(img.generation||0)+1;
    try{
      const bytes=await asset(id);
      if(!img.isConnected||img.generation!==stamp)return;
      const src=URL.createObjectURL(new Blob([bytes],{type}));
      img.src=src;
      try{await img.decode()}finally{URL.revokeObjectURL(src)}
    }catch{if(img.isConnected&&img.generation===stamp)img.onerror?.()}
  }
  async function backgrounds(){
    for(const [name,id] of [['hero',data.corner],['foot',data.foot]]){
      const blob=new Blob([await asset(id)],{type:'image/png'});
      document.documentElement.style.setProperty('--online-'+name,'url("'+URL.createObjectURL(blob)+'")');
    }
  }
  let current;
  function closePdf(){
    const old=current;
    current=null;
    if(!old)return;
    old.abort.abort();
    old.render?.cancel();
    old.task?.destroy().catch(()=>{});
    old.cache.clear();
  }
  function documentFor(k){
    if(current?.id===k)return current;
    closePdf();
    const spec=info(k),chunk=data.chunk;
    const ctx=current={id:k,abort:new AbortController(),cache:new Map(),serial:Promise.resolve()};
    const signal=ctx.abort.signal;
    // Store bounded plaintext segments only for the open PDF. PDF.js receives
    // copies because the worker takes ownership of the transferred buffers.
    const piece=i=>{
      if(!ctx.cache.has(i)){
        if(ctx.cache.size>=4)ctx.cache.delete(ctx.cache.keys().next().value);
        const promise=asset(spec.blocks[i],signal).catch(e=>{ctx.cache.delete(i);throw e});
        ctx.cache.set(i,promise);
      }
      return ctx.cache.get(i);
    };
    const waiting=new Set();
    const fatal=err=>{
      ctx.failure=err;
      for(const reject of waiting)reject(err);
      waiting.clear();
    };
    signal.addEventListener('abort',()=>fatal(new DOMException('Closed','AbortError')),{once:true});
    ctx.race=p=>new Promise((resolve,reject)=>{
      if(ctx.failure)reject(ctx.failure);
      else waiting.add(reject);
      p.then(resolve,reject).finally(()=>waiting.delete(reject));
    });
    ctx.pending=new Set();
    ctx.ready=ctx.race((async()=>{
      const [lib,first]=await Promise.all([pdfLib(),piece(0)]);
      if(signal.aborted)throw new DOMException('Closed','AbortError');
      class Transport extends lib.PDFDataRangeTransport{
        requestDataRange(begin,end){
          (async()=>{
            const out=new Uint8Array(end-begin);
            for(let i=Math.floor(begin/chunk);i*chunk<end;i++){
              const block=await piece(i);
              const start=Math.max(begin,i*chunk);
              out.set(block.subarray(start-i*chunk,Math.min(chunk,end-i*chunk)),start-begin);
            }
            if(!signal.aborted)this.onDataRange(begin,out);
          })().catch(fatal);
        }
      }
      const range=new Transport(spec.length,first.slice(),true);
      ctx.task=lib.getDocument({
        range,rangeChunkSize:chunk,length:spec.length,disableAutoFetch:true,disableStream:true,
        disableWorkerRendering:true,isEvalSupported:false,stopAtErrors:false,
        cMapUrl:url('./pdfjs/cmaps/'),cMapPacked:true,standardFontDataUrl:url('./pdfjs/standard_fonts/'),
        wasmUrl:url('./pdfjs/wasm/'),iccUrl:url('./pdfjs/iccs/'),useWorkerFetch:true,
        enableXfa:false
      });
      const doc=await ctx.task.promise;
      if(doc.numPages!==spec.layout.length)throw Error('page count');
      return doc;
    })());
    ctx.ready.catch(()=>{});
    return ctx;
  }
  function raster(img,k,n,width,rect){
    const ctx=documentFor(k);
    const valid=()=>ctx===current&&!!img.onload;
    ctx.pending.add(img);
    ctx.serial=ctx.serial.then(async()=>{
      if(!valid())return;
      const doc=await ctx.ready;
      if(!valid())return;
      const page=await ctx.race(doc.getPage(n));
      if(!valid()){page.cleanup();return}
      const viewport=page.getViewport({scale:width/page.getViewport({scale:1}).width});
      const [l,t,r,b]=rect||[0,0,width,Math.ceil(viewport.height)];
      const canvas=document.createElement('canvas');
      canvas.width=r-l;canvas.height=b-t;
      try{
        const opts={viewport,canvasContext:canvas.getContext('2d',{alpha:false}),
          transform:[1,0,0,1,-l,-t],background:'white'};
        ctx.render=page.render(opts);
        await ctx.race(ctx.render.promise);
        if(!valid())return;
        const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
        if(!valid())return;
        if(!blob)throw Error('canvas');
        const src=URL.createObjectURL(blob);
        const release=img.release=()=>{
          URL.revokeObjectURL(src);
          img.release=null;
          img.removeEventListener('load',release);
          img.removeEventListener('error',release);
        };
        img.addEventListener('load',release,{once:true});
        img.addEventListener('error',release,{once:true});
        img.src=src;
      }finally{
        ctx.render=null;
        canvas.width=canvas.height=0;
        page.cleanup();
      }
    }).catch(()=>{
      if(ctx!==current)return;
      // A failed range stops the worker. Free both pending UI slots so that
      // retry can start with a fresh document, even after a mid-scroll error.
      closePdf();
      for(const job of ctx.pending)job.onerror?.();
    }).finally(()=>ctx.pending.delete(img));
  }
  function external(link,k,n){
    link.href='#';
    link.onclick=async event=>{
      event.preventDefault();
      const pop=window.open('about:blank','_blank');
      if(!pop){if(typeof toast==='function')toast('请允许打开新标签页');return}
      pop.opener=null;
      const label=pop.document.body;
      label.style.cssText='color:#1d448a;text-align:center;padding:18vh 15px;font:17px system-ui';
      try{
        const chunks=[],spec=info(k);
        for(let i=0;i<spec.blocks.length;i++){
          if(pop.closed)return;
          label.textContent='正在打开原始 PDF　'+Math.round(100*i/spec.blocks.length)+'%';
          chunks.push(new Blob([await asset(spec.blocks[i])]));
        }
        const src=URL.createObjectURL(new Blob(chunks,{type:'application/pdf'}));
        pop.location.replace(src+'#page='+n+'&view=FitH');
        const cleanup=setInterval(()=>{
          if(pop.closed){clearInterval(cleanup);URL.revokeObjectURL(src)}
        },30000);
      }catch{label.textContent='未能打开 PDF，请关闭此页后重试。'}
    };
  }
  return {figure,layout,closePdf,raster,external,backgrounds,book:data.book};
}

const remember=document.querySelector('#remember');
const scope='manual-access:'+new URL('./',import.meta.url).pathname;
let channel;
try{channel=new BroadcastChannel(scope)}catch{}
let remembered=false;

// Store only the non-exportable key with unwrapKey permission, scoped to this
// site. Re-read the envelope on each visit so a password change invalidates it.
function stored(action,key){
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open(scope,1);
    request.onupgradeneeded=()=>request.result.createObjectStore('keys');
    request.onerror=request.onblocked=()=>reject(Error('storage'));
    request.onsuccess=()=>{
      const db=request.result;
      try{
        const tx=db.transaction('keys',action==='get'?'readonly':'readwrite');
        const store=tx.objectStore('keys');
        const item=action==='put'?store.put(key,'unlock'):store[action]('unlock');
        tx.oncomplete=()=>resolve(item.result);
        tx.onabort=()=>reject(Error('storage'));
      }catch(error){reject(error)}
      finally{db.close()}
    };
  });
}
async function openKey(cached){
  const bytes=await read('vault/access.bin',undefined,'no-store');
  if(bytes.length!==80||dec.decode(bytes.subarray(0,4))!=='MR01')throw Error('format');
  let wrap=cached;
  if(!cached){
    const raw=enc.encode(field.value);
    field.value='';
    if(!raw.length||raw.length>1024)throw Error('password');
    const base=await crypto.subtle.importKey('raw',raw,'PBKDF2',false,['deriveKey']);
    raw.fill(0);
    wrap=await crypto.subtle.deriveKey({
      name:'PBKDF2',hash:'SHA-256',iterations:600000,salt:bytes.subarray(4,20)
    },base,{name:'AES-GCM',length:256},false,['unwrapKey']);
  }
  try{
    const key=await crypto.subtle.unwrapKey('raw',bytes.subarray(32),wrap,{
      name:'AES-GCM',iv:bytes.subarray(20,32),additionalData:bytes.subarray(0,20)
    },'AES-GCM',false,['decrypt','encrypt']);
    return {key,wrap};
  }catch{throw Error('password')}
}

function accessControls(container,save){
  const note=document.createElement('p'),button=document.createElement('button');
  note.className='muted';
  note.style.margin='2px 0 9px';
  note.setAttribute('role','status');
  note.textContent=remembered?'已开启自动解锁。锁定后会保留阅读记录。':
    '未开启自动解锁。锁定后会保留阅读记录。';
  button.id='lockReader';
  button.className='outline';
  button.textContent=remembered?'锁定并忘记密码':'锁定手册';
  button.onclick=async()=>{
    button.disabled=true;
    try{
      save();
      await Online.records.flush();
      try{await stored('delete')}catch(error){if(remembered)throw error}
      channel?.postMessage('lock');
      location.reload();
    }catch{
      button.disabled=false;
      note.textContent='未能清除自动解锁凭据，请检查浏览器的存储权限后重试。';
    }
  };
  container.append(note,button);
}

async function openReader(cached){
  const {key,wrap}=await openKey(cached);
  const path='vault/index.bin';
  const packed=await decrypt(key,await read(path),path);
  const input=new Blob([packed]).stream().pipeThrough(new DecompressionStream('gzip'));
  const data=await new Response(input).json();
  const api=resources(data,key);
  api.records=await records(key);
  api.accessControls=accessControls;
  remembered=!!cached;
  if(!cached&&remember.checked){
    try{await stored('put',wrap);remembered=true}catch{}
  }
  if(channel)channel.onmessage=e=>{if(e.data==='lock')location.reload()};
  window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()});
  window.Online=api;
  field.value='';
  document.body.classList.remove('locked');
  document.body.innerHTML=data.shell;
  // Keep the site name consistent with the gate, including a cached book shell.
  document.querySelector('#top .brand span').textContent=document.title;
  api.backgrounds().catch(()=>{});
  const script=document.createElement('script');
  script.src=url('./reader.js');
  if(remember.checked&&!remembered)script.onload=()=>toast('浏览器未能记住密码，下次打开需重新输入');
  script.onerror=()=>{document.getElementById('paper').textContent='网页资源加载失败，请刷新后重试。'};
  document.head.append(script);
}

function showForm(message=''){
  notice.textContent=message;
  notice.className=message?'error':'';
  form.hidden=false;
  field.disabled=remember.disabled=submit.disabled=false;
}
async function unlock(cached){
  field.disabled=remember.disabled=submit.disabled=true;
  notice.className='';
  notice.textContent='正在打开手册…';
  try{await openReader(cached)}
  catch(e){
    if(e.message==='password'){
      if(cached)await stored('delete').catch(()=>{});
      showForm(cached?'自动解锁已失效，请重新输入阅读密码。':'阅读密码不正确，请重新输入。');
      field.focus();
    }else{
      showForm('无法读取资料，请检查网络连接后刷新页面。');
    }
  }
}
form.addEventListener('submit',event=>{
  event.preventDefault();
  if(!submit.disabled)unlock();
});
async function start(){
  // A cached HTTP link must reach the secure origin before any key is read.
  if(location.protocol==='http:'&&!window.isSecureContext){
    if(location.hostname==='www.researchmethod.zenhlab.me'){
      const secure=new URL(location.href);
      secure.protocol='https:';
      notice.textContent='正在切换到 HTTPS 安全连接…';
      location.replace(secure.href);
    }else{
      notice.textContent='当前是 HTTP 连接。请通过 HTTPS 打开网页后再输入密码。';
    }
    return;
  }
  if(!window.isSecureContext){
    notice.textContent='当前窗口不是安全环境，请在浏览器中直接打开本网站的 HTTPS 地址。';
    return;
  }
  if(!window.crypto?.subtle||!window.DecompressionStream){
    const missing=!window.crypto?.subtle?'解密':'解压';
    notice.textContent='当前浏览器不支持资料'+missing+'，请用新版 Chrome、Edge 或 Safari 打开。';
    return;
  }
  const saved=await stored('get').catch(()=>null);
  if(saved)await unlock(saved);
  else showForm();
}
start();
