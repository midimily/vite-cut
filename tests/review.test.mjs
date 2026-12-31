import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inferEvents,relations } from '../packages/agent/events.mjs';
import { cue } from '../packages/agent/continuity.mjs';
import { measure } from '../packages/review/samples.mjs';
import { audit,position } from '../packages/review/composition.mjs';
import { decisionKey,memory,preference } from '../packages/review/memory.mjs';
import { repair } from '../packages/review/repair.mjs';
import { withDraft } from '../packages/drafts/store.mjs';

const temp=()=>{
  const path=mkdtempSync(join(tmpdir(),'review-'));
  mkdirSync(join(path,'.vite-cut-index'));
  return path;
};
const card=(id,text,atMs=1,episode)=>({assetId:id,atMs,events:inferEvents(text,{episode})});

test('precedence is episode-scoped, supports parallel events, and ignores negation',()=>{
  for(const [a,b] of [['登机','抵达'],['起跑','冲线'],['彩排','谢幕'],['开箱','成品展示'],['整理餐盘','举杯']]) {
    const first=card('a',a),last=card('b',b),other=card('c','庭院');
    const graph=relations([first,last,other]);
    assert.throws(()=>graph.verify([last,other,first]),/event_reversal/);
    assert.equal(graph.verify([first,other,last]).length,1);
    const separate=card('d',a,1,'next');
    assert.deepEqual(relations([last,separate]).verify([last,separate]),[]);
  }
  assert.deepEqual(inferEvents('没有举杯。可能是抵达，尚未冲线。'),[]);
  assert.equal(cue('没有碰杯，尚未举杯'),'unknown');
  assert.deepEqual(inferEvents('剪辑从起跑到冲线'),[]);
});

test('resolve explicit dependencies through omitted events and reject cycles',()=>{
  const list=['a','b','c'].map(id=>card(id,''));
  const edges=[['a','b'],['b','c']];
  assert.throws(()=>relations(list,edges).verify([list[2],list[0]]),/event_reversal/);
  assert.throws(()=>relations(list,[...edges,['c','a']]),/event_cycle/);
  assert.throws(()=>relations(list,[['a','outside']]),/invalid_prerequisite/);
  assert.throws(()=>relations([card('a','',null)]).verify([card('a','',null)]),/missing_capture_clock/);
});

test('camera compensation rejects translation, retains a local motion region',()=>{
  const a=Buffer.from(Array.from({length:160*96},(_,i)=>(i*13+(i*i)%17)%255));
  const b=Buffer.alloc(a.length);
  a.copy(b,0,4);
  assert.equal(measure(a,b).motion,null);
  for(let y=20;y<76;y++) for(let x=100;x<120;x++) b[y*160+x]=0;
  const {motion}=measure(a,b);
  assert.ok(motion[10]>10 && motion[11]>10 && motion[4]===0);
});

const keys=x=>[{atUs:0,x}];
const picture=(id='v001')=>({
  assetId:id,evidenceId:'ev_'+id,stage:'outside',description:'户外',photo:false,atMs:6000,
  framing:{size:[.4,1]},bounds:[0,4000000],anchor:2000000,
  samples:[],tracks:Array.from({length:16},(_,i)=>({atUs:i*250000,personCandidates:[{
    sure:.9,who:3,head:{left:.64,right:.77,top:.1,bottom:.25}
  }]}))
});
const clip={assetId:'v001',evidenceId:'ev_v001',sourceUs:[1000000,3000000],
  keepSourceAudio:false,timelineFrames:[0,60],reason:'base'};
const framing={assetId:'v001',keys:keys(.25),retainedWidth:.4,stage:'外景',elapsed:0};
const scenario=()=>({plan:{decisions:[structuredClone(clip)],lockedRanges:[],bgm:{id:'bed'}},
  cards:[picture()],presentation:[structuredClone(framing)],profile:{votes:{},weights:{}},revision:1});

test('framing audit distinguishes clipped heads, protected actions, and missing evidence',()=>{
  const c=picture(),range=clip.sourceUs;
  assert.equal(position([...keys(.25),{atUs:2000000,x:.75}],1000000),.5);
  assert.equal(audit(c,range,keys(.25)).visibility,0);
  assert.equal(audit(c,range,keys(.7)).visibility,1);
  c.protect=[{left:.4,right:.6,atUs:2400000}];
  assert.equal(audit(c,range,keys(.7)).lost,1);
  assert.equal(audit(c,range,keys(.5)).lost,0);
  assert.equal(audit(c,range,keys(.5)).motion,null);
  c.tracks[5].personCandidates[0].sure=.01;
  assert.equal(audit(c,range,keys(.7)).personSamples,7);
  assert.throws(()=>audit(c,range,keys(.94)),/invalid_crop_track/);
});

test('recut improves the same track and respects protected regions, locks and audio',()=>{
  const original=scenario();
  const alt=repair(original);
  assert.equal(alt.review.shots[0].after.visibility,1);
  assert.equal(alt.review.shots[0].after.focus,3);
  assert.deepEqual(alt.plan.bgm,original.plan.bgm);
  assert.deepEqual(original.presentation[0].keys,keys(.25));
  const blocked=repair({...original,rules:{protect:[{assetId:'v001',atUs:2000000,left:.2,right:.9}]}});
  assert.deepEqual(blocked.review.changes,[]);
  original.plan.lockedRanges=[[59,62]];
  assert.equal(repair(original).review.shots[0].status,'locked');
  original.plan.lockedRanges=[];
  original.plan.decisions[0].keepSourceAudio=true;
  assert.deepEqual(repair(original).review.changes,[]);
});

test('rejected crop is excluded, confirmed shot is immutable, and an eligible alternate is usable',()=>{
  const src=scenario(),candidate=repair(src);
  const {decision}=candidate.review.shots[0];
  src.profile.votes[decision]='reject';
  assert.notEqual(repair(src).review.shots[0].decision,decision);
  src.profile.votes[decisionKey(clip,framing)]='accept';
  assert.equal(repair(src).review.shots[0].status,'accepted');
  const swap=scenario();
  swap.cards[0].tracks.forEach(s=>{s.personCandidates[0].head.right=.97;s.personCandidates[0].head.left=.02;});
  swap.cards.push({...picture('v002'),framing:{size:[1,1],samples:[{x:.5,atUs:0}]}});
  assert.equal(repair(swap).review.shots[0].status,'replace');
  swap.cards[1].stage='table';
  assert.deepEqual(repair(swap).review.changes,[]);
});

test('memory is explicit, idempotent, scoped to authorized evidence, reversible and bounded',()=>{
  const path=temp(),ids=[1,2,3,4].map(n=>'ev_'+String(n).repeat(64));
  const entry=i=>({key:ids[i].slice(3),evidence:ids[i],metrics:{
    stability:i<2?.95:.1,detail:.5,visibility:null,motion:null}});
  let db=memory(path);
  assert.equal(db.profile(ids).count,0);
  assert.equal(db.record(entry(0),'accept'),1);
  assert.equal(db.record(entry(0),'accept'),0);
  assert.equal(db.profile(ids).weights.stability,0);
  db.close();
  db=memory(path);
  db.record(entry(1),'accept');db.record(entry(2),'reject');db.record(entry(3),'reject');
  assert.equal(db.profile(ids).weights.stability,2);
  assert.ok(preference(entry(0).metrics,db.profile(ids))>preference(entry(3).metrics,db.profile(ids)));
  assert.equal(db.profile(ids.slice(1)).weights.stability,0);
  assert.equal(db.profile([]).count,0);
  db.record(entry(0),'clear');
  assert.equal(db.profile(ids).count,3);
  db.record(entry(1),'reject');
  assert.equal(db.profile(ids).votes[entry(1).key],'reject');
  assert.throws(()=>db.record(entry(0),'auto'),/invalid_feedback/);
  db.close();
});

test('review branch changes its own head only',async()=>{
  const project=temp();
  await withDraft(project,(state,save)=>{
    Object.assign(state,{active:'old',revision:1,versions:[{id:'old'}]});save();
  },'chronology');
  await withDraft(project,(state,save)=>{
    assert.equal(state.active,'old');
    state.active='new';state.revision++;save();
  },'review');
  await withDraft(project,state=>assert.equal(state.active,'old'),'chronology');
  await withDraft(project,state=>assert.equal(state.active,'new'),'review');
});

test('replaced footage has a distinct source origin and content offset',async()=>{
  const {sourceTicks}=await import('../packages/drafts/engine.mjs');
  const item={offset:6261023765,content:{media:{time:{linear:{src_in:70560000}}}}};
  assert.equal(sourceTicks(item),6331583765);
  item.content.media.time.linear.src_in=-70560000;
  assert.equal(sourceTicks(item),6190463765);
  item.content.media.time={keyed:{}};
  assert.throws(()=>sourceTicks(item),/非原速/);
});

test('Pi compilation uses feedback only as a local tie-break and never puts it in the brief',async()=>{
  const {storyBrief,selectArc}=await import('../packages/agent/continuity.mjs');
  const pool=['outside','outside','mic','kitchen','seat','call','table','raise'].map((stage,i)=>({
    stage,atMs:1000*i,assetId:'v00'+i,photo:i===7,minFrames:80,maxFrames:160,affinity:i===1?.1:0}));
  const preferences=pool.map(c=>({assetId:c.assetId,priority:3,weight:3}));
  assert.equal(selectArc(pool,preferences)[0].assetId,'v001');
  preferences[0].priority=4;
  assert.equal(selectArc(pool,preferences)[0].assetId,'v000');
  assert.deepEqual(storyBrief({cards:[pool[1]]},{}),[{assetId:'v001',relativeSeconds:0}]);
});

test('same action in distinct episodes does not trigger a repair loop',()=>{
  const src=scenario();
  src.cards.push({...picture('v002'),description:'冲线',atMs:5000});
  src.cards[0].description='起跑';
  src.plan.decisions.unshift({...clip,assetId:'v002',evidenceId:'ev_v002'});
  src.presentation.unshift({...framing,assetId:'v002'});
  assert.throws(()=>repair(src),/event_reversal/);
  assert.doesNotThrow(()=>repair({...src,rules:{episodes:{v002:'first',v001:'second'}}}));
});
