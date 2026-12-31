// Only synthetic calibration media and named fixtures from the pinned commit.
// No user library, model API, network client or desktop project is opened.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { prepare } from './analysis-fixture.mjs';
import { modelFile } from '../../scripts/whisper.mjs';
import { openMediaIndex } from '../../packages/media-index/index.mjs';
import { analysisSession, readEvidence } from '../../packages/concat-adapter/analysis.mjs';
import { verifyNative } from '../../packages/concat-adapter/native.mjs';
import { reviewIndex } from '../../packages/agent/director-probe.mjs';
import lock from '../../upstreams.lock.json' with {type:'json'};

const root=resolve(import.meta.dirname,'../..');
const fixture=join(root,'.local/analysis-fixture');
const runs=join(root,'.local/runs');
mkdirSync(runs,{recursive:true});
const dir=mkdtempSync(join(runs,'index-'));
const {paths}=prepare(fixture);
const {commit,localHint}=lock.sources.concat;
const report={platform:process.platform+'-'+process.arch,node:process.version,concat:commit,
  worker:verifyNative(join(root,'.local/analysis'),'analysis').binarySha256};
function pinned(name) {
  const file=join(dir,name.split('/').at(-1));
  const data=execFileSync('git',['-C',resolve(process.env.CONCAT_ROOT ?? localHint),'show',commit+':src/crates/'+name],{
    maxBuffer:32*1024*1024,env:{...process.env,GIT_NO_LAZY_FETCH:'1'},
  });
  writeFileSync(file,data,{flag:'wx'});
  return file;
}
function ff(...args) {
  return execFileSync(process.env.FFMPEG||'ffmpeg',['-nostdin','-loglevel','error',...args]);
}
function dimensions(jpeg) {
  const raw=execFileSync(process.env.FFPROBE||'ffprobe',
    ['-v','error','-of','json','-show_entries','stream=width,height','pipe:0'],{input:jpeg});
  const [{width,height}]=JSON.parse(raw).streams;
  return [width,height];
}
const files={clip:join(dir,'clip.mov'),bed:paths.clock,
  vfr:pinned('concat-media/fixtures/vfr-still-screen.mp4'),
  still:join(dir,'portrait.jpg'),heic:join(fixture,'portrait-v1.heic'),pq:join(dir,'rotated.mp4')};
copyFileSync(paths.dialogue,files.clip);
// EXIF IFD0, Orientation=6 on the synthetic landscape chart. Test the stored
// dimensions and actual decoded preview independently for both formats.
const chart=ff('-i',paths.cuts,'-frames:v','1','-c:v','mjpeg','-f','image2pipe','pipe:1');
const exif=Buffer.from('ffe1002245786966000049492a0008000000010012010300010000000600000000000000','hex');
writeFileSync(files.still,Buffer.concat([chart.subarray(0,2),exif,chart.subarray(2)]));
if (!existsSync(files.heic)) execFileSync('/usr/bin/sips',['-s','format','heic',files.still,'--out',files.heic]);
const pq=join(dir,'pq.mp4');
ff('-f','lavfi','-i','testsrc2=size=320x180:rate=30:duration=1','-c:v','libx264','-pix_fmt','yuv420p',
  '-color_primaries','bt2020','-colorspace','bt2020nc','-color_trc','smpte2084',pq);
ff('-i',pq,'-c','copy','-metadata:s:v:0','rotate=90',files.pq);

let db=openMediaIndex(dir);
for(const [id,path] of Object.entries(files)) await db.register(id,path);
db.close();
// Exit without shutdown hooks or clean cancellation. Only completed stages
// should be durable when the next host opens the project.
const worker=spawnSync(process.execPath,['--input-type=module','-e',`
  import {openMediaIndex} from './packages/media-index/index.mjs';
  const db=openMediaIndex(process.argv[1]);
  await db.select(['clip']).build({onEvent(e) {
    if(e.action==='shots' && e.status==='completed') process.exit(73);
  }});
`,dir],{cwd:root,timeout:60000});
assert.equal(worker.status,73,String(worker.stderr));
assert.ok(!readdirSync(join(root,'.local')).some(name=>name.startsWith('analysis-job-'+worker.pid+'-')));
db=openMediaIndex(dir);
assert.equal(db.history()[0].status,'interrupted');
const all=db.select('all');
await db.register('excluded',paths.silent);
const resumed=await all.build();
assert.deepEqual(resumed.stats.issues,[]);
assert.equal(resumed.index.assets.length,6);
assert.ok(!JSON.stringify(resumed.index).includes(dir));
await assert.rejects(all.query({assetId:'excluded'}),/范围/);
const resumedClip=resumed.stats.executed.filter(r=>r.assetId==='clip').map(r=>r.action);
assert.deepEqual(resumedClip,['vad','whisper','beats']);
const warm=await all.build();
assert.deepEqual(warm.index,resumed.index);
assert.equal(warm.stats.executed.length,0);
const sql=new DatabaseSync(join(dir,'.vite-cut-index/index.sqlite'));
// The test owns a freshly generated, isolated database.
sql.exec('DELETE FROM cache');
sql.close();
const cold=await all.build();
assert.deepEqual(cold.index,resumed.index);
report.cache={coldStages:cold.stats.executed.length,resumedClip,warmStages:warm.stats.executed.length,
  interruptedMatchesFull:true};
report.inputs=Object.fromEntries(cold.index.assets.map(a=>[a.id,a.fingerprint]));
const [line]=await all.query({assetId:'clip',text:'一家人'});
assert.equal(line.type,'dialogue');
const {frame,audio}=await all.preview(line.id);
assert.equal(frame.atUs,line.frameUs[0]);
assert.equal(audio.startUs,line.sourceUs[0]);
assert.equal(audio.samples,Math.floor((line.sourceUs[1]-line.sourceUs[0])*16000/1e6));
assert.equal(audio.wav.length,44+2*audio.samples);
writeFileSync(join(dir,'dialogue.wav'),audio.wav);
writeFileSync(join(dir,'dialogue.jpg'),frame.jpeg);
report.dialogue={sourceUs:line.sourceUs,frameUs:frame.atUs,pts:frame.pts,samples16k:audio.samples,
  wordTimesExact:line.data.wordTimesExact};
const [beat]=await all.query({assetId:'bed',type:'beat'});
const beatAudio=(await all.preview(beat.id)).audio;
assert.ok(beatAudio.startUs<=beat.atUs && beatAudio.startUs+beatAudio.samples*1e6/16000>beat.atUs);
report.firstBeatUs=beat.atUs;
const [vfr]=await all.query({assetId:'vfr',type:'shot'});
const held=(await all.preview(vfr.id,{atUs:1000000})).frame;
const changed=(await all.preview(vfr.id,{atUs:2000000})).frame;
assert.equal(held.atUs,266667);
assert.equal(changed.atUs,2000000);
assert.notDeepEqual(held.jpeg,changed.jpeg);
report.vfr={requestedUs:[1000000,2000000],displayedUs:[held.atUs,changed.atUs],pts:[held.pts,changed.pts]};
// Compare every decoded PTS with an independent demuxer. There is a long
// hold and the final frame has a different interval from the first frames.
const irregular={assetId:'irregular',file:pinned('concat-media/fixtures/heavy-average-vfr.mp4')};
const {results:{timestamps}}=await analysisSession([irregular])('irregular',['timestamps']);
const independent=JSON.parse(execFileSync(process.env.FFPROBE||'ffprobe',
  ['-v','error','-of','json','-select_streams','v:0','-show_entries','frame=best_effort_timestamp_time',irregular.file],
)).frames.map(f=>Math.round(Number(f.best_effort_timestamp_time)*1e6));
assert.equal(independent.length,25);
assert.deepEqual(timestamps.frameUs,independent);
const hold=await readEvidence(irregular,'picture',{atUs:500000});
assert.equal(hold.atUs,independent.findLast(t=>t<=500000));
report.vfr.irregular={matchedPts:independent.length,requestedUs:500000,displayedUs:hold.atUs};
report.orientation={};
for(const assetId of ['still','heic','pq']) {
  const [item]=await all.query({assetId});
  const p=await all.preview(item.id);
  const size=dimensions(p.jpeg??p.frame.jpeg);
  assert.deepEqual(size,[180,320]);
  if (assetId==='pq') assert.equal(p.frame.hdrSource,true);
  else assert.deepEqual([p.photo.pixelWidth,p.photo.pixelHeight,p.photo.orientation],[320,180,6]);
  report.orientation[assetId]={preview:size,...(p.photo?{orientation:p.photo.orientation}:{hdrTag:p.frame.hdrSource})};
}
const review=await reviewIndex(all,'clip','bed');
assert.deepEqual(review.review.blocked.map(b=>b.atUs),[2000000,4000000]);
assert.ok(review.review.blocked.every(b=>b.overlaps.includes(line.id)));
assert.deepEqual(review.review.candidates.map(c=>c.atUs),[6000000]);
const locked=await reviewIndex(all,'clip','bed',{locks:[[5500000,6500000]]});
assert.equal(locked.review.status,'no_safe_cut');
report.review={pi:review.pi,implementation:review.implementation,
  blockedUs:review.review.blocked.map(c=>c.atUs),candidateUs:review.review.candidates[0].atUs,
  nearestBeatOffsetUs:review.review.candidates[0].nearestBeat.offsetUs,locked:locked.review.status};
const relinked=join(dir,'moved.mov');
renameSync(files.clip,relinked);
await db.register('clip',relinked,{relocate:true});
await assert.rejects(all.read(),/重新选择/);
const moved=await db.select(['clip']).build();
assert.deepEqual(moved.index.assets[0],resumed.index.assets.find(a=>a.id==='clip'));
assert.equal(moved.stats.executed.length,0);
report.cache.relinkedStages=moved.stats.executed.length;
const alt=await db.select(['clip'],{model:'tiny'}).build();
assert.deepEqual(alt.stats.executed.map(e=>e.action),['whisper']);
const changedModel=alt.index.assets[0].analyses.whisper;
assert.equal(changedModel.status,existsSync(modelFile('tiny'))?'completed':'unavailable');
report.cache.switchToTiny={actions:alt.stats.executed.map(e=>e.action),status:changedModel.status,reason:changedModel.reason};
assert.equal((await db.select(['clip']).build()).stats.executed.length,0);
db.close();

// Two sentences separated by a long pause. Interrupt the recogniser, then
// compare replayed words, timings and event IDs against an uninterrupted job.
const pair=join(dir,'pair.wav');
ff('-i',paths.dialogue,'-filter_complex',
  '[0:a]asplit=2[a][b];[a]apad=pad_dur=8[first];[first][b]concat=n=2:v=0:a=1[out]',
  '-map','[out]','-c:a','pcm_s16le',pair);
db=openMediaIndex(dir);
await db.register('pair',pair);
const interrupt=new AbortController();
await assert.rejects(db.select(['pair']).build({signal:interrupt.signal,onEvent:e=>{
  if (e.status==='range_saved') interrupt.abort();
}}),{name:'AbortError'});
assert.equal(db.history()[0].status,'cancelled');
db.close();
db=openMediaIndex(dir);
const ranges=[];
const resumedPair=await db.select(['pair']).build({onEvent:e=>{
  if (e.status.startsWith('range_')) ranges.push({status:e.status,sourceUs:e.sourceUs});
}});
assert.deepEqual(resumedPair.stats.issues,[]);
assert.deepEqual(ranges.map(x=>x.status),['range_reused','range_saved']);
assert.deepEqual(resumedPair.index.assets[0].analyses.whisper.heardUs,ranges.map(r=>r.sourceUs));
const testSql=new DatabaseSync(join(dir,'.vite-cut-index/index.sqlite'));
testSql.exec('DELETE FROM cache');
testSql.close();
const rebuiltPair=await db.select(['pair']).build();
assert.deepEqual(resumedPair.index,rebuiltPair.index);
assert.equal((await db.select(['pair']).query({text:'一家人'})).length,2);
report.cache.speechResume={ranges,identicalToRebuild:true};
report.inputs.pair=resumedPair.index.assets[0].fingerprint;
db.close();

report.audioOffsets={};
for (const name of ['picture-starts-late.mov','sound-starts-late.mov']) {
  const file=pinned('concat-media/fixtures/'+name);
  const sound=await readEvidence({assetId:'offset',file},'sound',{atUs:200000,endUs:1000000});
  const pcm=new Int16Array(sound.wav.buffer,sound.wav.byteOffset+44,sound.samples);
  const first=pcm.findIndex(n=>Math.abs(n)>1638);
  const onset=Math.round(sound.startUs+first*1e6/16000);
  assert.ok(Math.abs(onset-500000)<1000);
  report.audioOffsets[name]=onset;
}
report.englishVadCounts={};
for(const name of ['bob-neufeld','elizabeth-klett','mark-f-smith','ruth-golding']) {
  const file=pinned('concat-speech/voices/'+name+'.flac');
  const {results:{vad}}=await analysisSession([{assetId:name,file}])(name,['vad']);
  assert.equal(vad.status,'completed');
  assert.ok(vad.speechUs.length>0);
  report.englishVadCounts[name]=vad.speechUs.length;
}
writeFileSync(join(dir,'summary.json'),JSON.stringify(report,null,2)+'\n');
console.log('Mac 索引实测通过',dir);
