import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join,resolve } from 'node:path';
import { existsSync,readFileSync } from 'node:fs';
import { verifyNative } from '../concat-adapter/native.mjs';
import { writeJournal } from '../concat-adapter/recovery.mjs';
import { hash } from '../media-index/contract.mjs';
import { requireThat } from '../agent/guard.mjs';

const run=promisify(execFile);
const width=160,height=96,area=width*height;
const median=values=>values.toSorted((a,b)=>a-b)[Math.floor(values.length/2)];

// Align adjacent samples by a robust global translation. Use the residual
// only as a motion cue. Fast pans and uniform texture can be ambiguous.
export function measure(a,b) {
  requireThat(a.length===area && b.length===area,'sample_size');
  let shift=0,best=Infinity,raw=Infinity;
  for(let y=-6;y<=6;y++) for(let x=-10;x<=10;x++) {
    const off=y*width+x;
    let error=0;
    for(let i=8;i<height-8;i+=4) for(let j=12;j<width-12;j+=4) {
      const k=i*width+j;
      error+=Math.min(36,Math.abs(a[k+off]-b[k]));
    }
    if(!off) raw=error;
    error+=3*(Math.abs(y)+Math.abs(x));
    if(error<best){best=error;shift=off;}
  }
  const bins=Array(16).fill(0),edges=Array(16).fill(0);
  for(let y=6;y<height-6;y++) for(let x=10;x<width-10;x++) {
    const k=y*width+x,col=Math.floor(x/10);
    bins[col]+=Math.min(80,Math.abs(a[k+shift]-b[k]))/840;
    edges[col]+=Math.abs(4*b[k]-b[k-1]-b[k+1]-b[k-width]-b[k+width])/840;
  }
  const floor=median(bins.slice(1,-1));
  const residual=bins.map(x=>Math.max(0,x-floor-3));
  const peak=Math.max(...residual);
  // Only localised residuals from a usable registration are actionable.
  const motion=peak>=4 && floor<19 && best/680<16 ? residual : null;
  return {motion,edges,unsteadiness:Math.min(1,raw/680/25)};
}

async function motionSamples(file,atUs,signal) {
  const start=Math.max(0,atUs-6000000);
  const {stdout}=await run(process.env.FFMPEG??'ffmpeg',['-nostdin','-v','error','-ss',String(start/1e6),
    '-i',file,'-t','12','-an','-vf','fps=12,scale=160:96,format=gray','-f','rawvideo','pipe:1'],
  {signal,encoding:'buffer',maxBuffer:4*1024*1024,timeout:90000});
  requireThat(stdout.length>=area*2 && stdout.length%area===0,'missing_motion_samples');
  const samples=[];
  for(let p=area;p<stdout.length;p+=area) {
    samples.push({atUs:start+Math.round(p/area*1e6/12),...measure(stdout.subarray(p-area,p),stdout.subarray(p,p+area))});
  }
  return samples;
}

// Consume the exact cached Concat analysis behind the approved storyboard.
// Neither the media paths nor the local tracking IDs leave the host.
export async function inspectSources({project,index,sources,story,signal,framing}) {
  const binary=verifyNative(resolve(import.meta.dirname,'../../.local/analysis'),'analysis').binarySha256;
  const cards=[];
  for(const card of story.cards) {
    signal?.throwIfAborted();
    const {assetId:id,evidenceId}=card;
    const asset=index.assets.find(a=>a.id===id);
    const event=asset?.events.find(e=>e.id===evidenceId);
    requireThat(event && /^[vp]\d{3}$/.test(id),'invalid_review_source');
    const {file,fingerprint}=sources.get(id);
    const analysis=framing?framing[id]:JSON.parse(readFileSync(join(project,'framing-'+id+'.json')));
    const frame=analysis.results.framing;
    requireThat(analysis.fingerprint===fingerprint && analysis.assetId===id && analysis.binarySha256===binary &&
      frame.status==='completed' && frame.shotCount===1 && hash(frame.size)===hash(card.framing.size) &&
      frame.samples.length===card.framing.samples.length && frame.samples.every((s,i)=>s.atUs===card.framing.samples[i].atUs),
    'framing_cache_changed_or_multishot');
    const anchor=event.frameUs[0]??null;
    const description=event.inferences.find(n=>n.origin==='model' &&
      n.source.startsWith('openai/'+story.model+'/visual-v1/'+(anchor??'photo')+'/'))?.text;
    requireThat(description,'missing_visual_anchor');
    let samples=[];
    if(!card.photo) {
      const cache=join(project,'review-motion-'+id+'.json');
      const key=hash(['motion-2',fingerprint,evidenceId]);
      const saved=existsSync(cache)?JSON.parse(readFileSync(cache)):null;
      if(saved?.key===key && hash(saved.samples)===saved.digest) samples=saved.samples;
      else {
        samples=await motionSamples(file,anchor,signal);
        writeJournal(cache,{key,samples,digest:hash(samples)});
      }
    }
    cards.push({...card,description,tracks:frame.samples,samples,anchor,bounds:event.sourceUs});
  }
  return cards;
}
