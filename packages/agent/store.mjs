import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Halt, requireThat } from './policy.mjs';

// Use the already opened, checked project database. The private replay data
// never goes into the RunRecord returned to the agent, CLI or desktop.
export function runStore(project) {
  const db=new DatabaseSync(join(project,'.vite-cut-index','index.sqlite'));
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS director_runs (
      id TEXT PRIMARY KEY, owner TEXT, pid INTEGER, data TEXT NOT NULL
    );`);
  const token=randomUUID();
  const find=db.prepare('SELECT * FROM director_runs WHERE id=?');
  const write=db.prepare('UPDATE director_runs SET data=? WHERE id=? AND owner=?');
  function read(id) {
    const row=find.get(id);
    requireThat(row,'unknown_run');
    return JSON.parse(row.data);
  }
  function claim(record) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row=find.get(record.id);
      if (row?.owner) {
        let alive=true;
        try { process.kill(row.pid,0); } catch(e) { if (e.code==='ESRCH') alive=false; }
        requireThat(!alive,'already_running');
      }
      requireThat(!row || row.data===JSON.stringify(record),'record_changed');
      db.prepare('INSERT OR REPLACE INTO director_runs VALUES(?,?,?,?)')
        .run(record.id,token,process.pid,JSON.stringify(record));
      db.exec('COMMIT');
    } catch(e) { db.exec('ROLLBACK'); throw e; }
  }
  return {read,claim,
    *recent() {
      for (const row of db.prepare('SELECT data,pid FROM director_runs ORDER BY rowid DESC LIMIT 100').iterate()) {
        const r=JSON.parse(row.data);
        if (r.status==='running' && row.pid>0) {
          try { process.kill(row.pid,0); } catch (e) {
            if (e.code==='ESRCH') r.status=r.pending && r.provider!=='faux'?'verify_usage':'interrupted';
          }
        }
        yield r;
      }
    },
    save(record) {
      if (!write.run(JSON.stringify(record),record.id,token).changes) throw new Halt('run_lock_lost');
    },
    close() {
      try { db.prepare('UPDATE director_runs SET owner=NULL,pid=NULL WHERE owner=?').run(token); }
      finally { db.close(); }
    },
  };
}

export function publicRecord(record) {
  const {journal,pending,request,...result}=record;
  const {projectId,ids,mode,baseRevision,limits,keep,parentId,visionIds}=request;
  return structuredClone({...result,projectId,ids,mode,baseRevision,limits,keep,parentId,visionIds,
    steps:journal.map(({result,key,...summary})=>summary),unconfirmed:pending?.name??null});
}
