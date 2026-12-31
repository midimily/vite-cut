import { randomUUID } from 'node:crypto';
import { join,dirname } from 'node:path';
import { readFileSync,writeFileSync } from 'node:fs';
import { board } from './sources.mjs';
import { generate } from './plan.mjs';
import { judge } from './judge.mjs';
import { draft } from '../drafts/index.mjs';
import { publicRecord,runStore } from '../agent/store.mjs';
import { proposal } from '../drafts/contract.mjs';
import { commit } from '../agent/models.mjs';
import { scopeForReview } from '../review/director.mjs';
import { writeJournal } from '../concat-adapter/recovery.mjs';
import { requireThat } from '../agent/guard.mjs';
import { hash } from '../media-index/contract.mjs';

const branch=id=>'narrative:'+id;
const batchFile=(project,id)=>{
  requireThat(/^[a-f0-9-]{36}$/.test(id),'invalid_batch');
  return join(project,'narrative-'+id+'.json');
};
export async function planNarratives({project,signal,approve,routes=false,craft=false}) {
  const context=await board(project,{signal,semantic:true,craft});
  const {opts,head,run,cards}=context;
  const variants=routes?await (await import('../routes/routes.mjs')).gradedDirections(context):await generate(context);
  const verdict=routes?{winner:null,mode:'local-review',calls:0}:await judge(context,variants,{approve,signal});
  const store=runStore(opts.project);
  const batch=randomUUID(),plans=[],alternates=[];
  try {
    for(const variant of variants) {
      const id=randomUUID();
      const request={...run.request,baseRevision:0,previousPlan:null,parentId:run.id,
        brief:'结合人物、动作回应、情绪曲线与版本偏好比较本地候选',limits:{...run.request.limits,microUsd:0}};
      delete request.acceptance;
      const narrative={...variant.narrative,batch,reference:head.active.version};
      const record={...variant,narrative,id,request,sourceId:opts.sourceId,pi:commit,schemaVersion:1,
        provider:'openai',transport:'pi-codemode-local',status:'completed',journal:[],microUsd:0,created:Date.now()};
      store.claim(record);
      // Validate the pool against one snapshot. The chosen plans must still
      // pass live grant, lock, memory and media verification on apply.
      const view=routes?proposal({run:publicRecord(record),index:context.index,revision:0,
        reference:publicRecord(run)}):await draft('inspect',{...opts,branch:branch(id),runId:id,signal});
      const list=routes && plans.some(p=>p.style===narrative.id)?alternates:plans;
      list.push({id,style:narrative.id,score:narrative.score,confirmation:view.confirmation});
    }
  } finally {store.close();}
  const summary={batch,reference:head.active.version,verdict,plans,semantic:1,taste:context.taste,
    ...(craft?{craft:1,snapshot:context.snapshot,styleMemory:context.styleMemory}:{}),
    observations:cards.reduce((n,c)=>n+c.poses.length,0),...(routes?{routes:1,alternates}:{})};
  summary.confirmation=hash(summary);
  writeJournal(batchFile(opts.project,batch),summary);
  return summary;
}
export async function renderBatch({project,batch,confirm,signal,onStep,approve}) {
  const opts=scopeForReview(project);
  const {confirmation,...data}=JSON.parse(readFileSync(batchFile(opts.project,batch)));
  requireThat(confirmation===confirm && hash(data)===confirm && data.batch===batch,'confirmation_changed');
  const render=async p=>{
    const task={...opts,branch:branch(p.id),runId:p.id,signal};
    let state=await draft('status',task);
    if(state.pending) {
      await draft('recover',task);
      state=await draft('status',task);
    }
    if(!state.active) await draft('apply',{...task,confirm:p.confirmation});
    state=await draft('status',task);
    requireThat(state.active.runId===p.id,'invalid_version');
    const media=await draft('export',{...task,revision:state.revision});
    requireThat(media.state==='done','export_failed');
    const root=dirname(media.output);
    const review=JSON.parse(readFileSync(join(root,'review.json')));
    requireThat(review.confirmation===p.confirmation && review.narrative.batch===batch,'review_mismatch');
    onStep?.({style:p.style,version:review.version});
    return {style:p.style,root,review};
  };
  const results=[];
  for(const p of data.plans) results.push(await render(p));
  if(data.routes) {
    const {reviewRoutes}=await import('../routes/review.mjs');
    await reviewRoutes(opts.project,data,results,render,signal,approve);
  }
  return publish(opts.project,data,results);
}

export async function consult({project,batch,confirm,signal,approve}) {
  const opts=scopeForReview(project);
  const {confirmation,...data}=JSON.parse(readFileSync(batchFile(opts.project,batch)));
  requireThat(data.craft && confirmation===confirm && hash(data)===confirm && data.batch===batch,'confirmation_changed');
  const {revisit}=await import('../routes/review.mjs');
  return publish(opts.project,data,await revisit(opts.project,data,approve,signal));
}

async function publish(project,data,results) {
  const {comparison}=await import('./page.mjs');
  const file=join(project,'DirectorDrafts','narrative-'+data.batch+'.html');
  writeFileSync(file,comparison(data,results),{mode:0o600});
  return {file,outputs:results.map(p=>[p.style,p.root]),
    ...(data.craft?{story:results.map(r=>r.critique.story)}:{})};
}
