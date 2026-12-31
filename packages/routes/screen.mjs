import { masterStats } from '../craft/visual.mjs';
import { assemble,connections } from '../craft/language.mjs';
import { execFileSync } from 'node:child_process';
import { requireThat } from '../agent/guard.mjs';

function decode(file,args) {
  return execFileSync(process.env.FFMPEG??'ffmpeg',['-nostdin','-v','error','-i',file,...args,'pipe:1'],
    {stdio:['ignore','pipe','pipe'],maxBuffer:9*1024*1024,timeout:120000});
}
export function fullAudio(file) {
  const raw=decode(file,['-vn','-ac','1','-ar','48000','-f','f32le']);
  return new Float32Array(raw.buffer.slice(raw.byteOffset,raw.byteOffset+raw.byteLength));
}
const mean=xs=>xs.reduce((s,x)=>s+x,0)/Math.max(1,xs.length);
const round=v=>Math.round(v*100)/100;
const db=(a,b,s)=>10*Math.log10(Math.max(1e-10,s.subarray(a*1600,b*1600).reduce((v,x)=>v+x*x,0)/((b-a)*1600)));

export function inspectMaster(file,review) {
  const {shots}=review,frames=review.timeline.durationFrames;
  const w=36,n=w*64;
  const raw=decode(file,['-an','-vsync','0','-vf','scale=36:64,format=gray','-f','rawvideo']);
  const pcm=fullAudio(file);
  requireThat(raw.length===n*frames && pcm.length>=frames*1600-1 && pcm.length<=(frames+1)*1600,'incomplete_master');
  let black=0,clipped=0;
  const delta=[];
  for(let i=0;i<frames;i++) {
    let total=0;
    const frame=raw.subarray(i*n,(i+1)*n);
    if(frame.subarray(0,w*2).every(x=>x<11) && frame.subarray(-2*w).every(x=>x<11) ||
       frame.every((x,j)=>j%w>=2 && j%w<w-2 || x<11)) black++;
    if(i) for(let j=i*n;j<(i+1)*n;j++) total+=Math.abs(raw[j]-raw[j-n]);
    delta.push(total/n);
  }
  for(const x of pcm) if(Math.abs(x)>=1) clipped++;
  const cuts=shots.slice(1).map(c=>c.timelineFrames[0]);
  const cutMisses=cuts.filter(f=>delta[f]<8 || [-2,-1,1,2].some(k=>delta[f+k]>=delta[f])).length;
  const motion=shots.map(({timelineFrames:[a,b]})=>round(mean(delta.slice(a+1,b))));
  const levels=shots.map(({timelineFrames:[a,b]})=>round(db(a,b,pcm)));
  const chapters=[];
  let pos=0;
  for(const len of review.narrative.chapterFrames) {
    chapters.push(round(db(pos,pos+len,pcm)));
    pos+=len;
  }
  const peakChapter=chapters.indexOf(Math.max(...chapters));
  const audioLift=round(chapters[2]-mean(chapters.slice(0,2)));
  const tailDrop=round(db(frames-30,frames-15,pcm)-db(frames-4,frames,pcm));
  const out={frames,black,cutMisses,clipped,motion,levels,chapters,peakChapter,audioLift,tailDrop};
  const {craft}=review.narrative;
  if(craft) {
    const rgb=decode(file,['-an','-vsync','0','-vf','scale=36:64,format=rgb24','-f','rawvideo']);
    requireThat(rgb.length===frames*n*3,'incomplete_color_master');
    out.visual=assemble(masterStats(rgb,shots,craft.shots),connections(review.narrative),craft.edges);
  }
  return out;
}
