import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openMediaIndex } from '../packages/media-index/index.mjs';
import { validateAssetIndex, validateEditPlan } from '../packages/edit-plan/index.mjs';
import { whisper } from '../scripts/whisper.mjs';

function setup(t) {
  const root=mkdtempSync(join(tmpdir(),'vite-cut-index-'));
  const calls=[], handles=new Set();
  const file=(name,content=name)=>{
    const path=join(root,name);
    writeFileSync(path,content);
    return path;
  };
  const durationUs=2_000_000;
  const backend={
    runtime:'media-v1',search:'text-v1',photo:'photo-v1',
    async read(a,mode,{atUs}) {
      if (mode==='picture') return {atUs:Math.floor(atUs/500000)*500000};
      return {photo:{pixelWidth:120,pixelHeight:80,orientation:6,width:80,height:120}};
    },
    start: assets=>async (assetId,actions,{model,expected,signal,onEvent,checkpoint,activity})=>{
      const video=assets.find(a=>a.assetId===assetId).extension==='mov';
      const media={durationUs,video:video?{stream:0}:null,audio:{stream:video?1:0}};
      const results={};
      for (const action of actions) {
        signal?.throwIfAborted();
        calls.push({action,activity,assetId});
        onEvent?.({assetId,action,status:'running'});
        const data={
          probe:{}, timestamps:{frameUs:[0,500000,1000000,1500000]},
          shots:{durationUs,shots:[{sourceUs:[0,1000000]},{sourceUs:[1000000,durationUs]}],
            cuts:[{atUs:1000000,kind:'Cut'}],flatChangeCandidatesUs:[]},
          vad:{durationUs,speechUs:[[300000,900000],[1100000,1700000]],pauseCandidatesUs:[[900000,1100000]]},
          whisper:{model,modelSha256:whisper[model],words:[
            {anchorUs:400000,sourceUs:[400000,850000],text:'團'},
            {anchorUs:1100000,sourceUs:[1100000,1500000],text:'圓。'}],
            searchText:'团圆。',wordTimesExact:false,fillerCandidates:[]},
          beats:{durationUs,beats:[{atUs:500000,confidence:0.8,downbeat:false}],tempo:120},
        }[action];
        const record=results[action]={status:'completed',...data};
        await checkpoint?.({action,record,activity:action==='vad'?'saved-VAD':null,fingerprint:expected});
        onEvent?.({assetId,action,status:'completed'});
      }
      return {fingerprint:expected,media,results};
    },
  };
  function open(name='.') {
    const db=openMediaIndex(join(root,name),{backend});
    handles.add(db);
    return db;
  }
  t.after(()=>{
    for(const db of handles) db.close();
    rmSync(root,{recursive:true,force:true});
  });
  return {root,backend,open,close(db){db.close();handles.delete(db);},db:open(),calls,file};
}

test('scope freezes all at selection, with separate IDs for aliases and projects and immediate revocation',async t=>{
  const {db,open,file}=setup(t);
  const path=file('video.mov');
  await db.register('a',path);
  const scope=db.select('all');
  await db.register('b',path);
  assert.deepEqual((await scope.build()).index.assets.map(a=>a.id),['a']);
  const [shot]=await scope.query({type:'shot'});
  await assert.rejects(scope.query({assetId:'b'}),/范围/);
  const other=db.select(['b']);
  assert.equal((await other.build()).stats.executed.length,0);
  await assert.rejects(other.preview(shot.id),/范围/);
  const nested=open('nested');
  await nested.register('a',path);
  const outside=nested.select(['a']);
  assert.equal((await outside.build()).stats.executed.length,6);
  await assert.rejects(outside.preview(shot.id),/范围/);
  assert.throws(()=>db.select([]));
  assert.throws(()=>db.select(['a','a']));
  assert.throws(()=>db.select(['../b']));
  await assert.rejects(scope.build({onEvent:()=>db.revoke('a')}),/撤权/);
  await assert.rejects(scope.preview(shot.id),/撤权/);
  assert.throws(()=>db.select(['a']),/撤权/);
  await db.register('a',path);
  await assert.rejects(scope.read(),/撤权/);
  const restored=db.select(['a']);
  await restored.read();
  open().revoke('a');
  await assert.rejects(restored.read(),/撤权/);
});

test('project reopens, identical move keeps evidence, same-size replacement invalidates it',async t=>{
  const {db,open,file,close,root}=setup(t);
  const original=file('a.mov','first');
  await db.register('a',original);
  const {index}=await db.select('all').build();
  close(db);
  const reopened=open();
  const scope=reopened.select('all');
  assert.deepEqual(await scope.read(),index);
  const dest=join(root,'new.mov');
  renameSync(original,dest);
  await assert.rejects(scope.read(),/重定位/);
  await reopened.register('a',dest,{relocate:true});
  await assert.rejects(scope.read(),/重新选择/);
  const next=reopened.select('all');
  const warm=await next.build();
  assert.deepEqual(warm.index,index);
  assert.equal(warm.stats.executed.length,0);
  file('new.mov','other');
  await assert.rejects(next.query({}),/变化/);
  await assert.rejects(reopened.register('a',dest,{relocate:true}),/摘要/);
  await reopened.register('a',dest);
  const replaced=reopened.select('all');
  assert.equal((await replaced.build()).stats.executed.length,6);
  await assert.rejects(replaced.preview(index.assets[0].events[0].id),/失效/);
});

test('resume completed stages, restore VAD for new weights, retry corrupt stage only',async t=>{
  const {db,root,calls,file}=setup(t);
  await db.register('a',file('v.mov'));
  const scope=db.select('all'), abort=new AbortController();
  await assert.rejects(scope.build({signal:abort.signal,onEvent:e=>{
    if(e.action==='vad' && e.status==='completed') abort.abort();
  }}),{name:'AbortError'});
  assert.equal(db.history()[0].status,'cancelled');
  const {stats,index}=await scope.build();
  assert.deepEqual(stats.executed.map(e=>e.action),['whisper','beats']);
  assert.equal(calls.find(x=>x.action==='whisper').activity,'saved-VAD');
  const changed=await db.select('all',{model:'tiny'}).build();
  assert.deepEqual(changed.stats.executed.map(e=>e.action),['whisper']);
  assert.equal(calls.at(-1).activity,'saved-VAD');
  assert.equal(changed.index.assets[0].analyses.whisper.modelSha256,whisper.tiny);
  assert.deepEqual(await scope.read(),index);
  const sql=new DatabaseSync(join(root,'.vite-cut-index','index.sqlite'));
  sql.prepare('UPDATE cache SET payload=? WHERE key=?').run('broken',index.assets[0].analyses.shots.key);
  sql.close();
  await assert.rejects(scope.read(),/未完成/);
  const repaired=await scope.build();
  assert.deepEqual(repaired.stats.executed.map(e=>e.action),['shots']);
  assert.deepEqual(repaired.index,index);
});

test('preserve raw observations across human and model notes, protect a complete sentence across a pause',async t=>{
  const {db,file}=setup(t);
  await db.register('a',file('video.mov'));
  const scope=db.select('all');
  await scope.build();
  const [line]=await scope.query({text:'团 圆'});
  assert.equal(line.data.raw,'團圓。');
  assert.deepEqual(line.sourceUs,[300000,1700000]);
  assert.equal((await scope.query({type:'cut',rangeUs:[0,1000000]})).length,0);
  assert.equal((await scope.query({type:'cut',rangeUs:[1000000,1000001]})).length,1);
  await assert.rejects(scope.preview(line.id,{atUs:1700000}),/超出/);
  assert.equal((await scope.preview(line.id)).frame.atUs,1000000);
  await scope.annotate(line.id,{origin:'model',source:'test',text:'晚餐'});
  await scope.annotate(line.id,{origin:'human',source:'editor',text:'午餐'});
  const [hit]=await scope.query({text:'午餐'});
  assert.equal(hit.id,line.id);
  assert.deepEqual(hit.matchedBy,['human']);
  assert.deepEqual(await scope.query({text:'晚餐'}),[]);
  const guessed=await scope.query({text:'晚餐',includeInferences:true});
  assert.deepEqual(guessed[0].matchedBy,['model']);
  assert.deepEqual(hit.data,line.data);
  assert.equal(hit.inferences[0].text,'晚餐');
  assert.equal(hit.corrections[0].text,'午餐');
  const view=await scope.read();
  assert.ok(!JSON.stringify(view).includes('video.mov'));
  view.assets[0].events.find(e=>e.id===line.id).data.raw='改写';
  assert.throws(()=>validateAssetIndex(view),/证据 ID/);
});

test('v2 photo duration belongs to the timeline and photo plans reference real source evidence',async t=>{
  const {db,file}=setup(t);
  await db.register('p',file('still.heic'));
  await db.register('b',file('bed.wav'));
  const scope=db.select(['p','b']);
  const {index}=await scope.build();
  const [photo,bed]=index.assets;
  assert.equal(photo.durationUs,null);
  const plan={schemaVersion:2,baseRevision:0,timeline:{width:180,height:320,fpsNum:30,fpsDen:1,durationFrames:45},
    decisions:[{assetId:'p',evidenceId:photo.events[0].id,sourceUs:null,timelineFrames:[0,45],
      keepSourceAudio:false,reason:'合照'}],
    bgm:{assetId:'b',evidenceId:bed.events.find(e=>e.type==='audio').id,sourceUs:[0,1500000],
      timelineFrames:[0,45],bgmGainDb:[[0,-6]],reason:'节奏'},lockedRanges:[]};
  const validate=()=>validateEditPlan(plan,index,{baseRevision:0});
  assert.equal(validate(),plan);
  plan.decisions[0].sourceUs=[0,1500000];
  assert.throws(validate,/image/);
  plan.decisions[0].sourceUs=null;
  plan.decisions[0].evidenceId=plan.bgm.evidenceId;
  assert.throws(validate,/image/);
  plan.decisions[0].evidenceId=photo.events[0].id;
  bed.analyses.vad.stream=3;
  assert.throws(validate,/源流/);
});

test('approved revision protects dialogue, gain, scope and an exact half-open replacement slot',async t=>{
  const {proposal}=await import('../packages/drafts/contract.mjs');
  const {db,file}=setup(t);
  const ids=['video','photo','other','bed'];
  for(const [id,ext] of [['video','mov'],['photo','jpg'],['other','jpg'],['bed','wav']]) {
    await db.register(id,file(id+'.'+ext));
  }
  const {index}=await db.select(ids).build();
  const [video,photo,other,bed]=index.assets;
  const line=video.events.find(e=>e.type==='dialogue');
  const plan={schemaVersion:2,baseRevision:0,timeline:{width:1080,height:1920,fpsNum:30,fpsDen:1,durationFrames:90},
    decisions:[
      {assetId:'video',evidenceId:line.id,sourceUs:[0,2000000],timelineFrames:[0,60],keepSourceAudio:true,reason:'团圆'},
      {assetId:'photo',evidenceId:photo.events[0].id,sourceUs:null,timelineFrames:[60,90],keepSourceAudio:false,reason:'合照'},
    ],bgm:{assetId:'bed',evidenceId:bed.events.find(e=>e.type==='audio').id,sourceUs:[0,2000000],
      timelineFrames:[0,60],bgmGainDb:[[0,-20],[59,-8]],reason:'压低'},lockedRanges:[[0,60]]};
  const base={id:'first',keep:[line.id],ids,plan};
  const changed=structuredClone(plan);
  changed.baseRevision=1;
  Object.assign(changed.decisions[1],{assetId:'other',evidenceId:other.events[0].id});
  const run={id:'second',projectId:index.projectId,status:'completed',ids,keep:[line.id],plan:changed};
  const apply=(allowedFrames=[60,90])=>proposal({run,index,revision:1,base,allowedFrames});
  assert.deepEqual(apply().changes.map(x=>x.index),[1]);
  assert.notEqual(apply().confirmation,apply([55,90]).confirmation);
  assert.throws(()=>apply([61,90]),/超出/);
  run.keep=[];
  assert.throws(()=>apply(),/必保对白/);
  run.keep=[line.id];
  changed.bgm.bgmGainDb[1][1]=-10;
  assert.throws(()=>apply(),/lockedRanges|配乐/);
  changed.bgm.bgmGainDb[1][1]=-8;
  changed.decisions[0].keepSourceAudio=false;
  assert.throws(()=>apply([0,90]),/lockedRanges|dialogue/);
  changed.decisions[0].keepSourceAudio=true;
  run.ids=ids.slice(0,3);
  assert.throws(()=>apply(),/范围/);
});
