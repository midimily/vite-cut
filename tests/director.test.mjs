import test from 'node:test';
import assert from 'node:assert/strict';
import { budgets, selectModel } from '../packages/agent/policy.mjs';
import { checkReply } from '../packages/agent/models.mjs';

const card=(id,price,fields={})=>({id,provider:'openai',type:'chat',input:['text','image'],
  cost:{input:price,output:price*4,cacheRead:price,cacheWrite:0},maxTokens:5000,contextWindow:10000,...fields});
const models=[card('economical',1),card('quality',4),card('later',2),card('no-price',0)];
const settings={provider:'openai',purpose:'plan',remaining:500000,outputTokens:1000,mode:'economy',
  account:[{id:'economical',tools:true,rank:1},{id:'quality',tools:true,images:true,rank:2},
    {id:'no-price',tools:true,rank:99}]};
const choose=(options,list=models)=>selectModel(list,{...settings,...options});

test('account, modalities, cost and newly listed capability determine routing',()=>{
  assert.equal(choose({}).model.id,'economical');
  assert.equal(choose({mode:'professional'}).model.id,'quality');
  assert.equal(choose({purpose:'vision'}).model.id,'quality');
  const account=[...settings.account,{id:'later',rank:10,tools:true}];
  assert.equal(choose({mode:'professional',account}).model.id,'later');
  assert.equal(choose({mode:'professional',remaining:15000,account}).model.id,'economical');
  assert.equal(choose({mode:'custom',customId:'quality'}).reserve,56000);
  assert.throws(()=>choose({mode:'custom',customId:'later'}),/model_unavailable/);
  assert.throws(()=>choose({mode:'custom',customId:'no-price'}),/model_unavailable/);
  assert.throws(()=>choose({remaining:13999}),/budget_exhausted/);
  assert.throws(()=>choose({account:[{id:'quality',images:true}]}),/model_unavailable/);
  assert.throws(()=>choose({provider:'deepseek',purpose:'vision'}),/provider_not_approved/);
  assert.throws(()=>choose({purpose:'vision'},[card('quality',1,{input:['text']})]),/model_unavailable/);
});

test('limit malformed budgets and fail closed on unknown cost',()=>{
  assert.equal(budgets().microUsd,0);
  for(const bad of [{turns:0},{tools:65},{microUsd:-1},{microUsd:Infinity},{outputTokens:0.4},{extra:1}]) {
    assert.throws(()=>budgets(bad),/invalid_budget/);
  }
  const msg={role:'assistant',stopReason:'toolUse',content:[],usage:{input:2,output:1,cacheRead:3,cacheWrite:0}};
  assert.equal(checkReply(msg,models[0],false).microUsd,9);
  assert.equal(checkReply(msg,models[0],true).microUsd,0);
  assert.throws(()=>checkReply({...msg,usage:{}},models[0],false),/outcome_unknown/);
  assert.throws(()=>checkReply({...msg,stopReason:'error'},models[0],false),/outcome_unknown/);
});
