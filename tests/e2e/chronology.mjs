// Local verification. Do not upload decoded frames or write audio samples.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join,resolve,dirname } from 'node:path';
import { draft } from '../../packages/drafts/index.mjs';
import { playback } from '../../packages/drafts/engine.mjs';
import { openMediaIndex } from '../../packages/media-index/index.mjs';
import { runStore } from '../../packages/agent/store.mjs';
import { checkOrder, compileStory, presentation } from '../../packages/agent/continuity.mjs';
import { checkExport } from './media.mjs';
import { borders } from './borders.mjs';
import { pcm,measureVoice } from './mix.mjs';
import { writeJournal } from '../../packages/concat-adapter/recovery.mjs';
import { analysisSession } from '../../packages/concat-adapter/analysis.mjs';

const project=resolve(process.argv[2]);
const read=path=>JSON.parse(readFileSync(path));
const ids=read(join(project,'outbound.json')).scope;
const receipt=read(join(project,'openai-chronology.json'));
const prior=read(join(project,'openai-revision-answer.json'));
assert.ok(receipt.transport==='account' && receipt.provider==='openai' && receipt.status==='completed');
assert.equal(receipt.images,0);
assert.equal(receipt.grantKey,prior.grantKey);
assert.equal(receipt.totalImages,prior.totalImages);
assert.equal(receipt.totalMicroUsd,prior.totalMicroUsd+receipt.estimatedMicroUsd);
assert.ok(receipt.totalMicroUsd<=receipt.limit && receipt.limit<=2000000);
assert.ok(receipt.modelCalls>=1 && receipt.modelCalls<=2 && receipt.steps.every(s=>s.tool==='submit'));
const main=await draft('status',{project,ids});
assert.equal(main.active.runId,prior.runId);
const opts={project,ids,branch:'chronology'};
const head=await draft('status',opts);
assert.equal(head.active.runId,receipt.runId);
const root=dirname(head.active.review),view=read(head.active.review);
const {output}=await draft('export',{...opts,revision:head.revision});
const streams=checkExport(output,view.timeline);
const store=runStore(project),db=openMediaIndex(project);
const run=store.read(receipt.runId);
const index=await db.select(ids).read();
store.close();
db.close();
const submission=run.journal.filter(s=>s.kind==='model').flatMap(s=>s.result.content)
  .findLast(c=>c.type==='toolCall' && c.name==='submit');
assert.deepEqual(compileStory(submission.arguments,index,run.request),run.plan);
assert.deepEqual(presentation(run.plan,run.request.story),run.presentation);
const story=run.request.story;
const cards=v=>v.shots.map(c=>story.cards.find(k=>k.assetId===c.assetId));
checkOrder(cards(view));
const old=[main.active.parent,main.active.version].map(id=>join(project,'DirectorDrafts',id));
function backwards(v) {
  const seq=cards(v);
  return seq.filter((c,i)=>i>0 && c.atMs<seq[i-1].atMs).length;
}
const oldReversals=old.map(folder=>backwards(read(join(folder,'review.json'))));
const beatSet=new Set(index.assets.find(a=>a.id===story.bed).events.filter(e=>e.type==='beat')
  .map(e=>Math.round(e.atUs*30/1e6)));
const onBeat=view.shots.slice(1).filter(s=>beatSet.has(s.timelineFrames[0])).length;
const cuts=view.shots.slice(1).map(c=>c.timelineFrames[0]);
const blackFrames=borders(output,cuts);
assert.equal(blackFrames,0);
const oldBlackFrames=borders(join(old[0],'output.mp4'));
const analysis=await analysisSession([{assetId:'exported',file:output}])('exported',['shots','framing']);
assert.equal(analysis.media.video.signal,'Sdr');
const detected=analysis.results.shots.cuts.map(e=>Math.round(e.atUs*30/1e6));
assert.equal(detected.length,cuts.length);
const detectorErrorFrames=Math.max(...cuts.map((f,i)=>Math.abs(f-detected[i])));
assert.ok(detectorErrorFrames<=1);
const framingSamples=analysis.results.framing.samples.length;
assert.ok(framingSamples>0);
const voice=await measureVoice(project,ids,view,pcm(output));
assert.equal(voice.adjacentPartial.length,0);
assert.ok(voice.estimatedBedDb.before-voice.estimatedBedDb.during>=10 &&
  voice.estimatedBedDb.after-voice.estimatedBedDb.during>=10);
const mac=await playback(root);
const report={calls:receipt.modelCalls,model:receipt.planner,estimatedMicroUsd:receipt.estimatedMicroUsd,
  totalMicroUsd:receipt.totalMicroUsd,uploaded:receipt.images,frames:Number(streams.video.nb_read_frames),
  seconds:Number(streams.audio.duration),shots:view.shots.length,onBeat,oldReversals,reversals:backwards(view),
  oldBlackFrames,blackFrames,detectorErrorFrames,framingSamples,voice,mac};
writeJournal(join(root,'chronology-checks.json'),report);
console.log(JSON.stringify(report));
