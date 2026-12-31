// Real, private 30s fixture. No credentials, uploads or user votes.
import assert from 'node:assert/strict';
import { join,dirname,resolve } from 'node:path';
import { readFileSync,existsSync,statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { scopeForReview } from '../../packages/review/director.mjs';
import { draft } from '../../packages/drafts/index.mjs';
import { playback } from '../../packages/drafts/engine.mjs';
import { openMediaIndex } from '../../packages/media-index/index.mjs';
import { hash } from '../../packages/media-index/contract.mjs';
import { writeJournal } from '../../packages/concat-adapter/recovery.mjs';
import { selectedRoutes } from '../../packages/routes/review.mjs';
import { board } from '../../packages/narrative/sources.mjs';
import { gradedDirections } from '../../packages/routes/routes.mjs';
import { runStore } from '../../packages/agent/store.mjs';
import { inspectMaster,fullAudio } from '../../packages/routes/screen.mjs';
import { grade } from '../../packages/routes/critic.mjs';
import { diagnose } from '../../packages/craft/story.mjs';
import { comparison } from '../../packages/narrative/page.mjs';
import { choiceSet } from '../../packages/narrative/selection.mjs';
import { measureVoice,pcm } from './mix.mjs';
import { checkExport } from './media.mjs';
import { borders } from './borders.mjs';

const read=file=>JSON.parse(readFileSync(file));
const project=resolve(process.argv[2]),batch=process.argv[3];
assert.match(batch,/^[a-f0-9-]{36}$/);
const {confirmation,...data}=read(join(project,'narrative-'+batch+'.json'));
assert.equal(hash(data),confirmation);
const library=join(project,'DirectorDrafts'),page=join(library,'narrative-'+batch+'.html');
assert.ok(existsSync(page),'等待全部路线及重剪导出完成后再验收');
const opts=scopeForReview(project);
const {active}=await draft('status',opts);
assert.equal(active.version,data.reference);
const context=await board(project,{semantic:true,craft:!!data.craft,snapshot:data.snapshot});
const replay=await gradedDirections({...context,taste:data.taste,styleMemory:data.styleMemory});
const store=runStore(project);
try {
  assert.equal(replay.length,data.plans.length+data.alternates.length);
  for(const p of data.plans) {
    const options=[p,...data.alternates.filter(q=>q.style===p.style)];
    const variants=replay.filter(v=>v.narrative.id===p.style);
    assert.equal(options.length,variants.length);
    for(const [i,option] of options.entries()) {
      const record=store.read(option.id);
      assert.deepEqual(record.plan,variants[i].plan);
      assert.deepEqual(record.presentation,variants[i].presentation);
      assert.deepEqual(record.narrative,{...variants[i].narrative,batch,reference:data.reference});
    }
  }
} finally {store.close();}
console.log('本地重放匹配 '+replay.length+' 份计划');
const prev=read(active.review),base=fullAudio(join(dirname(active.review),'output.mp4'));
const lock=prev.shots.find(c=>c.keepSourceAudio);
const db=openMediaIndex(project);
const sources=await db.select(opts.ids).draftSources();
db.close();
const correlation=(x,y,a,b)=>{
  let xx=0,xy=0,yy=0;
  for(let j=a*1600;j<b*1600;j++) {
    xx+=x[j]*x[j];xy+=x[j]*y[j];yy+=y[j]*y[j];
  }
  return xy/Math.sqrt(xx*yy);
};
// Fit the original bed and actual source ambience independently on each
// side of the cut. A music-only fade cannot pass the two-source test.
function verifyBridge(bridge,mix) {
  const ambient=fullAudio(sources.get(bridge.assetId).file);
  const [a,b]=bridge.timelineFrames;
  const offset=Math.round(bridge.sourceUs[0]*.048)-a*1600;
  function check(start,end) {
    let xx=0,yy=0,zz=0,xy=0,xz=0,yz=0;
    for(let j=start*1600;j<end*1600;j++) {
      const x=base[j],y=mix[j],z=ambient[j+offset];
      xx+=x*x;yy+=y*y;zz+=z*z;xy+=x*y;xz+=x*z;yz+=y*z;
    }
    const bedGain=(xy*zz-yz*xz)/(xx*zz-xz*xz);
    const roomGain=(yz*xx-xy*xz)/(xx*zz-xz*xz);
    const partial=(yz-xy*xz/xx)/Math.sqrt((yy-xy*xy/xx)*(zz-xz*xz/xx));
    const db=20*Math.log10(bedGain);
    assert.ok(partial>.72 && roomGain>.01 && Math.abs(db-bridge.duckDb)<1,
      JSON.stringify({partial,roomGain,db,start,end}));
    return {db,partial};
  }
  const [x,y]=bridge.picture;
  const result={inside:check(Math.max(a+bridge.fade,x),Math.min(b-bridge.fade,y))};
  if(bridge.lead) result.lead=check(a+bridge.fade,x);
  if(bridge.tail) result.tail=check(y,b-bridge.fade);
  return result;
}
const selected=selectedRoutes(project,data);
assert.equal(selected.length,3);
const results=[],checks=[];
for(const {plan,critique} of selected) {
  for(const rec of [critique.initial,critique.retry].filter(Boolean)) {
    const root=join(library,rec.version),review=read(join(root,'review.json'));
    const file=join(root,'output.mp4'),{video,sha256}=checkExport(file,prev.timeline);
    assert.equal(review.runId,rec.id);
    assert.deepEqual(review.lockedRanges,prev.lockedRanges);
    assert.deepEqual(review.bgm,prev.bgm);
    const line=review.shots.find(c=>c.keepSourceAudio);
    for(const k of ['assetId','sourceUs','timelineFrames','dialogue']) assert.deepEqual(line[k],lock[k]);
    assert.deepEqual(line.framing.keys,lock.framing.keys);
    const cuts=review.shots.slice(1).map(c=>c.timelineFrames[0]);
    assert.equal(borders(file,cuts),0);
    const measured=inspectMaster(file,review);
    assert.deepEqual(measured,rec.measured);
    if(data.craft) {
      assert.equal(measured.visual.shots.reduce((v,s)=>v+s.frames,0),900);
      assert.equal(measured.visual.cuts.length,cuts.length);
      assert.deepEqual(review.narrative.craft.memory,data.styleMemory);
      if(rec.id===plan.id) {
        const {winner,mode,calls,...local}=critique.story;
        assert.deepEqual(local,diagnose(review));
        assert.ok(['KEEP','BRIDGE','ABSTAIN'].includes(winner));
        assert.ok(mode==='openai' || mode==='cached' || winner==='ABSTAIN');
        assert.ok(calls===0 || calls===1);
      }
    }
    const [rating]=await grade([review.narrative],[measured]);
    assert.equal(rating.score,rec.score);
    assert.deepEqual(rating.notes,rec.notes);
    const mac=await playback(root);
    assert.equal(mac.samples.length,review.shots.length);
    assert.equal(mac.duration,30);
    assert.equal(mac.tracks,2);
    assert.equal(mac.gains.length,prev.bgm.bgmGainDb.length);
    const mix=fullAudio(file);
    const locked=correlation(base,mix,...lock.timelineFrames);
    assert.ok(locked>.999);
    const voice=await measureVoice(project,opts.ids,review,pcm(file));
    assert.equal(voice.lagMs,0);
    assert.deepEqual(voice.adjacentPartial,[]);
    const bridges=review.narrative.route.sound.bridges.map(b=>verifyBridge(b,mix));
    if(!bridges.length) assert.deepEqual(mix,base);
    const summary={style:plan.style,shots:review.shots.length,score:rating.score,locked,lag:voice.lagMs,bridges};
    console.log(JSON.stringify(summary));
    checks.push({...summary,sha256,frames:Number(video.nb_read_frames),cuts,mac,version:rec.version});
    if(rec.id===plan.id) results.push({root,style:plan.style,critique,review});
  }
}
assert.equal(new Set(checks.map(c=>c.sha256)).size,checks.length);
assert.ok(checks.some(c=>c.bridges.some(b=>b.lead && b.tail)));
assert.ok(selected.some(x=>x.critique.accepted));
assert.ok(results.some(r=>r.review.shots.length>prev.shots.length));
assert.ok(results.some(r=>r.review.shots.length<prev.shots.length));
assert.equal(new Set(results.map(r=>r.review.shots.map(s=>s.assetId).join())).size,3);
const html=readFileSync(page,'utf8');
assert.equal(html,comparison(data,results));
const script=html.match(/<script>([^]*?)<\/script>/)[1];
assert.ok(html.includes("script-src 'sha256-"+createHash('sha256').update(script).digest('base64')+"'"));
for(const [,path] of html.matchAll(/(?:src|href|poster)="([^"]+)"/g)) {
  assert.match(path,/^[a-f0-9-]{36}\/(?:draft\/project\.concat|output\.mp4|review\.html|shot-\d+\.png)$/);
  assert.ok(statSync(join(library,path)).size>0);
}
const {rows}=await choiceSet({project,batch,confirm:confirmation,style:'event'});
assert.equal(rows.length,3);
if(data.craft) {
  assert.ok(selected.reduce((n,r)=>n+r.critique.story.calls,0)<=1);
  assert.equal(html.split('评价这一版').length-1,3);
  assert.equal(html.split('故事与时间衔接').length-1,3);
  for(const [i,{critique}] of selected.entries()) {
    assert.deepEqual(rows[i].features,(critique.accepted?critique.retry:critique.initial).measured.visual.features);
  }
}
writeJournal(join(project,'routes-checks-'+batch+'.json'),{batch,reference:data.reference,checks});
