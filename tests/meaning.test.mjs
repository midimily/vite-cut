import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync,mkdirSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cues,roles,appearance,responses,relation,meaning,report } from '../packages/narrative/meaning.mjs';
import { energy,clothing } from '../packages/narrative/signals.mjs';
import { preferences,contrast,describe,zeros } from '../packages/narrative/taste.mjs';

const shot=(assetId,atMs,stage,description='',voice='')=>{
  const c={assetId,atMs,stage,description,episode:'a',anchor:500000,events:[],tracks:[],analysis:{tracks:[]},
    samples:[],lines:[{id:'line',data:{raw:voice},sourceUs:[0,1000000]}]};
  const ref={timelineFrames:[0,30],keepSourceAudio:!!voice,evidenceId:'line',sourceUs:[0,1000000]};
  const info={events:[],pairs:[],visibleTogether:0};
  return {c,ref,info,meaning:{hints:cues(c,ref),cast:{people:[]}}};
};
const layout={retainedWidth:1,keys:[{atUs:0,x:.5}]};
const lift=(id,t)=>({actors:[id],kind:'lift',state:'complete',startUs:t,peakUs:t+250000,endUs:t+500000});
const person=(id,x,count)=>({id,samples:Array.from({length:count},(_,i)=>({centre:{x,y:.35},atUs:i*125000,size:.2,concat:id}))});

test('visible persistent action can establish a lead but a balanced group has no forced protagonist',()=>{
  const {c,ref,info}=shot('a',0,'mic','两人同框');
  c.analysis.tracks=[person(1,.5,8),person(2,.85,6)];
  info.events=[lift(1,0)];
  const r=roles(c,ref,layout,info,cues(c,ref));
  assert.equal(r.focus,'lead');
  assert.deepEqual(r.people.map(p=>p.role),['lead','support']);
  c.analysis.tracks=[person(1,.25,8),person(2,.75,8)];
  info.events=[];
  assert.equal(roles(c,ref,layout,info,cues(c,ref)).focus,'group');
  assert.equal(roles(c,ref,{...layout,retainedWidth:.2},info,cues(c,ref)).focus,'unknown');
  c.analysis.tracks=[person(1,.5,4)];
  assert.equal(roles(c,ref,layout,info,cues(c,ref)).focus,'unknown');
});

test('torso sampling excludes an overlapping person, muted colours and ambiguous matches',()=>{
  const p={body:{left:.2,right:.65,top:0,bottom:.9},head:{bottom:.22},sure:.87};
  const buf=Buffer.alloc(128*112*3,80);
  assert.deepEqual(clothing(buf,p,[p]),Array(6).fill(80));
  assert.equal(clothing(buf,p,[p,{...p}]),null);
  const a={id:'t1',color:[150,72,62,135,84,66],share:1,screenX:.44};
  const b={...a,id:'t2',screenX:.48};
  assert.deepEqual(appearance([a],[b]),{from:'t1',to:'t2',screenJump:.04});
  assert.equal(appearance([a],[b,{...b,id:'t3'}]),null);
  assert.equal(appearance([a],[{...b,share:.3}]),null);
  const gray={...a,color:Array(6).fill(30)};
  assert.equal(appearance([gray],[gray]),null);
  const first=shot('v001',0,'mic'),second=shot('v002',3000,'unknown');
  first.meaning.cast.people=[a]; second.meaning.cast.people=[b];
  assert.equal(relation(first,second).kind,'wardrobe');
  second.c.episode='other';
  assert.equal(relation(first,second),null);
});

test('only staggered complete motion from distinct co-visible actors suggests a response',()=>{
  const pair={actors:[1,2],visible:6,span:[0,1800000]};
  const check=b=>responses({events:[lift(1,0),b],pairs:[pair]});
  assert.equal(check(lift(2,700000)).length,1);
  for(const b of [lift(2,0),lift(1,500000),lift(2,3000000),{...lift(2,600000),state:'partial'}])
    assert.deepEqual(check(b),[]);
  pair.visible=2;
  assert.deepEqual(check(lift(2,700000)),[]);
});

test('a thematic sequence is weaker than an immediate reply and discarded audio is not dialogue',()=>{
  const a=shot('a',0,'call','','吃飯了'),b=shot('b',126000,'table','多人围坐');
  assert.equal(relation(a,b).kind,'echo');
  const spoken=shot('c',2500,'dialogue','','来啦');
  assert.equal(relation(a,spoken).kind,'reply');
  spoken.ref.keepSourceAudio=false;
  spoken.meaning.hints=cues(spoken.c,spoken.ref);
  assert.equal(relation(a,spoken).kind,'nearby');
  const x=shot('d',3000,'unknown','似乎在点头，没有微笑');
  assert.equal(x.meaning.hints.smile,false);
  assert.equal(relation(a,x).kind,'nearby');
  b.c.atMs=-5;
  assert.equal(relation(a,b),null);
});

test('trigger, reaction and workflow precedence retain separate evidence',()=>{
  const start=shot('a',0,'dialogue','','预备，开始');
  const run=shot('b',3000,'unknown');
  run.c.events=[{workflow:'race',phase:1,episode:'a'}];
  assert.equal(relation(start,run).kind,'trigger');
  start.c.events=[{workflow:'race',phase:0,episode:'a'}];
  run.c.atMs=90000;
  assert.equal(relation(start,run).kind,'prerequisite');
  const action=shot('c',0,'mic');
  action.info.events=[lift(1,100000)];
  const reaction=shot('d',1500,'unknown','有人点头');
  assert.equal(relation(action,reaction).kind,'reaction');
  reaction.c.photo=true;
  reaction.meaning.hints=cues(reaction.c,reaction.ref);
  assert.equal(relation(action,reaction).kind,'nearby');
});

test('intensity measures the mix and shot timing, including a short last bin',()=>{
  assert.deepEqual(energy(Float32Array.from([0,0,1,1]),4),[-90,0]);
  const clips=[0,1,2,3].map(i=>{
    const p=shot('v00'+i,i*3000,'mic','',i===2?'开始':'');
    p.f=layout;
    p.ref.timelineFrames=[28*i,28*(i+1)];
    p.meaning=meaning(p,{bedDb:Array(8).fill(-22),gains:[[0,-25],[56,-2],[84,-4],[111,-30]]},[]);
    return p;
  });
  const {curve,peak,chapters}=report(clips,[0,1,2,3]);
  assert.equal(curve.length,8);
  assert.equal(curve.at(-1).end,112);
  assert.equal(peak.shot,2);
  assert.ok(chapters[2].level>chapters[3].level);
  assert.ok(chapters[1].level>chapters[0].level);
});

test('a real preference is explicit, scoped, repeatable, replaceable and reversible',t=>{
  const project=mkdtempSync(join(tmpdir(),'taste-'));
  mkdirSync(join(project,'.vite-cut-index'));
  const db=preferences(project);
  t.after(()=>{db.close();rmSync(project,{recursive:true,force:true});});
  const scope=['a','b'];
  const rows=['voice','arc','rhythm'].map((style,i)=>({key:String(i),style,vector:zeros().with(0,.1*i)}));
  const before=db.read(scope);
  assert.deepEqual(before.weights,zeros());
  assert.equal(db.record(scope,rows,'rhythm'),1);
  const learned=db.read(scope);
  assert.equal(learned.count,1);
  assert.ok(learned.weights[0]>0 && learned.weights[0]<=.5);
  assert.equal(db.record(['b','a'],rows.toReversed(),'rhythm'),0);
  assert.deepEqual(db.read(scope),learned);
  assert.equal(db.read(['b']).count,0);
  assert.throws(()=>db.record(scope,rows,'winner'),/invalid_choice/);
  assert.equal(db.record(scope,rows,'voice'),1);
  assert.ok(db.read(scope).weights[0]<0);
  assert.equal(db.read(scope).count,1);
  const other=rows.map(r=>({...r,key:r.key+'2'}));
  db.record(scope,other,'voice');
  assert.equal(db.read(scope).count,2);
  assert.ok(db.read(scope).weights[0]<-.5);
  db.record(scope,other,'clear');
  db.record(scope,rows,'clear');
  assert.deepEqual(db.read(scope),before);
  assert.deepEqual(contrast(rows,'arc'),zeros());
});

test('previous narrative versions can contribute edit features without inferring a preference',()=>{
  const v=describe({plan:{timeline:{durationFrames:300},decisions:[
    {timelineFrames:[0,120],sourceUs:null},{timelineFrames:[120,300],sourceUs:[0,6000000],keepSourceAudio:true}]},
    narrative:{onBeat:1,shots:[{events:[],chapter:0},{events:[lift(1,0)],chapter:3}]}});
  assert.deepEqual(v,[.4,.6,.4,1,.6,.1,0,0]);
});

test('Pi keeps competing prefixes until it can score the response across a cut',async()=>{
  const {compete}=await import('../packages/narrative/competition.mjs');
  const {scales}=await import('../packages/narrative/taste.mjs');
  const ends=[0,140,480,720,900];
  const slots=[0,1,2,3].map(chapter=>({chapter,options:[{id:chapter,a:ends[chapter],b:ends[chapter+1],
    quality:80,stable:.8,pair:0,full:0,preference:0,story:{level:[.2,.4,.7,.3][chapter],
      focus:0,response:0,links:{[chapter-1]:0},vector:zeros()}}]}));
  const alt=structuredClone(slots[1].options[0]);
  alt.id=4;
  alt.quality=75;
  slots[1].options.push(alt);
  slots[2].options[0].story.links[4]=1;
  const input={slots,beats:[],total:900,semantic:{scales,weights:zeros()}};
  const after=compete(input);
  assert.ok(after.every(p=>p.ids[1]===4 && p.tasteBonus===0));
  slots[2].options[0].story.links[4]=0;
  const before=compete(input);
  assert.equal(before.find(p=>p.id==='gesture').ids[1],1);
  assert.ok(before.every(p=>p.score<=100));
});

test('audio levels and private measurements do not leak into the public story',()=>{
  const clips=[0,1,2,3].map(i=>{
    const p=shot('a'+i,i*2000,'mic','人物手持话筒','秘密对白');
    p.f=layout;
    p.ref.timelineFrames=[30*i,30*(i+1)];
    p.c.analysis.tracks=[person(1,.4,8)];
    p.meaning=meaning(p,{bedDb:Array(8).fill(-22),gains:[[0,0]]},[]);
    p.meaning.cast.people[0].color=[255,10,5,255,0,1];
    return p;
  });
  const json=JSON.stringify(report(clips,[0,1,2,3]));
  assert.doesNotMatch(json,/秘密对白|人物手持|color|bedDb|clothes|255/);
});
