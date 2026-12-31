import { randomUUID } from 'node:crypto';
import { openMediaIndex } from '../media-index/index.mjs';
import { hash } from '../media-index/contract.mjs';
import { budgets, checkPlan, Halt, requireThat, same, text } from './policy.mjs';
import { commit, checkReply, models } from './models.mjs';
import { mediaTools } from './tools.mjs';
import { publicRecord, runStore } from './store.mjs';
import { runWorker } from './bridge.mjs';
import { understand } from './vision.mjs';
import { narrowEvidence } from '../acceptance/rules.mjs';
import { storyBrief, presentation } from './continuity.mjs';

const snapshot=index=>hash(index.assets.map(a=>[a.id,a.fingerprint,a.analyses,
  a.events.map(e=>[e.id,e.corrections])]));
const transcript=ctx=>ctx.messages.map(({timestamp,durationMs,...m})=>m);
const cost=record=>record.journal.reduce((n,s)=>n+(s.usage?.microUsd??0),0);
const count=(record,kind)=>record.journal.filter(s=>s.kind===kind).length;
const selection=(r,index)=>r.projectId===index.projectId && same(r.ids,index.assets.map(a=>a.id))
  && r.snapshot===snapshot(index);

// Recheck the scope before showing any past decision. A history lookup never
// causes an external request or resumes an interrupted run.
export async function directorHistory({project,ids,whisperModel,signal,runId}) {
  const db=openMediaIndex(project);
  let store;
  try {
    const index=await db.select(ids,{model:whisperModel}).read(signal);
    store=runStore(project);
    if (runId) {
      const record=store.read(runId);
      requireThat(selection(record.request,index),'selection_changed');
      return publicRecord(record);
    }
    return [...store.recent()].filter(r=>selection(r.request,index)).map(r=>({
      id:r.id,status:r.status,provider:r.provider,transport:r.transport,updated:r.updated??r.created,
      steps:r.journal.length,reason:r.reason,unconfirmed:r.pending?.name??null,
    }));
  } finally { store?.close(); db.close(); }
}

function newRequest(options,index,parent) {
  const {brief,mode='economy',baseRevision=0,previousPlan=null,keep=parent?.request.keep??[],visionIds=[],parentId=null}=options;
  requireThat(text(brief,4096) && ['economy','professional','custom'].includes(mode),'invalid_brief');
  requireThat(Number.isSafeInteger(baseRevision) && baseRevision>=0 && (!!previousPlan===(baseRevision>0)),'invalid_revision');
  // Check every reference before a prior draft is included in a model prompt.
  if (previousPlan) {
    // Undo advances the head while restoring an older, immutable candidate.
    const restored=parent?.status==='completed' && previousPlan.baseRevision<baseRevision
      && same(parent.plan,previousPlan);
    requireThat(previousPlan.baseRevision===baseRevision-1 || restored,'invalid_revision');
    checkPlan({...previousPlan,baseRevision:0},index,{baseRevision:0,keep:[]});
  }
  requireThat(Array.isArray(keep) && keep.length<=16 && keep.every(id=>index.assets.some(
    a=>a.kind==='video' && a.events.some(e=>e.type==='dialogue' && e.id===id))),'required_dialogue_missing');
  requireThat(Array.isArray(visionIds) && visionIds.length<=9 && new Set(visionIds).size===visionIds.length &&
    visionIds.every(id=>index.assets.some(a=>a.events.some(e=>e.id===id && (e.type==='photo'||e.frameUs.length)))),
  'invalid_image_selection');
  if (parent) {
    const followUp=baseRevision===parent.request.baseRevision && same(previousPlan,parent.request.previousPlan);
    const revision=parent.status==='completed' && baseRevision>parent.request.baseRevision && same(previousPlan,parent.plan);
    requireThat(selection(parent.request,index) && ['needs_input','completed'].includes(parent.status)
      && (followUp||revision),'invalid_parent');
  }
  return structuredClone({projectId:index.projectId,ids:index.assets.map(a=>a.id),snapshot:snapshot(index),
    ...(options.story?{story:options.story}:{}),
    ...(options.acceptance?{acceptance:options.acceptance}:{}),
    fingerprints:index.assets.map(a=>a.fingerprint),
    brief,baseRevision,previousPlan,mode,keep,visionIds,limits:budgets(options.limits),parentId});
}

// The scope is created by the host from its own registrations, never from tool
// arguments. Online and simulated calls share this exact dispatch and ledger.
export async function runDirector(options) {
  const {project,ids,signal:external,onStep=()=>{},resumeId,connection,simulate}=options;
  const db=openMediaIndex(project);
  let store;
  try {
    const scope=db.select(ids,{model:options.whisperModel});
    const index=await scope.read(external);
    store=runStore(project);
    const existing=resumeId?store.read(resumeId):null;
    const parentId=existing?existing.request.parentId:options.parentId;
    const parent=parentId?store.read(parentId):null;
    const request=existing?.request??newRequest(options,index,parent);
    requireThat(selection(request,index),'selection_changed');
    const provider=simulate?'faux':connection?.provider;
    const transport=simulate?'simulation':connection?.fixtureFetch?'fixture':'account';
    requireThat(!parent || (parent.provider===provider && parent.transport===transport),'provider_changed');
    const record=existing??{id:randomUUID(),schemaVersion:1,pi:commit,request,provider,transport,
      status:'created',created:Date.now(),journal:[],pending:null,attempts:0,elapsedMs:0};
    requireThat(record.pi===commit && record.provider===provider && record.transport===transport,'provider_changed');
    if (existing) {
      requireThat(!options.brief && !options.parentId && !options.keep && !options.visionIds,'resume_uses_saved_request');
      if (['completed','needs_input','verify_usage'].includes(record.status)) return publicRecord(record);
    }
    store.claim(record);
    const started=Date.now();
    const timeout=AbortSignal.timeout(request.acceptance?600000:180000);
    const signal=external?AbortSignal.any([timeout,external]):timeout;
    try {
      requireThat(!record.pending || provider==='faux','outcome_unknown');
      record.pending=null;
      if (existing && options.limits) {
        const next=budgets({...request.limits,...options.limits});
        requireThat(next.outputTokens===request.limits.outputTokens && next.microUsd>=request.limits.microUsd,
          'budget_changed');
        request.limits=next;
      }
      record.attempts++;
      record.status='running';
      record.reason=null;
      store.save(record);
      const backend=await models(request,connection,simulate);
      const offline=backend.provider==='faux';
      const invoke=await mediaTools();
      record.microUsd=cost(record);
      const planner=backend.choose('plan',request.limits.microUsd);
      const route={model:planner.model.id,provider,reason:planner.reason,catalogue:backend.artifactSha256??null};
      requireThat(!record.route || same(record.route,route),'model_changed');
      record.route=route;
      store.save(record);
      const current=async()=>{
        signal.throwIfAborted();
        const fresh=await scope.read(signal);
        requireThat(selection(request,fresh),'selection_changed');
        return fresh;
      };
      let cursor=0;
      async function step(kind,name,input,dispatch,modelInfo) {
        signal.throwIfAborted();
        const key=hash([kind,name,input]);
        const saved=record.journal[cursor++];
        if (saved) {
          requireThat(saved.key===key && saved.digest===hash(saved.result),'replay_mismatch');
          return structuredClone(saved.result);
        }
        const t=Date.now();
        if (kind==='model') {
          requireThat(count(record,'model')<request.limits.turns,'turn_limit');
          requireThat(cost(record)+modelInfo.reserve<=request.limits.microUsd,'budget_exhausted');
          record.pending={name,model:modelInfo.model.id,reserved:modelInfo.reserve,started:t};
          store.save(record);
        } else requireThat(count(record,'tool')<request.limits.tools,'tool_limit');
        const result=await dispatch();
        const summary={kind,name,elapsedMs:Date.now()-t,digest:hash(result)};
        if (kind==='model') {
          summary.usage=checkReply(result,modelInfo.model,offline);
          summary.model=modelInfo.model.id;
          summary.reason=modelInfo.reason;
          summary.calls=result.content.filter(x=>x.type==='toolCall').map(x=>x.name);
          requireThat(summary.usage.microUsd<=modelInfo.reserve,'outcome_unknown');
          record.pending=null;
        } else {
          summary.status=result.error?'rejected':'ok';
          summary.error=result.error??null;
          summary.items=result.items?.length;
          if (name==='inspect') summary.evidenceId=result.id;
          if (name==='code') summary.reads=result.reads;
        }
        record.journal.push({...summary,key,result});
        record.microUsd=cost(record);
        store.save(record);
        onStep(structuredClone({...summary,runId:record.id}));
        signal.throwIfAborted();
        return structuredClone(result);
      }
      const ask=async (context,purpose='plan',info=planner,identity)=>{
        await current();
        const key=identity??transcript(context);
        return step('model',purpose,[info.model.id,key],()=>backend.call(info.model,context,purpose,
          count(record,'model')+1,signal),info);
      };
      if (request.visionIds.length && !request.story) {
        const vision=backend.choose('vision',request.limits.microUsd);
        await understand({scope,request,record,vision,ask,signal,store});
      }
      const visible=await current();
      // Story mode needs adjacent private speech boundaries for the local solver.
      // Only the explicit brief projection and submit tool reach the worker.
      if(request.acceptance && !request.story) narrowEvidence(visible,request,record.vision?.model);
      // Never let an offline demonstration annotate a later live session.
      for (const a of visible.assets) for (const e of a.events) {
        e.inferences=e.inferences.filter(note=>
          (!note.source.startsWith('faux/') || offline) &&
          (!note.source.startsWith('fixture/') || transport==='fixture'));
      }
      const evidence=hash(visible.assets.map(a=>a.events.map(e=>[e.id,e.inferences])));
      requireThat(!record.evidence || record.evidence===evidence,'selection_changed');
      record.evidence=evidence;
      let candidate;
      const call=async (name,args)=>{
        requireThat(!candidate,'plan_already_submitted');
        await current();
        const output=await step('tool',name,args,()=>invoke(name,args,{scope,index:visible,request,signal}));
        if (name==='submit' && output.accepted) candidate=checkPlan(output.plan,visible,request);
        return output;
      };
      const {brief,keep,previousPlan,baseRevision}=request;
      const prior=parent?{brief:parent.request.brief,question:parent.question,candidate:parent.plan}:undefined;
      const result=await runWorker({model:planner.model,signal,ask,call,story:!!request.story,
        brief:request.story?storyBrief(request.story,visible):{intent:brief,baseRevision,previousPlan,requiredDialogue:keep,prior}});
      await current();
      requireThat(cursor===record.journal.length,'replay_mismatch');
      record.mcp=result.protocol;
      record.tools=result.tools;
      if (candidate) {
        if(request.story) record.presentation=presentation(candidate,request.story);
        record.plan=candidate;
        record.status='completed';
      } else {
        record.question=result.answer||'请补充可复核的素材或剪辑要求。';
        record.status='needs_input';
      }
    } catch(e) {
      const unknown=record.pending && record.provider!=='faux';
      if (!unknown) record.pending=null;
      record.reason=unknown?'outcome_unknown':signal.aborted?(timeout.aborted?'timeout':'cancelled'):
        e instanceof Halt?e.code:'host_error';
      record.status=unknown?'verify_usage':signal.aborted?'cancelled':
        ['approval_required','model_unavailable','model_changed','budget_exhausted','turn_limit','tool_limit',
          'provider_not_approved'].includes(record.reason)?'paused':'failed';
    } finally {
      record.elapsedMs+=Date.now()-started;
      record.updated=Date.now();
      store.save(record);
    }
    return publicRecord(record);
  } finally { store?.close(); db.close(); }
}
