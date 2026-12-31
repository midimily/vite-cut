import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { hash } from '../media-index/contract.mjs';
import { openMediaIndex } from '../media-index/index.mjs';
import { requireThat } from '../agent/policy.mjs';

const length=e=>e.sourceUs[1]-e.sourceUs[0];
export function shortlist(index,{dialogue,photos}={}) {
  const bed=index.assets.find(a=>a.kind==='audio' && a.events.some(e=>e.type==='audio' && length(e)>=30000000));
  requireThat(bed,'need_30_seconds_of_audio');
  const videos=index.assets.filter(a=>a.kind==='video');
  const stills=index.assets.filter(a=>a.kind==='image');
  const frames=[];
  // Exactly one representative shot per selected video. A required phrase,
  // if explicitly selected, takes that video's slot instead of an extra upload.
  for (const v of videos) {
    const line=v.events.find(e=>e.type==='dialogue' && e.id===dialogue);
    const e=line??v.events.filter(e=>e.type==='shot' && length(e)>=1000000)
      .sort((a,b)=>length(b)-length(a))[0];
    if (e && e.frameUs.length) frames.push({assetId:v.id,event:e});
  }
  if (dialogue) requireThat(frames.some(f=>f.event.id===dialogue),'missing_selected_dialogue');
  requireThat(frames.length>=2 && stills.length,'need_video_and_photo');
  if (frames.length>8) {
    const mandatory=frames.findIndex(f=>f.event.id===dialogue);
    if(mandatory>=8) frames[7]=frames[mandatory];
    frames.length=8;
  }
  const count=Math.min(9-frames.length,stills.length);
  const chosen=photos??Array.from({length:count},(_,i)=>stills[Math.floor((i+0.5)*stills.length/count)].id);
  requireThat(chosen.length>0 && chosen.length<=count && new Set(chosen).size===chosen.length,'invalid_photos');
  for(const id of chosen) {
    const still=stills.find(a=>a.id===id);
    requireThat(still,'invalid_photo');
    frames.push({assetId:id,event:still.events[0]});
  }
  return {frames,bed:bed.id};
}

export async function inspectSelection(project,options={}) {
  const db=openMediaIndex(project);
  try {
    const {assets,projectId}=JSON.parse(readFileSync(join(project,'inventory.json'),'utf8'));
    requireThat(projectId===db.projectId && assets.every(a=>/^[vpa]\d{3}$/.test(a.id)),'invalid_inventory');
    const all=await db.select(assets.map(a=>a.id)).read(options.signal);
    const {frames,bed}=shortlist(all,options);
    const ids=[...frames.map(f=>f.assetId),bed];
    const images=frames.map(f=>f.event.id);
    const dialogue=options.dialogue?[options.dialogue]:[];
    const fingerprints=ids.map(id=>all.assets.find(a=>a.id===id).fingerprint);
    const grant={provider:'openai',projectId,ids,fingerprints,images,dialogue,text:true};
    const summary=frames.map(({assetId,event:e},i)=>({number:i+1,assetId,type:e.type,
      sourceUs:e.sourceUs,frameUs:e.frameUs[0]??null}));
    return {grant,summary,key:hash(grant)};
  } finally { db.close(); }
}
