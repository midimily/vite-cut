import assert from 'node:assert/strict';
import { isDeepStrictEqual as equal } from 'node:util';
import { checkPlan } from '../agent/policy.mjs';
import { hash,interval } from '../media-index/contract.mjs';
import { designSound } from '../routes/sound.mjs';

export function proposal({run,index,revision,base,allowedFrames,reference}) {
  assert.equal(run.status,'completed','候选尚未完成，保留当前草稿');
  assert.equal(run.projectId,index.projectId,'工程不符');
  assert.deepEqual(run.ids,index.assets.map(a=>a.id),'素材范围已改变');
  assert.ok(!!base===(revision>0),'草稿基准缺失');
  const plan=run.plan;
  checkPlan(plan,index,{baseRevision:revision,previousPlan:base?.plan,keep:run.keep});
  if(run.narrative?.route) {
    const {route,shots,id}=run.narrative;
    assert.deepEqual(shots.map(s=>s.assetId),plan.decisions.map(c=>c.assetId));
    assert.deepEqual(route.sound,designSound(plan,index,shots.map(s=>s.stage),id),'环境声来源或保护范围已改变');
  }
  if(run.narrative && reference) {
    checkPlan(plan,index,{baseRevision:revision,previousPlan:reference.plan,keep:reference.keep});
    assert.deepEqual(plan.lockedRanges,reference.plan.lockedRanges);
    assert.deepEqual(plan.bgm,reference.plan.bgm);
    assert.deepEqual(run.ids,reference.ids);
    for(const [i,c] of reference.plan.decisions.entries()) {
      if(c.keepSourceAudio || plan.lockedRanges.some(([a,b])=>a<c.timelineFrames[1] && b>c.timelineFrames[0])) {
        const j=plan.decisions.findIndex(d=>equal(d.timelineFrames,c.timelineFrames));
        assert.deepEqual(plan.decisions[j],c,'叙事候选改变了锁定片段');
        assert.deepEqual(run.presentation[j].keys,reference.presentation[i].keys,'锁定画面的取景已变');
        assert.equal(run.presentation[j].retainedWidth,reference.presentation[i].retainedWidth,'锁定裁框已变');
      }
    }
  }
  const {width,height,fpsNum,fpsDen,durationFrames}=plan.timeline;
  assert.ok([[1080,1920],[1920,1080],[1080,1080]].some(([w,h])=>w===width && h===height)
    && fpsNum===30 && fpsDen===1,'当前 Mac 只支持三种画布和 30 fps');
  assert.ok(plan.bgm.bgmGainDb.every(([,db])=>db<=0 && db>=-96),'配乐增益须在 −96 至 0 dB');
  const changes=[];
  const previous=base?.plan;
  if (previous) {
    assert.ok(interval(allowedFrames,durationFrames),'请指定允许替换的时间线帧区间');
    assert.deepEqual(run.ids,base.ids,'局改不能扩大素材范围');
    assert.ok(base.keep.every(id=>run.keep.includes(id)),'局改不能移除必保对白');
    assert.deepEqual(plan.timeline,previous.timeline,'局改不能改变画布与总时长');
    assert.deepEqual(plan.bgm,previous.bgm,'局改不能改变配乐或增益曲线');
    assert.deepEqual(plan.lockedRanges,previous.lockedRanges,'局改不能改变锁定范围');
    assert.equal(plan.decisions.length,previous.decisions.length,'局改需保留片段数');
  }
  const shots=plan.decisions.map((clip,i)=>{
    const old=previous?.decisions[i];
    const reframed=!!old && !equal(base.presentation?.[i]?.keys,run.presentation?.[i]?.keys);
    if (!equal(clip,old) || reframed) {
      if (old) {
        assert.ok(!base.keep.includes(old.evidenceId),'局改不能改变必保对白');
        assert.deepEqual(clip.timelineFrames,old.timelineFrames,'局改不能移动切点');
        const [start,end]=clip.timelineFrames;
        assert.ok(allowedFrames[0]<=start && end<=allowedFrames[1],'改动超出获准范围');
        assert.ok(previous.lockedRanges.every(([a,b])=>b<=start || a>=end),'改动触及锁定区间');
        assert.equal(clip.sourceUs===null,old.sourceUs===null,'局改须保持素材类型');
        assert.ok(clip.assetId!==old.assetId || !equal(clip.sourceUs,old.sourceUs) ||
          (reframed && run.review && base.presentation && run.presentation),
          '只修改说明或原声不构成换镜');
        assert.equal(clip.keepSourceAudio,old.keepSourceAudio,'换镜不能改变原声开关');
      }
      changes.push({index:i,before:old??null,after:clip});
    }
    const lines=clip.keepSourceAudio?dialogue(index.assets.find(a=>a.id===clip.assetId),clip,run.keep):[];
    const framing=run.presentation?.[i];
    if (run.presentation) assert.equal(framing?.assetId,clip.assetId,'取景记录与素材不符');
    return {number:i+1,kind:clip.sourceUs===null?'image':'video',...clip,dialogue:lines,
      ...(framing?{framing}:{})};
  });
  assert.ok(changes.length,'没有需要应用的差异');
  const summary={runId:run.id,projectId:run.projectId,revision,parent:base?.id??null,
    timeline:plan.timeline,allowedFrames:previous?allowedFrames:null,changes,
    shots,bgm:plan.bgm,lockedRanges:plan.lockedRanges,keep:run.keep,provider:run.provider,
    ...(run.review?{review:run.review}:{}),...(run.narrative?{narrative:run.narrative}:{})};
  return {...summary,confirmation:hash([summary,index.assets.map(a=>[a.id,a.fingerprint])])};
}

// Local 1x, 30 fps projection for review. Preserve the actual speech window
// and any truncation. Do not invent word timings or copy private transcripts.
export function dialogue(asset,clip,keep) {
  const [start,end]=clip.sourceUs;
  const [a,b]=clip.timelineFrames;
  return asset.events.filter(e=>e.type==='dialogue' && e.sourceUs[0]<end && e.sourceUs[1]>start)
    .map(({id,sourceUs:[from,to]})=>{
      const left=Math.max(start,from),right=Math.min(end,to);
      return {evidenceId:id,required:keep.includes(id),clipped:left!==from || right!==to,
        sourceUs:[left,right],timelineFrames:[a+Math.floor((left-start)*30/1e6),
          Math.min(b,a+Math.ceil((right-start)*30/1e6))]};
    });
}
