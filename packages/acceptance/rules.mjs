import { isDeepStrictEqual as equal } from 'node:util';
import { interval } from '../media-index/contract.mjs';

// Restrict the actual data used by search, inspect and Code Mode. Merely
// telling the planner to ignore the rest would still expose transcripts.
export function narrowEvidence(index,request,model) {
  const allowed=new Set(request.visionIds);
  const prefix='openai/'+model+'/visual-v1/';
  for(const a of index.assets) {
    a.events=a.events.filter(e=>{
      if (a.kind==='audio') return e.type==='audio' || e.type==='beat';
      return allowed.has(e.id) && (e.type==='shot' || e.type==='photo' ||
        (e.type==='dialogue' && request.keep.includes(e.id)));
    });
    for(const e of a.events) {
      e.corrections=[];
      e.inferences=e.inferences.filter(n=>allowed.has(e.id) && n.source.startsWith(prefix));
    }
  }
}

export function creativeChecks(plan,request,check) {
  const {previousPlan,visionIds,acceptance}=request;
  const {width,height,fpsNum,fpsDen,durationFrames}=plan.timeline;
  check(width===1080 && height===1920 && fpsNum===30 && fpsDen===1 && durationFrames===900,'require_900_portrait_frames');
  check(plan.decisions.every(c=>visionIds.includes(c.evidenceId)),'use_only_reviewed_evidence');
  check(plan.decisions.some(c=>!c.sourceUs) && plan.decisions.some(c=>c.sourceUs),'require_photo_and_video');
  check(equal(plan.bgm.timelineFrames,[0,900]) && plan.bgm.bgmGainDb.every(([,gain])=>gain>=-96 && gain<=0),
    'require_full_bed_in_range');
  for (const id of request.keep??[]) {
    const clip=plan.decisions.find(c=>c.evidenceId===id);
    const [a,b]=clip.timelineFrames;
    check(plan.lockedRanges.some(([start,end])=>start<=a && b<=end),'lock_the_dialogue_clip');
    const keys=plan.bgm.bgmGainDb;
    const low=keys.filter(([f])=>f>=a && f<=b);
    const before=keys.findLast(([f])=>f<a);
    const after=keys.find(([f])=>f>b);
    check(before && after && low[0]?.[0]===a && low.at(-1)?.[0]===b &&
      low.every(([,db])=>db<=Math.min(before[1],after[1])-10),
    'hold_bed_down_12dB_with_keys_at_both_dialogue_edges_and_restore_outside');
  }
  if (acceptance.mixBase) {
    check(equal(plan.decisions,acceptance.mixBase.decisions) &&
      equal(plan.lockedRanges,acceptance.mixBase.lockedRanges),'mix_review_preserve_picture_and_locks');
  }
  if (previousPlan) {
    const i=acceptance.replaceIndex;
    const before=previousPlan.decisions[i],after=plan.decisions[i];
    check(interval(before?.timelineFrames,900) && !!after && equal(before.timelineFrames,after.timelineFrames),
      'preserve_cut_positions');
    check(!!after.sourceUs===!!before.sourceUs && after.assetId!==before.assetId &&
      after.keepSourceAudio===before.keepSourceAudio,'replace_one_source_only');
    const restored=structuredClone(plan);
    restored.baseRevision=previousPlan.baseRevision;
    restored.decisions[i]=before;
    check(equal(restored,previousPlan),'preserve_every_other_decision');
  }
}

export const creativeBrief='请根据已复核的证据创作一条 30 秒竖片，1080×1920，30 fps，900 帧。'+
  '先用 code 批量查 shot、photo、audio、dialogue，再用 inspect 复核选中的重要证据。'+
  '画面只选有视觉描述的证据。用镜头内容决定叙事顺序，不凭空推断人物关系、地点或笑脸。'+
  '至少用两段视频和一张照片，给每个镜头具体理由。独立音轨从 0 至 30000000 微秒，时间线 [0,900)，增益在 -96 到 0 dB 之间。'+
  '仅必保对白保留原声，其余视频静音。若有必保对白，完整保留该句并锁定对应帧段，在对白前降低背景声约 12 dB，结束后恢复。'+
  '无必保对白时以画面和节奏构思，不编造对白。用整秒或整帧长度，源区间必须包含证据帧且在镜头内。'+
  '不要用完全部备选画面，给局部换镜保留空间。通过 submit 提交完整计划。';

// At 1x a decision with N frames has a fixed duration. Return a valid
// alternative to the model, never move a confirmed cut behind its back.
export function suggestRange(event,assetDurationUs,frames) {
  if (!Number.isSafeInteger(frames) || frames<1 || frames>900 || !event?.frameUs?.length) return null;
  const span=Math.round(frames*1e6/30),frame=event.frameUs[0];
  const [from,to]=event.sourceUs;
  const speech=event.type==='dialogue';
  const min=Math.max(0,speech?to-span:from,frame-span+1);
  const max=Math.min(assetDurationUs-span,speech?from:to-span,frame);
  if(min>max) return null;
  const at=Math.min(max,Math.max(min,frame-Math.floor(span/2)));
  return [at,at+span];
}

export function repairHints(plan,index) {
  if(!Array.isArray(plan?.decisions)) return [];
  const hints=[];
  for (const c of plan.decisions.slice(0,20)) {
    if(!c || !interval(c.timelineFrames,900)) continue;
    const asset=index.assets.find(a=>a.id===c.assetId);
    const e=asset?.events.find(e=>e.id===c.evidenceId);
    if(!e || !['shot','dialogue'].includes(e.type)) continue;
    const frames=c.timelineFrames[1]-c.timelineFrames[0];
    const sourceUs=suggestRange(e,asset.durationUs,frames);
    if(sourceUs) hints.push({assetId:asset.id,frames,sourceUs});
  }
  return hints;
}
