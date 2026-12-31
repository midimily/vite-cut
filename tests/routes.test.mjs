import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { castRoutes,paceRoutes } from '../packages/routes/search.mjs';
import { designSound,bridgeMix } from '../packages/routes/sound.mjs';
import { critique,replacement } from '../packages/routes/critic.mjs';
import { selectedRoutes } from '../packages/routes/review.mjs';
import { hash } from '../packages/media-index/contract.mjs';

function card(id,values) {
  const row={id,lo:60,hi:200,lock:null,required:false,human:0,place:0,process:0,
    performance:0,result:0,photo:0,detail:0,action:0,line:false,dialogue:0,
    stable:.7,quality:75,preference:0,affinity:0,warm:0,...values};
  row.options=Array(row.hi-row.lo+1).fill(70);
  return row;
}
const cards=[card(0,{place:1}),card(1,{place:1}),card(2,{performance:1,human:1,action:1}),
  card(3,{detail:1,process:1}),card(4,{photo:1,human:1}),card(5,{lock:[470,565],lo:95,hi:95,line:true,
    required:true,human:1,dialogue:1}),card(6,{detail:1,process:1}),card(7,{photo:1,human:1}),
  card(8,{result:1,photo:1,warm:1,human:1,process:1,required:true})];

test('route search changes the cast and honours a timed lock at different indices',()=>{
  const routes=castRoutes({cards,total:900,conflicts:[]});
  const requests=routes.map(r=>r.options[0]);
  assert.equal(new Set(requests.map(r=>r.ids.join())).size,3);
  assert.ok(requests[0].ids.includes(2));
  assert.ok(requests[1].ids.includes(0) && requests[1].ids.includes(1));
  assert.ok(!requests[2].ids.includes(2));
  const paths=paceRoutes({cards,requests,total:900,beats:[120,220,310],weights:Array(8).fill(0)});
  assert.ok(new Set(paths.map(p=>p.ids.indexOf(5))).size>1);
  for(const p of paths) {
    const j=p.ids.indexOf(5);
    assert.deepEqual(p.ends.slice(j-1,j+1),[470,565]);
    assert.equal(p.ends.at(-1),900);
    assert.equal(p.ids.at(-1),8);
    assert.equal(new Set(p.ids).size,p.ids.length);
  }
});

test('excluded pairs, pinned subjects and holes in the timing lattice are respected',()=>{
  const input=structuredClone(cards);
  input[4].required=true;
  const routes=castRoutes({cards:input,total:900,conflicts:[[0,1]]});
  for(const route of routes) for(const p of route.options) {
    assert.ok(p.ids.includes(4) && !(p.ids.includes(0) && p.ids.includes(1)));
  }
  input[4].options.fill(null);
  assert.deepEqual(paceRoutes({cards:input,requests:[routes[0].options[0]],total:900,beats:[],weights:Array(8).fill(0)}),[null]);
});

const index={assets:[{id:'x',durationUs:20000000,analyses:{vad:{status:'completed'}},media:{audio:{}},
  events:[{id:'e',type:'shot',sourceUs:[0,20000000]}]}]};
const plan={bgm:{sourceUs:[0,30000000],timelineFrames:[0,900]},lockedRanges:[[470,565]],
  decisions:[{assetId:'x',evidenceId:'e',sourceUs:[4000000,8000000],timelineFrames:[120,240],keepSourceAudio:false}]};
const design=(p=plan,i=index,style='atmosphere')=>designSound(p,i,['outside'],style).bridges;
test('a real J/L bridge stays in sync and is disallowed near a speech or frame lock',()=>{
  const [cut]=design();
  assert.deepEqual(cut.picture,[120,240]);
  assert.deepEqual(cut.timelineFrames,[105,258]);
  assert.deepEqual(cut.sourceUs,[3500000,8600000]);
  assert.equal(design(plan,index,'portrait').length,0);
  for(const type of ['speech','dialogue','beat']) {
    const i=structuredClone(index);
    i.assets[0].events.push({type,sourceUs:[3900000,8100000]});
    assert.equal(design(plan,i).length,0);
  }
  assert.equal(design({...plan,lockedRanges:[[100,265]]}).length,0);
  const bad=structuredClone(index);
  bad.assets[0].analyses.vad.status='failed';
  assert.equal(design(plan,bad).length,0);
});

test('the print preserves both channels outside its fades, rejects silence and limits peaks',()=>{
  const bridge={timelineFrames:[1,5],fade:1,targetDb:-30,duckDb:-4};
  const music=new Float32Array(6*3200).fill(.25),room=new Float32Array(4*3200).fill(.06);
  for(let i=1;i<room.length;i+=2) room[i]=-.06;
  bridgeMix(music,room,bridge);
  assert.ok(music.subarray(0,3202).every(x=>x===.25));
  assert.ok(music.subarray(5*3200-2).every(x=>x===.25));
  assert.ok(music[8000]>music[8001]);
  assert.ok(Math.abs((music[8000]+music[8001])/2-.25*10**(-4/20))<1e-6);
  assert.throws(()=>bridgeMix(music,new Float32Array(room.length),bridge),/empty_ambience/);
  assert.throws(()=>bridgeMix(music,room.subarray(1),bridge),/invalid_bridge/);
});

const good={focus:3,close:true,chapter:[30,34,55,38],peak:2,quality:85,hits:2,
  hold:[{duration:90,place:true},{duration:120},{duration:95,fixed:true},{duration:90,still:true}]};
test('full-cut critique separates story, peak, end, actual frozen footage and tail faults',()=>{
  const bad=structuredClone(good);
  bad.focus=1;bad.close=false;bad.peak=1;bad.chapter[2]=20;
  bad.hold[1].duration=174;bad.hold.at(-1).duration=40;
  bad.observed={motion:[3,.04,2,0],peakChapter:0,audioLift:0,tailDrop:1};
  const [before,after]=critique([bad,good]);
  const found=before.notes.map(n=>n.reason);
  for(const issue of ['missingLink','unresolved','weakPeak','earlyPeak','shortEnding','flatMix','hardTail','frozen'])
    assert.ok(found.includes(issue));
  assert.equal(replacement(before,[after]),0);
  assert.equal(replacement(after,[before]),-1);
  assert.equal(replacement(before,[{...after,score:before.score+.5}]),-1);
  assert.equal(replacement(before,[{...after,notes:[{reason:'mediaFault',value:40}]}]),-1);
  assert.equal(replacement(before,[{score:after.score,notes:before.notes}]),-1);
});

test('feedback identifies the accepted recut, never an unlisted or mismatched revision',t=>{
  const tmp=mkdtempSync(join(tmpdir(),'route-vote-'));
  t.after(()=>rmSync(tmp,{recursive:true,force:true}));
  const data={batch:'test',plans:[{id:'before',style:'portrait'}],alternates:[{id:'after',style:'portrait'}]};
  const row={initial:{id:'before',score:70,notes:[{reason:'longStill',value:4}]},
    retry:{id:'after',score:73,notes:[]},accepted:true,style:'portrait',selected:'after'};
  function persist() {
    const value={confirmation:hash(data),reports:[row]};
    writeFileSync(join(tmp,'routes-review-test.json'),JSON.stringify({...value,digest:hash(value)}));
  }
  persist();
  assert.equal(selectedRoutes(tmp,data)[0].plan.id,'after');
  row.retry.id=row.selected='other';persist();
  assert.throws(()=>selectedRoutes(tmp,data),/unknown_recut/);
});
