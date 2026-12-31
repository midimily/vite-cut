import { homedir } from 'node:os';
import { join,extname,resolve } from 'node:path';
import { lstatSync,readFileSync,readdirSync,realpathSync,mkdirSync,mkdtempSync } from 'node:fs';
import { openMediaIndex } from '../media-index/index.mjs';
import { writeJournal } from '../concat-adapter/recovery.mjs';
import { requireThat } from '../agent/policy.mjs';

export function fromMac(prefix,root=join(homedir(),'Library/Application Support/vite-cut/Drafts')) {
  requireThat(/^[a-fA-F0-9-]{8,36}$/.test(prefix),'invalid_draft_prefix');
  const dirs=readdirSync(root).filter(s=>s.toUpperCase().startsWith(prefix.toUpperCase()));
  requireThat(dirs.length===1,'choose_one_draft');
  const file=join(root,dirs[0],'draft/project.concat');
  requireThat(realpathSync(file)===file && lstatSync(file).isFile(),'invalid_draft');
  const {items,media}=JSON.parse(readFileSync(file,'utf8'));
  // Only actually placed media. Exclude unused imports, link titles and names.
  const refs=[...new Set(Object.values(items).sort((a,b)=>(a.start??0)-(b.start??0))
    .map(i=>i.content?.media?.media).filter(Boolean))];
  const count={v:0,p:0,a:0};
  return refs.map(id=>{
    const path=media[id].path;
    const ext=extname(path).slice(1).toLowerCase();
    const type=['mp4','mov','m4v'].includes(ext)?'v':['jpg','jpeg','heic','png'].includes(ext)?'p':
      ['mp3','m4a','wav','aiff','aif'].includes(ext)?'a':null;
    requireThat(type && path.startsWith('/') && lstatSync(path).isFile(),'unsupported_or_missing_file');
    return {id:type+String(++count[type]).padStart(3,'0'),path};
  });
}

export async function prepare(sources,{project,signal,onProgress}={}) {
  if (!project) {
    const base=resolve('private');
    mkdirSync(base,{recursive:true,mode:0o700});
    requireThat(lstatSync(base).isDirectory(),'invalid_project');
    project=mkdtempSync(join(base,'openai-'));
  }
  const db=openMediaIndex(project);
  try {
    const ids=sources.map(a=>a.id);
    onProgress?.({project,count:ids.length});
    for (const {id,path} of sources) await db.register(id,path,{signal});
    const scope=db.select(ids);
    const {index,stats}=await scope.build({signal,onEvent:e=>{
      if(e.status==='running' && !e.assetId.startsWith('p')) onProgress?.({id:e.assetId,action:e.action});
    }});
    const overview=index.assets.map(a=>({
      id:a.id,kind:a.kind,durationUs:a.durationUs,shots:a.events.filter(e=>e.type==='shot').length,
      dialogue:a.events.filter(e=>e.type==='dialogue').length,beats:a.events.filter(e=>e.type==='beat').length,
    }));
    writeJournal(join(project,'inventory.json'),{projectId:index.projectId,assets:overview});
    return {project,overview,issues:stats.issues.length};
  } finally { db.close(); }
}
