// The consented 30s Mac fixture only. No keychain, remote inference or writes
// to the original draft. Check the final encoded pictures, not just the EDL.
import assert from 'node:assert/strict';
import { join,resolve,dirname } from 'node:path';
import { existsSync,readFileSync,statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { board } from '../../packages/narrative/sources.mjs';
import { actions } from '../../packages/narrative/action.mjs';
import { generate } from '../../packages/narrative/plan.mjs';
import { judge,disagreement,checkGrant,ballot } from '../../packages/narrative/judge.mjs';
import { comparison } from '../../packages/narrative/page.mjs';
import { choiceSet } from '../../packages/narrative/selection.mjs';
import { contrast,taste } from '../../packages/narrative/taste.mjs';
import { draft } from '../../packages/drafts/index.mjs';
import { playback } from '../../packages/drafts/engine.mjs';
import { writeJournal } from '../../packages/concat-adapter/recovery.mjs';
import { hash } from '../../packages/media-index/contract.mjs';
import { checkExport } from './media.mjs';
import { decode } from './mix.mjs';
import { borders } from './borders.mjs';

const project=resolve(process.argv[2]),batch=process.argv[3];
assert.match(batch,/^[a-f0-9-]{36}$/);
const read=file=>JSON.parse(readFileSync(file));
const {confirmation,...data}=read(join(project,'narrative-'+batch+'.json'));
assert.equal(hash(data),confirmation);
const page=join(project,'DirectorDrafts','narrative-'+batch+'.html');
assert.ok(existsSync(page),'本批次尚未生成完整的对照页，请等待全部导出完成后再验收');
const context=await board(project,{semantic:!!data.semantic});
if(data.semantic) context.taste=data.taste;
const {opts,head}=context;
assert.equal(head.active.version,data.reference);
const ref=read(head.active.review);
const before=join(dirname(head.active.review),'output.mp4');
const pcm=file=>decode(file,['-map','0:a:0','-c:a','pcm_f32le','-f','hash','-hash','sha256']);
const mix=pcm(before);
assert.match(mix.toString(),/^SHA256=[0-9a-f]{64}/);
const replay=await generate(context);
assert.equal(replay.length,data.semantic?4:3);
const {grant}=await checkGrant(context,read(join(project,'openai-chronology.json')).grantKey);
assert.equal(ballot(replay,grant.ids).length,2);
assert.equal(disagreement(replay),false);
assert.deepEqual(await judge(context,replay),data.verdict);
const decodedMotion=(file,shot)=>{
  const [a,b]=shot.timelineFrames.map(f=>Math.round(f*1e6/30));
  const samples=JSON.parse(execFileSync(resolve('.local/vite-cut-pose'),[file,String(a),String(b)],{
    env:{HOME:project,TMPDIR:project},timeout:120000,maxBuffer:3*1024*1024}));
  const card={poses:samples.filter(s=>s.atUs>=a && s.atUs<b),tracks:[],framing:{size:[1,1]}};
  return actions(card).events.filter(e=>e.kind==='lift' && e.complete).map(e=>[e.startUs,e.peakUs,e.endUs]);
};
const metrics=[],results=[];
for(const [i,p] of data.plans.entries()) {
  const s=await draft('status',{...opts,branch:'narrative:'+p.id});
  assert.ok(s.active && !s.pending && s.active.runId===p.id);
  const root=dirname(s.active.review),file=join(root,'output.mp4');
  const review=read(s.active.review);
  const {narrative:n,shots}=review;
  results.push({style:p.style,review});
  assert.equal(review.confirmation,p.confirmation);
  assert.deepEqual(n,{...replay[i].narrative,batch,reference:data.reference});
  assert.deepEqual(shots.map(c=>[c.assetId,c.sourceUs,c.timelineFrames]),replay[i].plan.decisions.map(c=>[c.assetId,c.sourceUs,c.timelineFrames]));
  assert.deepEqual(shots.map(c=>c.framing),replay[i].presentation);
  assert.deepEqual([...new Set(n.shots.map(s=>s.chapter))],[0,1,2,3]);
  assert.equal(n.shots[5].connected,true);
  assert.ok(n.shots[4].visibleTogether>0);
  if(data.semantic) {
    const {shots:cast,curve,peak,chapters,links}=n.semantics;
    assert.equal(cast[1].focus,'lead');
    assert.equal(cast[4].focus,'group');
    assert.equal(cast[7].tone,'warm');
    assert.ok(links.some(e=>e.kind==='echo' && e.from==='v005' && e.to==='v006'));
    assert.ok(!links.some(e=>['trigger','reply','reaction'].includes(e.kind)));
    assert.equal(curve[0].start,0);
    assert.equal(curve.at(-1).end,900);
    assert.ok(curve.every((p,j)=>p.level>=0 && p.level<=100 && p.end>p.start &&
      (!j || p.start===curve[j-1].end)));
    assert.equal(peak.shot,4);
    assert.equal(peak.level,Math.max(...curve.map(p=>p.level)));
    assert.ok(chapters[2].level>chapters[0].level && chapters[2].level>chapters[3].level);
    assert.doesNotMatch(JSON.stringify(n.semantics),/"(color|clothes|raw|bedDb|description|poses)"/);
  }
  assert.deepEqual(review.bgm,ref.bgm);
  assert.deepEqual(review.lockedRanges,ref.lockedRanges);
  for(const [j,shot] of n.shots.entries()) if(shot.fixed) {
    for(const key of ['assetId','sourceUs','timelineFrames','keepSourceAudio','dialogue'])
      assert.deepEqual(shots[j][key],ref.shots[j][key]);
    assert.deepEqual(shots[j].framing.keys,ref.shots[j].framing.keys);
  }
  const {video,audio,sha256}=checkExport(file,ref.timeline);
  const cuts=shots.slice(1).map(c=>c.timelineFrames[0]);
  assert.equal(borders(file,cuts),0);
  assert.ok(pcm(file).equals(mix),'audio changed');
  const action=n.shots[1].events.find(e=>e.kind==='lift' && e.state==='complete');
  assert.ok(action && action.startUs<ref.shots[1].sourceUs[0]);
  const expected=[action.startUs,action.peakUs,action.endUs].map(t=>t-shots[1].sourceUs[0]+Math.round(shots[1].timelineFrames[0]*1e6/30));
  const rendered=decodedMotion(file,shots[1]);
  assert.ok(rendered.some(seq=>seq.every((t,i)=>Math.abs(t-expected[i])<=250000)),JSON.stringify({rendered,expected}));
  const mac=await playback(root);
  assert.equal(mac.samples.length,shots.length);
  assert.equal(mac.duration,30);
  assert.equal(mac.tracks,2);
  metrics.push({style:n.id,score:n.score,frames:Number(video.nb_read_frames),audio:Number(audio.duration),sha256,cuts,
    blackFrames:0,identicalPcm:true,expected,rendered,mac});
  console.log(JSON.stringify({style:n.id,expected,rendered,cuts}));
}
assert.equal(new Set(metrics.map(m=>m.sha256)).size,replay.length);
assert.deepEqual(decodedMotion(before,ref.shots[1]),[]);
const html=readFileSync(page,'utf8');
assert.equal(html,comparison(data,results));
if(data.semantic) {
  assert.ok(html.includes('--confirm '+confirmation+' --style arc'));
  const {rows,ids}=await choiceSet({project,batch,confirm:confirmation,style:'arc'});
  const real=taste(project,ids);
  // A counterfactual pass through the actual Pi sandbox. Never write a
  // synthetic selection to the real project's preference history.
  const weights=contrast(rows,'arc').map(x=>x/2);
  const learned=await generate({...context,taste:{...context.taste,weights}});
  assert.ok(learned.some(v=>v.narrative.tasteBonus>0) && learned.some(v=>v.narrative.tasteBonus<0));
  assert.deepEqual(real,taste(project,ids));
  console.log('simulated preference',learned.map(v=>[v.narrative.id,v.narrative.tasteBonus]));
}
for (const [,path] of html.matchAll(/(?:src|href|poster)="([^"]+)"/g)) {
  assert.match(path,/^[a-f0-9-]{36}\/(?:draft\/project\.concat|output\.mp4|review\.html|shot-\d+\.png)$/);
  assert.ok(statSync(join(dirname(page),path)).size>0);
}
const script=html.match(/<script>([^]*?)<\/script>/)[1];
assert.ok(html.includes("script-src 'sha256-"+createHash('sha256').update(script).digest('base64')+"'"));
writeJournal(join(project,'narrative-checks-'+batch+'.json'),{batch,reference:data.reference,verdict:data.verdict,metrics});
