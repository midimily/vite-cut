import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { analysisSession, readEvidence, selection } from '../concat-adapter/analysis.mjs';
import { verifyNative } from '../concat-adapter/native.mjs';
import { digest, whisper } from '../../scripts/whisper.mjs';
import { evidenceId, hash, validId, validateIndexV2, version } from './contract.mjs';
import { displayedAt, materialize, searchIndex } from './events.mjs';

const image = new Set(['png','jpg','jpeg','heic']);
const ready = r => ['completed','skipped'].includes(r?.status);
const base = resolve(import.meta.dirname,'../../.local/analysis');

function localBackend() {
  const engine = verifyNative(base,'analysis');
  const manifest = JSON.parse(readFileSync(join(base,'manifest.json'),'utf8'));
  return {
    runtime: hash([manifest.commit,engine.binarySha256,manifest.ffmpeg.checksum]),
    photo: manifest.files['bin/vite-cut-photo'], search: manifest.files['bin/vite-cut-search-text'],
    start: analysisSession, read: readEvidence,
  };
}

async function fingerprint(file, signal) {
  if (!(await lstat(file)).isFile()) throw new Error('请选择普通素材文件');
  return digest(file,signal);
}

// Trusted host entry point. The project directory and source file paths are
// supplied by the desktop/CLI, never by a model or a materialized index.
export function openMediaIndex(project, { backend } = {}) {
  const root = resolve(project,'.vite-cut-index');
  mkdirSync(root,{recursive:true,mode:0o700});
  if (!lstatSync(root).isDirectory()) throw new Error('索引目录不可为链接');
  const dbFile = join(root,'index.sqlite');
  if (existsSync(dbFile) && !lstatSync(dbFile).isFile()) throw new Error('索引文件不可为链接');
  const db = new DatabaseSync(dbFile, { enableDoubleQuotedStringLiterals:false });
  db.exec(`
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS project(singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS assets(id TEXT PRIMARY KEY, path TEXT NOT NULL, fingerprint TEXT NOT NULL,
      ticket TEXT NOT NULL, active INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS cache(key TEXT PRIMARY KEY, payload TEXT NOT NULL, checksum TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS notes(evidence TEXT NOT NULL, origin TEXT NOT NULL, source TEXT NOT NULL, text TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS by_evidence ON notes(evidence);
    CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, selection TEXT NOT NULL, status TEXT NOT NULL,
      created INTEGER NOT NULL, ended INTEGER, pid INTEGER);
  `);
  if (!db.prepare('PRAGMA table_info(jobs)').all().some(c=>c.name==='pid')) db.exec('ALTER TABLE jobs ADD COLUMN pid INTEGER');
  for (const job of db.prepare("SELECT id,pid FROM jobs WHERE status='running' AND pid>0").all()) {
    // Do not mark an active job in a second CLI process as interrupted.
    try { process.kill(job.pid,0); } catch (error) {
      if (error.code==='ESRCH') db.prepare("UPDATE jobs SET status='interrupted',ended=? WHERE id=? AND status='running'")
        .run(Date.now(),job.id);
    }
  }
  db.prepare('INSERT OR IGNORE INTO project VALUES(1,?)').run(randomUUID());
  const projectId = db.prepare('SELECT id FROM project').get().id;
  const dataVersion = db.prepare('PRAGMA data_version');
  let grantsVersion=0;
  const find = db.prepare('SELECT id AS assetId,path AS file,fingerprint,ticket FROM assets WHERE id=? AND active=1');
  const active = () => db.prepare('SELECT id FROM assets WHERE active=1 ORDER BY id').all().map(r=>r.id);
  const getCache = db.prepare('SELECT payload,checksum FROM cache WHERE key=?');
  const setCache = db.prepare('INSERT OR REPLACE INTO cache VALUES(?,?,?)');
  const findNotes = db.prepare('SELECT origin,source,text FROM notes WHERE evidence=? ORDER BY rowid');
  function read(key) {
    const row = getCache.get(key);
    if (!row || hash([key,row.payload])!==row.checksum) return;
    return JSON.parse(row.payload);
  }
  function store(key,value) {
    const payload = JSON.stringify(value);
    setCache.run(key,payload,hash([key,payload]));
    return value;
  }
  async function register(assetId, file, {relocate=false, signal}={}) {
    const {file:path,extension} = selection([{assetId,file}])(assetId);
    const before = find.get(assetId);
    const sha = await fingerprint(path,signal);
    if (relocate && (!before || before.fingerprint!==sha ||
        image.has(selection([before])(assetId).extension)!==image.has(extension))) {
      throw new Error('重定位失败，原片摘要或类型不符');
    }
    if (before?.ticket !== find.get(assetId)?.ticket) throw new Error('登记状态已改变');
    if (before?.file!==path || before?.fingerprint!==sha) {
      db.prepare('INSERT OR REPLACE INTO assets VALUES (?,?,?,?,1)').run(assetId,path,sha,randomUUID());
      grantsVersion++;
    }
    return {assetId,fingerprint:sha};
  }
  function revoke(id) {
    if (!validId(id) || !db.prepare('UPDATE assets SET active=0 WHERE id=? AND active=1').run(id).changes) {
      throw new Error('未登记素材');
    }
    grantsVersion++;
  }
  function select(ids, {model='base'}={}) {
    if (!Object.hasOwn(whisper,model)) throw new Error('请选择已登记的多语模型');
    ids = ids==='all' ? active() : ids;
    if (!Array.isArray(ids) || !ids.length || new Set(ids).size!==ids.length) throw new Error('请选择素材，不能重复');
    const selected = ids.map(id=>{
      const a=validId(id) && find.get(id);
      if (!a) throw new Error('未登记或已撤权');
      return { ...a, extension:selection([a])(id).extension };
    });
    backend ??= localBackend();
    let analyze;
    let lastLocal, lastExternal;
    function live() {
      // SQLite increments data_version on commits by other connections.
      // Skip scanning every selected ticket on every progress message.
      const external=dataVersion.get().data_version;
      if (lastLocal===grantsVersion && lastExternal===external) return;
      for (const a of selected) {
        if (find.get(a.assetId)?.ticket!==a.ticket) throw new Error('素材已撤权或重新登记，请重新选择');
      }
      lastLocal=grantsVersion;
      lastExternal=external;
    }
    async function verify(a,signal) {
      live();
      const current = await fingerprint(a.file,signal).catch(err=>{
        if (err.code==='ENOENT') throw new Error('找不到原片，请重定位 '+a.assetId);
        throw err;
      });
      if (current!==a.fingerprint) throw new Error('原片内容已变化，请重新登记 '+a.assetId);
      live();
    }
    async function collect({build=false, signal, onEvent=()=>{}}={}) {
      live();
      const jobId = build ? randomUUID() : null;
      const stats = {executed:[],reused:[],issues:[]};
      const rows = [], internal = new Map();
      const finish = status => {
        if (jobId) db.prepare('UPDATE jobs SET status=?,ended=? WHERE id=?').run(status,Date.now(),jobId);
      };
      if (jobId) db.prepare('INSERT INTO jobs VALUES(?,?,?,?,NULL,?)').run(jobId,
        JSON.stringify(selected.map(a=>a.assetId)),'running',Date.now(),process.pid);
      try {
        for (const a of selected) {
          signal?.throwIfAborted();
          await verify(a,signal);
          const {assetId, fingerprint:sha} = a;
          const still = image.has(a.extension);
          const probe = still ? 'photo':'probe';
          const identity = [projectId,sha,still?backend.photo:backend.runtime];
          const metadataKey = hash([...identity,probe]);
          let metadata = read(metadataKey);
          const event = (action,status) => {
            stats[status].push({assetId,action});
            onEvent({jobId,assetId,action,status});
            signal?.throwIfAborted();
            live();
          };
          if (metadata) event(probe,'reused');
          else {
            if (!build) throw new Error('尚未建立索引 '+assetId);
            event(probe,'executed');
            let media;
            if (still) media=await backend.read(a,'metadata',{signal});
            else {
              analyze ??= backend.start(selected);
              const probeResult = await analyze(assetId,['probe'],{signal,expected:sha});
              if (probeResult.fingerprint!==sha || probeResult.results.probe.status!=='completed') {
                throw new Error('素材探测失败 '+assetId);
              }
              media = probeResult.media;
              if ((!media.video && !media.audio) || !media.durationUs) throw new Error('素材缺少音画流或时长');
            }
            live();
            metadata = store(metadataKey,{media,record:{status:'completed'}});
          }
          const {media} = metadata;
          const kind = still ? 'image' : media.video ? 'video' : 'audio';
          const entries = { [probe]:{key:metadataKey,record:metadata.record} };
          const actions = [];
          if (kind==='video') actions.push('timestamps','shots');
          if (media.audio) actions.push('vad','whisper','beats');
          const need = [];
          for (const name of actions) {
            const stream = (['shots','timestamps'].includes(name)?media.video:media.audio).stream;
            const params = name==='whisper'?[model,whisper[model],'zh',backend.search,entries.vad.key,'speech-gaps-v1']:[];
            const key = hash([...identity,stream,name,params,'full-source']);
            const saved = read(key);
            entries[name] = {key,...saved};
            if (ready(saved?.record)) event(name,'reused');
            else if (build) need.push(name);
            else if (!saved) throw new Error('索引未完成或参数已变化，请继续构建 '+assetId);
          }
          if (need.length) {
            live();
            analyze ??= backend.start(selected);
            const partial = need.includes('whisper') ? hash([entries.whisper.key,'hearing']) : null;
            const hearing = partial ? read(partial) ?? [] : [];
            const report = await analyze(assetId,need,{ model, signal, expected:sha,
              activity:entries.vad?.activity,
              hearing,
              onHearing(sourceUs,segments) {
                live();
                if (!partial) throw new Error('未请求转写');
                hearing.push([sourceUs,segments]);
                store(partial,hearing);
              },
              onEvent(msg) {
                if (msg.status==='running') stats.executed.push({assetId, action:msg.action});
                onEvent({...msg,workerJobId:msg.jobId,jobId});
                live();
              },
              checkpoint({action,record,activity,fingerprint:observed}) {
                live();
                if (observed!==sha) throw new Error('分析输入不符');
                const {elapsedMs,...data} = record;
                const {key}=entries[action];
                entries[action] = {key,...store(key,{record:data,activity})};
                if (action==='whisper' && partial) db.prepare('DELETE FROM cache WHERE key=?').run(partial);
              },
            });
            live();
            if (report.fingerprint!==sha) throw new Error('分析输入不符');
            for (const action of need) {
              const entry=entries[action];
              const result=report.results[action];
              if (!ready(result)) {
                const record={status:result.status,reason:result.status==='failed'?'analysis_failed':result.reason};
                entries[action] = {key:entry.key,...store(entry.key,{record})};
              }
            }
          }
          for (const [action,{record}] of Object.entries(entries)) {
            if (!ready(record)) stats.issues.push({assetId,action,...record});
          }
          const obj = { ...a,kind };
          const row = materialize(projectId,obj,media,entries,{get:id=>findNotes.all(id)});
          rows.push(row);
          internal.set(assetId,{asset:obj,row,entries});
          if (build && (need.length || stats.executed.some(x=>x.assetId===assetId))) await verify(a,signal);
        }
        live();
        signal?.throwIfAborted();
        const index = validateIndexV2({schemaVersion:2,analysisVersion:version,projectId,timeBase:[1,1000000],assets:rows});
        finish(stats.issues.length?'partial':'completed');
        return {index,jobId,stats,internal};
      } catch (error) {
        finish(signal?.aborted?'cancelled':'failed');
        throw error;
      }
    }
    async function get(id,options) {
      const {internal} = await collect(options);
      for (const item of internal.values()) {
        const e=item.row.events.find(x=>x.id===id);
        if (e) return {...item,e};
      }
      throw new Error('证据不在当前范围或已失效');
    }
    async function preview(id,{atUs,signal}={}) {
      const {asset,row,entries,e} = await get(id,{signal});
      const output = {assetId:row.id,evidenceId:id,sourceUs:e.sourceUs};
      if (row.kind==='image') {
        if (atUs!==undefined) throw new Error('照片没有源时间码');
        Object.assign(output,await backend.read(asset,'photo',{signal}));
      } else {
        const from = e.sourceUs?.[0] ?? e.atUs;
        const end = e.sourceUs?.[1] ?? Math.min(row.durationUs,from+1);
        const t = atUs ?? e.frameUs.find(f=>from<=f && f<end) ?? from;
        if (!Number.isSafeInteger(t) || t<from || t>=end) throw new Error('回看超出证据区间');
        if (row.kind==='video' && entries.timestamps?.record.frameUs) {
          const expected=displayedAt(entries.timestamps.record.frameUs,t);
          if (expected!==undefined) {
            const picture=await backend.read(asset,'picture',{atUs:t,signal});
            if (expected!==picture.atUs) throw new Error('解码画面与源时间戳不符');
            output.frame=picture;
          }
        }
        if (row.media.audio && ['audio','speech','dialogue','beat','filler','pause'].includes(e.type)) {
          const start = e.type==='beat'?Math.max(0,from-250000):atUs ?? from;
          const until = e.type==='beat'?Math.min(row.durationUs,from+500000):Math.min(end,start+30_000_000);
          output.audio=await backend.read(asset,'sound',{atUs:start,endUs:until,signal});
        }
      }
      if (!output.frame && !output.audio && !output.jpeg) throw new Error('该时间没有可回读的证据');
      await verify(asset,signal);
      return output;
    }
    async function annotate(id,{origin,source,text}) {
      if (!['human','model'].includes(origin) || ![source,text].every(x=>typeof x==='string' && x.trim() && x.length<=8192)) {
        throw new Error('请标明注释来源和内容');
      }
      const {row,e} = await get(id);
      live();
      if (evidenceId(projectId,row,e)!==id) throw new Error('证据不符');
      db.prepare('INSERT INTO notes VALUES(?,?,?,?)').run(id,origin,source,text);
    }
    return Object.freeze({
      // Trusted desktop writer only. Never expose this map to the Pi process.
      async draftSources(signal) {
        const files=new Map();
        for (const a of selected) {
          await verify(a,signal);
          files.set(a.assetId,{file:a.file,fingerprint:a.fingerprint});
        }
        return files;
      },
      async build(options) {
        const {index,jobId,stats} = await collect({...options,build:true});
        return {index,jobId,stats};
      },
      async read(signal) { return (await collect({signal})).index; },
      async query(filter,signal) { return searchIndex((await collect({signal})).index,filter); },
      preview,annotate,
    });
  }
  return { projectId,register,revoke,select,active,
    history:()=>db.prepare('SELECT id,status,created,ended FROM jobs ORDER BY rowid DESC LIMIT 25').all(),
    close:()=>db.close() };
}
