import { scopeForReview } from '../review/director.mjs';
import { openMediaIndex } from '../media-index/index.mjs';
import { semanticJudge } from '../narrative/judge.mjs';
import { requireThat } from '../agent/guard.mjs';
import { connections } from './language.mjs';

// Local diagnosis is computed on the chosen cut, not on an earlier proposal.
// Technical faults, unobservable faces and weak visual cues are not prompts.
export function diagnose(review) {
  const {narrative:n,shots}=review;
  const gaps=[];
  const links=connections(n);
  for(const [i,link] of links.entries()) {
    if(!link || !['echo','nearby','prerequisite'].includes(link.kind) ||
      link.gapMs<8000 || link.gapMs>300000) continue;
    const shot=shots[i],next=shots[i+1];
    const line=shot.dialogue?.find(d=>d.required && !d.clipped);
    if(!shot.keepSourceAudio || !line || next.keepSourceAudio) continue;
    const cutFrame=next.timelineFrames[0],lineEndFrame=line.timelineFrames[1];
    if(cutFrame-lineEndFrame>15 || cutFrame<lineEndFrame || cutFrame!==shot.timelineFrames[1]) continue;
    gaps.push({i,seconds:Math.round(link.gapMs/1000),cutFrame,lineEndFrame});
  }
  return {gaps,reply:links.some(l=>l?.kind==='reply'),setup:n.semantics.links.some(l=>l.kind==='prerequisite'),
    closing:n.shots.at(-1).stage==='raise' || n.semantics.shots.at(-1).tone==='warm'};
}

export function issue(review,diagnosis,index,keep) {
  for(const {i,seconds,cutFrame,lineEndFrame} of diagnosis.gaps) {
    const a=review.shots[i],b=review.shots[i+1];
    const line=a.dialogue.find(d=>d.required && !d.clipped);
    const approved=index.assets.find(s=>s.id===a.assetId)?.events.find(e=>e.type==='dialogue' &&
      e.id===line.evidenceId && keep.includes(e.id));
    const phrase=approved?.data.raw.match(/吃[饭飯]了?|[开開][饭飯席]了?|入座|[开開]始|出[发發]|[预預][备備]/)?.[0];
    if(!phrase || /不|别|別|没|沒|还未|還未/.test(approved.data.raw)) continue;
    // Bin capture intervals to avoid disclosing precise recording clocks.
    const gapSeconds=Math.max(10,Math.round(seconds/10)*10);
    return {from:a.assetId,to:b.assetId,cutFrame,lineEndFrame,gapSeconds,phrase};
  }
  return null;
}

export async function consultCuts(project,store,results,approve,signal) {
  const opts=scopeForReview(project),db=openMediaIndex(opts.project);
  try {
    const index=await db.select(opts.ids).read(signal);
    const rows=results.map(({review,critique})=>{
      const run=store.read(review.runId);
      requireThat(run.sourceId===opts.sourceId && run.narrative.craft && critique.selected===run.id,'invalid_candidate');
      const diagnosis=diagnose(review);
      const input=issue(review,diagnosis,index,run.request.keep);
      critique.story={...diagnosis,mode:input?'local-unresolved':'local',calls:0,winner:'ABSTAIN'};
      return {run,input,critique};
    });
    const first=rows.find(r=>r.input);
    if(!first || !approve) return;
    const {run,input}=first;
    // Key the shared review to the previously approved source, not to a
    // disposable render ID. No line or opinion is written into the receipt.
    const source=store.read(run.sourceId);
    const result=await semanticJudge({opts,run:source,index},input,{approve,signal});
    for(const row of rows) if(JSON.stringify(row.input)===JSON.stringify(input)) {
      const {mode,winner,calls}=result;
      Object.assign(row.critique.story,{mode,winner,calls:row===first?calls:0});
    }
  } finally {db.close();}
}
