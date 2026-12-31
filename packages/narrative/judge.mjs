import { join } from 'node:path';
import { existsSync,readFileSync,writeFileSync } from 'node:fs';
import { checkReply,models } from '../agent/models.mjs';
import { requireThat,same } from '../agent/policy.mjs';
import { inspectSelection } from '../acceptance/selection.mjs';
import { keyForViteCut,listAccount,supportedAccount } from '../acceptance/account.mjs';
import { hash } from '../media-index/contract.mjs';
import { writeJournal } from '../concat-adapter/recovery.mjs';

export function disagreement(variants) {
  const [a,b]=variants.map(v=>v.narrative);
  if(!b || a.score-b.score>1) return false;
  const focus=v=>v.shots.filter(s=>s.chapter===2).map(s=>s.assetId);
  return !same(focus(a),focus(b)) || Math.abs(a.chapterFrames[2]-b.chapterFrames[2])>=30;
}

// The only external projection is anonymous IDs with editorial timecodes.
// No poses, detections, location, exact clock, imagery, labels or dialogue.
export function ballot(variants,ids) {
  requireThat(variants.length>=2,'invalid_ballot');
  return variants.slice(0,2).map(({plan,narrative},i)=>{
    const frames=narrative.chapterFrames;
    requireThat(Array.isArray(frames) && frames.length===4 && frames.every(n=>Number.isSafeInteger(n) && n>0) &&
      frames.reduce((sum,n)=>sum+n,0)===900 && plan.decisions.length<=9,'invalid_ballot');
    let end=0;
    const cuts=plan.decisions.map(({assetId,timelineFrames:[a,b]})=>{
      requireThat(typeof assetId==='string' && /^[vp]\d{3}$/.test(assetId) && ids.includes(assetId) &&
        [a,b].every(Number.isSafeInteger) && a===end && b>a && b<=900,'invalid_ballot');
      end=b;
      return [assetId,a/30,b/30];
    });
    requireThat(end===900,'invalid_ballot');
    return {choice:i?'B':'A',stages:frames.map(n=>n/30),cuts};
  });
}

// Rebuild the live grant, including revocations. No network or key lookup.
export async function checkGrant({opts:{ids,project,sourceId},run},approve,signal) {
  const prior=read(join(project,'openai-chronology.json'));
  const r=run.request;
  const {key,grant}=await inspectSelection(project,{dialogue:r.keep[0],photos:ids.filter(s=>s.startsWith('p')),signal});
  requireThat(key===approve && key===prior.grantKey && prior.provider==='openai' && prior.status==='completed' &&
    prior.transport==='account' && prior.runId===sourceId && grant.projectId===r.projectId &&
    same(grant.ids,ids) && same(grant.images,r.visionIds) && same(grant.dialogue,r.keep) &&
    Number.isSafeInteger(prior.limit) && prior.limit<=2000000 &&
    Number.isSafeInteger(prior.totalMicroUsd) && prior.totalMicroUsd>0,'approval_required');
  return {grant,prior};
}

const read=p=>JSON.parse(readFileSync(p));

export async function judge(board,variants,{approve,signal}={}) {
  const first=variants[0].narrative.id;
  if(!disagreement(variants)) return {winner:first,mode:'local',calls:0};
  if(!approve) return {winner:first,mode:'local-unresolved',calls:0};
  return ask(board,{approve,signal,first,choices:variants.slice(0,2).map(v=>v.narrative.id),
    system:'只比较两套纪实短片的节奏。stages 为铺垫、发展、高潮、收尾各自秒数，cuts 为素材编号与剪辑起止秒。选高潮清楚、转入结尾自然的一版。只回复 A 或 B。',
    question:ballot(variants,board.opts.ids)});
}

// Only a narrow, typed fragment is allowed here. Drop extra fields before
// loading a credential and construct a fresh projection before transmission.
export function semanticProjection(input,ids) {
  const {from,to,cutFrame,lineEndFrame,gapSeconds,phrase}=input;
  requireThat([from,to].every(id=>typeof id==='string' && /^[vp]\d{3}$/.test(id) && ids.includes(id))
    && from!==to && [cutFrame,lineEndFrame,gapSeconds].every(Number.isSafeInteger) &&
    lineEndFrame>0 && cutFrame>=lineEndFrame && cutFrame<900 && cutFrame-lineEndFrame<=15 &&
    gapSeconds>=8 && gapSeconds<=300 && typeof phrase==='string' &&
    /^(吃[饭飯]了?|[开開][饭飯席]了?|入座|[开開]始|出[发發]|[预預][备備])$/.test(phrase),'invalid_semantic_projection');
  return {from,to,cutFrame,lineEndFrame,gapSeconds,phrase};
}

export async function semanticJudge(board,input,{approve,signal}={}) {
  if(!input) return {winner:'ABSTAIN',mode:'local',calls:0};
  const question=semanticProjection(input,board.opts.ids);
  if(!approve) return {winner:'ABSTAIN',mode:'local-unresolved',calls:0};
  const {run,index}=board;
  const line=index.assets.find(a=>a.id===question.from)?.events.find(e=>e.type==='dialogue' &&
    run.request.keep.includes(e.id) && e.data.raw.includes(question.phrase));
  requireThat(line,'approval_required');
  return ask(board,{approve,signal,question,first:'ABSTAIN',choices:['KEEP','BRIDGE','ABSTAIN'],
    system:'你是纪实短片剪辑顾问。只判断一处时间省略的叙事风险。30 fps，phrase 是前镜末尾对白片段，lineEndFrame 为话音结束帧，cutFrame 为硬切帧。后镜与对白有主题关联，拍摄间隔 gapSeconds 秒，缺少即时回应证据。直接衔接是否容易让观众误会为即时回应？若建议明确标示时间过渡只回复 BRIDGE，若可保留省略回复 KEEP。无法仅凭这些证据判断则回复 ABSTAIN。不要假定看到画面。'});
}

export function interpretReply(reply,choices,first) {
  const semantic=choices.length===3;
  const answer=reply.content.filter(p=>p.type==='text').map(p=>p.text).join('').trim();
  if(reply.stopReason!=='stop' || reply.content.some(c=>c.type==='toolCall') ||
     !(semantic?choices.includes(answer):/^[AB]$/.test(answer))) {
    return {winner:first,mode:'local-invalid-reply'};
  }
  return {winner:semantic?answer:choices[answer==='A'?0:1],mode:'openai'};
}

// Both reviews share the original one-shot reservation and cost ceiling.
async function ask(board,{approve,signal,first,choices,system,question}) {
  const {opts:{project,ids},run}=board;
  const path=join(project,'openai-narrative.json');
  const digest=hash([question,choices,run.id,approve]);
  const {prior,grant}=await checkGrant(board,approve,signal);
  if(existsSync(path)) {
    const old=read(path);
    if(old.status!=='completed') return {winner:first,mode:'local-pending',calls:0};
    if(old.digest!==digest) return {winner:first,mode:'local-limit',calls:0};
    requireThat(old.provider==='openai' && old.images===0 && choices.includes(old.winner),
      'invalid_cached_judgement');
    return {...old,calls:0,mode:'cached'};
  }
  const limits={microUsd:prior.limit-prior.totalMicroUsd,turns:1,tools:0,outputTokens:400};
  if(limits.microUsd<=0) return {winner:first,mode:'local-limit',calls:0};
  const apiKey=keyForViteCut('keychain');
  const {openaiProvider}=await import('../../.local/pi/packages/ai/dist/providers/openai.js');
  let account;
  try {
    account=supportedAccount(await listAccount(apiKey,signal),openaiProvider().getModels());
  } catch(e) {
    signal?.throwIfAborted();
    if(e.message==='fetch failed' || e.name==='TimeoutError' || e.code==='openai_key_unavailable' ||
      /^models_http_\d+$/.test(e.code)) return {winner:first,mode:'local-unavailable',calls:0};
    throw e;
  }
  if(!account.length) return {winner:first,mode:'local-unavailable',calls:0};
  const backend=await models({ids,projectId:grant.projectId,fingerprints:grant.fingerprints,
    visionIds:[],limits,mode:'economy'},{provider:'openai',apiKey,account,
    approval:{...grant,images:[],maxMicroUsd:limits.microUsd}});
  let chosen;
  try {chosen=backend.choose('plan',limits.microUsd);}
  catch(e) {
    if(e.code==='budget_exhausted') return {winner:first,mode:'local-limit',calls:0};
    if(e.code==='model_unavailable') return {winner:first,mode:'local-unavailable',calls:0};
    throw e;
  }
  const {model,reserve}=chosen;
  const fresh=await checkGrant(board,approve,signal);
  requireThat(fresh.prior.totalMicroUsd===prior.totalMicroUsd && fresh.prior.limit===prior.limit,'selection_changed');
  signal?.throwIfAborted();
  const pending={digest,model:model.id,status:'pending',reserve,provider:'openai',images:0};
  writeFileSync(path,JSON.stringify(pending),{flag:'wx',mode:0o600,flush:true});
  let report;
  try {
    const reply=await backend.call(model,{messages:[
      {role:'system',timestamp:Date.now(),content:system},
      {role:'user',timestamp:Date.now(),content:JSON.stringify(question)}]},'plan',1,signal);
    const usage=checkReply(reply,model,false);
    requireThat(usage.microUsd<=reserve,'outcome_unknown');
    report={...pending,status:'completed',...interpretReply(reply,choices,first),
      calls:1,usage,totalMicroUsd:prior.totalMicroUsd+usage.microUsd};
  } catch {
    // A timeout can still have been billed. Keep the reservation and
    // prevent a second attempt, while preserving the local edit.
    signal?.throwIfAborted();
    return {winner:first,mode:'local-outcome-unknown',calls:1,reserve};
  }
  writeJournal(path,report);
  return report;
}
