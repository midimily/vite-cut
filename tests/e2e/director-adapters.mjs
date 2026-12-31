// Hand-built local provider events. No HTTP transport, network or account.
import assert from 'node:assert/strict';
import { openaiProvider } from '../../.local/pi/packages/ai/dist/providers/openai.js';
import { deepseekProvider } from '../../.local/pi/packages/ai/dist/providers/deepseek.js';
import { runDirector } from '../../packages/agent/director.mjs';

function openaiEvent(name,args,turn) {
  const item={type:'function_call',id:'fc_'+turn,call_id:'call_'+turn,name,arguments:''};
  const json=JSON.stringify(args);
  return [
    {type:'response.output_item.added',item},
    {type:'response.function_call_arguments.delta',delta:json},
    {type:'response.function_call_arguments.done',arguments:json},
    {type:'response.output_item.done',item:{...item,arguments:json}},
    {type:'response.completed',response:{id:'mock_'+turn,status:'completed',
      usage:{input_tokens:100,output_tokens:10,total_tokens:110}}},
  ];
}
function deepseekEvent(name,args,turn) {
  const call={index:0,type:'function',id:'call_'+turn,function:{name,arguments:JSON.stringify(args)}};
  return [
    {choices:[{index:0,delta:{role:'assistant',tool_calls:[call]},finish_reason:null}]},
    {choices:[{index:0,delta:{},finish_reason:'tool_calls'}]},
    {choices:[],usage:{prompt_tokens:100,completion_tokens:10,total_tokens:110}},
  ];
}
function answerEvents(text) {
  const item={type:'message',id:'msg_fixture',role:'assistant',status:'completed',
    content:[{type:'output_text',text,annotations:[]}]};
  return [{type:'response.output_item.added',item},{type:'response.output_item.done',item},
    {type:'response.completed',response:{id:'vision',status:'completed',
      usage:{input_tokens:800,output_tokens:80,total_tokens:880}}}];
}
function sse(events) {
  return new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')+'data: [DONE]\n\n',
    {headers:{'content-type':'text/event-stream'}});
}
export async function adapters({project,index,plan,keep}) {
  const report={};
  const ids=index.assets.map(a=>a.id);
  const limits={microUsd:25_000_000};
  for (const api of [openaiProvider(),deepseekProvider()]) {
    const provider=api.id;
    const requests=[];
    const connection={
      provider,apiKey:'sk-offline-fixture-only',
      account:api.getModels().map(m=>({id:m.id,tools:true,images:m.input.includes('image')})),
      approval:{provider,projectId:index.projectId,text:true,ids,
        fingerprints:index.assets.map(a=>a.fingerprint),maxMicroUsd:limits.microUsd},
      fixtureFetch:async (_url,init)=>{
        const payload=JSON.parse(init.body);
        requests.push(payload);
        const turn=requests.length;
        const tool=turn===1?['search',{type:'dialogue',text:'一家人'}]:['submit',{json:JSON.stringify(plan)}];
        const events=(provider==='openai'?openaiEvent:deepseekEvent)(...tool,turn);
        return sse(events);
      },
    };
    const options={project,ids,connection,limits,keep,brief:'校验同一份文字证据，保留指定对白'};
    const run=await runDirector(options);
    assert.equal(run.status,'completed',JSON.stringify({reason:run.reason,steps:run.steps,requests:requests.length}));
    assert.equal(requests.length,2);
    assert.equal(run.transport,'fixture');
    assert.deepEqual(run.plan,plan);
    assert.equal(run.steps.filter(x=>x.kind==='model').length,2);
    assert.ok(run.microUsd>0);
    assert.ok(JSON.stringify(requests[1]).includes(keep[0]));
    assert.ok(!JSON.stringify(requests).includes('data:image'));
    assert.ok(!JSON.stringify(requests).includes(project));
    assert.ok(!JSON.stringify(run).includes(connection.apiKey));
    report[provider]={fixtureRequests:requests.length,adapterModel:run.route.model,identicalPlan:true};
    const invalid=await runDirector({...options,connection:{...connection,approval:{...connection.approval,ids:[]}}});
    assert.equal(invalid.reason,'approval_required');
    const unavailable=await runDirector({...options,connection:{...connection,account:[]}});
    assert.equal(unavailable.reason,'model_unavailable');
    const limited=await runDirector({...options,limits:{microUsd:1}});
    assert.equal(limited.reason,'budget_exhausted');
    assert.equal(requests.length,2);
    let attempted=0;
    const fail={...connection,fixtureFetch:async()=>{attempted++;throw new Error('mock connection lost');}};
    const unknown=await runDirector({...options,connection:fail});
    assert.equal(unknown.status,'verify_usage');
    const again=await runDirector({project,ids,connection:fail,resumeId:unknown.id});
    assert.equal(again.status,'verify_usage');
    assert.equal(attempted,1);
    if (provider==='openai') {
      const visionIds=['shot','photo'].map(t=>index.assets.flatMap(a=>a.events).find(e=>e.type===t).id);
      const imageCounts=[];
      const fixtureFetch=async (_url,init)=>{
        const n=init.body.split('data:image/jpeg;base64,').length-1;
        imageCounts.push(n);
        if (n) return sse(answerEvents(JSON.stringify({frames:[
          {number:1,observation:'样片画面'},{number:2,observation:'测试图片'}]})));
        return sse(answerEvents('需要补充可复核的场景证据。'));
      };
      const task={...options,visionIds,connection:{...connection,fixtureFetch}};
      const denied=await runDirector(task);
      assert.equal(denied.reason,'approval_required');
      assert.deepEqual(imageCounts,[]);
      task.connection.approval={...connection.approval,images:visionIds};
      const seen=await runDirector(task);
      assert.equal(seen.status,'needs_input',JSON.stringify(seen));
      const replay=await runDirector({...task,brief:'换一种节奏'});
      assert.equal(replay.status,'needs_input');
      assert.deepEqual(imageCounts,[2,0,0]);
      report.openai.fixtureImageCounts=imageCounts;
    }
  }
  return report;
}
