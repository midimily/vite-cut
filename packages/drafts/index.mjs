import assert from 'node:assert/strict';
import { isDeepStrictEqual as equal } from 'node:util';
import { randomUUID } from 'node:crypto';
import { existsSync,lstatSync,mkdirSync,realpathSync } from 'node:fs';
import { join } from 'node:path';
import { openMediaIndex } from '../media-index/index.mjs';
import { directorHistory,runDirector } from '../agent/director.mjs';
import { runStore } from '../agent/store.mjs';
import { writeJournal } from '../concat-adapter/recovery.mjs';
import { digest } from '../../scripts/whisper.mjs';
import { proposal } from './contract.mjs';
import { projectFile,settingsFile,writeDraft,previews } from './engine.mjs';
import { withDraft } from './store.mjs';
import { exportDraft } from './export.mjs';
import { writeReview } from './review.mjs';
import { memory } from '../review/memory.mjs';
import { styleMemory } from '../craft/memory.mjs';
import { taste } from '../narrative/taste.mjs';

async function files(root) {
  const hashes=[];
  for (const path of [projectFile(root),settingsFile(root)]) {
    assert.ok(lstatSync(path).isFile() && realpathSync(path)===path,'工程路径有变化');
    hashes.push(await digest(path));
  }
  return hashes;
}

async function media(version,sources) {
  for (const [id,m] of Object.entries(version.media)) {
    const s=sources.get(id);
    assert.equal(m.original,s?.file,'原片授权路径已变化');
    const sha=m.path===m.original?s.fingerprint:await digest(m.path);
    assert.equal(sha,m.digest,'取景副本或素材有变化');
  }
}

// The caller is the trusted host. No file path, operation or confirmation
// token is accepted from an agent tool. A proposal is always re-derived.
export async function draft(action,options) {
  const {ids,runId,allowedFrames,confirm,revision,signal,whisperModel}=options;
  const project=realpathSync(options.project);
  const index=openMediaIndex(project);
  const library=join(project,'DirectorDrafts');
  const folder=v=>{
    assert.match(v.id,/^[0-9a-f-]{36}$/);
    const path=join(library,v.id);
    if (existsSync(path)) assert.equal(realpathSync(path),path,'拒绝外部草稿链接');
    return path;
  };
  try {
    const scope=index.select(ids,{model:whisperModel});
    const record=async id=>{
      assert.ok(id,'缺少导演任务 ID');
      return directorHistory({project,ids,whisperModel,runId:id});
    };
    return await withDraft(project,async(state,save)=>{
      const find=id=>state.versions.find(v=>v.id===id);
      const base=find(state.active);
      const result=v=>({revision:state.revision,version:v.id,runId:v.runId,parent:v.parent,
        file:projectFile(folder(v)),review:join(folder(v),'review.json'),page:join(folder(v),'review.html'),operations:v.operations,
        export:v.exports?.at(-1)??null});
      const verify=async v=>{
        const run=await record(v.runId);
        assert.deepEqual(run.plan,v.plan,'已确认计划有变化');
        assert.deepEqual(run.presentation,v.presentation,'已确认取景有变化');
        assert.deepEqual(run.narrative?.route?.sound,v.sound,'环境声方案已改变');
        await media(v,await scope.draftSources());
        if (v.files) assert.deepEqual(await files(folder(v)),v.files,'已保存草稿有外部改动');
      };
      const inspect=async(id,range)=>{
        const run=await record(id);
        const narrative=options.branch==='narrative:'+id;
        assert.equal(!!run.narrative,narrative,'叙事版本与任务不匹配');
        assert.equal(!!run.presentation,narrative || ['chronology','review'].includes(options.branch),'请选择候选对应的分支');
        assert.equal(!!run.review,options.branch==='review','审片候选须使用独立分支');
        let reference=base;
        if(narrative) {
          reference=await withDraft(project,review=>{
            const source=review.versions.find(v=>v.id===run.narrative.reference);
            assert.ok(source && source.runId===run.parentId && (review.active===source.id || state.pending?.runId===id),
              '叙事基准已变化');
            return source;
          },'review');
          await verify(reference);
        }
        if((run.review || narrative) && !state.pending) {
          assert.equal(run.parentId,reference.runId,'审片基准已变化');
          if(run.narrative?.craft) assert.equal(styleMemory(project,run.visionIds).version,
            run.narrative.craft.memory.version,'审美评价已更新，请重新生成候选');
          if(run.narrative?.semantics) assert.equal(taste(project,run.visionIds).version,
            run.narrative.tasteVersion,'版本偏好已更新，请重新生成候选');
          const feedback=memory(project);
          try {
            assert.equal(feedback.profile(run.visionIds).version,(run.review??run.narrative).memoryVersion,'审片意见已更新，请重新生成候选');
          } finally {feedback.close();}
        }
        if (base) {
          await verify(base);
          const store=runStore(project);
          try {
            assert.deepEqual(store.read(id).request.previousPlan,base.plan,'候选依据的草稿不符');
          } finally { store.close(); }
        }
        const view=proposal({run,index:await scope.read(),revision:state.revision,base,allowedFrames:range,reference});
        return {view,run,reference};
      };
      const publish=async v=>{
        const root=folder(v);
        const {view}=await inspect(v.runId,v.allowedFrames);
        assert.equal(view.confirmation,v.confirmation,'待恢复草稿与确认内容不符');
        await verify(v);
        const before=await files(root);
        const images=await previews(root,v);
        assert.deepEqual(await files(root),before,'重开时工程被修改');
        await verify(v);
        v.files=before;
        const op=v.operations.at(-1);
        if (op.state==='pending') op.state='recovered';
        writeJournal(join(root,'review.json'),{...view,version:v.id,
          shots:view.shots.map((shot,i)=>({...shot,preview:images[i],clipId:v.clips[i].id})),
          operations:v.operations});
        writeReview(root,view);
        state.versions.push(v);
        state.active=v.id;
        state.revision++;
        state.pending=null;
        save();
        return result(v);
      };
      if (action==='recover' && state.pending) {
        const v=state.pending;
        assert.deepEqual(v.ids,(await scope.read()).assets.map(a=>a.id),'恢复素材范围不符');
        if (v.snapshot && v.operations.at(-1)?.tool==='project_save') return publish(v);
        // All earlier commands ran only in a disposable private directory.
        state.pending=null;
        save();
        return {abandoned:v.id,revision:state.revision,active:state.active};
      }
      if (action==='discard') {
        assert.ok(state.pending && state.pending.id===options.pendingId,'待处理副本不符');
        assert.deepEqual(state.pending.ids,(await scope.read()).assets.map(a=>a.id),'素材范围不符');
        state.pending=null;
        save();
        return {revision:state.revision,active:state.active};
      }
      if (action==='status' || action==='recover') {
        if (base) await verify(base);
        return {revision:state.revision,active:base?result(base):null,pending:state.pending?.id??null};
      }
      assert.ok(!state.pending,'工程有待核对的操作，请先恢复');
      if (action==='inspect') return (await inspect(runId,allowedFrames)).view;
      if (action==='apply') {
        if (base && base.runId===runId && base.confirmation===confirm) {
          await verify(base);
          return result(base);
        }
        const {view,run,reference}=await inspect(runId,allowedFrames);
        assert.equal(view.confirmation,confirm,'确认不匹配，未写入草稿');
        const sources=await scope.draftSources(signal);
        if(run.narrative) for(const f of run.presentation) {
          const old=reference.presentation.find(p=>p.assetId===f.assetId);
          const m=reference.media[f.assetId];
          if(old && m && equal(old.keys,f.keys) && old.retainedWidth===f.retainedWidth)
            sources.get(f.assetId).prepared={path:m.path,digest:m.digest};
        }
        if (!existsSync(library)) mkdirSync(library,{mode:0o700});
        assert.ok(lstatSync(library).isDirectory(),'草稿目录不能为链接');
        const v={id:randomUUID(),parent:view.parent,runId,ids:run.ids,keep:run.keep,provider:run.provider,
          plan:run.plan,changes:view.changes,confirmation:confirm,allowedFrames:view.allowedFrames,
          presentation:run.presentation,sound:run.narrative?.route?.sound,operations:[],media:{}};
        state.pending=v;
        save();
        await writeDraft({root:folder(v),version:v,base,baseRoot:base && folder(base),sources,save,
          verify:async()=>{ signal?.throwIfAborted(); await verify(v); if(base) await verify(base); },
          afterSave:options.afterSave});
        return publish(v);
      }
      assert.ok(base,'尚无已确认的草稿');
      assert.equal(revision,state.revision,'草稿版本已改变');
      if (action==='context') {
        await verify(base);
        return {baseRevision:state.revision,previousPlan:base.plan,parentId:base.runId,keep:base.keep,ids:base.ids};
      }
      if (action==='undo') {
        const parent=find(base.parent);
        assert.ok(parent,'已经是首版');
        await verify(parent);
        state.active=parent.id;
        state.revision++;
        save();
        return result(parent);
      }
      if (action==='export') {
        await verify(base);
        const root=folder(base);
        const task=await exportDraft({root,version:base,save,verify:()=>verify(base),signal,onJob:options.onJob});
        if (task.state==='done') {
          const parent=find(base.parent);
          const view=proposal({run:await record(base.runId),index:await scope.read(),
            revision:base.plan.baseRevision,base:parent,allowedFrames:base.allowedFrames});
          writeReview(root,view,true,parent?.exports?.at(-1)?.state==='done');
        }
        return task;
      }
      throw new Error('未知草稿操作');
    },options.branch);
  } finally { index.close(); }
}

// Release the writer before the potentially long planning step. A different
// approval or undo invalidates the resulting baseRevision at inspect/apply.
export async function revise(options) {
  const context=await draft('context',options);
  return runDirector({...options,...context});
}
