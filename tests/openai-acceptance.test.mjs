import test from 'node:test';
import assert from 'node:assert/strict';
import { shortlist } from '../packages/acceptance/selection.mjs';
import { supportedAccount } from '../packages/acceptance/account.mjs';
import { allowance,receipt } from '../packages/acceptance/openai.mjs';
import { creativeChecks,narrowEvidence,suggestRange,repairHints } from '../packages/acceptance/rules.mjs';
import { requireThat,search } from '../packages/agent/policy.mjs';
import { thumbnail } from '../packages/agent/thumbnail.mjs';

test('authorize one thumbnail per chosen source, including the selected speech frame',()=>{
  const videos=Array.from({length:6},(_,i)=>({kind:'video',id:'v'+i,events:[
    {id:'s'+i,type:'shot',sourceUs:[0,30000000],frameUs:[15000000]},
    {id:'d'+i,type:'dialogue',sourceUs:[2200000,4500000],frameUs:[3500000]},
  ]}));
  const photos=Array.from({length:39},(_,i)=>({kind:'image',id:'p'+i,events:[{id:'ph'+i,type:'photo'}]}));
  const audio={id:'a',kind:'audio',events:[{type:'audio',sourceUs:[0,31000000]}]};
  const index={assets:[...videos,...photos,audio]};
  const sel=shortlist(index,{dialogue:'d3'});
  assert.equal(sel.frames.length,9);
  assert.equal(sel.frames[3].event.id,'d3');
  assert.equal(new Set(sel.frames.map(f=>f.assetId)).size,9);
  assert.throws(()=>shortlist(index,{dialogue:'unknown'}),/missing_selected/);
  assert.throws(()=>shortlist(index,{photos:['p1','p1']}),/invalid_photos/);
  assert.throws(()=>shortlist(index,{photos:['p1','p2','p3','p4']}),/invalid_photos/);
});

test('the actual search data excludes unrelated audio, notes and prior model claims',()=>{
  const event=(id,value)=>({id,type:'dialogue',sourceUs:[0,1000000],frameUs:[1],data:{raw:value},
    inferences:[{source:'openai/current/visual-v1/1/1',text:'allowed'},{source:'openai/other/visual-v1/1/1',text:'secret'}],
    corrections:[{text:'secret'}]});
  const index={assets:[{id:'v001',kind:'video',events:[event('a','line'),event('b','secret')]},
    {id:'a001',kind:'audio',events:[event('c','secret')]}]};
  narrowEvidence(index,{visionIds:['a'],keep:['a']},'current');
  const result=search(index,{type:'dialogue'});
  assert.equal(result.total,1);
  assert.equal(result.items[0].raw,'line');
  assert.match(JSON.stringify(result),/allowed/);
  assert.doesNotMatch(JSON.stringify(result),/secret/);
});

test('require account access, Responses, image input and matching local price',()=>{
  const card={id:'new',endpoints:['responses'],inputs:['text','image'],outputs:['text'],inputPrice:1,outputPrice:5};
  const model={id:'new',type:'chat',provider:'openai',api:'openai-responses',baseUrl:'https://api.openai.com/v1',
    input:['text','image'],cost:{input:1,output:5}};
  const list=[{id:'new'}];
  assert.equal(supportedAccount(list,[model],[card]).length,1);
  for(const change of [{inputPrice:2},{deprecated:true},{endpoints:[]},{inputs:['text']}])
    assert.deepEqual(supportedAccount(list,[model],[{...card,...change}]),[]);
  assert.deepEqual(supportedAccount([],[model],[card]),[]);
  assert.deepEqual(supportedAccount(list,[{...model,baseUrl:'https://example.org'}],[card]),[]);
});

test('two passes share one ceiling and an uncertain call cannot be silently retried',()=>{
  const cap=2000000;
  const prev={status:'completed',grantKey:'g',provider:'openai',transport:'account',limit:cap,images:9,estimatedMicroUsd:170000};
  assert.equal(allowance(prev,'g',cap),1830000);
  for(const state of [{status:'pending'},{status:'verify_usage'},{transport:'fixture'},{grantKey:'x'},{estimatedMicroUsd:cap}])
    assert.throws(()=>allowance({...prev,...state},'g',cap));
  assert.throws(()=>allowance(null,'g',cap+1));
  assert.doesNotMatch(JSON.stringify(receipt({steps:[],plan:{reason:'secret'},apiKey:'secret'})),/secret/);
});

test('remove encoder metadata and reject oversize JPEG or trailing payload',()=>{
  const clean=Buffer.from('ffd8ffc00008080040004001ffda00030111ffd9','hex');
  const withExif=Buffer.concat([clean.subarray(0,2),Buffer.from('ffe100074578696600','hex'),clean.subarray(2)]);
  assert.deepEqual(thumbnail(withExif),clean);
  const big=Buffer.from(clean);
  big.writeUInt16BE(4096,7);
  assert.throws(()=>thumbnail(big),/invalid_thumbnail/);
  assert.throws(()=>thumbnail(Buffer.concat([clean,clean])),/invalid_thumbnail/);
});

test('follow-up and local replacement debit prior requests without expanding the image grant',()=>{
  const prev={status:'needs_input',grantKey:'s',provider:'openai',transport:'account',limit:2000000,
    images:9,estimatedMicroUsd:14195};
  assert.equal(allowance(prev,'s',2000000,true),1985805);
  assert.throws(()=>allowance(prev,'s',2000000));
  const reply={...prev,status:'completed',images:0,totalImages:9,estimatedMicroUsd:10000,totalMicroUsd:24195};
  assert.equal(allowance(reply,'s',2000000),1975805);
  assert.throws(()=>allowance(reply,'s',2000000,true));
});

test('creative revision requires selected evidence and exactly one replacement',()=>{
  const previousPlan={baseRevision:0,timeline:{width:1080,height:1920,fpsNum:30,fpsDen:1,durationFrames:900},
    decisions:[{assetId:'v001',sourceUs:[0,25000000],timelineFrames:[0,750],evidenceId:'v'},
      {assetId:'p001',sourceUs:null,timelineFrames:[750,900],keepSourceAudio:false,evidenceId:'p'}],
    bgm:{timelineFrames:[0,900],bgmGainDb:[[0,-12]]}};
  const plan=structuredClone(previousPlan);
  plan.baseRevision=1;
  const check=()=>creativeChecks(plan,{previousPlan,visionIds:['v','p','q'],acceptance:{replaceIndex:1}},requireThat);
  assert.throws(check,/replace_one/);
  plan.decisions[1].assetId='p002';
  plan.decisions[1].evidenceId='unknown';
  assert.throws(check,/reviewed_evidence/);
  plan.decisions[1].evidenceId='q';
  check();
  plan.bgm.bgmGainDb[0][1]=-9;
  assert.throws(check,/every_other/);
});

test('a 2.55 s phrase fits inside a four second cut without truncating either side',()=>{
  const line={id:'line',type:'dialogue',sourceUs:[7750000,10300000],frameUs:[9000000]};
  assert.deepEqual(suggestRange(line,21931700,120),[7000000,11000000]);
  assert.equal(suggestRange(line,21931700,76),null);
  const shot={id:'shot',type:'shot',frameUs:[16400000],sourceUs:[0,32833333]};
  const proposal={decisions:[{assetId:'v002',evidenceId:'shot',timelineFrames:[810,900],sourceUs:[12000000,15000000]}]};
  const hints=repairHints(proposal,{assets:[{id:'v002',events:[shot],durationUs:32833333}]});
  assert.deepEqual(hints,[{assetId:'v002',frames:90,sourceUs:[14900000,17900000]}]);
  assert.equal(proposal.decisions[0].sourceUs[0],12000000);
});

test('reject a ramp that recovers under the required phrase and require both low keys',()=>{
  const request={acceptance:{},keep:['line'],visionIds:['line','photo']};
  const plan={timeline:{width:1080,height:1920,fpsNum:30,fpsDen:1,durationFrames:900},
    decisions:[{evidenceId:'line',sourceUs:[7000000,11000000],timelineFrames:[150,270]},
      {evidenceId:'photo',sourceUs:null}],lockedRanges:[[150,270]],
    bgm:{timelineFrames:[0,900],bgmGainDb:[[0,-24],[145,-36],[275,-24],[899,-24]]}};
  const check=()=>creativeChecks(plan,request,requireThat);
  assert.throws(check,/hold_bed/);
  plan.bgm.bgmGainDb=[[0,-5],[138,-5],[150,-17],[270,-17],[282,-5],[899,-60]];
  check();
  plan.lockedRanges=[[150,269]];
  assert.throws(check,/lock_the_dialogue/);
});
