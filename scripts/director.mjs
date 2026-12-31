import { parseArgs } from 'node:util';
import { directorHistory, runDirector } from '../packages/agent/director.mjs';
import { calibration } from '../packages/agent/demo.mjs';

const str={type:'string'};
const {values:v,positionals:[action,runId]}=parseArgs({allowPositionals:true,
  options:{project:str,ids:str,all:{type:'boolean'},resume:str,progress:{type:'boolean'}}});
if (!['demo','history'].includes(action)||!v.project||Boolean(v.ids)===Boolean(v.all)) {
  throw new Error('用法 npm run director -- demo 或 history --project 工程目录 --ids clip,photo,bed');
}
const cancel=new AbortController();
process.once('SIGINT',()=>cancel.abort());
try {
  const base={project:v.project,ids:v.all?'all':v.ids.split(','),signal:cancel.signal};
  const result=action==='history'?await directorHistory({...base,runId}):await runDirector({...base,
    brief:v.resume?undefined:'生成八秒竖版校准计划。保留一家人这句话，原声时减弱配乐，最后两秒放一张照片。',
    resumeId:v.resume,simulate:calibration,
    onStep:s=>{ if(v.progress) console.error(JSON.stringify(s)); }});
  console.log(JSON.stringify(result,null,2));
  if (action==='demo' && result.status!=='completed') process.exitCode=result.status==='cancelled'?130:1;
} catch(e) {
  console.error(e.message);
  process.exitCode=1;
}
