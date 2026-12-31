import { parseArgs } from 'node:util';
import { fromMac,prepare } from '../packages/acceptance/source.mjs';
import { inspectSelection } from '../packages/acceptance/selection.mjs';
import { acceptOpenAI,acceptChronology } from '../packages/acceptance/openai.mjs';
import { Halt,requireThat } from '../packages/agent/policy.mjs';

const str={type:'string'};
const {values:v,positionals:[op]}=parseArgs({allowPositionals:true,options:{
  draft:str,project:str,photos:str,dialogue:str,approve:str,usd:str,revision:str,shot:str,key:str,resume:str,reply:str,
}});
const abort=new AbortController();
process.once('SIGINT',()=>abort.abort());
const signal=abort.signal;
try {
  if(op==='prepare') {
    const result=await prepare(fromMac(v.draft),{signal,onProgress:e=>console.error(JSON.stringify(e))});
    console.log(JSON.stringify(result,null,2));
  } else {
    requireThat(v.project && ['inspect','plan','revise','chronology'].includes(op),'expected_prepare_inspect_plan_revise_or_chronology');
    const options={project:v.project,photos:v.photos?.split(','),dialogue:v.dialogue,signal};
    if(op==='inspect') {
      const {summary,grant,key}=await inspectSelection(v.project,options);
      console.log(JSON.stringify({provider:'openai',scope:grant.ids,thumbnails:summary,dialogue:grant.dialogue,
        audioUploads:0,videoUploads:0,approvalKey:key},null,2));
    } else {
      const result=await (op==='chronology'?acceptChronology:acceptOpenAI)({...options,approve:v.approve,source:v.key,limit:Number(v.usd)*1e6,resumeId:v.resume,replyTo:v.reply,
        ...(op==='revise'?{revision:Number(v.revision),replaceIndex:Number(v.shot)-1}:{}),
        onStep:({runId,name,status,model,elapsedMs})=>console.error(JSON.stringify({runId,name,status,model,elapsedMs}))});
      console.log(JSON.stringify(result,null,2));
      if(result.status!=='completed') process.exitCode=1;
    }
  }
} catch(e) {
  console.error(e instanceof Halt?e.code:e.code==='EEXIST'?'attempt_already_recorded':
    e instanceof TypeError && e.message==='fetch failed'?'openai_network_unavailable':'local_check_failed');
  process.exitCode=1;
}
