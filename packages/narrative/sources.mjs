import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync,readFileSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { hash } from '../media-index/contract.mjs';
import { writeJournal } from '../concat-adapter/recovery.mjs';
import { requireThat } from '../agent/guard.mjs';
import { scopeForReview } from '../review/director.mjs';
import { openMediaIndex } from '../media-index/index.mjs';
import { runStore } from '../agent/store.mjs';
import { draft } from '../drafts/index.mjs';
import { inspectSources } from '../review/samples.mjs';
import { contextualize } from '../review/repair.mjs';
import { memory } from '../review/memory.mjs';
import { measureSignals } from './signals.mjs';
import { styleMemory } from '../craft/memory.mjs';
import { taste } from './taste.mjs';

const root=resolve(import.meta.dirname,'../..');
const binary=join(root,'.local/vite-cut-pose');
const run=promisify(execFile);

export function samplePath(project,id,framing) {
  requireThat(/^[vp]\d{3}$/.test(id),'invalid_review_source');
  return join(project,(framing?'craft-heads-':'pose-')+id+'.json');
}

async function poses(project,card,source,version,signal,framing=false) {
  const executable=framing?join(root,'.local/vite-cut-framing'):binary;
  requireThat(existsSync(executable),framing?'run_build_framing':'run_build_pose');
  const file=samplePath(project,card.assetId,framing);
  const from=card.photo?0:Math.max(0,card.anchor-6000000);
  const to=card.photo?0:Math.min(card.assetEnd,card.anchor+6000000);
  const key=hash([version,card.evidenceId,source.fingerprint,from,to]);
  const old=existsSync(file)?JSON.parse(readFileSync(file)):null;
  if(old) requireThat(typeof old.key==='string' && Array.isArray(old.samples) &&
    old.samples.every(s=>Array.isArray(framing?s.subjects:s.poses)),'foreign_analysis_file');
  if(old?.key===key && hash(old.samples)===old.digest) return old.samples;
  const {stdout}=await run(executable,[source.file,String(from),String(to)],{timeout:180000,
    maxBuffer:3*1024*1024,signal,env:{HOME:project,TMPDIR:project}});
  // On low frame rate footage two requested times can decode to one frame.
  // Never count that frame twice towards persistence.
  const raw=JSON.parse(stdout);
  const samples=raw.filter((s,i)=>!i || s.atUs!==raw[i-1].atUs);
  requireThat(samples.length>0 && samples.every((s,i)=>Number.isSafeInteger(s.atUs) &&
    (!i || samples[i-1].atUs<s.atUs) && Array.isArray(framing?s.subjects:s.poses)),'invalid_pose_samples');
  writeJournal(file,{key,samples,digest:hash(samples)});
  return samples;
}

// Persist exactly the local detectors used for planning. Source identity
// and the previous Concat shot geometry are still checked by inspectSources.
export function freezeAnalysis(project,cards,snapshot) {
  const ids=cards.map(c=>c.assetId);
  requireThat(ids.every(id=>/^[vp]\d{3}$/.test(id)),'invalid_review_source');
  const version=hash(cards.map(c=>c.evidenceId));
  if(snapshot!==undefined) {
    requireThat(/^[a-f0-9]{64}$/.test(snapshot),'invalid_snapshot');
    const data=JSON.parse(readFileSync(join(project,'craft-samples-'+snapshot+'.json')));
    requireThat(hash(data)===snapshot && data.version===version,'craft_snapshot_changed');
    return data;
  }
  const framing=Object.fromEntries(ids.map(id=>[id,JSON.parse(readFileSync(join(project,'framing-'+id+'.json')))]));
  return {version,framing,pose:{},heads:{}};
}

export async function board(project,{signal,onStep,semantic=false,craft=false,snapshot}={}) {
  const opts=scopeForReview(project);
  const head=await draft('status',opts);
  requireThat(!head.pending && head.active,'review_pending');
  const db=openMediaIndex(opts.project),store=runStore(opts.project),feedback=memory(opts.project);
  try {
    const run=store.read(head.active.runId);
    const {story,visionIds,reviewRules}=run.request;
    requireThat(run.status==='completed' && run.provider==='openai' && (run.sourceId??run.id)===opts.sourceId,'invalid_source');
    const scope=db.select(opts.ids);
    const index=await scope.read(signal),sources=await scope.draftSources(signal);
    const saved=craft?freezeAnalysis(opts.project,story.cards,snapshot):null;
    const pool=await inspectSources({project:opts.project,index,sources,story,signal,framing:saved?.framing});
    const cards=contextualize(pool,reviewRules??{});
    requireThat(snapshot || existsSync(binary),'run_build_pose');
    const version=hash(['pose-1',readFileSync(join(root,'native/analysis/Pose.swift'),'utf8')]);
    for(const c of cards) {
      c.poses=[];
      if(c.photo) continue;
      const asset=index.assets.find(a=>a.id===c.assetId);
      c.assetEnd=asset.durationUs;
      c.cuts=asset.events.filter(e=>e.type==='shot').map(e=>e.sourceUs[0]);
      c.poses=snapshot?saved.pose[c.assetId]:await poses(opts.project,c,sources.get(c.assetId),version,signal);
      onStep?.({id:c.assetId,samples:c.poses.length,withPose:c.poses.filter(s=>s.poses.length).length});
    }
    if(craft) {
      const version=hash(['framing-1',readFileSync(join(root,'native/analysis/Framing.swift'),'utf8')]);
      for(const c of cards) {
        c.subjects=snapshot?saved.heads[c.assetId]:await poses(opts.project,c,sources.get(c.assetId),version,signal,true);
        onStep?.({id:c.assetId,framing:c.subjects.length});
      }
    }
    if(craft && !snapshot) {
      for(const c of cards) {
        saved.pose[c.assetId]=c.poses;
        saved.heads[c.assetId]=c.subjects;
      }
      snapshot=hash(saved);
      const path=join(opts.project,'craft-samples-'+snapshot+'.json');
      if(!existsSync(path)) writeJournal(path,saved);
      else requireThat(hash(JSON.parse(readFileSync(path)))===snapshot,'craft_snapshot_changed');
    }
    const signals=semantic?await measureSignals({cards,index,sources,run,signal,craft}):null;
    await scope.read(signal);
    return {opts,head,run,index,cards,signals,...(craft?{craft:true,snapshot,styleMemory:styleMemory(opts.project,visionIds)}:{}),profile:feedback.profile(visionIds),
      taste:semantic?taste(opts.project,visionIds):null};
  } finally {db.close();store.close();feedback.close();}
}
