import { randomUUID } from 'node:crypto';
import { realpathSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { directorHistory } from '../agent/director.mjs';
import { commit } from '../agent/models.mjs';
import { publicRecord,runStore } from '../agent/store.mjs';
import { checkPlan,requireThat,same } from '../agent/policy.mjs';
import { openMediaIndex } from '../media-index/index.mjs';
import { draft } from '../drafts/index.mjs';
import { inspectSources } from './samples.mjs';
import { contextualize,repair } from './repair.mjs';
import { memory } from './memory.mjs';

export function scopeForReview(project) {
  const root=realpathSync(project);
  const {runId,status,provider,transport}=JSON.parse(readFileSync(join(root,'openai-chronology.json')));
  requireThat(status==='completed' && provider==='openai' && transport==='account','missing_openai_chronology');
  const store=runStore(root);
  try {
    const source=store.read(runId);
    requireThat(source.status==='completed' && source.provider===provider && source.transport===transport &&
      source.pi===commit && source.request.story && source.presentation,'invalid_parent');
    return {project:root,branch:'review',ids:source.request.ids,sourceId:runId};
  } finally {store.close();}
}

// This continuation consumes the Pi director's previously approved board.
// It has no connection object, no provider fallback and no access to credentials.
export async function reviewDirector({project,rules,signal}) {
  const opts=scopeForReview(project);
  const head=await draft('status',opts);
  requireThat(!head.pending && head.active,'review_pending');
  const parentId=head.active.runId;
  const parent=await directorHistory({...opts,runId:parentId,signal});
  const store=runStore(opts.project),db=openMediaIndex(opts.project),feedback=memory(opts.project);
  try {
    const {request}=store.read(parentId);
    requireThat(parent.pi===commit && parent.provider==='openai' && parent.status==='completed' &&
      (parent.id===opts.sourceId || parent.sourceId===opts.sourceId),'invalid_review_parent');
    const scope=db.select(opts.ids);
    const index=await scope.read(signal);
    const cards=await inspectSources({project:opts.project,sources:await scope.draftSources(signal),
      story:request.story,index,signal});
    const profile=feedback.profile(parent.visionIds);
    const selection=rules??request.reviewRules??{};
    const result=repair({plan:parent.plan,presentation:parent.presentation,cards,profile,
      rules:selection,revision:head.revision});
    const next={...request,baseRevision:head.revision,previousPlan:parent.plan,parentId,
      reviewRules:selection,brief:'本机审片和受控纠错',limits:{...request.limits,microUsd:0}};
    const annotated=contextualize(cards,selection);
    next.story={...request.story,cards:request.story.cards.map((c,i)=>({...c,
      episode:annotated[i].episode,events:annotated[i].events}))};
    // The original one-shot replacement prompt is not a rule for a local
    // review. The normal plan, protected-range and draft checks still apply.
    delete next.acceptance;
    checkPlan(result.plan,await scope.read(signal),next);
    const current=await draft('status',opts);
    requireThat(current.revision===head.revision && current.active.runId===parentId &&
      same(feedback.profile(parent.visionIds),profile),'review_changed');
    const id=randomUUID();
    const record={id,request:next,sourceId:opts.sourceId,pi:commit,schemaVersion:1,provider:'openai',
      transport:'local-review',status:'completed',journal:[],microUsd:0,created:Date.now(),...result};
    store.claim(record);
    return publicRecord(record);
  } finally {feedback.close();store.close();db.close();}
}

export async function giveFeedback({project,runId,shot,side='after',vote}) {
  const opts=scopeForReview(project);
  const run=await directorHistory({...opts,runId});
  const row=run.review?.shots[shot-1];
  requireThat(run.sourceId===opts.sourceId && run.transport==='local-review' && row &&
    Number.isInteger(shot) && row.number===shot && ['before','after'].includes(side),'invalid_feedback_target');
  const source=side==='before'?await directorHistory({...opts,runId:run.parentId}):run;
  const key=side==='before'?row.original:row.decision;
  const evidence=source.plan.decisions[shot-1].evidenceId;
  requireThat(run.visionIds.includes(evidence),'unknown_picture');
  const feedback=memory(opts.project);
  try {
    const changed=feedback.record({key,evidence,metrics:row[side]},vote);
    const {weights,count}=feedback.profile(run.visionIds);
    return {changed,shot,side,vote,count,weights};
  } finally {feedback.close();}
}
