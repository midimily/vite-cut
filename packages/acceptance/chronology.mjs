import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basename,dirname,join,resolve } from 'node:path';
import { existsSync,lstatSync,readFileSync,realpathSync } from 'node:fs';
import { analysisSession } from '../concat-adapter/analysis.mjs';
import { verifyNative } from '../concat-adapter/native.mjs';
import { writeJournal } from '../concat-adapter/recovery.mjs';
import { macBuild } from '../drafts/engine.mjs';
import { cue,cleanLine,selectArc,isLine } from '../agent/continuity.mjs';
import { inferEvents } from '../agent/events.mjs';
import { memory } from '../review/memory.mjs';
import { requireThat } from '../agent/policy.mjs';
import { hash } from '../media-index/contract.mjs';

const run=(cmd,args)=>execFileSync(cmd,args,{timeout:60000,stdio:['ignore','pipe','ignore'],maxBuffer:8*1024*1024});
const helper=()=>join(macBuild(),'vite-cut.app/Contents/MacOS/vite-cut-review');
export function clock(raw,offset='') {
  const iso=(raw??'').replace(/^(\d{4}):(\d\d):(\d\d) /,'$1-$2-$3T')+offset;
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)$/.test(iso)) return null;
  const ms=Date.parse(iso);
  if(!Number.isSafeInteger(ms)) return null;
  const local=iso.slice(0,19);
  return new Date(local+'Z').toISOString().slice(0,19)===local?ms:null;
}

function capture(file,photo) {
  if(!photo) {
    const probe=JSON.parse(run(process.env.FFPROBE??'ffprobe',['-v','error','-of','json','-show_entries',
      'format_tags=com.apple.quicktime.creationdate',file]));
    return clock(probe.format?.tags?.['com.apple.quicktime.creationdate']);
  }
  // Only follow the Mac still cache after checking its content-addressed
  // reference. Never treat an arbitrary sibling source.txt as an input path.
  const dir=dirname(file),key=basename(dir);
  if(basename(file)==='image.png' && /^[0-9a-f]{64}$/.test(key) &&
      basename(dirname(dir))==='stills' && basename(dirname(dirname(dir)))==='.vite-cut') {
    const link=join(dir,'source.txt');
    if(!existsSync(link) || realpathSync(link)!==link || !lstatSync(link).isFile()) return null;
    const source=readFileSync(link,'utf8');
    if(!/\.(heic|heif|jpe?g|png)$/i.test(source) || !existsSync(source) || realpathSync(source)!==source ||
      !lstatSync(source).isFile() || createHash('sha256').update(source).update(readFileSync(source)).digest('hex')!==key) return null;
    file=source;
  }
  const tags=JSON.parse(run(helper(),['exif',dir,file]));
  return clock(tags.DateTimeOriginal,tags.OffsetTimeOriginal);
}

// Compare 4 Hz luminance samples only within the same shot. A high-frequency
// edge term favours detail and a frame difference term penalises sudden pans.
function detail(file,atUs) {
  const start=Math.max(0,atUs-6000000),w=128,h=72,size=w*h;
  const data=run(process.env.FFMPEG??'ffmpeg',['-v','error','-ss',String(start/1e6),'-i',file,'-t','12',
    '-an','-vf','fps=4,scale=128:72,format=gray','-f','rawvideo','pipe:1']);
  const samples=[];
  for(let offset=size;offset+size<=data.length;offset+=size) {
    let edge=0,diff=0;
    for(let i=offset+w;i<offset+size-w;i++) {
      if((i-offset)%w===0 || (i-offset)%w===w-1) continue;
      edge+=Math.abs(4*data[i]-data[i-1]-data[i+1]-data[i-w]-data[i+w]);
      diff+=Math.abs(data[i]-data[i-size]);
    }
    samples.push({atUs:start+offset/size*250000,score:(edge-diff*0.45)/size});
  }
  return samples;
}

export async function prepareStory({project,index,sources,grant,model}) {
  const analyze=analysisSession([...sources].map(([assetId,{file}])=>({assetId,file})));
  const binary=verifyNative(resolve(import.meta.dirname,'../../.local/analysis'),'analysis').binarySha256;
  const cards=[];
  requireThat(grant.dialogue.length===1 && grant.images.length<=9,'need_one_line');
  for (const [i,evidenceId] of grant.images.entries()) {
    const assetId=grant.ids[i],asset=index.assets.find(a=>a.id===assetId);
    const e=asset.events.find(e=>e.id===evidenceId);
    const line=grant.dialogue.includes(evidenceId),photo=e.type==='photo';
    const note=e.inferences.find(n=>n.origin==='model' && n.source.startsWith('openai/'+model+'/visual-v1/'+(e.frameUs[0]??'photo')+'/'));
    requireThat(note && (photo || e.type===(line?'dialogue':'shot')),'approved_vision_cache_missing');
    const {file,fingerprint}=sources.get(assetId);
    const path=join(project,'framing-'+assetId+'.json');
    let f=existsSync(path)?JSON.parse(readFileSync(path)):null;
    if(!f || f.assetId!==assetId || f.fingerprint!==fingerprint || f.binarySha256!==binary) {
      f=await analyze(assetId,['framing'],{expected:fingerprint});
      writeJournal(path,f);
    }
    const framing=f.results.framing;
    requireThat(framing.status==='completed' && framing.samples.length>0,'need_local_framing');
    const captured=capture(file,photo);
    const stage=line && !/吃[饭飯]|开[饭席]|開[飯席]|用餐/.test(e.data.raw)?'dialogue':cue(note.text,line);
    const card={assetId,evidenceId,photo,stage,events:inferEvents(note.text,{stage}),
      atMs:captured===null?null:captured+Math.round((e.frameUs[0]??0)/1000),
      minFrames:photo?66:85,maxFrames:photo?105:Math.min(158,Math.floor((e.sourceUs[1]-e.sourceUs[0])*30/1e6)),
      framing:{size:framing.size,samples:framing.samples.map(({atUs,centre,personCandidates})=>({
        atUs,x:centre[0],heads:personCandidates.filter(p=>p.sure>=0.55).map(p=>[p.head.left,p.head.right])
      }))}};
    if(line) {
      card.minFrames=Math.ceil((e.sourceUs[1]-e.sourceUs[0])*30/1e6)+10;
      card.maxFrames=card.minFrames+8;
      requireThat(cleanLine(asset,e,card.maxFrames),'no_clean_line');
    } else if(!photo) {
      const cache=join(project,'detail-'+assetId+'.json'),key=hash([fingerprint,evidenceId,'detail-v1']);
      const saved=existsSync(cache)?JSON.parse(readFileSync(cache)):null;
      card.detail=saved?.key===key?saved.detail:detail(file,e.frameUs[0]);
      if(saved?.key!==key) writeJournal(cache,{key,detail:card.detail});
      if(asset.events.find(s=>s.type==='shot')?.data.camera>0.5) card.maxFrames=Math.min(card.maxFrames,108);
    }
    cards.push(card);
  }
  const known=cards.filter(c=>c.atMs!==null);
  const feedback=memory(project);
  try {
    const {affinity}=feedback.profile(grant.images);
    for(const c of cards) if(affinity[c.evidenceId]) c.affinity=affinity[c.evidenceId];
  } finally {feedback.close();}
  requireThat(known.some(isLine) && cards.every(c=>!['kitchen','table','raise'].includes(c.stage) || c.atMs!==null),
    'missing_anchor_time');
  selectArc(known,known.map(({assetId})=>({assetId,priority:1})));
  return {cards,bed:grant.ids.at(-1),model};
}
