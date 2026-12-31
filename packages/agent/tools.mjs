import { Worker } from 'node:worker_threads';
import { compileStory, storyTool } from './continuity.mjs';
import { repairHints } from '../acceptance/rules.mjs';
import { assets, bytes, checkPlan, Halt, requireThat, search, toolList } from './policy.mjs';

// All arguments, including nested Code Mode calls, are validated again at
// the host boundary. The script only sees two read-only, data-only functions.
export async function mediaTools() {
  const {compile}=await import('../../.local/pi/packages/schema/dist/index.js');
  const validators=new Map(toolList.map(t=>[t.name,compile(t.inputSchema)]));
  const storyValidator=compile(storyTool.inputSchema);
  function validate(name,args) {
    requireThat(validators.get(name)?.check(args) && bytes(args)<=64*1024,'invalid_tool_arguments');
  }
  function lookup(name,args,index) {
    validate(name,args);
    requireThat(name==='assets'||name==='search','unknown_tool');
    if (args.assetId && !index.assets.some(a=>a.id===args.assetId)) throw new Halt('not_in_selection');
    const value=name==='assets'?assets(index):search(index,args);
    requireThat(bytes(value)<=32*1024,'narrow_query');
    return value;
  }
  async function code(source,index,signal) {
    signal.throwIfAborted();
    const child=new Worker(new URL('./code-worker.mjs',import.meta.url),{
      env:{},execArgv:[],workerData:source,resourceLimits:{maxOldGenerationSizeMb:64},
    });
    let timer,stop;
    try {
      return await new Promise((resolve,reject)=>{
        let reads=0;
        stop=()=>reject(signal.reason);
        signal.addEventListener('abort',stop,{once:true});
        timer=setTimeout(()=>reject(new Halt('script_timeout')),2500);
        child.on('error',()=>reject(new Halt('script_failed')));
        child.on('exit',()=>reject(new Halt('script_exited')));
        child.on('message',msg=>{
          if (msg.done) {
            if (msg.calls>6) return reject(new Halt('nested_limit'));
            if (msg.error) return reject(new Halt(msg.error==='timeout'?'script_timeout':'script_failed'));
            resolve({result:msg.value,reads});
            return;
          }
          if (++reads>6) return reject(new Halt('nested_limit'));
          try { child.postMessage({seq:msg.seq,value:lookup(msg.name,msg.args,index)}); }
          catch { child.postMessage({seq:msg.seq,error:true}); }
        });
      });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort',stop);
      await child.terminate();
    }
  }
  return async function invoke(name,args,{scope,index,signal,request}) {
    try {
      if (request.story) {
        requireThat(name==='submit' && bytes(args)<8192 && storyValidator.check(args),'invalid_rhythm');
        const plan=compileStory(args,index,request);
        checkPlan(plan,index,request);
        return {accepted:true,plan};
      }
      validate(name,args);
      if (name==='code') return await code(args.source,index,signal);
      if (name==='inspect') {
        const a=index.assets.find(asset=>asset.events.some(e=>e.id===args.id));
        requireThat(a,'not_in_selection');
        const p=await scope.preview(args.id,{signal});
        return {assetId:a.id,id:p.evidenceId,sourceUs:p.sourceUs,frameUs:p.frame?.atUs,
          pts:p.frame?.pts,photo:p.photo,samples:p.audio?.samples,rate:p.audio?.rate,
          notice:'本机已回读原片，仅提供元数据'};
      }
      if (name==='submit') {
        let plan;
        try { plan=JSON.parse(args.json); } catch { throw new Halt('invalid_plan_json'); }
        try {
          checkPlan(plan,index,request);
        } catch (e) {
          return {error:'invalid_plan',reason:e.message.slice(0,300),
            ...(request.acceptance?{validSourceRanges:repairHints(plan,index)}:{})};
        }
        return {accepted:true,plan};
      }
      return lookup(name,args,index);
    } catch (e) {
      signal.throwIfAborted();
      return {error:e instanceof Halt?e.code:'tool_failed'};
    }
  };
}
