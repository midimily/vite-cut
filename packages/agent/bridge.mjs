import { fork } from 'node:child_process';
import { Halt, bytes, requireThat, systemPrompt, toolList } from './policy.mjs';
import { storyPrompt, storyTool } from './continuity.mjs';

// MCP adapter for this single fork. The general Concat client and its write
// methods are intentionally absent from the director's tool registry.
async function rpc(msg,call,tools) {
  const {id,method,params}=msg;
  const reply={jsonrpc:'2.0',id};
  if (method==='initialize') return {...reply,result:{protocolVersion:params.protocolVersion,
    capabilities:{tools:{}},serverInfo:{name:'vite-cut-media',version:'0.4.0-alpha.3'}}};
  if (method==='tools/list') return {...reply,result:{tools}};
  if (method!=='tools/call' || !tools.some(t=>t.name===params?.name)) {
    return {...reply,error:{code:-32601,message:'Tool unavailable'}};
  }
  const result=await call(params.name,params.arguments??{});
  const value=result.accepted?{accepted:true}:result;
  return {...reply,result:{content:[{type:'text',text:JSON.stringify(value)}],isError:!!result.error}};
}

export function runWorker({model,brief,ask,call,signal,story=false}) {
  const tools=story?[storyTool]:toolList;
  signal.throwIfAborted();
  const worker=fork(new URL('./worker.mjs',import.meta.url),[],{
    env:{},execArgv:['--max-old-space-size=128'],stdio:['ignore','ignore','ignore','ipc'],
  });
  return new Promise((resolve,reject)=>{
    let done=false, busy=false;
    const finish=(error,result)=>{
      if (done) return;
      done=true;
      signal.removeEventListener('abort',cancel);
      worker.kill();
      if (error) reject(error);
      else resolve(result);
    };
    const cancel=()=>{
      // Let an outstanding host operation settle its ledger entry first.
      worker.kill();
      if (!busy) finish(signal.reason);
    };
    signal.addEventListener('abort',cancel,{once:true});
    worker.on('error',()=>{ if (!busy) finish(new Halt('worker_error')); });
    worker.on('exit',()=>{ if (!busy) finish(new Halt('worker_exited')); });
    worker.on('message',async msg=>{
      if (done || busy) return;
      busy=true;
      try {
        requireThat(bytes(msg)<768*1024,'context_limit');
        if (msg.kind==='done') return finish(null,msg.value);
        requireThat(['model','mcp'].includes(msg.kind),'worker_error');
        const value=msg.kind==='model'?await ask(msg.value):await rpc(msg.value,call,tools);
        signal.throwIfAborted();
        requireThat(worker.connected,'worker_exited');
        worker.send({seq:msg.seq,value});
      } catch (e) { finish(e); }
      finally { busy=false; }
    });
    const {id,provider,api}=model;
    worker.send({kind:'start',value:{model:{id,provider,api},prompt:story?storyPrompt:systemPrompt,brief}});
  });
}
