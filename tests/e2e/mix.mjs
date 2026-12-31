import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { openMediaIndex } from '../../packages/media-index/index.mjs';

export const decode=(file,args)=>execFileSync(process.env.FFMPEG || 'ffmpeg',['-v','error','-nostdin','-i',file,...args,'pipe:1'],
  {timeout:120000,maxBuffer:8*1024*1024,stdio:['ignore','pipe','pipe']});
export const pcm=(file,start=0,len=30)=>decode(file,['-ss',String(start),'-t',String(len),'-vn','-ac','1','-ar','8000','-f','f32le']);

export async function measureVoice(project,ids,a,mixed) {
  const clip=a.shots.find(s=>s.dialogue.some(d=>d.required));
  let voice;
  if(clip) {
    const db=openMediaIndex(project);
    try {
      const sources=await db.select(ids).draftSources();
      const [from,to]=clip.sourceUs;
      const original=pcm(sources.get(clip.assetId).file,from/1e6,(to-from)/1e6);
      const offset=Math.round(clip.timelineFrames[0]*8000/30);
      let best=0,lag=0;
      for(let delta=-320;delta<=320;delta++) {
        let xx=0,yy=0,xy=0;
        for(let i=400;i<original.length/4-400;i++) {
          const x=original.readFloatLE(4*i),y=mixed.readFloatLE(4*(offset+delta+i));
          xx+=x*x; yy+=y*y; xy+=x*y;
        }
        const r=xy/Math.sqrt(xx*yy);
        if(r>best) {best=r; lag=delta;}
      }
      voice={timelineFrames:clip.timelineFrames,sourceUs:clip.sourceUs,correlation:best,lagMs:lag/8};
      assert.ok(best>0.8 && Math.abs(voice.lagMs)<34,JSON.stringify(voice));
      // Estimate the bed coefficient in the decoded mix. Subtract the part
      // explained by the aligned voice (two-variable least squares).
      const bed=pcm(sources.get(a.bgm.assetId).file,a.bgm.sourceUs[0]/1e6);
      function level(start,end) {
        let bb=0,xx=0,bx=0,by=0,xy=0;
        for(let i=start;i<end;i++) {
          const j=i-offset-lag;
          const x=j>=0 && j<original.length/4?original.readFloatLE(4*j):0;
          const y=mixed.readFloatLE(4*i),b=bed.readFloatLE(4*i);
          bb+=b*b; xx+=x*x; bx+=b*x; by+=b*y; xy+=x*y;
        }
        const coefficient=xx?(by*xx-xy*bx)/(bb*xx-bx*bx):by/bb;
        return 20*Math.log10(Math.abs(coefficient));
      }
      const end=offset+original.length/4;
      if(offset>=12000 && end+12000<=Math.min(bed.length,mixed.length)/4) {
        const before=level(offset-12000,offset-4800);
        const during=level(offset+800,end-800);
        const after=level(end+4800,end+12000);
        if([before,during,after].every(Number.isFinite)) voice.estimatedBedDb={before,during,after};
      }
      voice.adjacentPartial=clip.dialogue.filter(d=>!d.required && d.clipped).map(d=>d.timelineFrames);
    } finally {db.close();}
  }
  return voice;
}
