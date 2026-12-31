import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { requireThat } from '../agent/guard.mjs';

const overlap=([a,b],[x,y])=>a<y && x<b;
const perFrame=1600; // 48 kHz / 30 fps
const us=n=>Math.round(n*1e6/30);

// Use only ambience tied to a selected establishing shot. Preserve its
// original sample-to-picture offset on both sides of the visual cuts.
export function designSound(plan,index,stages,style) {
  const noMix={bridges:[]};
  if(style==='portrait') return noMix;
  const {bgm,decisions,lockedRanges}=plan;
  if(bgm.sourceUs[0]!==0 || bgm.timelineFrames[0]!==0 || bgm.timelineFrames[1]!==900) return noMix;
  const forbidden=[...lockedRanges,...decisions.filter(d=>d.keepSourceAudio).map(d=>d.timelineFrames)];
  const options=[];
  for(const [i,d] of decisions.entries()) {
    if(stages[i]!=='outside' || !d.sourceUs || d.keepSourceAudio) continue;
    const asset=index.assets.find(x=>x.id===d.assetId);
    if(!asset?.media.audio || asset.analyses.vad?.status!=='completed' ||
      asset.events.some(e=>e.type==='beat')) continue;
    const [a,b]=d.timelineFrames;
    const safe=(start,end)=>{
      const sourceUs=[d.sourceUs[0]+us(start-a),d.sourceUs[0]+us(end-a)];
      if(sourceUs[0]<0 || sourceUs[1]>asset.durationUs || !asset.events.some(e=>e.id===d.evidenceId &&
         e.type==='shot' && e.sourceUs[0]<=sourceUs[0] && e.sourceUs[1]>=sourceUs[1])) return;
      if(forbidden.some(r=>overlap([start-9,end+9],r)) ||
        asset.events.some(e=>['dialogue','speech'].includes(e.type) &&
          overlap([sourceUs[0]-300000,sourceUs[1]+300000],e.sourceUs))) return;
      return {assetId:d.assetId,sourceUs,timelineFrames:[start,end],picture:[a,b],
        lead:Math.max(0,a-start),tail:Math.max(0,end-b),fade:9,
        duckDb:style==='atmosphere'?-4.5:-3,targetDb:style==='atmosphere'?-29:-32};
    };
    const tail=Math.min(style==='atmosphere'?18:12,900-b);
    for(const pair of [[Math.max(0,a-15),b+tail],[Math.max(a,b-48),b+tail],[Math.max(0,a-15),a+42]]) {
      const option=safe(...pair);
      if(option && (option.lead || option.tail)) options.push(option);
    }
  }
  // A single continuous bridge is preferable to layering unrelated spaces.
  const best=options.sort((a,b)=>b.lead+b.tail-a.lead-a.tail || b.tail-a.tail)[0];
  return best?{bridges:[best]}:noMix;
}

function samples(file,t,length) {
  const raw=execFileSync(process.env.FFMPEG??'ffmpeg',['-nostdin','-v','error','-i',file,
    '-ss',String(t/1e6),'-vn','-map','0:a:0','-t',String(length/48000),'-ac','2','-ar','48000',
    '-f','f32le','pipe:1'],{maxBuffer:16*1024*1024,timeout:90000,stdio:['ignore','pipe','pipe']});
  requireThat(raw.length===length*8,'short_audio_decode');
  return new Float32Array(raw.buffer.slice(raw.byteOffset,raw.byteOffset+raw.length));
}

export function bridgeMix(music,ambience,bridge) {
  const [a,b]=bridge.timelineFrames;
  const length=(b-a)*perFrame;
  requireThat(ambience.length===length*2 && a>=0 && music.length>=b*perFrame*2,'invalid_bridge');
  let sum=0,peak=0;
  for(const sample of ambience){sum+=sample*sample;peak=Math.max(peak,Math.abs(sample));}
  const rms=Math.sqrt(sum/ambience.length);
  requireThat(rms>.0001 && Number.isFinite(rms),'empty_ambience');
  const gain=Math.min(4,10**(bridge.targetDb/20)/rms,.32/peak);
  const duck=10**(bridge.duckDb/20);
  for(let j=0;j<length;j++) {
    const x=Math.min(1,Math.min(j,length-j-1)/(bridge.fade*perFrame));
    const envelope=.5-.5*Math.cos(Math.PI*x);
    for(let ch=0;ch<2;ch++) {
      const i=2*(a*perFrame+j)+ch;
      const mix=music[i]*(1+(duck-1)*envelope)+ambience[2*j+ch]*gain*envelope;
      music[i]=Math.max(-1,Math.min(1,mix));
    }
  }
}

// Mac playback currently provides one original-sound lane and one music
// lane. Print only the second lane; the 7 gain keys stay editable in Concat.
export function makeBed(root,plan,sound,sources) {
  const music=samples(sources.get(plan.bgm.assetId).file,0,900*perFrame);
  for(const bridge of sound.bridges) {
    const [a,b]=bridge.timelineFrames;
    const room=samples(sources.get(bridge.assetId).file,bridge.sourceUs[0],(b-a)*perFrame);
    bridgeMix(music,room,bridge);
  }
  const output=join(root,'sound-bed.wav');
  // IEEE float WAV retains full precision outside the crossfades.
  const data=Buffer.from(music.buffer);
  const header=Buffer.alloc(44);
  header.write('RIFF');header.writeUInt32LE(36+data.length,4);header.write('WAVEfmt ',8);
  header.writeUInt32LE(16,16);header.writeUInt16LE(3,20);header.writeUInt16LE(2,22);
  header.writeUInt32LE(48000,24);header.writeUInt32LE(48000*8,28);
  header.writeUInt16LE(8,32);header.writeUInt16LE(32,34);
  header.write('data',36);header.writeUInt32LE(data.length,40);
  writeFileSync(output,Buffer.concat([header,data]),{flag:'wx',mode:0o600});
  return output;
}
