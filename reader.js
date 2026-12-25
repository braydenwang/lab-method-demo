'use strict';

function addHighlights(p,rects){
  for(const [l,t,r,b] of rects||[]){
    const box=document.createElement('div');
    box.className='box';
    box.style.cssText='left:'+l*100+'%;top:'+t*100+'%;width:'+(r-l)*100+'%;height:'+(b-t)*100+'%';
    p.append(box);
  }
}

// Each page keeps its real height. Only the visible images and their neighbors stay decoded.
class PdfStream {
  constructor(view, status, onChange) {
    this.view=view;
    this.status=status;
    this.onChange=onChange;
    this.cachedLayouts=new Map();
    this.live=new Map();
    this.pending=new Set();
    this.wanted=[];
    this.slots=[];
    view.addEventListener('scroll',()=>{
      if((!this.slots.length&&!this.touch)||this.frame)return;
      this.frame=requestAnimationFrame(()=>{
        this.frame=0;
        if(this.touch)return this.touch.scroll();
        // A CSS zoom or window resize may dispatch scroll before ResizeObserver.
        // Restore the same page anchor before treating the new pixels as wheel input.
        if(!this.slots.length||this.relayout())return;
        const dy=view.scrollTop-this.top;
        if(dy){
          this.direction=Math.sign(dy);
          this.syncPage();
        }
        this.remember();
        if(dy)this.render(true);
      });
    },{passive:true});
    this.observer=new ResizeObserver(()=>this.relayout());
    this.observer.observe(view);
  }
  relayout(){
    if(this.touch)return this.touch.resize();
    if(!this.slots.length||this.slots[0].clientWidth===this.lastWidth)return false;
    this.restore();
    this.render();
    return true;
  }
  close(){
    clearTimeout(this.timer);
    cancelAnimationFrame(this.frame);
    this.frame=0;
    this.touch?.close();
    this.touch=null;
    this.doc=null;
    this.active=null;
    this.abort?.abort();
    Online.closePdf();
    this.slots=[];
    for(const img of this.pending){
      img.onload=img.onerror=null;
      img.release?.();img.removeAttribute('src');
    }
    this.pending.clear();
    this.live.clear();
    this.wanted=[];
    this.range=null;
    this.direction=1;
    this.view.replaceChildren();
    this.status.textContent='';
  }
  async open(doc){
    this.close();
    this.doc=doc;
    this.abort=new AbortController();
    this.status.textContent='正在读取原页…';
    try{
      let info=this.cachedLayouts.get(doc.key);
      if(!info){
        const layout=Online.layout(doc.key);
        if(layout.length!==doc.pages)throw Error('page count');
        if(this.cachedLayouts.size>=8)this.cachedLayouts.delete(this.cachedLayouts.keys().next().value);
        info={layout,crop:true};
        this.cachedLayouts.set(doc.key,info);
      }
      if(this.doc!==doc)return;
      const {layout,crop}=info;
      if(crop&&(isNarrow()||matchMedia('(pointer: coarse)').matches)){
        this.status.textContent='';
        this.touch=new TouchPages(this,layout);
        return;
      }
      const pages=document.createDocumentFragment();
      this.slots=layout.map((aspect,i)=>{
        const node=document.createElement('div');
        node.className='pdfPage';
        node.style.aspectRatio=String(aspect);
        node.dataset.number=i+1;
        node.setAttribute('aria-label','PDF 第 '+(i+1)+' 页');
        pages.append(node);
        return node;
      });
      this.view.style.setProperty('--page-width',doc.zoom+'%');
      this.view.replaceChildren(pages);
      this.go(doc.number);
    }catch(e){
      if(this.doc===doc)this.status.textContent='无法读取 PDF，请检查网络后重试。';
    }
  }
  select(n){
    if(this.active)this.active.removeAttribute('id');
    this.active=this.slots[n-1];
    this.active.id='sheet';
    this.status.textContent='';
  }
  go(n){
    if(this.touch)return this.touch.go(n);
    if(!this.slots.length)return;
    if(this.active)this.direction=n<Number(this.active.dataset.number)?-1:1;
    this.select(n);
    const v=this.view,p=this.active,box=this.doc.boxes[n]?.[0];
    const inset=box?Math.max(0,Math.min(p.clientHeight*box[1]-v.clientHeight*.18,p.clientHeight-v.clientHeight*.58)):0;
    v.scrollTop=p.offsetTop+inset-parseFloat(getComputedStyle(v).paddingTop);
    v.scrollLeft=Math.max(0,(v.scrollWidth-v.clientWidth)/2);
    this.remember();
    this.render();
  }
  // Keep the same point on the current sheet in view across panel and UI resizing.
  remember(){
    const v=this.view,p=this.active;
    this.top=v.scrollTop;
    this.lastWidth=p.clientWidth;
    this.y=(v.scrollTop+v.clientHeight*.38-p.offsetTop)/p.offsetHeight;
    this.x=(v.scrollLeft+v.clientWidth*.5-p.offsetLeft)/p.offsetWidth;
  }
  restore(){
    const v=this.view,p=this.active;
    v.scrollTop=p.offsetTop+p.offsetHeight*this.y-v.clientHeight*.38;
    v.scrollLeft=p.offsetLeft+p.offsetWidth*this.x-v.clientWidth*.5;
    this.remember();
  }
  zoom(percent){
    if(this.touch)return this.touch.resize(true);
    this.view.style.setProperty('--page-width',percent+'%');
    if(!this.slots.length)return;
    this.restore();
    this.render();
  }
  indexAt(y){
    let lo=0,hi=this.slots.length-1;
    while(lo<hi){
      const mid=Math.ceil((lo+hi)/2);
      if(this.slots[mid].offsetTop<=y)lo=mid;
      else hi=mid-1;
    }
    return lo;
  }
  syncPage(){
    const v=this.view;
    const n=v.scrollTop<=1?1:
      v.scrollTop+v.clientHeight>=v.scrollHeight-1?this.slots.length:
      this.indexAt(v.scrollTop+v.clientHeight*.38)+1;
    if(n!==this.doc.number){
      this.select(n);
      this.onChange(n);
    }
  }
  // Never let an old fling queue dozens of expensive page renders on the local server.
  // Recheck the newest visible range on completion, even after switching documents.
  pump(){
    for(const i of this.wanted){
      if(this.pending.size>=2)break;
      const old=this.live.get(i);
      if(!old||old.width!==this.width)this.load(i);
    }
  }
  load(i){
    const p=this.slots[i],doc=this.doc;
    if(!p)return;
    const width=this.width;
    const img=new Image();
    img.decoding='async';
    img.fetchPriority=i===doc.number-1?'high':'auto';
    const item={width,img};
    this.live.set(i,item);
    this.pending.add(img);
    const finish=()=>{
      img.onload=img.onerror=null;
      if(!this.pending.delete(img))return false;
      this.pump();
      return this.live.get(i)===item;
    };
    img.alt=doc.title+'，PDF 第 '+(i+1)+' 页';
    img.draggable=false;
    img.onload=()=>{
      if(!finish())return;
      p.replaceChildren(img);
      p.classList.remove('failed');
      addHighlights(p,doc.boxes[i+1]);
    };
    img.onerror=()=>{
      if(!finish())return;
      p.classList.add('failed');
      const retry=document.createElement('button');
      retry.textContent='原页读取失败，点击重试';
      retry.onclick=()=>{
        this.live.delete(i);
        p.replaceChildren();
        this.pump();
      };
      p.replaceChildren(retry);
    };
    Online.raster(img,doc.key,i+1,width);
  }
  render(scrolling=false){
    const v=this.view;
    const a=this.indexAt(v.scrollTop),b=this.indexAt(v.scrollTop+v.clientHeight);
    const current=this.doc.number-1,step=this.direction;
    if(!scrolling){
      // Supersample type on standard displays. Use the screen's detail on HiDPI.
      // Rounded sizes also prevent tiny panel resizes from requesting new images.
      const density=Math.max(1.5,window.devicePixelRatio||1);
      const pixels=this.active.getBoundingClientRect().width*density;
      this.width=Math.min(2400,Math.max(1024,Math.ceil(pixels/64)*64));
    }
    const r=this.range;
    if(scrolling&&r&&r.a===a&&r.b===b&&r.step===step&&r.current===current)return;
    clearTimeout(this.timer);
    this.range={a,b,step,current};
    const ahead=step===1?b+1:a-1;
    const keep=i=>i===current||(i>=a&&i<=b)||i===ahead;
    // Removing src between image.complete and delivery of onload can suppress the
    // event. Let the two in-flight requests finish and release their slots normally.
    for(const i of this.live.keys()){
      if(keep(i))continue;
      this.live.delete(i);
      this.slots[i].replaceChildren();
    }
    this.wanted=[current];
    for(let i=a;i<=b;i++)if(i!==current)this.wanted.push(i);
    const prefetch=()=>{
      if(this.slots[ahead])this.wanted.push(ahead);
      this.pump();
    };
    // Scrolling never resets a wait-for-idle timer. Explicit page jumps get a
    // short grace period before prefetching so rapid navigation skips unused pages.
    if(scrolling)prefetch();
    else{
      this.pump();
      this.timer=setTimeout(prefetch,100);
    }
  }
}

// A long PDF needs a continuous scroll range, but only a few actual page elements.
// Layout stays in CSS pixels. Raster bounds stay in the original page's pixel grid.
class TouchPages {
  constructor(stream,aspects){
    this.view=stream.view;
    this.doc=stream.doc;
    this.notify=stream.onChange;
    this.aspects=aspects;
    this.nodes=new Map();
    this.pending=new Map();
    this.track=document.createElement('div');
    this.track.className='pdfTrack';
    this.view.replaceChildren(this.track);
    this.direction=1;
    this.size();
    this.go(this.doc.number);
  }
  close(){
    clearTimeout(this.idle);
    this.stopped=true;
    for(const e of this.pending.keys())this.cancel(e);
    this.nodes.clear();
    this.queue=[];
  }
  cancel(e){
    const task=this.pending.get(e);
    if(!task)return;
    this.pending.delete(e);
    e.recheck=false;
    task.img.onload=task.img.onerror=null;
    task.img.release?.();task.img.removeAttribute('src');
  }
  size(){
    const v=this.view,style=getComputedStyle(v);
    this.vw=v.clientWidth;
    this.vh=v.clientHeight;
    const l=parseFloat(style.paddingLeft),r=parseFloat(style.paddingRight);
    this.pad=parseFloat(style.paddingTop);
    const inner=this.vw-l-r;
    this.w=inner*this.doc.zoom/100;
    this.left=l+Math.max(0,(inner-this.w)/2);
    this.heights=this.aspects.map(ratio=>this.w/ratio);
    const gap=10;
    let y=this.pad;
    this.tops=this.heights.map(h=>{
      const top=y;y+=h+gap;return top;
    });
    this.track.style.width=this.w+'px';
    this.track.style.height=(y-gap-this.pad)+'px';
    for(const e of this.nodes.values())this.place(e);
    const zoom=this.track.getBoundingClientRect().width/this.w;
    const density=Math.max(1.5,zoom*(window.devicePixelRatio||1));
    this.resolution=Math.max(1024,Math.min(8192,Math.ceil(this.w*density/64)*64));
    this.thumb=Math.min(768,Math.max(600,Math.ceil(this.w/64)*64));
  }
  place(e){
    e.node.style.top=(this.tops[e.i]-this.pad)+'px';
    e.node.style.height=this.heights[e.i]+'px';
  }
  resize(force=false){
    const v=this.view;
    if(!v.clientWidth||!v.clientHeight)return false;
    if(!force&&v.clientWidth===this.vw&&v.clientHeight===this.vh)return false;
    const i=this.doc.number-1;
    const y=(this.top+this.vh*.38-this.tops[i])/this.heights[i];
    const x=(this.x+this.vw*.5-this.left)/this.w;
    this.size();
    v.scrollTop=this.tops[i]+this.heights[i]*y-this.vh*.38;
    v.scrollLeft=this.left+this.w*x-this.vw*.5;
    this.reset();
    return true;
  }
  go(n){
    const v=this.view,i=n-1,box=this.doc.boxes[n]?.[0],height=this.heights[i];
    const inset=box?Math.max(0,Math.min(height*box[1]-this.vh*.18,height-this.vh*.58)):0;
    if(this.selected!==undefined&&i!==this.selected)this.direction=Math.sign(i-this.selected);
    this.selected=i;
    v.scrollTop=this.tops[i]+inset-this.pad;
    v.scrollLeft=Math.max(0,(v.scrollWidth-this.vw)/2);
    this.reset();
  }
  reset(){
    clearTimeout(this.idle);
    this.top=this.view.scrollTop;
    this.x=this.view.scrollLeft;
    this.refresh(true);
  }
  index(y){
    let a=0,b=this.tops.length-1;
    while(a<b){
      const mid=(a+b+1)>>1;
      if(this.tops[mid]<=y)a=mid;else b=mid-1;
    }
    return a;
  }
  scroll(){
    if(this.resize())return;
    const v=this.view,dy=v.scrollTop-this.top;
    if(!dy&&v.scrollLeft===this.x)return;
    this.top=v.scrollTop;
    this.x=v.scrollLeft;
    if(dy){
      this.direction=Math.sign(dy);
      const i=this.top<=1?0:this.top+this.vh>=v.scrollHeight-1?this.tops.length-1:
        this.index(this.top+this.vh*.38);
      if(i!==this.selected){
        this.selected=i;
        this.notify(i+1);
      }
    }
    // A fling never waits for a high-density page to download or decode.
    this.refresh(false);
    clearTimeout(this.idle);
    this.idle=setTimeout(()=>this.refresh(true),95);
  }
  page(i){
    let e=this.nodes.get(i);
    if(e)return e;
    const node=document.createElement('div');
    node.className='pdfPage';
    node.dataset.number=i+1;
    node.setAttribute('aria-label','PDF 第 '+(i+1)+' 页');
    e={node,i};
    this.place(e);
    this.nodes.set(i,e);
    this.track.append(node);
    return e;
  }
  // Render a small margin past the viewport. For a magnified page we never
  // download the invisible remainder at full resolution.
  detail(i){
    const w=this.w,h=this.heights[i];
    const x0=Math.max(0,this.x-this.left),x1=Math.min(w,this.x+this.vw-this.left);
    const y0=Math.max(0,this.top-this.tops[i]),y1=Math.min(h,this.top+this.vh-this.tops[i]);
    if(x1<=x0||y1<=y0)return null;
    const area=(x1-x0)*(y1-y0);
    const W=Math.min(this.resolution,Math.max(1024,Math.floor(w*Math.sqrt(4100000/area))));
    const H=Math.ceil(W/this.aspects[i]-.001);
    if(W<=1536&&area>=w*h*.7)return {W,H};
    const low=v=>Math.max(0,Math.floor(v*W/w)-80);
    const high=(v,bound)=>Math.min(bound,Math.ceil(v*W/w)+80);
    let rect=[low(x0),low(y0),high(x1,W),high(y1,H)];
    if((rect[2]-rect[0])*(rect[3]-rect[1])>5*1024*1024){
      rect=[Math.floor(x0*W/w),Math.floor(y0*W/w),Math.ceil(x1*W/w),Math.min(H,Math.ceil(y1*W/w))];
    }
    return {W,H,rect};
  }
  refresh(sharp){
    const i=this.selected,a=this.index(this.top),b=this.index(this.top+this.vh);
    const edge=this.direction===1?b:a;
    // When zoomed a single sheet can be several screens tall. Wait until the
    // next edge approaches before reserving its preview.
    const distance=this.direction===1?this.tops[b]+this.heights[b]-this.top-this.vh:this.top-this.tops[a];
    const near=distance<=Math.max(500,this.vh*.92);
    const ahead=!near?0:sharp||this.w>640?1:2;
    const range=[a,b,i,this.direction,ahead,sharp].join(':');
    if(!sharp&&this.range===range)return;
    this.range=range;
    this.sharp=sharp;
    const visible=[i];
    for(let j=a;j<=b;j++)if(j!==i)visible.push(j);
    const wanted=new Set(visible);
    for(let k=1;k<=ahead;k++){
      const j=edge+this.direction*k;
      if(this.heights[j])wanted.add(j);
    }
    for(const [j,e] of this.nodes){
      if(!wanted.has(j)){
        e.node.remove();
        this.nodes.delete(j);
      }else if(e.node.id&&j!==i)e.node.removeAttribute('id');
    }
    // Only request previews for moving or offscreen pages. Prioritize the
    // page under the reader's eyes, then fill the remaining visible regions.
    this.queue=[];
    const details=[],previews=[];
    // Let short preview reads finish during a fling. A new resting position
    // takes precedence over stale transfers on a slow phone connection.
    for(const [e,job] of this.pending){
      if(!visible.includes(e.i)&&(job.rect||sharp&&!wanted.has(e.i)))this.cancel(e);
    }
    for(const j of wanted){
      const e=this.page(j);
      if(j===i)e.node.id='sheet';
      const view=sharp&&visible.includes(j)?this.detail(j):null;
      const job=this.pending.get(e);
      if(view&&job?.rect&&(!view.rect||job.W!==view.W||
          !this.contains(job.rect,view.rect)))this.cancel(e);
      if(e.overlay&&(!visible.includes(j)||view&&e.base?.naturalWidth>=view.W)){
        e.overlay.remove();e.overlay=null;
      }
      if(!e.base){
        const W=view&&(!view.rect||j===i&&view.W<=1280)?view.W:this.thumb;
        (visible.includes(j)?this.queue:previews).push({e,W});
        if(view?.rect&&W<view.W)details.push({e,...view});
      }else if(view){
        const width=e.base.naturalWidth;
        if(width<view.W){
          if(!view.rect)details.push({e,W:view.W});
          else if(!this.covers(e.overlay,view))details.push({e,...view});
        }else if(width>view.W*1.3){
          details.push({e,W:view.W});
        }
      }
    }
    this.queue.push(...details,...previews);
    this.pump();
  }
  covers(img,{W,rect}){
    if(!img||+img.dataset.density!==W)return false;
    return this.contains(img.dataset.clip.split(',').map(Number),rect);
  }
  contains([x,y,r,b],rect){
    return x<=rect[0]&&y<=rect[1]&&r>=rect[2]&&b>=rect[3];
  }
  pump(){
    if(this.stopped)return;
    while(this.pending.size<2&&this.queue.length){
      const task=this.queue.shift(),{e,W,rect}=task;
      if(this.nodes.get(e.i)!==e||e.failed)continue;
      if(this.pending.has(e)){
        // An older preview can finish first. Recheck its density on completion.
        e.recheck=true;
        continue;
      }
      if(rect&&e.base?.naturalWidth>=W)continue;
      const img=new Image();
      this.pending.set(e,{img,W,rect});
      img.decoding='async';
      img.fetchPriority=e.i===this.selected?'high':'auto';
      img.alt=rect?'':this.doc.title+'，PDF 第 '+(e.i+1)+' 页';
      img.draggable=false;
      const done=ok=>{
        img.onload=img.onerror=null;
        if(this.stopped||this.pending.get(e)?.img!==img)return;
        this.pending.delete(e);
        if(this.nodes.get(e.i)===e){
          if(ok)this.display(task,img);
          else this.retry(e);
          if(e.recheck){
            e.recheck=false;
            if(this.sharp){this.refresh(true);return;}
          }
        }
        this.pump();
      };
      img.onload=()=>img.decode().then(()=>done(true),()=>done(!!img.naturalWidth));
      img.onerror=()=>done(false);
      Online.raster(img,this.doc.key,e.i+1,W,rect);
    }
  }
  display({e,rect,W,H},img){
    const node=e.node;
    if(rect&&(this.tops[e.i]+this.heights[e.i]<=this.top||this.tops[e.i]>=this.top+this.vh))return;
    e.overlay?.remove();
    e.overlay=null;
    if(rect){
      const [l,t,r,b]=rect;
      img.className='pdfDetail';
      img.dataset.clip=rect.join(',');
      img.dataset.density=W;
      img.style.cssText='left:'+l/W*100+'%;top:'+t/H*100+'%;width:'+(r-l)/W*100+'%;height:'+(b-t)/H*100+'%';
      e.overlay=img;
      node.append(img);
      return;
    }
    e.base=img;
    node.replaceChildren(img);
    addHighlights(node,this.doc.boxes[e.i+1]);
  }
  retry(e){
    e.failed=true;
    const retry=document.createElement('button');
    const centerX=Math.max(0,this.x-this.left)+Math.min(this.w,this.vw)/2;
    const centerY=Math.max(0,this.top-this.tops[e.i])+Math.min(this.vh,this.heights[e.i])/2;
    retry.style.left=Math.min(centerX,this.w-90)+'px';
    retry.style.top=Math.min(centerY,this.heights[e.i]-25)+'px';
    retry.textContent=e.base?'重新加载高清原文':'原页读取失败，点击重试';
    retry.className='retryPdf';
    retry.onclick=()=>{
      retry.remove();
      e.failed=false;
      this.refresh(true);
    };
    e.node.append(retry);
  }
}

'use strict';
const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)], el=id=>document.getElementById(id);
const root=document.documentElement, body=document.body, reader=$('#reader'), modal=$('#modal');
const paths={
  star:'m12 3 2.86 5.78 6.39.93-4.62 4.5 1.09 6.36L12 17.56l-5.72 3.01 1.09-6.36-4.62-4.5 6.39-.93z',
  bookmark:'M6 4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17l-6-4-6 4z',
  plusBook:'M18 12v9l-6-4-6 4V4a1 1 0 0 1 1-1h5m6 0v7m-3.5-3.5h7',
  panes:'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1M12 4v16M6 9h3m-3 4h3m6-4h3m-3 4h3',
  list:'M8 5h13M8 12h13M8 19h13M3 5h.5M3 12h.5M3 19h.5',
  hide:'M4 4h16q1 0 1 1v14q0 1-1 1H4q-1 0-1-1V5q0-1 1-1M9 4v16m7-11-3 3 3 3',
  show:'M4 4h16q1 0 1 1v14q0 1-1 1H4q-1 0-1-1V5q0-1 1-1M9 4v16m4-11 3 3-3 3',
  search:'M17.5 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0zM16 16l5 5',
  zoom:'M17.5 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0zM16 16l5 5M8 10.5h5m-2.5-2.5v5',
  up:'M12 21V4m-6 6 6-6 6 6',down:'m5 9 7 7 7-7',next:'m9 5 7 7-7 7',prev:'m15 5-7 7 7 7',
  fold:'m6 4 6 5 6-5M6 20l6-5 6 5',expand:'m6 9 6-5 6 5m-12 6 6 5 6-5',
  quote:'M4 5h6v8l-4 6H3l3-6H3V5zm11 0h6v8l-4 6h-3l3-6h-3V5z',
  chart:'M3 4h18v16H3zM7 16v-4m5 4V8m5 8v-6',
  file:'M14 2H6Q4 2 4 4v16q0 2 2 2h12q2 0 2-2V8zm0 0v6h6M8 12h8m-8 4h6',
  lock:'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 5v2',
  external:'M14 3h7v7m0-7L10 14M9 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12q2 0 2-2v-4',
  close:'M5 5l14 14M5 19 19 5',minus:'M5 12h14',plus:'M5 12h14M12 5v14',
  target:'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0M12 2v5m0 10v5M2 12h5m10 0h5M12 12h.1',
  back:'M4 10h11a6 6 0 0 1 0 12h-3M9 5l-5 5 5 5',menu:'M3 5h18M3 12h18M3 19h18',
  book:'M12 6Q6 3 2 5v14q5-2 10 1 5-3 10-1V5Q18 3 12 6v14'
};
const icon=k=>'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+paths[k]+'"/></svg>';
const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const btn=(k,t,attrs='')=>'<button '+attrs+'>'+icon(k)+t+'</button>';
const pad=n=>String(n).padStart(2,'0');
const limit=(n,min,max)=>Math.max(min,Math.min(max,n));
const isNarrow=()=>getComputedStyle($('#menu')).display!=='none';
const key='handbook-502:v2', favoriteKey='handbook-502:favorites', legacy='handbook-502:sample:v1';
let state={size:18,height:1.94,theme:'white',font:'serif',marks:[],favorites:[],uiZoom:100,measure:'auto',collapsed:[],chapter:'1',byChapter:{}};
try{Object.assign(state,JSON.parse(Online.records.getItem(key)||Online.records.getItem(legacy)||'{}'))}catch{}
// Keep favorites independent of pagehide saves in other reader tabs.
// Remove obsolete UI labels from records saved with earlier reader builds.
function tidyLabel(text){
  return (text||'').replace(/^(?:书页\s*\d+\s*·\s*)|(?:\s*·\s*书页\s*\d+)$/g,'');
}
function loadFavorites(){
  try{
    const items=JSON.parse(Online.records.getItem(favoriteKey)||'[]');
    if(Array.isArray(items))state.favorites=items;
  }catch{}
}
function saveFavorites(){
  try{Online.records.setItem(favoriteKey,JSON.stringify(state.favorites));return true}
  catch{toast('无法保存到浏览器，收藏仅在当前页面有效');return false}
}
loadFavorites();
let ch,order,byKey,part,examples,figures;
const intro=k=>k.startsWith('p');
const name=k=>intro(k)?byKey[k].no+' 导读':'第 '+k+' 章';
const short=k=>byKey[k].label.split('＋')[0];
const heading=b=>intro(ch)?b.txt:b.no+'　'+b.txt;
let book,chapter,blocks,sources,chapters,entries,heads,items,current,active,last,saveTimer,toastTimer,pdf;
const stream=new PdfStream($('#sheetView'),$('#pdfStatus'),n=>{
  if(!pdf)return;
  pdf.number=n;
  pdfControls();
});
function toast(t){$('#toast').textContent=t;clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('#toast').textContent='',2200)}
function save(){
  const {favorites,...reading}=state;
  try{Online.records.setItem(key,JSON.stringify(reading))}catch{toast('浏览器未允许保存阅读记录')}
}
function uiScale(){return Number(body.style.zoom)||1}
function maxZoom(){return Math.min(160,Math.max(100,Math.floor(window.innerWidth/31)*10))}
function layoutTools(){
  const phone=isNarrow(),bar=$('#phoneBar'),actions=$('.actions');
  if(phone&&$('#compare').parentNode!==bar){
    bar.append($('#favorites'),$('#bookmarks'),$('#compare'));
  }else if(!phone&&$('#compare').parentNode!==actions){
    actions.prepend($('#favorites'),$('#bookmarks'));
    actions.append($('#compare'));
  }
}
function applyZoom(){
  const z=limit(state.uiZoom,70,maxZoom())/100;
  body.style.zoom=z;
  layoutTools();
  root.style.setProperty('--fit',z);
  // Wide screens can carry larger type. Keep that bonus stable when the interface is zoomed.
  root.style.setProperty('--wide-type',limit(Math.round((window.innerWidth-1480)/155),0,6)+'px');
}
function changeScale(delta){
  const next=delta===0?100:limit(Math.round(uiScale()*100)+delta,70,maxZoom());
  state.uiZoom=next;
  reflow(applyZoom);
  if(!isNarrow())drawer(false);
  if(modal.open&&$('#uiPercent'))$('#uiPercent').textContent=next+'%';
  else toast('界面缩放 '+next+'%');
  save();
}
function scaleShortcuts(){
  document.addEventListener('keydown',e=>{
    if(e.isComposing||(!e.ctrlKey&&!e.metaKey)||e.altKey)return;
    const step={'+':10,'=':10,'-':-10,'_':-10,'0':0}[e.key];
    if(step===undefined)return;
    e.preventDefault();
    changeScale(step);
  });
  let wheelSum=0,lastWheel=0;
  function zoomWheel(e){
    if(!(e.ctrlKey||e.metaKey||e.altKey)||!e.deltaY)return;
    e.preventDefault();
    if(e.timeStamp-lastWheel>220||wheelSum*e.deltaY<0)wheelSum=0;
    lastWheel=e.timeStamp;
    wheelSum+=e.deltaY*(e.deltaMode===0?1:40);
    if(Math.abs(wheelSum)>=28){
      changeScale(wheelSum<0?10:-10);
      wheelSum=0;
    }
  }
  // Normal wheel input stays on the browser's compositor path.
  function unbindZoom(){
    document.removeEventListener('wheel',zoomWheel,true);
    wheelSum=0;
  }
  document.addEventListener('keydown',e=>{
    if(e.ctrlKey||e.metaKey||e.altKey)
      document.addEventListener('wheel',zoomWheel,{capture:true,passive:false});
  },true);
  document.addEventListener('keyup',e=>{
    if(!e.ctrlKey&&!e.metaKey&&!e.altKey)unbindZoom();
  },true);
  window.addEventListener('blur',unbindZoom);
}
function apply(){
  applyZoom();
  root.dataset.measure=state.measure;
  root.dataset.theme=state.theme;
  root.style.setProperty('--size',state.size+'px');
  root.style.setProperty('--height',state.height);
  root.style.setProperty('--text','var(--'+state.font+')');
}
apply();
$$('[data-i]').forEach(e=>e.insertAdjacentHTML('afterbegin',icon(e.dataset.i)));
function mount(k){
  if(!Object.hasOwn(byKey,k))return;
  if(ch){
    state.byChapter[ch]={pos:position(),collapsed:state.collapsed};
  }
  ch=state.chapter=k;
  chapter=byKey[k];part=intro(k)?chapter:byKey[chapter.part];
  blocks=book.docs[k];
  examples=blocks.filter(b=>b.kind==='example');
  figures=blocks.filter(b=>b.kind==='table'||b.kind==='image');
  const previous=state.byChapter[k];
  state.collapsed=previous?.collapsed||[];
  active=null;
  lastPercent=-1;
  progress.place.textContent=name(ch);
  progress.title.textContent=short(ch);
  document.title=short(k)+' · '+book.title;
  reader.setAttribute('aria-label',name(ch)+'正文');
  drawNav();drawText();syncFavorites();
  reader.scrollTop=0;
}
function drawNav(){
  const entry=(k,label)=>'<button class="'+(ch===k?'active':'')+'" data-ch="'+k+'" '+(ch===k?'aria-current="page"':'')+' title="'+esc(byKey[k].label)+'"><span>'+(intro(k)?icon('list'):pad(k))+'</span><div>'+esc(label)+'</div>'+icon('book')+'</button>';
  const nav=$('#catalog');
  if(!nav.children.length){
    nav.innerHTML=book.parts.map(p=>'<details><summary><b>'+p.no+'</b>'+esc(p.label)+icon('down')+'</summary>'+
      entry(p.key,'导读与使用频次')+p.chapters.map(c=>entry(c.no,short(c.no))).join('')+'</details>').join('');
  }
  const old=nav.querySelector('.active');
  if(old){old.classList.remove('active');old.removeAttribute('aria-current')}
  const here=nav.querySelector('[data-ch="'+ch+'"]');
  here.classList.add('active');here.setAttribute('aria-current','page');here.parentNode.open=true;
  const at=(here.getBoundingClientRect().top-nav.getBoundingClientRect().top)/uiScale();
  if(at<0||at+here.offsetHeight>nav.clientHeight)nav.scrollTop+=at-nav.clientHeight*.28;
  $('#lookup [data-view="examples"]').hidden=!examples.length;
  $('#lookup [data-view="examples"] span').textContent=examples.length;
  $('#lookup [data-view="figures"]').hidden=!figures.length;
  $('#lookup [data-view="figures"] span').textContent=figures.length;
  $('#outline').scrollTop=0;
  $('#rail').scrollTop=0;
  $('#outline').innerHTML=chapter.sections.map(s=>{
    const sub=s.no.split('.').length===3;
    const has=chapter.sections.some(v=>v.no.startsWith(s.no+'.'));
    return '<div class="out '+(sub?'subItem':'')+'" '+(sub?'data-parent="'+s.no.slice(0,s.no.lastIndexOf('.'))+'" hidden':'')+'><button data-jump="s'+s.no+'"><span>'+(intro(ch)?'':s.no)+'</span>'+esc(s.label)+'</button>'+
      (has?btn('down','','class="icon closed" data-branch="'+s.no+'" aria-label="展开或收起'+esc(s.label)+'的子目录" aria-expanded="false"'):'')+'</div>';
  }).join('');
  $('#smallNav').innerHTML=btn('list','本章导航','data-view="sections"')+btn('fold','折叠全部','data-fold');
}
function paperLink(b){
  return b.source===undefined?'':btn('external','论文原文','class="source" data-source="'+b.source+'" title="'+esc(sources[b.source].author)+' · PDF 第 '+sources[b.source].page+' 页"');
}
// Keep the original aspect ratios in the layout. A long chapter needs only nearby images.
let picturesPaused=false;
const pictures=new IntersectionObserver(changes=>{
  if(picturesPaused)return;
  for(const {target:img,isIntersecting} of changes){
    if(!img.isConnected)continue;
    if(!isIntersecting){
      img.onerror=null;
      img.generation=(img.generation||0)+1;img.removeAttribute('src');
    }else if(!img.hasAttribute('src')){
      img.onerror=()=>{
        img.onerror=null;
        if(img.isConnected&&img.hasAttribute('src'))Online.figure(img,img.dataset.img);
      };
      Online.figure(img,img.dataset.img);
    }
  }
},{root:reader,rootMargin:'920px 0px'});
function watchPictures(force=false){
  const pause=!!pdf&&isNarrow();
  if(!force&&pause===picturesPaused)return;
  picturesPaused=pause;
  pictures.disconnect();
  for(const img of $$('#paper img[data-img]')){
    if(pause){
      img.onerror=null;
      img.generation=(img.generation||0)+1;img.removeAttribute('src');
    }else pictures.observe(img);
  }
}
function drawText(){
  let out='',section=false,sub=false;
  const closeSub=()=>{if(sub){out+='</div></div>';sub=false}};
  const closeSec=()=>{closeSub();if(section){out+='</div></section>';section=false}};
  blocks.forEach((b,i)=>{
    const id=' id="'+b.id+'" data-block="'+i+'" ';
    const html=b.html;
    switch(b.kind){
      case 'chapter':{
        const match=intro(ch)?null:b.txt.match(/（([A-Za-z][^（）]*)）$/);
        const title=intro(ch)?part.label:match?b.txt.slice(0,match.index):b.txt;
        out+='<div class="chapterHead" '+id+'><div class="eyebrow"><b>'+(intro(ch)?part.no:name(ch))+'</b><i></i>'+(intro(ch)?'导读':esc(part.label))+'</div><h1>'+esc(title).replace('＋','<span>＋</span>')+'</h1>'+(match?'<div class="en">'+esc(match[1]).replaceAll('，',', ')+'</div>':'')+'</div>';
        out+='<div class="toolsRow">'+btn('list','本章导航','data-view="sections"')+(examples.length?btn('quote','原文实例','data-view="examples"'):'')+(figures.length?btn('chart','图表索引','data-view="figures"'):'')+btn('plusBook','加书签','data-add')+'</div>';
        break}
      case 'section':case 'sub':{
        const main=b.kind==='section',h=main?'h2':'h3';
        if(main){closeSec();section=true;out+='<section>'}else{closeSub();sub=true;out+='<div class="subsection">'}
        out+='<div class="heading" '+id+'><'+h+'><button class="toggle" data-toggle="'+b.id+'" aria-controls="body-'+b.id+'" aria-expanded="true"><b>'+(intro(ch)?'':b.no)+'</b>'+esc(b.txt)+icon('down')+'</button></'+h+'><div class="headingActions">'+btn('star','','class="icon" data-fav="section" data-anchor="'+b.id+'" aria-label="收藏本节"')+'</div></div><div id="body-'+b.id+'">';
        break}
      case 'image':
        out+='<div class="illustration" '+id+'><button class="pic" style="width:'+Math.min(100,Math.round((b.box[2]-b.box[0])*111))+'%;aspect-ratio:'+b.w+'/'+b.h+'" data-zoom="'+i+'" aria-label="放大'+esc(b.alt)+'"><img decoding="async" data-img="'+b.src+'" width="'+b.w+'" height="'+b.h+'" alt="'+esc(b.alt)+'">'+icon('zoom')+'</button>'+esc(b.txt)+paperLink(b)+'</div>';break;
      case 'table':
        out+='<div class="table" '+id+' data-cols="'+b.columns+'" tabindex="0"><table aria-label="'+esc(blocks[i-1].txt)+'" style="--cols:'+b.columns+'">'+html+'</table></div>';break;
      case 'caption':out+='<div class="caption" '+id+'>'+html.replace(/^([图表] [0-9-]+)/,'<b>$1</b>')+paperLink(b)+'</div>';break;
      case 'example':out+='<div class="example" '+id+'>'+html.replace(/^(.+?)　/,'<b>$1</b>')+'</div>';break;
      case 'meta':out+='<div class="meta" '+id+'>'+html+(blocks[i-1].kind==='example'?paperLink(blocks[i-1]):'')+'</div>';break;
      case 'ref':out+='<div class="ref" '+id+'>'+html.replace('</span>','</span><div>')+paperLink(b)+'</div></div>';break;
      default:out+='<p class="'+b.kind+'" '+id+'>'+html+'</p>';
    }
  });
  closeSec();
  const cursor=order.indexOf(ch);
  const neighbor=step=>{
    const k=order[cursor+step];
    if(!k)return '';
    return '<button class="jumpNext" data-ch="'+k+'">'+(step<0?icon('prev'):'')+esc(name(k)+'　'+short(k))+(step>0?icon('next'):'')+'</button>';
  };
  $('#paper').innerHTML=out+'<div class="neighbors">'+neighbor(-1)+neighbor(1)+'</div>';
  watchPictures(true);
  items=blocks.map(b=>el(b.id));
  for(const b of blocks){
    if(b.kind==='table')continue;
    // On desktop retain exact PDF lookup on hover with no printed page labels.
    el(b.id).insertAdjacentHTML('beforeend',btn('file','','class="atText" data-page="'+b.id+'" title="在手册 PDF 中定位" aria-label="在手册 PDF 中定位"'));
  }
  heads=blocks.filter(b=>b.kind==='section');
  state.collapsed.forEach(id=>fold(id,true));
  updateFoldButton();
}
function fold(id,closed){
  const box=el('body-'+id);
  if(!box)return;
  box.hidden=closed;
  const toggle=el(id).querySelector('.toggle');
  toggle.classList.toggle('closed',closed);toggle.setAttribute('aria-expanded',String(!closed));
}
function updateFoldButton(){
  measured=null;
  state.collapsed=$$('.toggle.closed').map(t=>t.dataset.toggle);
  const all=heads.every(h=>el('body-'+h.id).hidden);
  const b=$('#foldSections');
  b.innerHTML=icon(all?'expand':'fold');
  b.title=all?'展开全部小节':'折叠全部小节';
  b.setAttribute('aria-label',b.title);
  $('[data-fold]').innerHTML=icon(all?'expand':'fold')+(all?'展开全部':'折叠全部');
}
function foldAll(){
  const close=!heads.every(h=>el('body-'+h.id).hidden);
  const old=position();
  $$('.toggle').forEach(t=>fold(t.dataset.toggle,close));
  updateFoldButton();
  if(!close||!el(old.id)?.offsetHeight)reader.scrollTop=0;
  update();
}
function drawer(on){
  body.classList.toggle('drawer',on);$('.scrim').hidden=!on;
  $('#reader').inert=on;$('#menu').setAttribute('aria-expanded',String(on));
  $('#phoneBar').inert=on;
  if(on){
    $('#foldNav').focus({preventScroll:true});
    const here=$('#catalog .active');
    if(here){
      here.parentNode.open=true;
      here.scrollIntoView({block:'nearest'});
    }
  }
}
// One sorted list per text layout. Scrolling only reads the viewport and looks up two points.
const progress={meters:$$('.meter i'),percent:$('#percent'),place:$('#place'),
                label:$('#phoneLabel'),title:$('#phoneTitle')};
let measured=null,lastPercent=-1;
function textLayout(){
  const height=reader.scrollHeight,width=reader.clientWidth,z=uiScale();
  if(measured&&measured.height===height&&measured.width===width&&measured.zoom===z)return measured;
  const origin=reader.getBoundingClientRect().top,scroll=reader.scrollTop;
  const rows=[];
  let head=heads[0];
  for(let i=0;i<items.length;i++){
    const rect=items[i].getBoundingClientRect();
    if(!rect.height)continue;
    const b=blocks[i];
    if(b.kind==='section'||b.kind==='sub')head=b;
    rows.push({b,head,top:scroll+(rect.top-origin)/z,height:rect.height/z});
  }
  return measured={height,width,zoom:z,rows};
}
function rowAt(rows,y){
  let low=0,high=rows.length-1;
  while(low<high){
    const mid=(low+high+1)>>1;
    if(rows[mid].top<=y)low=mid;else high=mid-1;
  }
  return rows[low];
}
function position(top=reader.scrollTop,layout=textLayout()){
  if(top<2)return {ch,id:'s'+ch,offset:0};
  const row=rowAt(layout.rows,top+40);
  return {ch,id:row.b.id,offset:(top-row.top)/row.height};
}
function restore(pos){
  const e=pos&&el(pos.id);
  if(!e||!e.offsetHeight)return;
  if(pos.id==='s'+ch&&pos.offset===0){reader.scrollTop=0;return}
  reader.scrollTop+=(e.getBoundingClientRect().top-reader.getBoundingClientRect().top)/uiScale()+e.offsetHeight*pos.offset;
}
function reflow(fn){
  const pos=position();fn();measured=null;restore(pos);update();
}
function update(){
  const layout=textLayout(),top=reader.scrollTop,viewport=reader.clientHeight;
  const dist=layout.height-viewport;
  const percent=dist<=0?0:top>=dist-1?100:Math.min(99,Math.round(top/dist*100));
  const {b,head}=rowAt(layout.rows,top+Math.min(135,viewport*.23));
  current=b;
  state.pos=position(top,layout);
  state.byChapter[ch]={pos:state.pos,collapsed:state.collapsed};
  if(percent!==lastPercent){
    lastPercent=percent;
    for(const bar of progress.meters)bar.style.transform='scaleX('+percent/100+')';
    progress.percent.textContent=percent+'%';
    progress.label.textContent=name(ch)+'　·　'+percent+'%';
  }
  if(active!==head.id){
    active=head.id;
    const main=head.no.split('.').slice(0,2).join('.');
    $$('#outline .out').forEach(e=>{
      const b=e.firstElementChild,match=b.dataset.jump===head.id||b.dataset.jump==='s'+main;
      e.classList.toggle('active',match);
      if(match)b.setAttribute('aria-current','location');else b.removeAttribute('aria-current');
    });
  }
  clearTimeout(saveTimer);saveTimer=setTimeout(save,250);
}
function jump(id,remember=false,k=ch,resume=false){
  if(!Object.hasOwn(book.docs,k)||!book.docs[k].some(b=>b.id===id))return;
  if(modal.open)modal.close();
  if(pdf)closePdf();
  drawer(false);
  if(remember){last=position();$('#returnBar').hidden=false}
  else{last=null;$('#returnBar').hidden=true}
  const changed=k!==ch;
  if(changed)mount(k);
  const e=el(id);
  if(changed&&resume&&state.byChapter[k]?.pos){
    restore(state.byChapter[k].pos);
    reader.focus({preventScroll:true});update();return;
  }
  for(let p=e.parentElement;p&&p!==reader;p=p.parentElement)if(p.hidden&&p.id.startsWith('body-'))fold(p.id.slice(5),false);
  if(e.classList.contains('heading'))fold(id,false);
  updateFoldButton();
  if(id==='s'+ch)reader.scrollTop=0;
  else reader.scrollTop+=(e.getBoundingClientRect().top-reader.getBoundingClientRect().top)/uiScale()-30;
  if(!e.classList.contains('heading')&&id!=='s'+ch){
    e.classList.remove('flash');void e.offsetWidth;e.classList.add('flash');
  }
  reader.focus({preventScroll:true});update();
}
function toggleOutline(b){
  const yes=b.classList.toggle('closed');
  b.setAttribute('aria-expanded',String(!yes));
  $$('#outline [data-parent]').filter(x=>x.dataset.parent===b.dataset.branch).forEach(x=>x.hidden=yes);
}

function showPdf(config){
  if(modal.open)modal.close();
  drawer(false);
  pdf={...config,number:config.start||config.page,zoom:100};
  $('#menu').disabled=true;
  reflow(()=>{body.classList.add('comparing');$('#pdf').hidden=false});
  watchPictures();
  $('#pdfTitle').innerHTML=icon('file')+esc(config.title);
  $('#sheetView').setAttribute('aria-label',config.title+'，上下滑动或滚轮连续阅读，方向键左右翻页');
  $('#compare span').textContent='关闭对照';
  $('#compare').setAttribute('aria-pressed','true');
  $('#compare').title='关闭对照';$('#compare').setAttribute('aria-label','关闭对照');
  $('#closePdf').focus({preventScroll:true});
  pdfControls();
  stream.open(pdf);
}
function closePdf(){
  if(!pdf)return;
  stream.close();pdf=null;$('#menu').disabled=false;
  reflow(()=>{body.classList.remove('comparing');$('#pdf').hidden=true});
  watchPictures();
  $('#compare span').textContent='PDF 对照';
  $('#compare').setAttribute('aria-pressed','false');
  $('#compare').title='对照当前位置的手册原页';$('#compare').setAttribute('aria-label','PDF 对照');
  reader.focus({preventScroll:true});
}
function hand(b){
  const index=blocks.indexOf(b);
  const sec=blocks.slice(0,index+1).reverse().find(v=>v.no);
  const title=sec.kind==='chapter'?name(ch)+'　'+short(ch):heading(sec);
  const boxes=b.more?Object.fromEntries(Object.entries(b.more).map(([n,r])=>[n,[r]])):{[b.page]:[b.box]};
  showPdf({key:'book',title:'手册原页',detail:title,anchor:b.id,page:b.page,pages:book.pages,boxes});
}
function original(id,n){
  const s=sources[id];
  showPdf({...s,key:String(id),title:'论文原文 · '+s.author,detail:'《'+s.title+'》',start:Object.hasOwn(s.boxes,n)?Number(n):s.page});
}
function openHeading(c){
  const y=c.y;
  showPdf({key:'book',title:'手册原页',detail:c.no+'　'+c.label,heading:c.no,anchor:current.id,page:c.page,pages:book.pages,
    boxes:{[c.page]:[[.114,y,.886,Math.min(y+.036,1)]]}});
}
function setPage(n){
  if(!Number.isInteger(n)||n<1||n>pdf.pages){$('#pageNo').value=pdf.number;toast('请输入 1 至 '+pdf.pages+' 的 PDF 页序');return}
  pdf.number=n;
  pdfControls();
  stream.go(n);
}
function zoomPdf(level){
  pdf.zoom=limit(level,75,250);
  pdfControls();
  stream.zoom(pdf.zoom);
}
function pdfControls(){
  const {key,page,pages,number,boxes,zoom,detail,section}=pdf;
  const isBook=key==='book';
  if(!$('#pageNo').matches(':focus')||!$('#pageNo').dataset.editing)$('#pageNo').value=number;
  syncFavorites('#pdf [data-fav]');
  if(!pdf.footerReady)$('#total').textContent='/ '+pages;
  if($('#scale').textContent!==zoom+'%')$('#scale').textContent=zoom+'%';
  Online.external($('#external'),key,number);
  $('#next').disabled=number===pages;$('#prev').disabled=number===1;
  $('#minus').disabled=zoom<=75;$('#plus').disabled=zoom>=250;
  const method=pdf.ways?.[number];
  const textLabels={'原文定位行':'手册引文','仪器或记录':'仪器与测定资料','实例或图表':'实例与图表','原页目视核对':'手册引文','原页复核':'手册引文','文中依据':'相关段落'};
  const where=textLabels[method]||method||(section&&/^\d+(\.\d+)+$/.test(section)?'第 '+section+' 节':section);
  const prefix=isBook?'':(where?where+' · ':'')+'原文第 '+(number-pdf.offset)+' 页';
  const nearest=isBook&&number!==page?entries.findLast(c=>c.page<=number):null;
  const context=number===page?detail:(isBook?(nearest?nearest.no+'　'+nearest.label:number===1?book.group:number<6?'目录':book.parts[0].label):detail);
  const meta=$('#pdfMeta'),label=(!prefix||!boxes[number]?'':prefix+'　')+context;
  if(meta.textContent!==label)meta.title=meta.textContent=label;
  const foot=$('#pdfFoot');
  if(!pdf.footerReady){
    const pagesWithBox=Object.keys(boxes);
    const more=pagesWithBox.length>1;
    const sheetButton=n=>{
      const note=pdf.ways?.[n]||'';
      const tag=note.startsWith('实例续页')?' 续页':note.startsWith('相关背景')?' 背景':'';
      const title=(isBook?'PDF 第 '+n:'论文第 '+(n-pdf.offset))+' 页'+(tag?' · '+note:'');
      return '<button data-sheet="'+n+'" title="'+esc(title)+'" class="'+(+n===number?'on':'')+'">'+n+tag+'</button>';
    };
    foot.innerHTML=(more?'<div class="sheetLinks"><span>PDF 页序</span>'+pagesWithBox.map(sheetButton).join('')+'</div>':'<span class="pageStatus"></span>')+
      (isBook?btn('list','目录','data-view="pdfNav"')+btn('target','定位当前段','data-follow'):btn('book','查看手册','data-follow'));
    pdf.footerReady=true;
  }
  const status=foot.querySelector('.pageStatus');
  if(status){
    status.textContent=boxes[number]?'已定位到'+(isBook?'手册原文':'论文原文'):'PDF 第 '+number+' 页';
    return;
  }
  const strip=foot.querySelector('.sheetLinks');
  const chosen=strip.querySelector('[data-sheet="'+number+'"]');
  const old=strip.querySelector('.on');
  if(old!==chosen){
    old?.classList.remove('on');
    chosen?.classList.add('on');
  }
  if(chosen&&strip.scrollWidth>strip.clientWidth){
    strip.scrollLeft=chosen.offsetLeft-(strip.clientWidth-chosen.offsetWidth)/2;
  }
}

function dialog(title,content,cls=''){
  modal.className=cls;
  $('#modalTitle').textContent=title;
  $('#inside').innerHTML=content;
  if(!modal.open)modal.showModal();
  modal.scrollTop=0;
}
function row(a,t,s=''){
  return '<button class="item" '+a+'><span>'+t+'</span>'+(s?'<small>'+esc(s)+'</small>':'')+'</button>';
}
function jumpRow(b,title,sub){
  return row('data-jump="'+b.id+'"',esc(title),sub);
}
function list(view){
  if(view==='examples'){
    dialog('原文实例 · '+examples.length,examples.map(b=>{
      const s=sources[b.source];
      return '<div class="line">'+jumpRow(b,s.topic,s.author)+paperLink(b)+'</div>';
    }).join(''));
  }else if(view==='figures'){
    dialog('图表索引 · '+figures.length,blocks.map((b,i)=>{
      if(b.kind!=='image'&&b.kind!=='table')return '';
      const cap=blocks[i+(b.kind==='image'?1:-1)];
      const prev=blocks.slice(0,i).findLast(x=>x.kind==='example');
      const txt=cap?.kind==='caption'?cap.txt:b.kind==='image'?(b.txt||b.alt):prev?prev.txt.split('　')[0]+' · 参数设定':'学位论文中的使用频次';
      return jumpRow(b,txt);
    }).join(''));
  }else if(view==='sections'){
    dialog('本章导航',chapter.sections.map(s=>jumpRow(elBlock('s'+s.no),intro(ch)?s.label:s.no+'　'+s.label)).join(''));
  }else if(view==='pdfNav'){
    const ch=chapters.findLast(c=>c.page<=pdf.number);
    const currentCh=ch&&pdf.number<=ch.end?ch:null;
    const nav=currentCh?'<h3>第 '+currentCh.no+' 章 · '+esc(currentCh.label.split('＋')[0])+'</h3>'+currentCh.sections.map(s=>row('data-heading="'+s.no+'"',esc(s.no+'　'+s.label),'PDF '+s.page)).join(''):'';
    dialog('手册 PDF 目录',btn('book','封面','data-sheet="1"')+btn('list','总目录','data-sheet="2"')+nav+
      book.parts.map(p=>'<details><summary>'+icon('down')+p.no+'　'+esc(p.label)+'</summary>'+row('data-sheet="'+p.page+'"','导读','PDF '+p.page)+p.chapters.map(s=>row('data-heading="'+s.no+'"',esc(s.no+'　'+s.label),'PDF '+s.page)).join('')+'</details>').join(''));
  }
}
function elBlock(id){return blocks[+el(id).dataset.block]}
function favoriteItem(type,id){
  if(type==='pdf'){
    if(!pdf)return;
    const n=pdf.number,bookPage=pdf.key==='book',s=sources[pdf.key];
    const title=bookPage?(n===1?'手册封面':'手册原文'):s.author+'《'+s.title+'》';
    const page=bookPage?'book':s.author+' '+s.title;
    return {type,ch,id:bookPage?(pdf.anchor||current.id):s.block,key:pdf.key,number:n,heading:pdf.heading,
            token:'pdf:'+page+':'+n,title,note:name(ch)+' · PDF 第 '+n+' 页'};
  }
  const b=type==='chapter'?blocks[0]:blocks.find(v=>v.id===(id||active));
  if(!b)return;
  return {type,ch,id:b.id,token:ch+':'+b.id,title:type==='chapter'?name(ch)+'　'+short(ch):heading(b),
          note:(type==='chapter'?part.label:name(ch)+' · '+short(ch))};
}
function favoriteLabel(type){
  return type==='pdf'?'当前 PDF 页':type==='chapter'?(intro(ch)?'导读':'本章'):'本节';
}
function syncFavorites(selector='[data-fav]'){
  const saved=new Set(state.favorites.map(m=>m.token));
  for(const button of $$(selector)){
    const type=button.dataset.fav,item=favoriteItem(type,button.dataset.anchor);
    if(!item)continue;
    const yes=saved.has(item.token),label=favoriteLabel(type);
    const action=(yes?'取消收藏':'收藏')+label;
    button.title=action;
    button.setAttribute('aria-label',action);
    button.setAttribute('aria-pressed',String(yes));
    if(!button.classList.contains('icon'))button.innerHTML=icon('star')+(yes?'已收藏':'收藏')+label;
  }
}
function toggleFavorite(type,id){
  const item=favoriteItem(type,id);
  if(!item)return;
  const i=state.favorites.findIndex(m=>m.token===item.token);
  if(i>=0)state.favorites.splice(i,1);
  else state.favorites.unshift(item);
  const persisted=saveFavorites();
  if(modal.open&&modal.classList.contains('collection'))favorites();
  else if(persisted)toast(i>=0?'已取消收藏':'已加入收藏夹');
  syncFavorites();
}
function favorites(){
  const kinds=[['chapter','章节与导读'],['section','小节'],['pdf','PDF 原页']];
  const top=['chapter','section',...(pdf?['pdf']:[])].map(type=>btn('star','收藏'+favoriteLabel(type),'data-fav="'+type+'"')).join('');
  let content='<div class="favActions">'+top+'</div>';
  if(!state.favorites.length)content+='<p class="muted emptyFav">还没有收藏。点击星标可保存章节、小节和 PDF 原页。</p>';
  for(const [type,label] of kinds){
    const rows=state.favorites.map((f,i)=>f.type!==type?'':'<div class="line">'+
      row('data-open-fav="'+i+'"',esc(f.key==='book'&&f.number>1?'手册原文':f.title),tidyLabel(f.note))+
      btn('close','','class="icon" data-remove-fav="'+i+'" title="移出收藏夹" aria-label="移出收藏夹"')+'</div>').join('');
    if(rows)content+='<h3>'+label+'</h3>'+rows;
  }
  dialog('收藏夹 · '+state.favorites.length,content,'collection');
  syncFavorites('#inside [data-fav]');
}
function openFavorite(f){
  jump(f.id,true,f.ch);
  if(f.type!=='pdf')return;
  if(f.key==='book'){
    const target=entries.find(e=>e.no===f.heading);
    if(target)openHeading(target);else hand(elBlock(f.id));
  }else original(f.key);
  if(pdf&&pdf.number!==f.number)setPage(f.number);
}
function marks(){
  dialog('我的书签',btn('plusBook','添加当前位置','class="outline" data-add')+(state.marks.length?state.marks.map((m,i)=>
    '<div class="line">'+row('data-mark="'+i+'"',esc(m.title),tidyLabel(m.note))+btn('close','','class="icon" data-delete="'+i+'" aria-label="删除书签"')+'</div>').join(''):'<p class="muted">还没有书签。书签和进度保存在这个浏览器中。</p>'));
}
function addMark(){
  const p=position(),b=elBlock(p.id);
  if(state.marks.some(m=>(m.ch||'1')===ch&&m.id===p.id&&Math.abs(m.offset-p.offset)<.05)){toast('此处已有书签');return}
  const near=blocks.slice(0,blocks.indexOf(b)+1).findLast(v=>v.no);
  const title=intro(ch)?name(ch)+'　'+near.txt:near.no+'　'+near.txt.split('＋')[0];
  state.marks.unshift({...p,title,note:name(ch)+' · '+(b.txt||b.alt).slice(0,26)});
  save();if(modal.open)marks();else toast('已添加书签');
}
function settings(){
  const group=(t,k,opts)=>'<div class="option"><span>'+t+'</span>'+opts.map(([v,n])=>'<button data-set="'+k+'" data-val="'+v+'" aria-pressed="'+(state[k]===v)+'">'+n+'</button>').join('')+'</div>';
  dialog('阅读设置','<div class="option"><span>界面缩放</span>'+btn('minus','','data-scale="-10" aria-label="缩小界面"')+
    '<output id="uiPercent">'+Math.round(uiScale()*100)+'%</output>'+btn('plus','','data-scale="10" aria-label="放大界面"')+
    '<button data-scale="0">重置</button></div>'+
    '<p class="zoomTip">按住 Ctrl 滚动鼠标滚轮或按加减键缩放，Ctrl + 0 还原</p>'+
    group('正文宽度','measure',[['auto','自适应'],['standard','标准']])+
    '<div class="option"><span>基础字号</span>'+btn('minus','','data-size="-1" aria-label="减小字号"')+'<output>'+state.size+' px</output>'+btn('plus','','data-size="1" aria-label="增大字号"')+'</div>'+
    group('字体','font',[['serif','宋体'],['sans','黑体']])+group('行距','height',[[1.65,'紧凑'],[1.94,'适中'],[2.25,'宽松']])+group('背景','theme',[['white','白纸'],['cream','暖纸'],['dark','夜间']])+
    '<button data-reset class="outline">恢复默认设置</button>');
  Online.accessControls($('#inside'),()=>{update();clearTimeout(saveTimer);save()});
}
function search(){
  dialog('搜索全书','<input id="query" placeholder="章节、仪器、作者或正文" autocomplete="off" aria-label="搜索手册"><div id="results"></div>');
  const q=$('#query'),results=$('#results');
  const simplify=s=>s.replace(/\s/g,' ').toLowerCase();
  q.oninput=()=>{
    const word=simplify(q.value.trim());
    if(!word){results.innerHTML='<p class="muted">可搜索 8 个部分、116 章正文、表格和参考资料。</p>';return}
    const found=[];
    for(const k of order){
      for(const b of book.docs[k]){
        const t=(b.no&&!intro(k)?b.no+' ':'')+(b.txt||b.alt||'');
        const i=simplify(t).indexOf(word);
        if(i>=0)found.push({k,b,t,i});
      }
    }
    let cursor=0;
    results.innerHTML='<p class="muted">'+(found.length?found.length+' 处结果':'没有匹配项，请换一个关键词。')+'</p>';
    const batch=()=>{
      results.lastElementChild?.matches('.loadMore')&&results.lastElementChild.remove();
      const rows=found.slice(cursor,cursor+80).map(({k,b,t,i})=>{
        const excerpt=(i>24?'…':'')+esc(t.slice(Math.max(0,i-24),i))+'<mark>'+esc(t.slice(i,i+word.length))+'</mark>'+esc(t.slice(i+word.length,i+word.length+45));
        return row('data-to="'+k+'" data-jump="'+b.id+'"','<span class="excerpt">'+excerpt+'</span>',name(k)+' · '+short(k));
      });
      cursor+=rows.length;
      results.insertAdjacentHTML('beforeend',rows.join(''));
      if(cursor<found.length){
        results.insertAdjacentHTML('beforeend','<button class="outline loadMore">继续显示</button>');
        results.lastElementChild.onclick=batch;
      }
    };
    batch();
  };
  q.oninput();q.focus();
  q.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)$('#results button')?.click()};
}

function bind(){
  $('#menu').onclick=()=>drawer(!body.classList.contains('drawer'));
  $('.scrim').onclick=()=>drawer(false);
  $('#foldNav').onclick=()=>isNarrow()?drawer(false):reflow(()=>body.classList.add('hideNav'));
  $('#showNav').onclick=()=>reflow(()=>body.classList.remove('hideNav'));
  $('#backTop').onclick=()=>jump('s'+ch);
  $('.brand').onclick=e=>{e.preventDefault();jump('s1',true,'1')};
  $('#search').onclick=search;
  $('#phoneSearch').onclick=search;
  $('#phoneInfo').onclick=()=>jump('s'+ch);
  $('#foldSections').onclick=foldAll;
  $('#favorites').onclick=favorites;
  Online.records.subscribe(event=>{
    if(event.key!==favoriteKey&&event.key!==null)return;
    loadFavorites();
    if(modal.open&&modal.classList.contains('collection'))favorites();
    syncFavorites();
  });
  scaleShortcuts();
  $('#bookmarks').onclick=marks;
  $('#mark').onclick=addMark;
  $('#settings').onclick=settings;
  $('#compare').onclick=()=>pdf?closePdf():hand(current);
  $('#goBack').onclick=()=>{
    if(!last)return;
    const pos=last;jump(pos.id,false,pos.ch);restore(pos);update();
  };
  $('#clearBack').onclick=()=>{$('#returnBar').hidden=true;last=null};
  $('#closePdf').onclick=closePdf;
  $('#pageNo').onkeydown=e=>{if(e.key==='Enter')e.target.blur()};
  $('#pageNo').oninput=e=>e.target.dataset.editing='1';
  $('#pageNo').onchange=e=>setPage(Number(e.target.value));
  $('#pageNo').onblur=e=>{delete e.target.dataset.editing;if(pdf)e.target.value=pdf.number};
  $('#prev').onclick=()=>setPage(pdf.number-1);
  $('#next').onclick=()=>setPage(pdf.number+1);
  $('#locate').onclick=()=>setPage(pdf.page);
  $('#minus').onclick=()=>zoomPdf(pdf.zoom-25);
  $('#plus').onclick=()=>zoomPdf(pdf.zoom+25);
  $('#scale').onclick=()=>zoomPdf(100);
  $('#close').onclick=()=>modal.close();
  // Closing a dialog should release magnified images and any retained search result list.
  modal.addEventListener('close',()=>{if(!modal.open)$('#inside').replaceChildren()});
  modal.addEventListener('click',e=>{
    const b=modal.getBoundingClientRect();
    if(e.target===modal&&(e.clientX<b.left||e.clientX>b.right||e.clientY<b.top||e.clientY>b.bottom))modal.close();
  });
  document.addEventListener('click',e=>{
    const b=e.target.closest('button,a.cite,a[data-ch]');
    if(!b)return;
    const d=b.dataset;
    if(d.fav)toggleFavorite(d.fav,d.anchor);
    else if(d.openFav!==undefined)openFavorite(state.favorites[+d.openFav]);
    else if(d.removeFav!==undefined){
      state.favorites.splice(+d.removeFav,1);
      saveFavorites();favorites();syncFavorites();
    }
    else if(d.scale!==undefined)changeScale(+d.scale);
    else if(d.jump)jump(d.jump,true,d.to||ch);
    else if(d.toggle){const box=el('body-'+d.toggle);fold(d.toggle,!box.hidden);updateFoldButton();update()}
    else if('fold' in d){drawer(false);foldAll()}
    else if(d.branch)toggleOutline(b);
    else if(d.view)list(d.view);
    else if(d.page)hand(elBlock(d.page));
    else if(d.ch){e.preventDefault();jump('s'+d.ch,true,d.ch,!!b.closest('#catalog'))}
    else if(d.heading)openHeading(entries.find(s=>s.no===d.heading));
    else if(d.source!==undefined){
      if(modal.open&&$('#modalTitle').textContent.startsWith('原文实例')){
        const quote=blocks.find(v=>v.source===d.source);
        if(quote)jump(quote.id,true);
      }
      original(d.source);
    }
    else if(d.sheet){if(modal.open)modal.close();setPage(+d.sheet)}
    else if('follow' in d)hand(current);
    else if(d.zoom){
      const v=blocks[+d.zoom];
      dialog(v.alt,'<img alt="'+esc(v.alt)+'">','picture');
      Online.figure($('#inside img'),v.src);
      $('#inside img').onclick=e=>e.target.classList.toggle('zoomed');
    }
    else if(b.classList.contains('cite')){
      e.preventDefault();
      const ids=b.textContent.match(/\d+(?:-\d+)?/g).flatMap(n=>{
        const [l,r]=n.split('-').map(Number);
        return Array.from({length:(r||l)-l+1},(_,i)=>l+i);
      });
      dialog('参考资料 '+b.textContent,ids.map(n=>{
        const v=elBlock('ref-'+n);
        const match=v.source;
        return '<div class="ref">'+v.html.replace('</span>','</span><div>')+'</div></div>'+btn('book','定位到文后','data-jump="ref-'+n+'"')+
          (match===undefined?'':btn('external','论文原文','data-source="'+match+'" class="source"'));
      }).join(''));
    }
    else if('add' in d)addMark();
    else if(d.delete!==undefined){state.marks.splice(+d.delete,1);save();marks()}
    else if(d.mark!==undefined){const m=state.marks[+d.mark];jump(m.id,true,m.ch||'1');restore(m);update()}
    else if(d.set||d.size||'reset' in d){
      if(d.set)state[d.set]=d.set==='height'?+d.val:d.val;
      else if(d.size)state.size=limit(state.size+ +d.size,15,24);
      else Object.assign(state,{size:18,height:1.94,font:'serif',theme:'white',measure:'auto',uiZoom:100});
      reflow(apply);
      const idx=$$('#inside button').indexOf(b);settings();$$('#inside button')[idx]?.focus({preventScroll:true});
    }
  });
  document.addEventListener('keydown',e=>{
    if(modal.open||e.isComposing||e.ctrlKey||e.altKey||e.metaKey||e.target.tagName==='INPUT')return;
    if(e.key==='Escape'){
      if(pdf)closePdf();else if(body.classList.contains('drawer'))drawer(false);else $('#clearBack').click();
    }
    if(e.key==='/'){e.preventDefault();search()}
    if(pdf&&['ArrowRight','ArrowLeft'].includes(e.key)){e.preventDefault();setPage(limit(pdf.number+(e.key==='ArrowRight'?1:-1),1,pdf.pages))}
    if(!pdf&&!body.classList.contains('drawer')&&['PageDown','PageUp','Home','End'].includes(e.key)){
      e.preventDefault();
      if(e.key==='Home'||e.key==='End')reader.scrollTop=e.key==='Home'?0:reader.scrollHeight;
      else reader.scrollBy({top:reader.clientHeight*(e.key==='PageDown'?.88:-.88)});
    }
  });
  let pending=false;
  reader.addEventListener('scroll',()=>{
    if(!pending){pending=true;requestAnimationFrame(()=>{pending=false;update()})}
  },{passive:true});
  document.fonts.addEventListener('loadingdone',()=>{measured=null;update()});
  window.addEventListener('resize',()=>{measured=null;applyZoom();watchPictures();if(!isNarrow())drawer(false);restore(state.pos);update()});
  window.addEventListener('pagehide',()=>{update();clearTimeout(saveTimer);save()});
}
async function init(){
  book=Online.book;
  sources=book.links;
  chapters=book.parts.flatMap(p=>p.chapters);
  entries=chapters.flatMap(c=>[c,...c.sections]);
  order=book.parts.flatMap(p=>[p.key,...p.chapters.map(c=>c.no)]);
  byKey=Object.create(null);
  for(const p of book.parts){
    p.end=p.chapters[0].page-1;
    p.sections=book.docs[p.key].filter(b=>b.kind==='section').map(b=>({no:b.no,label:b.txt,page:b.page}));
    byKey[p.key]=p;
    for(const c of p.chapters)byKey[c.no]=c;
  }
  // Preserve the printed DOI while making it usable in both the bibliography and citation popup.
  for(const k of order){
    for(const b of book.docs[k]){
      if(b.kind==='ref'&&!b.html.includes('href=')){
        b.html=b.html.replace(/DOI: (10\.[^\s<>"]+)\.$/, 'DOI: <a target="_blank" rel="noopener noreferrer" href="https://doi.org/$1">$1</a>.');
      }
    }
  }
  sources.forEach((s,i)=>{book.docs[s.ch].find(b=>b.id===s.block).source=String(i)});
  const params=new URLSearchParams(location.search);
  const src=params.get('source'),handId=params.get('hand');
  const dest=src!==null&&/^\d+$/.test(src)?sources[src]:null;
  const hash=location.hash.slice(1);
  const explicit=dest?.ch||params.get('ch')||/^(?:s)(p?\d+)/.exec(handId||hash)?.[1];
  if(!state.byChapter[state.chapter])state.byChapter[state.chapter]={pos:state.pos,collapsed:state.collapsed};
  mount(Object.hasOwn(byKey,explicit)?explicit:Object.hasOwn(byKey,state.chapter)?state.chapter:'1');
  await document.fonts.ready;
  measured=null;
  if(!explicit)restore(state.byChapter[ch]?.pos);
  update();bind();
  if(dest){
    jump(dest.block);original(src,params.get('page'));
  }else if(handId&&el(handId)?.hasAttribute('data-block')){
    jump(handId,true);hand(elBlock(handId));
  }else if(hash&&el(hash)?.hasAttribute('data-block'))jump(hash);
  if(location.search||hash)history.replaceState(null,'',location.pathname);
  body.dataset.ready='true';
}
init().catch(error=>{console.error(error);$('#paper').innerHTML='<div class="loader">未能打开手册，请刷新后重试。</div>'});
