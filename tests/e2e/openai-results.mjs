// No API calls. Decode both approved exports and compare their content using
// only local samples. The report excludes media, transcripts, paths and IDs.
import assert from 'node:assert/strict';
import { readFileSync,existsSync } from 'node:fs';
import { join,resolve } from 'node:path';
import {decode,pcm,measureVoice} from './mix.mjs';
import { draft } from '../../packages/drafts/index.mjs';
import { checkExport } from './media.mjs';
import { writeJournal } from '../../packages/concat-adapter/recovery.mjs';

const project=resolve(process.argv[2]);
const read=path=>JSON.parse(readFileSync(path,'utf8'));
const stages=['initial','answer','answer-2','answer-3','revision','revision-answer'].map(s=>join(project,'openai-'+s+'.json'))
  .filter(existsSync).map(read);
assert.ok(stages.length>=2 && stages.every(s=>s.provider==='openai' && s.transport==='account' &&
  s.grantKey===stages[0].grantKey && s.limit===stages[0].limit && !['pending','verify_usage'].includes(s.status)));
const ids=read(join(project,'outbound.json')).scope;
const head=await draft('status',{project,ids});
const versions=[head.active.parent,head.active.version].map(id=>join(project,'DirectorDrafts',id));
const [a,b]=versions.map(folder=>read(join(folder,'review.json')));
assert.equal(a.runId,stages.findLast(s=>s.runId!==b.runId && s.status==="completed").runId);
assert.equal(b.runId,stages.at(-1).runId);
assert.equal(b.changes.length,1);
assert.deepEqual(a.bgm,b.bgm);
assert.deepEqual(a.lockedRanges,b.lockedRanges);
assert.deepEqual(a.shots.map(s=>s.clipId),b.shots.map(s=>s.clipId));
const selected=b.changes[0].index;
for (const [i,c] of a.shots.entries()) if(i!==selected) assert.deepEqual(b.shots[i],c);
const range=a.shots[selected].timelineFrames;
assert.deepEqual(range,b.allowedFrames);
const outputs=versions.map(v=>join(v,'output.mp4'));
const streams=outputs.map(file=>checkExport(file,a.timeline));
const grid=file=>decode(file,['-an','-vsync','0','-vf','scale=18:32,format=rgb24','-f','rawvideo']);
const [first,second]=outputs.map(grid);
const n=18*32*3;
assert.equal(first.length,900*n);
assert.equal(first.length,second.length);
let outside=0,inside=0,maxOutside=0,minInside=255;
for (let i=0;i<900;i++) {
  let sum=0;
  for(let j=i*n;j<(i+1)*n;j++) sum+=Math.abs(first[j]-second[j]);
  if(range[0]<=i && i<range[1]) {inside++; minInside=Math.min(minInside,sum/n);}
  else {outside++;maxOutside=Math.max(maxOutside,sum/n);}
}
assert.ok(maxOutside<4 && minInside>5,JSON.stringify({maxOutside,minInside}));
const mixed=pcm(outputs[0]);
assert.ok(mixed.equals(pcm(outputs[1])),'换镜后 PCM 有变化');
const voice=await measureVoice(project,ids,a,mixed);
const totals=stages.flatMap(s=>s.usage);
const sum=k=>totals.reduce((a,r)=>a+r[k],0);
const report={
  provider:'openai',transport:'account',models:[...new Set(totals.map(t=>t.model))],
  calls:totals.length,visualCalls:totals.filter(t=>t.purpose==='vision').length,
  images:stages.reduce((a,s)=>a+s.images,0),estimatedMicroUsd:sum('microUsd'),budgetMicroUsd:stages[0].limit,
  tokenUsage:{input:sum('input'),output:sum('output'),cacheRead:sum('cacheRead'),cacheWrite:sum('cacheWrite')},
  attempts:stages.map(s=>({status:s.status,calls:s.modelCalls,elapsedMs:s.elapsedMs,estimatedMicroUsd:s.estimatedMicroUsd,
    codeRuns:s.steps.filter(x=>x.tool==='code' && x.status==='ok').length,
    rejected:s.steps.filter(x=>x.status==='rejected').map(x=>x.tool)})),
  frames:streams.map(s=>Number(s.video.nb_read_frames)),audioSeconds:streams.map(s=>Number(s.audio.duration)),
  shotCount:a.shots.length,changedShot:selected+1,range,outside,inside,maxOutside,minInside,
  identicalMono8kPCM:true,voice,
};
assert.equal(report.estimatedMicroUsd,stages.at(-1).totalMicroUsd);
assert.ok(report.estimatedMicroUsd<=report.budgetMicroUsd && report.images<=9 && report.visualCalls===1);
writeJournal(join(project,'verified.json'),report);
console.log(JSON.stringify(report));
