import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { checkExport } from './media.mjs';
import { levelDbFS } from './check-audio.mjs';

function decode(input,args) {
  return execFileSync(process.env.FFMPEG || 'ffmpeg',[
    '-nostdin','-v','error','-i',input,...args,'pipe:1',
  ],{timeout:120000,maxBuffer:4000000});
}
const audio=file=>decode(file,['-map','0:a:0','-ac','1','-ar','8000','-f','f32le']);

// The source voice and the encoded mix may differ by AAC padding. Measure
// similarity after rejecting the bed tone and allow a small time shift.
function voiceMatch(original,mix) {
  const signal=pcm=>{
    const x=new Float64Array(48000);
    const c=2*Math.cos(2*Math.PI*220/8000);
    for (let i=2;i<x.length;i++) x[i]=pcm.readFloatLE(4*i)-c*pcm.readFloatLE(4*i-4)+pcm.readFloatLE(4*i-8);
    return x;
  };
  const a=signal(original),b=signal(mix);
  let best=0;
  for(let d=-240;d<=240;d++) {
    let xy=0,x=0,y=0;
    for(let i=8000;i<41000;i++) {
      xy+=a[i]*b[i+d];
      x+=a[i]**2;
      y+=b[i+d]**2;
    }
    best=Math.max(best,xy/Math.sqrt(x*y));
  }
  assert.ok(best>0.8,'对白波形与原声不符 '+best);
  return best;
}

export function checkMovie(file,source,plan) {
  const {video,audio:track,sha256}=checkExport(file,plan.timeline);
  const colors=decode(file,['-map','0:v:0','-vsync','0','-vf','crop=2:2:16:16,format=rgb24','-f','rawvideo']);
  assert.equal(colors.length,900*12);
  for (const clip of plan.decisions.slice(1,3)) {
    const [a,b]=clip.timelineFrames;
    for (let frame=a;frame<b;frame++) {
      const [r,g,b]=colors.subarray(frame*12,frame*12+3);
      assert.ok(({A:b>r+60 && b>g+30,B:r>b+60 && r>g+50,C:g>r+50 && g>b+50})[clip.assetId],
        '换镜位置不符 '+frame+' '+[r,g,b]);
    }
  }
  const pcm=audio(file);
  const [before,during,after]=[0.1,2.5,6.5].map(s=>levelDbFS(pcm,s,220));
  const duckDb=before-during;
  assert.ok(before>-50 && Math.abs(duckDb-12)<=2 && Math.abs(before-after)<=2,
    '压低和恢复不符 '+JSON.stringify({before,during,after}));
  for (const [sec,hz] of [[9.5,880],[12.25,660]]) assert.ok(levelDbFS(pcm,sec,hz)<-55,'未静音');
  const match=voiceMatch(audio(source),pcm);
  return {video,audioSeconds:Number(track.duration),sha256,duckDb,recoveryDb:after-before,voiceCorrelation:match};
}

// The two H.264 encodes can make slightly different decisions near a cut.
// Compare a small RGB grid over the full canvas for every decoded frame.
export function compareMovies(first,second,photo) {
  const grid=file=>decode(file,['-an','-vsync','0','-vf','scale=18:32,format=rgb24','-f','rawvideo']);
  const a=grid(first),b=grid(second),still=grid(photo);
  const n=18*32*3;
  assert.equal(a.length,900*n);
  assert.equal(a.length,b.length);
  assert.equal(still.length,n);
  let maxOutside=0,minInside=255,maxStill=0;
  for(let frame=0;frame<900;frame++) {
    let diff=0,orientation=0;
    for(let i=0;i<n;i++) {
      const offset=frame*n+i;
      diff+=Math.abs(a[offset]-b[offset]);
      if(frame>=780) orientation+=Math.abs(b[offset]-still[i]);
    }
    if(frame>=180 && frame<360) minInside=Math.min(minInside,diff/n);
    else maxOutside=Math.max(maxOutside,diff/n);
    maxStill=Math.max(maxStill,orientation/n);
  }
  assert.ok(maxOutside<4 && minInside>35 && maxStill<10,JSON.stringify({maxOutside,minInside,maxStill}));
  const x=audio(first),y=audio(second);
  assert.ok(x.equals(y),'换镜前后解码音轨不一致');
  return {unchangedFrames:720,changedFrames:180,maxOutside,minInside,maxStill,identicalPcm:true};
}
