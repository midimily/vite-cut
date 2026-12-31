import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { actions,associate,coverage,phases } from '../packages/narrative/action.mjs';
import { chapters } from '../packages/narrative/plan.mjs';
import { compete } from '../packages/narrative/competition.mjs';
import { disagreement,ballot,judge } from '../packages/narrative/judge.mjs';
import { withDraft } from '../packages/drafts/store.mjs';

const values=[1,1,.55,.25,.12,.18,.54,.86,1];
const point=(x,y)=>({x,y,confidence:.95});
const pose=(x,y=.5,hand=x)=>({ls:point(x-.08,.35),rs:point(x+.08,.35),lw:point(hand,y),le:point(x,.44)});
const card=frames=>({tracks:[],framing:{size:[9/16,1]},poses:frames.map((poses,i)=>({atUs:i*125000,poses}))});
const samples=values.map(v=>[pose(.45,.35+v*.16,.56)]);
const series=a=>a.map((value,i)=>({value,atUs:i*125000}));
const layout={retainedWidth:.6,keys:[{atUs:0,x:.5}]};

test('phase detector separates multiple gestures and keeps uncertain boundaries',()=>{
  const [a,b]=phases(series([...values,...values]));
  assert.deepEqual([a.startUs,a.peakUs,a.endUs],[125000,500000,1000000]);
  assert.ok(a.complete && b.complete && b.startUs>a.endUs);
  assert.equal(phases(series(values.slice(3)))[0].startUs,null);
  assert.equal(phases(series(values.slice(0,-2)))[0].endUs,null);
  assert.deepEqual(phases(series([1,1,.1,1,1,1])),[]);
});

test('a visible peak alone cannot certify an edit or an off-screen wrist',()=>{
  const [lift]=actions(card(samples)).events;
  assert.equal(lift.kind,'lift');
  assert.equal(coverage(lift,[0,1100000],layout),'complete');
  assert.equal(coverage(lift,[0,lift.endUs],layout),'partial');
  assert.equal(coverage(lift,[lift.startUs+1,1100000],layout),'partial');
  assert.equal(coverage(lift,[0,lift.startUs],layout),'outside');
  const pan={...layout,keys:[{atUs:0,x:.5},{atUs:500000,x:.2},{atUs:900000,x:.5}]};
  assert.equal(coverage(lift,[0,1100000],pan),'cropped');
  assert.equal(coverage({...lift,complete:false},[0,1100000],layout),'uncertain');
  assert.deepEqual(actions({photo:true}).events,[]);
});

test('missing or ambiguous shoulders break tracks and missing wrists break gestures',()=>{
  const missing=structuredClone(samples);
  missing[4]=[];
  assert.equal(associate(card(missing)).length,2);
  missing[4]=[pose(.45),pose(.45)];
  assert.equal(associate(card(missing)).length,2);
  missing[4]=[pose(.45)];
  missing[4][0].lw.confidence=.1;
  assert.ok(!actions(card(missing)).events.some(e=>e.complete));
  const gap=card(samples);
  gap.poses.slice(4).forEach(s=>{s.atUs+=500000;});
  assert.equal(associate(gap).length,2);
  const cut={...card(samples),cuts:[0,500000]};
  assert.equal(associate(cut).length,2);
  assert.ok(!actions(cut).events.some(e=>e.complete));
});

test('simultaneous tracks and a two-wrist approach have different evidence',()=>{
  const pair=d=>[pose(.34,.49,.5-d),pose(.66,.49,.5+d)];
  const both=actions(card(values.map(()=>pair(.12))));
  assert.equal(both.pairs.length,1);
  assert.equal(both.events.length,0);
  const motion=actions(card(values.map(v=>pair(v*.11))));
  const interaction=motion.events.find(e=>e.kind==='approach');
  assert.ok(interaction.complete);
  assert.deepEqual(interaction.actors,[1,2]);
  assert.equal(coverage(interaction,[0,1100000],layout),'complete');
  assert.equal(coverage(interaction,[0,1100000],{...layout,retainedWidth:.25}),'cropped');
});

test('four ordered chapters reserve the end and favour a meaningful turning point',()=>{
  const make=(stage='unknown')=>({stage,analysis:{events:[],pairs:[]},events:[]});
  const rows=[make('outside'),make(),make(),make(),make('dialogue'),make(),make()];
  rows[5].analysis.pairs=[{}];
  assert.deepEqual(chapters(rows),[0,1,1,1,2,2,3]);
  assert.deepEqual(chapters(rows.slice(0,4)),[0,1,2,3]);
  assert.throws(()=>chapters(rows.slice(0,3)),/need_four_story_beats/);
  rows[4].stage='unknown';
  rows[2].analysis.events=[{kind:'approach',complete:true}];
  assert.equal(chapters(rows).indexOf(2),2);
});

test('competition returns distinct contiguous paths and respects fixed windows',()=>{
  const cuts=[[0],[117,140,162],[450,468],[720],[900]];
  let id=0;
  const slots=cuts.slice(0,-1).map((from,chapter)=>({chapter,portrait:chapter===1,
    options:from.flatMap(a=>cuts[chapter+1].map(b=>({id:id++,a,b,quality:70,stable:.5,full:0,pair:0,preference:0})))}));
  const board={slots,beats:[140,450],total:900};
  const out=compete(board);
  assert.ok(out.length>1);
  assert.deepEqual(out,compete(board));
  assert.equal(new Set(out.map(v=>v.ids.join())).size,out.length);
  for(const [i,v] of out.entries()) {
    if(i) assert.ok(out[i-1].score>=v.score);
    assert.equal(v.chapterFrames.reduce((a,b)=>a+b),900);
    assert.deepEqual(v.ends.slice(2),[720,900]);
    v.ids.forEach((id,k)=>assert.equal(slots[k].options.find(o=>o.id===id).a,v.ends[k-1]??0));
  }
  slots[2].options=[];
  assert.deepEqual(compete(board),[]);
});

const variant=(id,score=80,assetId='p001',climax=240)=>({
  narrative:{id,score,chapterFrames:[120,360,climax,420-climax],shots:[{chapter:2,assetId}],people:'private'},
  plan:{decisions:[{assetId:'v001',timelineFrames:[0,480],path:'private'},{assetId,timelineFrames:[480,900]}]}});
test('Pi decides minor differences before any key, budget or media access',async()=>{
  const a=variant('gesture');
  assert.deepEqual(await judge(null,[a],{approve:'never-used'}),{mode:'local',calls:0,winner:'gesture'});
  assert.equal(disagreement([a,variant('rhythm',79,'p001',269)]),false);
  assert.equal(disagreement([a,variant('voice',78.99,'v002')]),false);
  assert.equal(disagreement([a,variant('voice',79,'p001',270)]),true);
  const tied=[a,variant('voice',79.7,'v002')];
  assert.equal(disagreement(tied),true);
  assert.deepEqual(await judge(null,tied),{mode:'local-unresolved',calls:0,winner:'gesture'});
});
test('a ballot contains only permitted IDs, edit timecodes and four durations',()=>{
  const a=variant('gesture'),b=variant('voice',79.8,'v002');
  const ids=['v001','p001','v002'];
  const q=ballot([a,b,variant('unused')],ids);
  assert.equal(q.length,2);
  assert.deepEqual(q[0],{choice:'A',stages:[4,12,8,6],cuts:[['v001',0,16],['p001',16,30]]});
  assert.ok(!JSON.stringify(q).includes('private'));
  assert.throws(()=>ballot([a,b],ids.slice(0,-1)),/invalid_ballot/);
  for(const malform of [x=>x.narrative.chapterFrames[0]='secret',x=>x.plan.decisions[0].assetId='file:///x',
    x=>x.plan.decisions[0].timelineFrames[1]=475,x=>x.plan.decisions[0].timelineFrames[0]=NaN]) {
    const bad=structuredClone(a);
    malform(bad);
    assert.throws(()=>ballot([bad,b],ids),/invalid_ballot/);
  }
});

test('narrative drafts are isolated and do not move the main head',async t=>{
  const project=mkdtempSync(join(tmpdir(),'story-'));
  t.after(()=>rmSync(project,{recursive:true,force:true}));
  mkdirSync(join(project,'.vite-cut-index'));
  const one='narrative:'+crypto.randomUUID(),two='narrative:'+crypto.randomUUID();
  await withDraft(project,(s,save)=>{s.active='only-one';save();},one);
  for(const [branch,value] of [[two,null],['main',null],[one,'only-one']])
    await withDraft(project,s=>assert.equal(s.active,value),branch);
  await assert.rejects(withDraft(project,()=>{},'narrative:../main'),/未知草稿分支/);
});
