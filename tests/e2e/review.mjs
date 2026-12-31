// No model or network. Decode the actual before/after files. Compare the
// saved edit with the confirmed review and the locked Pi storyboard.
import assert from 'node:assert/strict';
import { join,dirname,resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { scopeForReview } from '../../packages/review/director.mjs';
import { runStore } from '../../packages/agent/store.mjs';
import { draft } from '../../packages/drafts/index.mjs';
import { playback,sourceTicks } from '../../packages/drafts/engine.mjs';
import { analysisSession } from '../../packages/concat-adapter/analysis.mjs';
import { writeJournal } from '../../packages/concat-adapter/recovery.mjs';
import { checkExport } from './media.mjs';
import { decode,pcm,measureVoice } from './mix.mjs';

const project=resolve(process.argv[2]);
const opts=scopeForReview(project);
const old=await draft('status',{...opts,branch:'chronology'});
const head=await draft('status',opts);
assert.equal(head.active.parent,old.active.version);
assert.equal(old.active.runId,opts.sourceId);
const read=file=>JSON.parse(readFileSync(file));
const root=dirname(head.active.review);
const [a,b]=[old,head].map(s=>read(s.active.review));
const [before,after]=[old,head].map(s=>join(dirname(s.active.review),'output.mp4'));
const store=runStore(project);
const run=store.read(b.runId);
store.close();
assert.equal(run.transport,'local-review');
assert.equal(run.microUsd,0);
assert.equal(run.journal.length,0);
assert.deepEqual(run.review,b.review);
assert.deepEqual(a.timeline,b.timeline);
assert.deepEqual(a.bgm,b.bgm);
assert.deepEqual(a.lockedRanges,b.lockedRanges);
assert.deepEqual(b.shots.map(c=>c.clipId),a.shots.map(c=>c.clipId));
assert.equal(b.changes.length,1);
const chosen=b.changes[0].index;
assert.equal(chosen,5);
const row=b.review.shots[chosen];
assert.equal(row.before.focus,row.after.focus);
assert.ok(row.after.visibility>row.before.visibility && row.after.motion>=row.before.motion);
assert.equal(row.after.primaryCuts,0);
assert.ok(!row.after.lost);
const range=b.shots[chosen].timelineFrames;
for(const [i,c] of b.shots.entries()) {
  assert.deepEqual(a.shots[i].timelineFrames,c.timelineFrames);
  if(i!==chosen) assert.deepEqual(c,a.shots[i]);
}
const doc=read(head.active.file);
const ticks=sourceTicks(doc.items[b.shots[chosen].clipId]);
assert.ok(Math.abs(ticks/705.6-b.shots[chosen].sourceUs[0])<=1);
const {video,audio}=checkExport(after,b.timeline);
const grid=file=>decode(file,['-an','-vsync','0','-vf','scale=36:64,format=gray','-f','rawvideo']);
const [first,second]=[before,after].map(grid);
const n=36*64;
assert.equal(first.length,900*n);
assert.equal(second.length,900*n);
let changedFrames=0,maxOutside=0,blackFrames=0,minInside=255;
for(let i=0;i<900;i++) {
  let diff=0;
  for(let j=i*n;j<(i+1)*n;j++) diff+=Math.abs(first[j]-second[j]);
  const f=second.subarray(i*n,(i+1)*n);
  if((f.subarray(0,72).every(v=>v<11) && f.subarray(-72).every(v=>v<11)) ||
    f.every((x,j)=>j%36>=2 && j%36<34 || x<11)) blackFrames++;
  if(i>=range[0] && i<range[1]){
    minInside=Math.min(minInside,diff/n);
    if(diff/n>3) changedFrames++;
  } else maxOutside=Math.max(maxOutside,diff/n);
}
assert.equal(blackFrames,0);
assert.ok(maxOutside<4 && changedFrames>=(range[1]-range[0])*.9,JSON.stringify({maxOutside,changedFrames}));
const mix=pcm(after);
assert.ok(mix.equals(pcm(before)),'PCM changed');
const voice=await measureVoice(project,opts.ids,b,mix);
assert.equal(voice.adjacentPartial.length,0);
const result=await analysisSession([{assetId:'render',file:after}])('render',['shots','framing']);
const detection=result.results.shots.cuts.map(c=>Math.round(c.atUs*30/1e6));
assert.equal(detection.length,b.shots.length-1);
assert.ok(detection.every((f,i)=>Math.abs(f-b.shots[i+1].timelineFrames[0])<=1));
const frames=result.results.framing.samples.filter(s=>s.atUs*30/1e6>=range[0] && s.atUs*30/1e6<range[1]);
const visible=frames.filter(s=>s.personCandidates.some(p=>p.sure>=.55 && p.head.left>.02 && p.head.right<.98)).length;
const metrics={frames:Number(video.nb_read_frames),seconds:Number(audio.duration),changedFrames,maxOutside,minInside,blackFrames,
  identicalPcm:true,voiceLag:voice.lagMs,edit:chosen+1,range,visible,observations:frames.length,
  detectorCuts:detection.length,mac:await playback(root)};
writeJournal(join(root,'review-checks.json'),metrics);
console.log(JSON.stringify(metrics));
