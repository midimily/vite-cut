import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { giveFeedback,reviewDirector,scopeForReview } from '../packages/review/director.mjs';
import { draft } from '../packages/drafts/index.mjs';
import { Halt } from '../packages/agent/guard.mjs';

const str={type:'string'};
const {values:v,positionals:[action]}=parseArgs({allowPositionals:true,
  options:{project:str,run:str,shot:str,side:str,vote:str,rules:str,confirm:str,revision:str}});
const cancel=new AbortController();
process.once('SIGINT',()=>cancel.abort());
const signal=cancel.signal;
try {
  const opts=scopeForReview(v.project);
  let result;
  if(action==='feedback') {
    result=await giveFeedback({...opts,runId:v.run,shot:Number(v.shot),side:v.side,vote:v.vote});
  } else if(action==='inspect') {
    const run=await reviewDirector({...opts,signal,rules:v.rules?JSON.parse(readFileSync(v.rules)):undefined});
    const view=run.review.changes.length?await draft('inspect',{...opts,runId:run.id,signal,
      allowedFrames:[0,run.plan.timeline.durationFrames]}):null;
    result={runId:run.id,branch:opts.branch,modelCalls:0,confirmation:view?.confirmation??null,
      ...run.review,edits:view?.changes.map(c=>({shot:c.index+1,before:c.before.sourceUs,after:c.after.sourceUs}))};
  } else if(action==='apply') {
    result=await draft(action,{...opts,signal,runId:v.run,confirm:v.confirm,allowedFrames:[0,900]});
  } else if(['status','export','recover','undo'].includes(action)) {
    result=await draft(action,{...opts,signal,revision:Number(v.revision)});
  } else throw new Halt('expected_inspect_feedback_apply_status_export_recover_or_undo');
  console.log(JSON.stringify(result,null,2));
} catch(e) {
  console.error(e instanceof Halt?e.code:e.name==='AssertionError'?e.message.slice(0,180):'review_failed '+(e.code??e.name));
  process.exitCode=1;
}
