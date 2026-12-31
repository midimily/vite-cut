// A one-task Pi process. Only the host can resolve assets, run inference
// or store a plan. No project path or credential is sent to this process.
import { runAgentLoop } from '../../.local/pi/packages/agent/dist/index.js';
import { createAssistantMessageEventStream } from '../../.local/pi/packages/ai/dist/index.js';
import { McpClient, PipeTransport } from '../../.local/pi/packages/mcp/dist/index.js';

let sequence=0;
const requests=new Map();
function ask(kind,value) {
  const seq=++sequence;
  return new Promise((resolve,reject)=>{
    requests.set(seq,{resolve,reject});
    process.send({seq,kind,value});
  });
}
process.on('disconnect',()=>process.exit());
process.on('message',msg=>{
  if (msg.kind==='start') {
    run(msg.value).then(value=>process.send({kind:'done',value}),()=>process.send({kind:'failure'}));
    return;
  }
  const job=requests.get(msg.seq);
  if (!job) return;
  requests.delete(msg.seq);
  job.resolve(msg.value);
});

async function run({model,prompt,brief}) {
  const client=new McpClient({name:'vite-cut-director',version:'0.4.0-alpha.3',requestTimeoutMs:30000});
  const transport=new PipeTransport({
    maxMessageBytes:128*1024,
    async open({onStdout}) {
      let close;
      const exited=new Promise(resolve=>{ close=resolve; });
      return {exited,close,closeStdin:close,write(line) {
        const msg=JSON.parse(line);
        if (msg.id===undefined) return;
        ask('mcp',msg).then(reply=>onStdout(Buffer.from(JSON.stringify(reply)+'\n')));
      }};
    },
  });
  try {
    await client.connect(transport);
    const tools=(await client.listTools()).map(({name,description,inputSchema})=>({
      name,description,label:name,parameters:inputSchema,
      async execute(_id,args) {
        const result=await client.callTool(name,args);
        return {content:result.content,details:{},isError:result.isError,
          terminate:name==='submit' && !result.isError};
      },
    }));
    const now=Date.now();
    const messages=await runAgentLoop([
      {role:'system',content:prompt,timestamp:now},
      {role:'user',content:JSON.stringify(brief),timestamp:now},
    ],{messages:[],tools},{model,toolExecution:'sequential',convertToLlm:list=>list},
    ()=>{},undefined,async (_model,context)=>{
      const response=await ask('model',context);
      const stream=createAssistantMessageEventStream();
      stream.push({type:'done',reason:response.stopReason,message:response});
      stream.end(response);
      return stream;
    });
    const last=messages.findLast(m=>m.role==='assistant');
    return {answer:last?.content.filter(x=>x.type==='text').map(x=>x.text).join('').slice(0,2048)??'',
      protocol:client.protocolVersion,tools:tools.map(t=>t.name)};
  } finally {
    await client.close();
  }
}
