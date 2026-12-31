import { position } from '../review/composition.mjs';
import { requireThat } from '../agent/guard.mjs';
import { cropTrack } from '../agent/continuity.mjs';
import { cues } from '../narrative/meaning.mjs';

const W=36,H=64,N=W*H;
const unit=x=>Math.min(1,Math.max(0,x));
const round=x=>Math.round(x*1000)/1000;
export const mean=xs=>xs.reduce((s,x)=>s+x,0)/Math.max(xs.length,1);
const median=xs=>xs.toSorted((a,b)=>a-b)[Math.floor(xs.length/2)];

// Pixel measurements on the displayed 9:16 rectangle. Salience is a
// heuristic (local luminance gradients + chroma), not an eye tracker.
export function frameStats(rgb) {
  requireThat(rgb.length===N*3,'invalid_rgb_frame');
  const y=new Uint8Array(N);
  let sum=0,squares=0,clip=0,u=0,v=0,sat=0,weight=0,xw=0,yw=0,rim=0;
  for(let i=0;i<N;i++) {
    const x=i%W,row=Math.floor(i/W);
    const r=rgb[i*3],g=rgb[i*3+1],b=rgb[i*3+2];
    const l=y[i]=Math.round(.2126*r+.7152*g+.0722*b);
    const c=Math.max(r,g,b)-Math.min(r,g,b);
    sum+=l; squares+=l*l; clip+=Number(l<=6 || l>=249);
    u+=b-l; v+=r-l; sat+=c;
    const w=(x?Math.abs(l-y[i-1]):0)+(row?Math.abs(l-y[i-W]):0)+.12*c;
    xw+=w*(x+.5)/W; yw+=w*(row+.5)/H; weight+=w;
    if(x<3 || x>=W-3 || row<4 || row>=H-4) rim+=w;
  }
  const luma=sum/N,contrast=Math.sqrt(Math.max(0,squares/N-luma*luma));
  const mass=weight>2*N;
  const centre=mass?[xw/weight,yw/weight]:null;
  const balance=mass?unit(1-1.5*Math.max(0,rim/weight-.35)-1.4*Math.max(0,Math.hypot(centre[0]-.5,centre[1]-.5)-.18)):.5;
  // Do not require a neutral palette, mid-grey exposure, or maximum saturation.
  const light=unit(1-1.6*Math.max(0,clip/N-.035)-Math.max(0,Math.abs(luma-128)-72)/80-Math.max(0,20-contrast)/40);
  return {luma,contrast,clip:clip/N,u:u/N,v:v/N,saturation:sat/N,centre,balance,light};
}

function crop(src,w,h,x,width) {
  const out=Buffer.alloc(N*3);
  for(let j=0;j<H;j++) for(let i=0;i<W;i++) {
    const col=Math.max(0,Math.min(w-1,Math.floor(w*(x+width*((i+.5)/W-.5)))));
    const offset=(Math.floor((j+.5)*h/H)*w+col)*3;
    out.set(src.subarray(offset,offset+3),3*(j*W+i));
  }
  return out;
}

// Measure the main *visible* head only. For a crowd with no dominant head
// there is no basis for a look direction. Concat fallback has no heading.
function subject(c,t,x,width,human) {
  const nearest=rows=>rows.reduce((a,b)=>Math.abs(b.atUs-t)<Math.abs(a.atUs-t)?b:a);
  const row=nearest(c.subjects);
  let faces=Math.abs(row.atUs-t)<=180000?row.subjects:[];
  let support='vision';
  if(!faces.length && human && c.tracks.length) {
    const track=nearest(c.tracks);
    if(Math.abs(track.atUs-t)<=225000) {
      support='concat';
      faces=track.personCandidates.filter(p=>p.sure>=.75 && p.head.bottom-p.head.top>=.06)
        .map(({head:h})=>({x:(h.left+h.right)/2,y:(h.top+h.bottom)/2,width:h.right-h.left,height:h.bottom-h.top,heading:0}));
    }
  }
  const shown=faces.map(p=>({...p,x:(p.x-x)/width+.5,width:p.width/width}))
    .filter(p=>p.x>=0 && p.x<=1).sort((a,b)=>b.height-a.height);
  if(!shown.length) return null;
  const p=shown[0],single=shown.length===1;
  const margin=Math.min(p.x,1-p.x)-p.width/2;
  const heading=single && margin>=0?p.heading:0;
  const room=heading===1?1-p.x:heading===-1?p.x:.5;
  const placement=unit(1-3*Math.max(0,.045-margin)-2*Math.max(0,.34-room)
    -1.4*Math.max(0,Math.abs(.36-p.y)-.22));
  return {height:p.height,heading,placement,support,single,x:p.x};
}

export function sampleFilm(c,run,raw,w,h,start) {
  const layout=run.presentation.find(p=>p.assetId===c.assetId)??{retainedWidth:c.framing.size[0],keys:cropTrack(c)};
  const size=w*h*3,human=cues(c,{keepSourceAudio:false}).human && (c.photo || c.poses.some(s=>s.poses.length));
  return Array.from({length:raw.length/size},(_,i)=>{
    const t=c.photo?0:start+i*250000+125000,x=position(layout.keys,t),width=layout.retainedWidth;
    const stats=frameStats(crop(raw.subarray(i*size,(i+1)*size),w,h,x,width));
    return {t,...stats,head:subject(c,t,x,width,human)};
  });
}

function headCue(rows,photo) {
  const seen=rows.map(s=>s.head).filter(p=>p?.single);
  const count=photo?1:2;
  if(seen.length<count || seen.length<rows.length*.6) return {heading:0,travel:0};
  const direction=Math.sign(mean(seen.map(p=>p.heading)));
  const stable=seen.filter(p=>p.heading===direction).length>=Math.max(count,rows.length*.65);
  const dx=seen.slice(1).map((p,i)=>p.x-seen[i].x);
  const travel=seen.at(-1).x-seen[0].x;
  return {heading:stable?direction:0,travel:dx.length>=2 && Math.abs(travel)>.07 &&
    dx.every(x=>Math.abs(x)<.2 && x*Math.sign(travel)>-.015)?Math.sign(travel):0};
}

function optics(rows) {
  requireThat(rows.length,'missing_film_window');
  const avg=k=>round(mean(rows.map(s=>s[k])));
  const centres=rows.map(s=>s.centre).filter(Boolean);
  const centre=centres.length?[0,1].map(k=>round(mean(centres.map(p=>p[k])))):null;
  return {light:avg('light'),balance:avg('balance'),luma:avg('luma'),contrast:avg('contrast'),
    clip:avg('clip'),saturation:avg('saturation'),u:avg('u'),v:avg('v'),centre};
}

export function shotStats(c,range) {
  const rows=c.film.filter(s=>!range || (s.t>=range[0] && s.t<range[1]));
  const seen=rows.map(s=>s.head).filter(Boolean);
  const supported=seen.length>=Math.max(c.photo?1:3,rows.length*.28);
  const size=supported?median(seen.map(p=>p.height)):null;
  const scale=size!==null?(size>=.24?'close':size>=.115?'medium':'wide'):
    c.stage==='outside' && !seen.length?'establishing':'unknown';
  const edge=r=>({...optics(r),...headCue(r,c.photo)});
  return {...optics(rows),samples:rows.length,scale,size:round(size??0),heads:seen.length,
    placement:supported?round(mean(seen.map(p=>p.placement))):null,
    incoming:edge(rows.slice(0,4)),outgoing:edge(rows.slice(-4))};
}

export function masterStats(raw,shots,source) {
  const bytes=N*3;
  return shots.map(({timelineFrames:[a,b]},i)=>{
    const rows=[];
    for(let j=a;j<b;j++) rows.push(frameStats(raw.subarray(j*bytes,(j+1)*bytes)));
    const s=source[i];
    return {...s,...optics(rows),frames:b-a,
      incoming:{...s.incoming,...optics(rows.slice(0,8))},outgoing:{...s.outgoing,...optics(rows.slice(-8))}};
  });
}

export function quality(s) {
  const composition=s.placement===null?s.balance:.45*s.balance+.55*s.placement;
  return .54*s.light+.46*composition;
}
