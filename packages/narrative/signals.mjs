import { sampleFilm } from "../craft/visual.mjs";
// Local measurements only. Keep RGB pixels, clothes samples, audio and
// transcripts out of the Pi board, reports and preference database.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { requireThat } from '../agent/guard.mjs';

const run=promisify(execFile);
const W=128,H=112,bytes=W*H*3;
const median=vs=>vs.toSorted((a,b)=>a-b)[Math.floor(vs.length/2)];
const decode=async(args,signal)=>(await run(process.env.FFMPEG??'ffmpeg',
  ['-nostdin','-v','error',...args,'pipe:1'],{encoding:'buffer',maxBuffer:4*1024*1024,timeout:90000,signal})).stdout;

// Two bands below the head. Reject very small or overlapping boxes.
// This is a weak continuity cue, never a persistent person identifier.
export function clothing(frame,p,people) {
  const {head,body:b}=p;
  const w=b.right-b.left,h=b.bottom-head.bottom;
  if(w*W<9 || h*H<13 || head.bottom<=b.top) return null;
  const values=[];
  for(const y of [.18,.4]) {
    const colors=[[],[],[]];
    for(let i=0;i<7;i++) for(let j=0;j<5;j++) {
      const x=b.left+w*(.29+i*.07),v=head.bottom+h*(y+(j-2)*.038);
      if(x<0 || x>=1 || v<0 || v>=1 || people.some(q=>q!==p && q.sure>=.6 &&
        q.body.left<x && q.body.right>x && q.body.top<v && q.body.bottom>v)) continue;
      const offset=(Math.floor(v*H)*W+Math.floor(x*W))*3;
      for(let k=0;k<3;k++) colors[k].push(frame[offset+k]);
    }
    if(colors[0].length<22) return null;
    values.push(...colors.map(median));
  }
  return values;
}

export function energy(samples,rate=8000) {
  const bins=[];
  const n=rate/2;
  for(let i=0;i+n<=samples.length;i+=n) {
    let sum=0;
    for(let j=i;j<i+n;j++) sum+=samples[j]**2;
    bins.push(Math.max(-90,10*Math.log10(Math.max(1e-9,sum/n))));
  }
  return bins;
}

export async function measureSignals({cards,index,sources,run,signal,craft=false}) {
  for(const c of cards) {
    const asset=index.assets.find(a=>a.id===c.assetId);
    c.lines=asset.events.filter(e=>e.type==='dialogue');
    if(!craft && !c.photo && !c.poses.some(s=>s.poses.length)) continue;
    const start=c.photo?0:Math.max(0,c.anchor-6000000);
    const raw=await decode(['-ss',String(start/1e6),'-i',sources.get(c.assetId).file,
      ...(c.photo?['-frames:v','1']:['-t','12']),'-an','-vf',(c.photo?'':'fps=4,')+'scale='+W+':'+H,
      '-pix_fmt','rgb24','-f','rawvideo'],signal);
    requireThat(raw.length>=bytes && raw.length%bytes===0,'missing_appearance_samples');
    if(craft) c.film=sampleFilm(c,run,raw,W,H,start);
    for(const s of c.tracks) {
      const offset=(c.photo?0:Math.floor((s.atUs-start)/250000))*bytes;
      if(offset<0 || offset+bytes>raw.length) continue;
      const frame=raw.subarray(offset,offset+bytes);
      for(const p of s.personCandidates) if(p.sure>=.6) p.clothes=clothing(frame,p,s.personCandidates);
    }
  }
  const bed=run.plan.bgm;
  const raw=await decode(['-ss',String(bed.sourceUs[0]/1e6),'-i',sources.get(bed.assetId).file,
    '-t','30','-vn','-ac','1','-ar','8000','-f','f32le'],signal);
  const bedDb=energy(new Float32Array(raw.buffer.slice(raw.byteOffset,raw.byteOffset+raw.length)));
  requireThat(bedDb.length===60 && bedDb.every(Number.isFinite),'missing_energy_samples');
  return {bedDb,gains:bed.bgmGainDb};
}
