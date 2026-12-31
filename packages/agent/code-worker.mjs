// Run one QuickJS instance on a dedicated, empty-environment thread.
// Only structured queries and compact results cross the message port.
import { parentPort, workerData } from 'node:worker_threads';
import { InlineCodemodeSandbox, loadQuickJSWasm } from '../../.local/pi/packages/codemode/dist/index.js';

const pending=new Map();
let calls=0;
parentPort.on('message',({seq,value,error})=>{
  const entry=pending.get(seq);
  pending.delete(seq);
  if (error) entry.reject(new Error('Read rejected'));
  else entry.resolve(value);
});
const sandbox=new InlineCodemodeSandbox({
  wasm:await loadQuickJSWasm(),timeoutMs:2000,memoryLimitBytes:8*1024*1024,interruptBudget:50000,
  tools:['assets','search'].map(name=>({name,execute(args) {
    const seq=++calls;
    if (seq>6) throw new Error('Read limit');
    return new Promise((resolve,reject)=>{
      pending.set(seq,{resolve,reject});
      parentPort.postMessage({seq,name,args:args??{}});
    });
  }})),
});
try {
  const out=await sandbox.execute(workerData);
  const valid=out.ok && out.value!==undefined && Buffer.byteLength(JSON.stringify(out.value))<=24*1024;
  parentPort.postMessage({done:true,calls,...(valid?{value:out.value}:{error:out.error?.kind??'output'})});
} finally { await sandbox.close(); }
