import test from 'node:test';
import assert from 'node:assert/strict';
import {clock} from '../packages/acceptance/chronology.mjs';
import {cue,checkOrder,selectArc,cleanLine,storyBrief,rhythm,cropTrack,presentation} from '../packages/agent/continuity.mjs';

test('QuickTime and validated source EXIF agree across offsets without using import time',()=>{
  const at=clock('2026-11-21T13:22:22+0800');
  assert.ok(Number.isSafeInteger(at));
  assert.equal(clock('2026:11:21 05:22:22','+00:00'),at);
  assert.equal(clock('2026-11-21T05:22:22Z'),at);
  for(const date of [undefined,'2026:11:21 18:03:32','2026-02-30T19:10:01+0800','not a date'])
    assert.equal(clock(date),null);
});

const card=(stage,i,extra={})=>({stage,assetId:'v00'+i,atMs:i*10000,minFrames:80,maxFrames:155,...extra});
test('checks both chronology and phase reversals, including non-adjacent conflicts',()=>{
  assert.equal(cue('低头举着小玻璃杯'),'raise');
  assert.equal(cue('几人伸手整理餐盘'),'table');
  assert.equal(cue('烤箱和橱柜'),'kitchen');
  assert.equal(cue('坐在旁边'),'seat');
  assert.equal(cue('有人移动'),'unknown');
  assert.throws(()=>checkOrder([card('table',3),card('raise',2)]),/capture_reversal/);
  assert.throws(()=>checkOrder([card('raise',1),card('seat',2),card('table',3)]),/event_reversal/);
  assert.throws(()=>checkOrder([card('call',2),card('kitchen',3)]),/event_reversal/);
  assert.throws(()=>checkOrder([card('seat',1,{atMs:null})]),/missing_capture_clock/);
  assert.throws(()=>checkOrder([card('seat',1),card('seat',1)]),/duplicate_picture/);
  checkOrder([card('kitchen',1),card('call',2),card('table',3),card('raise',4)]);
});

test('priorities can choose a single exterior, never rewrite source clocks or phases',()=>{
  const cards=['outside','outside','mic','kitchen','seat','call','table','raise']
    .map((stage,i)=>card(stage,i,{photo:stage==='raise'}));
  const preferences=cards.map((c,i)=>({assetId:c.assetId,priority:i===1?5:1,
    atMs:-1,stage:'invented',weight:3}));
  const chosen=selectArc(cards.toReversed(),preferences);
  assert.deepEqual(chosen.map(c=>c.assetId),cards.slice(1).map(c=>c.assetId));
  assert.equal(chosen.at(-1).stage,'raise');
  assert.equal(chosen.at(-1).atMs,70000);
  const incompatible=structuredClone(cards);
  incompatible.at(-1).atMs=35000;
  assert.throws(()=>selectArc(incompatible,preferences),/no_consistent_sequence/);
});

test('dialogue handles exclude neighbours and cannot override a VAD overlap',()=>{
  const line={type:'dialogue',id:'line',sourceUs:[7750000,10300000]};
  const asset={durationUs:20000000,events:[line,
    {type:'dialogue',sourceUs:[330000,7370000]},{type:'speech',sourceUs:[7750000,8640000]}]};
  assert.deepEqual(cleanLine(asset,line,95),[7500000,10666667]);
  assert.equal(cleanLine(asset,line,76),null);
  asset.events.push({type:'speech',sourceUs:[10200000,11000000]});
  assert.equal(cleanLine(asset,line,95),null);
});

test('Pi sees a whitelist of relative times, anonymous IDs and the selected line only',()=>{
  const cards=[card('call',2,{evidenceId:'chosen',framing:{secret:1}}),card('mic',1,{path:'private'}),
    card('unknown',3,{atMs:null})];
  const index={assets:[{id:'v002',events:[{id:'other',data:{raw:'private'}},
    {id:'chosen',type:'dialogue',data:{raw:'吃饭了'}}]}]};
  assert.deepEqual(storyBrief({cards},index),[{assetId:'v001',relativeSeconds:0},
    {assetId:'v002',relativeSeconds:10,line:'吃饭了'}]);
  assert.throws(()=>storyBrief({cards:[card('mic',1,{assetId:'/local'})]},index),/invalid_asset_id/);
});

test('beat choices are soft, fixed shots and the full 900-frame duration are hard',()=>{
  const cards=Array.from({length:6},()=>({weight:3,minFrames:130,maxFrames:180}));
  const beat=f=>({atUs:Math.round(f*1e6/30),data:{confidence:.8}});
  const cuts=rhythm(cards,[beat(152),beat(302)]);
  assert.deepEqual(cuts.slice(0,3),[0,152,302]);
  assert.equal(cuts.at(-1),900);
  cards[0].maxFrames=150;
  assert.ok(rhythm(cards,[beat(152)])[1]<=150);
  assert.throws(()=>rhythm(cards.slice(0,3),[]),/no_timing_solution/);
});

test('portrait motion is bounded and ambiguous group edges remain visible in review',()=>{
  const framing={size:[.32,1],samples:[.1,.1,.9,.9,.9].map((x,i)=>({x,atUs:i*250000,heads:[[.88,.97]]}))};
  const c={framing,stage:'call',assetId:'v002',atMs:42,evidenceId:'a'};
  const keys=cropTrack(c);
  keys.forEach(({x},i)=>{
    assert.ok(x>=.16 && x<=.84);
    if(i)assert.ok(Math.abs(x-keys[i-1].x)<=.03001);
  });
  const [f]=presentation({decisions:[{evidenceId:'a',sourceUs:[0,1000000]}]},{cards:[c]});
  assert.equal(f.reviewEdges,true);
  assert.deepEqual(cropTrack({framing:{...framing,size:[1,1]}}),[{atUs:0,x:.5}]);
});
