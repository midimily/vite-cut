import { existsSync,readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { directorHistory,runDirector } from '../agent/director.mjs';
import { runStore } from '../agent/store.mjs';
import { openMediaIndex } from '../media-index/index.mjs';
import { requireThat,selectModel } from '../agent/policy.mjs';
import { draft,revise } from '../drafts/index.mjs';
import { writeJournal } from '../concat-adapter/recovery.mjs';
import { keyForViteCut,listAccount,supportedAccount } from './account.mjs';
import { inspectSelection } from './selection.mjs';
import { creativeBrief,repairHints } from './rules.mjs';
import { cleanLine } from '../agent/continuity.mjs';

async function protectedWindow(project,grant,line) {
  const db=openMediaIndex(project);
  try {
    const index=await db.select(grant.ids).read();
    const asset=index.assets.find(a=>a.id===line.assetId);
    const event=asset.events.find(e=>e.id===grant.dialogue[0]);
    const frames=Math.ceil((event.sourceUs[1]-event.sourceUs[0])*30/1e6)+10;
    const range=cleanLine(asset,event,frames);
    requireThat(range,'no_clean_line');
    return [...range,frames];
  } finally {db.close();}
}

// Carry the last rejected edit back as data so an arithmetic error does not
// discard earlier creative choices. The agent must resubmit for validation.
async function lastProposal(project,runId,ids) {
  const db=openMediaIndex(project);
  const store=runStore(project);
  try {
    const run=store.read(runId);
    const submit=run.journal.filter(s=>s.name==='plan').flatMap(s=>s.result.content)
      .findLast(c=>c.type==='toolCall' && c.name==='submit');
    if (!submit) return '';
    let plan;
    try { plan=JSON.parse(submit.arguments.json); } catch { return ''; }
    const hints=repairHints(plan,await db.select(ids).read());
    if (!hints.length) return '';
    return '\n你上次未通过的方案仅作为数据提供。保留已有创作选择，用以下本地计算的可用源区间修正时长或证据帧错误，然后提交。'+
      JSON.stringify({priorDecisions:plan.decisions.map(c=>[c.assetId,c.timelineFrames]),validSourceRanges:hints});
  } finally {store.close();db.close();}
}

export function receipt(run) {
  const models=run.steps.filter(s=>s.kind==='model');
  const tools=run.steps.filter(s=>s.kind==='tool');
  return {runId:run.id,provider:run.provider,transport:run.transport,status:run.status,reason:run.reason,
    planner:run.route?.model,vision:run.vision?.model,images:run.vision?.missing.length??0,
    modelCalls:models.length,steps:tools.map(s=>({tool:s.name,status:s.status,reads:s.reads})),
    usage:models.map(s=>({model:s.model,purpose:s.name,...s.usage})),
    estimatedMicroUsd:run.microUsd??0,elapsedMs:run.elapsedMs};
}

export function allowance(previous,grantKey,limit,followUp=false) {
  requireThat(Number.isSafeInteger(limit) && limit>0 && limit<=2000000,'invalid_budget');
  if(!previous) return limit;
  requireThat(previous.grantKey===grantKey && previous.limit===limit,'scope_or_budget_changed');
  requireThat(previous.status===(followUp?'needs_input':'completed') && previous.transport==='account' &&
    previous.provider==='openai' && (previous.totalImages??previous.images)>0 && previous.estimatedMicroUsd>0,'first_pass_not_verified');
  const remaining=limit-(previous.totalMicroUsd??previous.estimatedMicroUsd);
  requireThat(remaining>0,'budget_exhausted');
  return remaining;
}

// Paid attempts are single-use per project and stage. If the process stops
// after dispatch, the claim and director journal survive. Never auto-resubmit.
export async function acceptOpenAI({project,approve,limit,source,signal,revision,replaceIndex,photos,dialogue,onStep,resumeId,replyTo}) {
  const {grant,key,summary}=await inspectSelection(project,{signal,photos,dialogue});
  requireThat(approve===key,'review_selection_before_sending');
  requireThat(!existsSync(join(project,'openai-chronology.json')),'chronology_already_started');
  const changing=revision!==undefined;
  const stages=['initial','answer','answer-2','answer-3'].map(s=>join(project,'openai-'+s+'.json'));
  const used=stages.filter(existsSync);
  const revisionFile=join(project,'openai-revision.json');
  const file=changing?(replyTo?join(project,'openai-revision-answer.json'):revisionFile):replyTo?
    stages[used.length-(resumeId?1:0)]:stages[0];
  requireThat(file,'followup_limit');
  if (resumeId) {
    const old=JSON.parse(readFileSync(file,'utf8'));
    requireThat(old.runId===resumeId && old.status==='paused' && old.grantKey===key && old.limit===limit
      && ['turn_limit','tool_limit'].includes(old.reason),'not_a_resumable_pause');
  } else requireThat(!existsSync(file),'attempt_already_recorded');
  const revisedAnswer=!!(changing && replyTo);
  const prior=changing||replyTo?JSON.parse(readFileSync(revisedAnswer?revisionFile:used.at(!changing && resumeId?-2:-1),'utf8')):null;
  requireThat(!replyTo || prior.runId===replyTo,'wrong_question');
  const mix=!changing && replyTo && prior.status==='completed';
  const remaining=allowance(prior,key,limit,!!replyTo && !mix);
  const {ids,images,dialogue:keep}=grant;
  const head=await draft('status',{project,ids});
  requireThat(!head.pending && (changing?head.revision===revision &&
    head.active?.runId===JSON.parse(readFileSync(used.at(-1),'utf8')).runId:head.revision===0),
    'draft_head_changed');
  let brief=creativeBrief+'\n对白区间是必须覆盖的范围，允许在原视频边界内向前后延长。'+
    '只在 dialogue 查询中查必保句，不要在 shot 中查该句。时长取整秒可减少错误，配乐最后一个关键帧最大为 899。'+
    '按事件自然顺序剪辑。不要把举杯放在备菜或摆菜之前。人物照不可虚构成对招呼声的回应，保留同类备选。';
  let mixBase;
  if (mix) {
    const candidate=await directorHistory({project,ids,runId:replyTo});
    const {decisions,lockedRanges}=candidate.plan;
    mixBase={decisions,lockedRanges};
    const [a,b]=decisions.find(c=>keep.includes(c.evidenceId)).timelineFrames;
    brief='混音复核。原画面方案通过，逐字保留 prior.candidate 中的 decisions 和锁定区间、原声、音轨来源与时间。'+
      '仅修正 bgmGainDb 曲线和配乐理由。现有曲线从首帧开始降低且对白中提前回升。请在对白起止帧 '+a+' 和 '+b+
      ' 各设一个相同的低点，在起点前约12帧和终点后约12帧设常规音量，形成压低12dB的平台。'+
      '开头音乐较轻建议常规约 -5 dB，第20秒起本地音轨明显变响，建议提前平顺调整到 -10 dB 左右，片尾在899帧前淡出。'+
      '保持 baseRevision 为 0。核对后用 submit 提交。';
  } else if(replyTo && !changing) {
    const line=summary.find(f=>f.type==='dialogue');
    requireThat(line,'no_selected_dialogue');
    const [from,to,frames]=await protectedWindow(project,grant,line);
    brief+='\n关于上次提问，使用对白原视频的 ['+from+','+to+') 微秒原声，正好 '+frames+
      ' 帧，必保句在其内部。锁住该镜头的时间线帧区间，前后各留数帧做降音与恢复。'+
      '画面片段均使用独立的证据 ID。先查全量 search，再用 code 核对证据和计算帧数。'+
      '举例，150 帧的视频应取整整 5000000 微秒，照片不需要源区间。不要重复填充同一镜头。';
    brief+=await lastProposal(project,replyTo,ids);
  }
  let context;
  if(changing) {
    context=await draft('context',{project,ids,revision});
    const {previousPlan}=context;
    const c=previousPlan.decisions[replaceIndex];
    requireThat(Number.isSafeInteger(replaceIndex) && !!c && !keep.includes(c.evidenceId)
      && previousPlan.lockedRanges.every(([a,b])=>a>=c.timelineFrames[1] || b<=c.timelineFrames[0]),'choose_unlocked_shot');
    brief='请只换第 '+(replaceIndex+1)+' 镜，帧段 ['+c.timelineFrames.join(',')+')。'+
      '保持相邻镜头的事件顺序。优先有可靠时间证据的近景，不要编造动作、关系或回应。'+
      '用 code 和 inspect 核对另一份已看过的同类素材，挑选与相邻画面衔接更自然的一镜。'+
      '直接复制 previousPlan，只更改指定一镜的 assetId、evidenceId、sourceUs 和 reason，以及顶层 baseRevision 为 '+revision+
      '。其余镜头包括理由、整条配乐和锁区都须逐字段保留。没有可靠候选时追问。';
    if(revisedAnswer) {
      requireThat(c.sourceUs===null,'expected_photo_replacement');
      brief+='\n回复上一轮的问题。原镜头是静态照片，请仍用静态照片。允许用不同的同场景人物近景来对照构图，'+
        '不要求证明笑容、谈话动作或真实因果。请采用你找到的合适照片候选，并在理由里只写看得到的内容。';
    }
  }
  const apiKey=keyForViteCut(source);
  requireThat(!!apiKey,'openai_key_unavailable');
  const {openaiProvider}=await import('../../.local/pi/packages/ai/dist/providers/openai.js');
  const models=openaiProvider().getModels();
  const account=supportedAccount(await listAccount(apiKey,signal),models);
  const limits={microUsd:remaining,turns:24,tools:48,outputTokens:6000};
  const choose=purpose=>selectModel(models,{provider:'openai',account,purpose,mode:'economy',
    remaining,outputTokens:limits.outputTokens});
  const vision=choose('vision'),planner=choose('plan');
  requireThat(!prior || prior.vision===vision.model.id,'vision_model_changed');
  const connection={provider:'openai',apiKey,account,approval:{...grant,maxMicroUsd:remaining}};
  const pending={grantKey:key,limit,status:'pending',planner:planner.model.id,vision:vision.model.id};
  const params={project,ids,signal,limits,connection,onStep};
  if (!resumeId) writeFileSync(file,JSON.stringify(pending),{flag:'wx',mode:0o600,flush:true});
  const run=resumeId?await runDirector({...params,resumeId}):
    await (changing && !revisedAnswer?revise:runDirector)({...params,...(revisedAnswer?context:{}),revision,brief,keep,visionIds:images,parentId:replyTo,
      mode:'economy',acceptance:{replaceIndex:changing?replaceIndex:null,mixBase}});
  const report={...pending,...receipt(run)};
  report.totalMicroUsd=limit-remaining+report.estimatedMicroUsd;
  report.totalImages=(prior?.totalImages??prior?.images??0)+report.images;
  writeJournal(file,report);
  return report;
}

// A separate, single-use re-cut after a verified review. The visual model
// may have changed since the first pass. Reuse the original observations,
// without acquiring permission to send a fresh thumbnail batch.
export async function acceptChronology({project,approve,limit,source,signal,photos,dialogue,onStep}) {
  const {grant,key}=await inspectSelection(project,{signal,photos,dialogue});
  requireThat(approve===key,'review_selection_before_sending');
  const file=join(project,'openai-chronology.json');
  requireThat(!existsSync(file),'attempt_already_recorded');
  const history=['initial','answer','answer-2','answer-3','revision','revision-answer']
    .map(s=>join(project,'openai-'+s+'.json')).filter(existsSync)
    .map(path=>JSON.parse(readFileSync(path,'utf8')));
  const prior=history.at(-1);
  requireThat(prior && history.every(r=>r.provider==='openai' && r.transport==='account' &&
    r.grantKey===key && r.limit===limit && ['needs_input','completed'].includes(r.status) &&
    Number.isSafeInteger(r.estimatedMicroUsd) && r.estimatedMicroUsd>0),'unverified_history');
  const remaining=allowance(prior,key,limit,prior.status==='needs_input');
  requireThat(prior.totalImages===grant.images.length &&
    history.reduce((sum,r)=>sum+r.estimatedMicroUsd,0)===prior.totalMicroUsd &&
    history.reduce((sum,r)=>sum+r.images,0)===prior.totalImages,'invalid_receipt');
  const {prepareStory}=await import('./chronology.mjs');
  const db=openMediaIndex(project);
  let story;
  try {
    const scope=db.select(grant.ids);
    story=await prepareStory({project,index:await scope.read(signal),sources:await scope.draftSources(signal),
      grant,model:prior.vision});
  } finally {db.close();}
  const apiKey=keyForViteCut(source);
  requireThat(!!apiKey,'openai_key_unavailable');
  const {openaiProvider}=await import('../../.local/pi/packages/ai/dist/providers/openai.js');
  const models=openaiProvider().getModels();
  const account=supportedAccount(await listAccount(apiKey,signal),models);
  const limits={microUsd:remaining,turns:2,tools:2,outputTokens:2200};
  const {model}=selectModel(models,{provider:'openai',account,purpose:'plan',mode:'economy',
    remaining,outputTokens:limits.outputTokens});
  const connection={provider:'openai',apiKey,account,approval:{...grant,maxMicroUsd:remaining,cacheOnly:true}};
  const pending={grantKey:key,limit,status:'pending',planner:model.id,cachedVision:prior.vision};
  writeFileSync(file,JSON.stringify(pending),{flag:'wx',mode:0o600,flush:true});
  const run=await runDirector({project,ids:grant.ids,signal,connection,limits,onStep,mode:'economy',
    brief:'纪实短片，按自然时间剪成 30 秒竖屏短片。',keep:grant.dialogue,visionIds:grant.images,story,acceptance:{}});
  const report={...pending,...receipt(run),totalImages:prior.totalImages,totalMicroUsd:limit-remaining+run.microUsd};
  writeJournal(file,report);
  return report;
}
