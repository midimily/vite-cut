import assert from 'node:assert/strict';
import { execFileSync,spawnSync } from 'node:child_process';
import { copyFileSync,readFileSync,mkdirSync,mkdtempSync,renameSync,writeFileSync } from 'node:fs';
import { dirname,join,resolve } from 'node:path';
import { openMediaIndex } from '../../packages/media-index/index.mjs';
import { runDirector } from '../../packages/agent/director.mjs';
import { draft,revise } from '../../packages/drafts/index.mjs';
import { macBuild,playback } from '../../packages/drafts/engine.mjs';
import { makeAssets,sha256 } from './media.mjs';
import { checkMovie,compareMovies } from './draft-media.mjs';

if (process.argv[2]==='interrupt') {
  const opts=JSON.parse(process.argv[3]);
  await draft('apply',{...opts,afterSave:()=>process.exit(73)});
  throw new Error('未模拟进程退出');
}

const full=process.argv.includes('--export');
const dir=full?macBuild():resolve('.local/runs');
mkdirSync(dir,{recursive:true});
const project=mkdtempSync(join(dir,'review-'));
console.log(project);
const paths=makeAssets(project);
// Deliberately trim both ends. The wire layer computes key positions from
// the pre-batch length, so a 30s source would mask a misplaced key.
paths.bed=join(project,'long.wav');
execFileSync(process.env.FFMPEG || 'ffmpeg',['-nostdin','-n','-v','error','-f','lavfi','-i',
  'sine=frequency=220:sample_rate=48000:duration=34','-c:a','pcm_s16le',paths.bed]);
paths.C=join(project,'c.mp4');
execFileSync(process.env.FFMPEG || 'ffmpeg',['-nostdin','-n','-v','error','-f','lavfi','-i',
  'color=c=0x18A649:s=360x640:r=30:d=16','-c:v','libx264','-pix_fmt','yuv420p',paths.C]);
for (const [id,name] of [['clip','dialogue.mov'],['photo','portrait-v1.heic']]) {
  paths[id]=join(project,name);
  copyFileSync(join('.local/analysis-fixture',name),paths[id]);
}
const ids=['clip','photo','bed','A','B','C'];
const common={project,ids};
const index=openMediaIndex(project);
for(const id of ids) await index.register(id,paths[id]);
const scope=index.select(ids);
const {stats}=await scope.build();
assert.deepEqual(stats.issues,[]);
const [line]=await scope.query({type:'dialogue',text:'一家人'});
const [still]=await scope.query({type:'photo'});
const [bed]=await scope.query({type:'audio',assetId:'bed'});
const shots=await scope.query({type:'shot'});
index.close();
function shot(id,range,frames,reason) {
  const event=shots.find(s=>s.assetId===id && s.sourceUs[0]<=range[0] && s.sourceUs[1]>=range[1]);
  assert.ok(event,'缺少完整镜头 '+JSON.stringify(shots.map(s=>[s.assetId,s.sourceUs])));
  return {assetId:id,evidenceId:event.id,sourceUs:range,timelineFrames:frames,reason,keepSourceAudio:false};
}
const clip=shot('A',[5000000,11000000],[180,360],'用移动的蓝色镜头承接对白');
const plan={
  schemaVersion:2,baseRevision:0,timeline:{width:1080,height:1920,fpsNum:30,fpsDen:1,durationFrames:900},
  decisions:[
    {assetId:'clip',evidenceId:line.id,sourceUs:[0,6000000],timelineFrames:[0,180],
      reason:'保留一家人整句及前后停顿',keepSourceAudio:true},
    clip,shot('B',[1000000,15000000],[360,780],'橙色长镜头保持运动连续'),
    {assetId:'photo',evidenceId:still.id,sourceUs:null,timelineFrames:[780,900],
      reason:'结尾停留四秒，检查竖图方向',keepSourceAudio:false}],
  bgm:{assetId:'bed',evidenceId:bed.id,sourceUs:[2000000,32000000],timelineFrames:[0,900],
    reason:'对白前压低校准音，结束后恢复',bgmGainDb:[[0,-8],[21,-8],[29,-20],[153,-20],[179,-8]]},
  lockedRanges:[[30,153]],
};
const simulate=plan=>({turn})=>turn===1?{name:'search',args:{type:'dialogue',text:'一家人'}}:
  {name:'submit',args:{json:JSON.stringify(plan)}};
const first=await runDirector({...common,brief:'剪成三十秒竖片，保留一家人这句原声，蓝色接橙色，最后放竖图。',keep:[line.id],simulate:simulate(plan)});
assert.equal(first.status,'completed',JSON.stringify(first.steps));
const a={...common,runId:first.id};
const summary=await draft('inspect',a);
assert.equal(summary.changes.length,4);
await assert.rejects(draft('apply',{...a,confirm:'incorrect'}),/确认不匹配/);
a.confirm=summary.confirmation;
const initial=await draft('apply',a);
assert.deepEqual(await draft('apply',a),initial);
const hash=sha256(initial.file);
console.log('已保存首版');
const report={paidCalls:0,model:'simulated',engine:'native',versions:[]};
async function review(v,plan,cancel=false) {
  const root=dirname(v.review);
  const card=JSON.parse(readFileSync(v.review));
  assert.equal(card.shots.length,4);
  assert.deepEqual(card.shots[0].dialogue.find(e=>e.required).timelineFrames,[30,153]);
  assert.ok(readFileSync(v.page,'utf8').includes('必保对白'));
  for (const {preview} of card.shots) assert.equal(readFileSync(join(root,preview.file)).toString('ascii',1,4),'PNG');
  const data={previewFrames:card.shots.map(s=>s.preview.frame),changes:card.changes.map(c=>c.index+1),
    edits:v.operations.filter(o=>o.tool==='edit_apply').length,save:v.operations.at(-1).state};
  report.versions.push(data);
  if(!full) return;
  const mac=await playback(root);
  assert.equal(mac.duration,30);
  assert.deepEqual(mac.samples,data.previewFrames);
  assert.equal(mac.tracks,2);
  data.mac=mac;
  const params={...common,revision:v.revision};
  if (cancel) {
    const c=new AbortController();
    const stopped=await draft('export',{...params,signal:c.signal,onJob:()=>c.abort()});
    assert.equal(stopped.state,'cancelled');
    data.cancellation=stopped.state;
  }
  const task=await draft('export',params);
  assert.equal(task.state,'done');
  assert.equal(readFileSync(v.page,'utf8').match(/<video /g).length,v.parent?2:1);
  assert.deepEqual(await draft('export',{...params,onJob:()=>assert.fail('重复导出')}),task);
  console.log(task.output);
  data.decoded=checkMovie(task.output,paths.clip,plan);
  console.log(data.decoded);
}
await review(initial,first.plan,true);

const parent={...common,revision:1};
const missing=await revise({...parent,brief:'换成笑脸特写',simulate:()=>'没有可核实的笑脸，请补充候选。'});
assert.equal(missing.status,'needs_input');
await assert.rejects(draft('inspect',{...common,runId:missing.id,allowedFrames:[180,360]}),/尚未完成/);
const revised=structuredClone(plan);
revised.baseRevision=1;
revised.decisions[1]=shot('C',[5000000,11000000],[180,360],'按审片意见只将蓝色换成绿色');
const second=await revise({...parent,brief:'只把第六到十二秒的蓝色换成绿色，别动对白和其他镜头。',simulate:simulate(revised)});
assert.equal(second.parentId,first.id);
assert.equal(second.status,'completed',JSON.stringify(second.steps));
const b={...common,runId:second.id,allowedFrames:[180,360]};
await assert.rejects(draft('inspect',{...b,allowedFrames:[181,360]}),/超出/);
const diff=await draft('inspect',b);
assert.deepEqual(diff.changes.map(c=>c.index),[1]);
b.confirm=diff.confirmation;
await assert.rejects(draft('apply',{...b,allowedFrames:[160,361]}),/确认不匹配/);
renameSync(paths.C,paths.C+'.offline');
try { await assert.rejects(draft('apply',b),/ENOENT|不在|素材|原片/); }
finally { renameSync(paths.C+'.offline',paths.C); }
const child=spawnSync(process.execPath,[import.meta.filename,'interrupt',JSON.stringify(b)],{encoding:'utf8',timeout:90000});
assert.equal(child.status,73,child.stderr);
const pending=await draft('status',common);
assert.ok(pending.pending && pending.active.version===initial.version);
const changed=await draft('recover',common);
assert.equal(changed.revision,2);
assert.equal(changed.operations.at(-1).state,'recovered');
assert.equal(changed.operations.length,2);
assert.deepEqual((await draft('recover',common)).active,changed);
assert.equal(sha256(initial.file),hash);
await assert.rejects(draft('apply',a),/草稿不符|stale/);
await assert.rejects(draft('undo',{...common,revision:1}),/版本/);
await review(changed,revised);
if (full) report.comparison=compareMovies(join(dirname(initial.review),'output.mp4'),
  join(dirname(changed.review),'output.mp4'),join(dirname(changed.review),'shot-4.png'));
const undone=await draft('undo',{...common,revision:2});
assert.equal(undone.revision,3);
assert.equal(undone.version,initial.version);
assert.equal(sha256(undone.file),hash);
await assert.rejects(draft('apply',b),/stale/);
const branch=await revise({...common,revision:3,brief:'撤销后重新核对这处换镜。',simulate:simulate({...revised,baseRevision:3})});
assert.equal(branch.status,'completed');
assert.equal((await draft('inspect',{...b,runId:branch.id})).revision,3);
report.undo={revision:3,originalUnchanged:true,staleRejected:true,branchValidated:true};
writeFileSync(join(project,'checks.json'),JSON.stringify(report,null,2)+'\n');
console.log('换镜、恢复、撤销与旧版本拦截通过',report.comparison??'未导出');
