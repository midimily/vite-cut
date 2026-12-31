import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { runStore } from '../agent/store.mjs';
import { requireThat } from '../agent/guard.mjs';
import { hash } from '../media-index/contract.mjs';
import { writeJournal } from '../concat-adapter/recovery.mjs';
import { grade,replacement } from './critic.mjs';
import { inspectMaster } from './screen.mjs';

const receipt=(project,data)=>join(project,'routes-review-'+data.batch+'.json');
async function screen({root,review}) {
  const measured=inspectMaster(join(root,'output.mp4'),review);
  const [evaluation]=await grade([review.narrative],[measured]);
  return {id:review.runId,version:review.version,measured,...evaluation};
}

// The signed-off pool bounds the recut. Never generate new footage, change
// permissions or loop until a favourable score appears.
export async function reviewRoutes(project,data,results,render,signal,approve) {
  const store=runStore(project);
  const reports=[];
  try {
    for(const [i,first] of results.entries()) {
      signal?.throwIfAborted();
      const initial=await screen(first);
      const options=data.alternates.filter(p=>p.style===first.style);
      const grades=options.map(p=>{
        const task=store.read(p.id);
        requireThat(task.narrative.batch===data.batch && task.narrative.id===first.style,'candidate_changed');
        return task.narrative.route.preview;
      });
      const j=replacement(initial,grades);
      let retry=null,accepted=false;
      if(j!==-1) {
        const second=await render(options[j]);
        retry=await screen(second);
        accepted=replacement(initial,[retry])===0;
        if(accepted) results[i]=second;
      }
      const current=results[i];
      requireThat(!(accepted?retry:initial).notes.some(n=>n.reason==='mediaFault'),'master_needs_review');
      const report={style:first.style,initial,retry,accepted,selected:current.review.runId};
      current.critique=report;
      reports.push(report);
    }
    if(data.craft) {
      const {consultCuts}=await import('../craft/story.mjs');
      await consultCuts(project,store,results,approve,signal);
    }
    storeReports(project,data,reports);
  } finally {store.close();}
}

// Feedback must apply to the specific cut shown, including a winning recut.
export function selectedRoutes(project,data) {
  const {digest,...summary}=JSON.parse(readFileSync(receipt(project,data)));
  requireThat(summary.confirmation===hash(data) && digest===hash(summary) &&
    summary.reports.length===data.plans.length,'invalid_route_receipt');
  return data.plans.map((p,i)=>{
    const r=summary.reports[i];
    const chosen=r.accepted?r.retry:r.initial;
    const selected=[p,...data.alternates].find(o=>o.style===p.style && o.id===chosen?.id);
    requireThat(selected && r.style===p.style && r.initial.id===p.id && selected.id===r.selected &&
      r.accepted===(r.retry!==null && replacement(r.initial,[r.retry])===0),'unknown_recut');
    return {plan:selected,critique:r};
  });
}


function storeReports(project,data,reports) {
  const summary={confirmation:hash(data),reports};
  writeJournal(receipt(project,data),{...summary,digest:hash(summary)});
}

// Reopen an already reviewed batch without exporting again. The trusted
// host rechecks the displayed versions, plan identities and live grant.
export async function revisit(project,data,approve,signal) {
  const {choiceSet}=await import('../narrative/selection.mjs');
  await choiceSet({project,batch:data.batch,confirm:hash(data),style:data.plans[0].style,signal});
  const results=selectedRoutes(project,data).map(({plan,critique})=>{
    const {version}=critique.accepted?critique.retry:critique.initial;
    requireThat(/^[a-f0-9-]{36}$/.test(version),'invalid_version');
    const root=join(project,'DirectorDrafts',version);
    const review=JSON.parse(readFileSync(join(root,'review.json')));
    requireThat(review.version===version && review.runId===plan.id && review.confirmation===plan.confirmation,'invalid_candidate');
    return {root,review,critique,style:plan.style};
  });
  if(approve && results.some(r=>['local-unresolved','local-unavailable'].includes(r.critique.story.mode))) {
    const store=runStore(project);
    try {
      const {consultCuts}=await import('../craft/story.mjs');
      await consultCuts(project,store,results,approve,signal);
      storeReports(project,data,results.map(r=>r.critique));
    } finally {store.close();}
  }
  return results;
}
