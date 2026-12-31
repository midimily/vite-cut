import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hash } from '../media-index/contract.mjs';
import { requireThat } from '../agent/guard.mjs';
import { scopeForReview } from '../review/director.mjs';
import { directorHistory } from '../agent/director.mjs';
import { draft } from '../drafts/index.mjs';
import { preferences,describe } from './taste.mjs';
import { ratings } from '../craft/memory.mjs';
import { selectedRoutes } from '../routes/review.mjs';

// Accept only an explicit choice over a fully rendered, confirmed set.
// The caller never supplies scores, features, media or arbitrary paths.
export async function choiceSet({project,batch,confirm,style,signal}) {
  const opts=scopeForReview(project);
  requireThat(/^[a-f0-9-]{36}$/.test(batch),'invalid_batch');
  const {confirmation,...data}=JSON.parse(readFileSync(join(opts.project,'narrative-'+batch+'.json')));
  requireThat(confirmation===confirm && hash(data)===confirm && data.batch===batch,'confirmation_changed');
  requireThat(style==='clear' || data.plans.some(p=>p.style===style),'invalid_choice');
  const rows=[];
  let ids;
  const final=data.routes?selectedRoutes(opts.project,data):null;
  const displayed=final?final.map(r=>r.plan):data.plans;
  for(const p of displayed) {
    const run=await directorHistory({...opts,runId:p.id,signal});
    const {active,pending}=await draft('status',{...opts,branch:'narrative:'+p.id});
    ids??=run.visionIds;
    requireThat(!pending && active?.runId===p.id && active.export?.state==='done' &&
      run.transport==='pi-codemode-local' && run.narrative.batch===batch &&
      run.narrative.id===p.style && run.narrative.reference===data.reference &&
      hash(ids)===hash(run.visionIds),'invalid_candidate');
    const review=JSON.parse(readFileSync(active.review));
    requireThat(review.confirmation===p.confirmation && review.runId===p.id &&
      hash(review.narrative)===hash(run.narrative),'review_mismatch');
    const key=hash(run.plan.decisions.map((d,i)=>[d.evidenceId,d.sourceUs,d.timelineFrames,
      d.keepSourceAudio,run.presentation[i].keys,run.presentation[i].retainedWidth]));
    const row={style:p.style,key,vector:describe(run)};
    if(data.craft) {
      const {critique}=final.find(r=>r.plan===p);
      const report=critique.accepted?critique.retry:critique.initial;
      requireThat(report.version===review.version && report.id===review.runId && report.measured.visual,'invalid_version');
      row.features=report.measured.visual.features;
    }
    rows.push(row);
  }
  signal?.throwIfAborted();
  return {project:opts.project,ids,rows};
}

export async function choose(options) {
  const {project,ids,rows}=await choiceSet(options);
  const {style}=options;
  const db=preferences(project);
  try {
    const changed=db.record(ids,rows,style);
    return {style,changed,...db.read(ids)};
  } finally {db.close();}
}

export async function rate(options) {
  const {project,ids,rows}=await choiceSet(options);
  const {style,stars,aspects}=options;
  requireThat(rows.every(r=>r.features),'need_craft_batch');
  const db=ratings(project);
  try {
    const changed=db.record(ids,rows,style,stars,(aspects??'').split(','));
    return {style,changed,...db.read(ids)};
  } finally {db.close();}
}
