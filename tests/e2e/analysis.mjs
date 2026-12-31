import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { analysisSession } from '../../packages/concat-adapter/analysis.mjs';
import { directorProbe } from '../../packages/agent/director-probe.mjs';
import { prepare, sentence } from './analysis-fixture.mjs';
import { points, speechScore, charError } from './analysis-metrics.mjs';

const local = resolve(import.meta.dirname,'../../.local');
const { paths, expectedCuts, expectedBeats } = prepare(join(local, 'analysis-fixture'));
const assets = Object.entries(paths).map(([assetId,file]) => ({assetId,file}));
const analyze = analysisSession(assets);
const model = process.argv[2] ?? 'base';
mkdirSync(join(local,'runs'),{recursive:true});
const dir = mkdtempSync(join(local, 'runs/analysis-'));
console.log('输出目录', dir);
const save = (name, data) => writeFileSync(join(dir,name+'.json'), JSON.stringify(data,null,2)+'\n');
const events = [];
async function run(id, actions) {
  const r = await analyze(id,actions,{ model, onEvent: e => events.push(e) });
  save(id, r);
  for (const action of actions) {
    const msg = events.filter(e=>e.jobId===r.jobId && e.action===action);
    assert.equal(msg[0].status,'running');
    assert.equal(msg.at(-1).status,r.results[action].status);
    assert.notEqual(r.results[action].status, 'failed', JSON.stringify(r.results[action]));
  }
  return r;
}

const dialogue = await run('dialogue',['shots','vad','whisper','framing']);
const { shots, vad, whisper, framing } = dialogue.results;
const flat = await run('flat',['shots']);
const flash = await run('flash',['shots']);
const clock = await run('clock',['beats','shots']);
const { beats } = clock.results;
const mute = await run('cuts',['vad','whisper','beats']);
const silent = await run('silent',['vad','whisper','beats']);
const speech = await run('voice',['vad']);
for (const [id,r] of Object.entries(mute.results)) assert.equal(r.reason,'no_audio_stream',id);
assert.equal(clock.results.shots.reason,'no_video_stream');
assert.deepEqual(silent.results.vad.speechUs,[]);
assert.deepEqual(silent.results.beats.beats,[]);
assert.equal(shots.shots.at(-1).sourceUs[1], dialogue.media.durationUs);
assert.ok(speech.results.vad.speechUs.every(([s,e])=>s>=0 && s<e && e<=speech.media.durationUs));
assert.deepEqual(flash.results.shots.flatChangeCandidatesUs,[]);
assert.deepEqual(flat.results.shots.flatChangeCandidatesUs,expectedCuts);
assert.ok(framing.samples.length>0);
assert.ok(framing.samples.every(s=>s.centre.every(v=>v>=0 && v<=1)));
const review = await directorProbe(dialogue,clock);
const revision = await directorProbe(dialogue, clock, { locks: [[5500000,6500000]] });
assert.equal(revision.review.status,'no_safe_cut');
assert.deepEqual(revision.review.blocked.at(-1).overlaps,['lock-0']);
assert.deepEqual(revision.review.candidates,[]);
await assert.rejects(directorProbe(dialogue, clock, { locks: [[-1,1000]] }),/越界/);
assert.deepEqual(review.review.blocked.map(x=>x.atUs),[2000000,4000000]);
assert.deepEqual(review.review.candidates.map(x=>x.atUs),[6000000]);
save('pi',review);
save('revision',revision);
save('events',events);

const missing = analysisSession(assets,{models:join(dir,'no-weights')});
const partial = await missing('dialogue',['whisper','shots']);
assert.equal(partial.results.whisper.reason,'missing_whisper_weights');
assert.equal(partial.results.shots.status,'completed');
await assert.rejects(analyze('unselected',['shots']),/范围/);
const controller = new AbortController();
const cancelEvents = [];
await assert.rejects(analyze('clock',['beats'],{signal:controller.signal, onEvent(e) {
  cancelEvents.push(e.status);
  if (e.status==='progress') controller.abort();
}}),{name:'AbortError'});
assert.equal(cancelEvents.at(-1),'cancelled');

const text = whisper.words?.map(w=>w.text).join('') ?? '';
// One known utterance, plus a second of leading silence. This proxy for
// speech extent includes punctuation pauses. It is not a human VAD label.
const utterance = [1000000,1000000 + speech.media.durationUs];
const marks = beats.beats;
const downbeats = marks.filter(m=>m.downbeat);
const metrics = {
  cuts: points(shots.cuts.map(c=>c.atUs),expectedCuts,2e6/30),
  speechEnvelope: speechScore(vad.speechUs,[utterance],dialogue.media.durationUs),
  whisper: { model, status:whisper.status, rawCharError:charError(text,sentence),
    searchCharError:charError(whisper.searchText ?? '',sentence),
    anchorOnly:whisper.words?.filter(w=>w.sourceUs===null).length,
    startErrorUs:text?Math.abs(whisper.words[0].anchorUs-utterance[0]):null,
    endErrorUs:text?Math.abs((whisper.words.at(-1).sourceUs?.[1] ?? whisper.words.at(-1).anchorUs)-utterance[1]):null },
  beats: points(marks.map(m=>m.atUs),expectedBeats,70000),
  downbeats: points(downbeats.map(m=>m.atUs),expectedBeats.filter((_,i)=>i%4===0),70000),
  bpm:beats.tempo,
  framingSamples: framing.samples.length,
  personCandidates:framing.samples.reduce((n,s)=>n+s.personCandidates.length,0),
};
const summary = { worker:dialogue.worker, binarySha256:dialogue.binarySha256, concat:dialogue.concat,
  pi:review.pi, whisperSha256:whisper.modelSha256, fixture:'synthetic-zh-1',
  fingerprints:Object.fromEntries([dialogue,clock,flat,flash,speech,silent,mute].map(r=>[r.assetId,r.fingerprint])),
  elapsedMs:{shots:shots.elapsedMs,vad:vad.elapsedMs,whisper:whisper.elapsedMs,
    framing:framing.elapsedMs,beats:beats.elapsedMs},
  metrics, review:review.review, revision:revision.review, flatCandidatesUs:flat.results.shots.flatChangeCandidatesUs };
save('summary',summary);
console.log(JSON.stringify(metrics,null,2));
console.log('实际转写',text);
assert.equal(metrics.cuts.f1,1);
assert.ok(metrics.beats.f1>=0.85);
assert.ok(metrics.speechEnvelope.f1>=0.9);
assert.equal(whisper.status,'completed','请先准备多语 Whisper 权重');
assert.equal(whisper.wordTimesExact,false);
assert.equal(silent.results.whisper.reason,'no_detected_speech');
assert.ok(metrics.whisper.searchCharError<=0.15,'简体检索文本未达建议值');
if (metrics.whisper.rawCharError>0.15) console.warn('原文仍超出 15% 字错率目标，需单独评审');
assert.ok(whisper.words.every(w=>w.sourceUs===null || w.sourceUs[0]<w.sourceUs[1]));
assert.equal(framing.reviewRequired,true);
assert.equal(beats.downbeatsRequireReview,true);
assert.ok(metrics.whisper.startErrorUs<=500000 && metrics.whisper.endErrorUs<=500000);
console.log('Mac 合成样本回归通过，真实素材与人工标注另验。');
