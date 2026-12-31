import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { openMediaIndex } from '../packages/media-index/index.mjs';
import { reviewIndex } from '../packages/agent/director-probe.mjs';

const str = { type:'string' }, bool = { type:'boolean' };
const { values:v, positionals:[op,arg,other] } = parseArgs({allowPositionals:true,options:{
  project:str, ids:str, all:bool, model:str, text:str, type:str, from:str, to:str, at:str,
  json:bool, progress:bool, 'include-inferences':bool, lock:{type:'string',multiple:true},
}});
const cancel = new AbortController();
process.once('SIGINT',()=>cancel.abort());
const {signal}=cancel;
function number(value) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('时间需为非负整数微秒');
  return Number(value);
}
function writePreview(project, item) {
  const root = resolve(project,'.vite-cut-index/previews');
  mkdirSync(root,{recursive:true,mode:0o700});
  const folder=mkdtempSync(join(root,'evidence-'));
  const paths = [];
  for (const [file,data] of [['frame.jpg',item.jpeg ?? item.frame?.jpeg],['sound.wav',item.audio?.wav]]) {
    if (data) {
      const path=join(folder,file);
      writeFileSync(path,data,{flag:'wx',mode:0o600});
      paths.push(path);
    }
  }
  return {paths,assetId:item.assetId,evidenceId:item.evidenceId,sourceUs:item.sourceUs,
    frameUs:item.frame?.atUs,pts:item.frame?.pts,audioStartUs:item.audio?.startUs};
}
async function run(db) {
  if (op==='add' || op==='relink') return db.register(arg,other,{relocate:op==='relink',signal});
  if (op==='revoke') {db.revoke(arg);return {revoked:arg};}
  if (op==='list') return {projectId:db.projectId,active:db.active(),jobs:db.history()};
  if (Boolean(v.ids)===Boolean(v.all)) throw new Error('明确指定 --all 或 --ids id1,id2');
  const scope=db.select(v.all?'all':v.ids.split(','),{model:v.model});
  switch (op) {
    case 'build': {
      const r=await scope.build({signal,onEvent:e=>{if (v.progress) console.error(JSON.stringify(e));}});
      if (r.stats.issues.length) process.exitCode=1;
      return v.json?r:{jobId:r.jobId,stats:r.stats,assets:r.index.assets.map(a=>({
        id:a.id,kind:a.kind,durationUs:a.durationUs,events:a.events.length,
      }))};
    }
    case 'query': return scope.query({assetId:arg,type:v.type,text:v.text,
      includeInferences:v['include-inferences'],
      rangeUs:v.from!==undefined || v.to!==undefined?[number(v.from),number(v.to)]:undefined},signal);
    case 'preview': return writePreview(v.project, await scope.preview(arg,{signal,atUs:v.at===undefined?undefined:number(v.at)}));
    case 'correct':
      await scope.annotate(arg,{origin:'human',source:'local-review',text:v.text});
      return {corrected:arg};
    case 'review': return reviewIndex(scope,arg,other,{signal,locks:(v.lock??[]).map(pair=>pair.split(',').map(number))});
    default: throw new Error('支持 add、relink、list、revoke、build、query、preview、correct、review');
  }
}
let db;
try {
  if (!v.project || !op) throw new Error('用法 npm run media -- 操作 --project 工程目录，见 packages/media-index/README.md');
  db=openMediaIndex(v.project);
  console.log(JSON.stringify(await run(db),null,2));
} catch (err) {
  console.error(signal.aborted?'索引任务已取消':err.message);
  process.exitCode=signal.aborted?130:1;
} finally {
  db?.close();
}
