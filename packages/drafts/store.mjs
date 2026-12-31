import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Claim a project, not a run. Holding a SQLite transaction while the engine
// is working would also prevent a user from revoking an asset.
export async function withDraft(project,work,branch='main') {
  // A re-cut shares the live grants and revocations but has its own immutable
  // version chain. Never interpolate a user-supplied identifier into SQLite.
  const narrative=/^narrative:[0-9a-f-]{36}$/.test(branch);
  assert.ok(narrative || ['main','chronology','review'].includes(branch),'未知草稿分支');
  const table=narrative?'narrative_drafts':branch==='review'?'review_draft':branch==='chronology'?'chronology_draft':'director_draft';
  const key=narrative?branch:1;
  const db=new DatabaseSync(join(project,'.vite-cut-index/index.sqlite'));
  const owner=randomUUID();
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS ${table} (
        singleton ${narrative?'TEXT PRIMARY KEY':'INTEGER PRIMARY KEY CHECK(singleton=1)'},owner TEXT,pid INTEGER,data TEXT NOT NULL
      );
      BEGIN IMMEDIATE;`);
    const row=db.prepare(`SELECT * FROM ${table} WHERE singleton=?`).get(key);
    if (row?.owner) {
      let alive=true;
      try { process.kill(row.pid,0); } catch(e) { if(e.code==='ESRCH') alive=false; }
      assert.ok(!alive,'此工程有草稿任务正在执行');
    }
    const state=row?JSON.parse(row.data):{revision:0,active:null,pending:null,versions:[]};
    if(!row && branch==='review') {
      const source=db.prepare('SELECT * FROM chronology_draft').get();
      assert.ok(source && !source.owner,'纪实分支尚未就绪');
      const base=JSON.parse(source.data);
      assert.ok(base.active && !base.pending && base.revision===1,'需要已保存的纪实首版');
      Object.assign(state,base);
    }
    db.prepare(`INSERT OR REPLACE INTO ${table} VALUES(?,?,?,?)`)
      .run(key,owner,process.pid,JSON.stringify(state));
    db.exec('COMMIT');
    const write=db.prepare(`UPDATE ${table} SET data=? WHERE owner=?`);
    const save=()=>assert.equal(write.run(JSON.stringify(state),owner).changes,1,'草稿写入权已改变');
    try { return await work(state,save); }
    finally { db.prepare(`UPDATE ${table} SET owner=NULL,pid=NULL WHERE owner=?`).run(owner); }
  } finally { db.close(); }
}
