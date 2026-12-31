import { parseArgs } from 'node:util';
import { draft } from '../packages/drafts/index.mjs';

const str={type:'string'};
const {values:v,positionals:[action]}=parseArgs({allowPositionals:true,
  options:{project:str,ids:str,all:{type:'boolean'},run:str,confirm:str,range:str,revision:str,pending:str,branch:str}});
if (!['inspect','apply','recover','status','discard','undo','export'].includes(action)
    || !v.project || Boolean(v.ids)===Boolean(v.all)) {
  throw new Error('用法 npm run draft -- inspect --project 工程目录 --ids clip,photo,bed --run 任务ID');
}
const cancel=new AbortController();
process.once('SIGINT',()=>cancel.abort());
try {
  const result=await draft(action,{project:v.project,ids:v.all?'all':v.ids.split(','),signal:cancel.signal,
    runId:v.run,confirm:v.confirm,allowedFrames:v.range?.split(',').map(Number),revision:Number(v.revision),
    pendingId:v.pending,branch:v.branch});
  console.log(JSON.stringify(result,null,2));
  if(result.state==='cancelled') process.exitCode=130;
} catch(e) {
  console.error(e.message);
  process.exitCode=1;
}
