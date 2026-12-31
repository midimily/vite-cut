import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Child processes inherit the deny rule. This does not change system settings.
const root=resolve(import.meta.dirname,'../..');
if (process.argv[2]!=='--restricted') {
  const allowed=['HOME','PATH','TMPDIR','LANG','FFMPEG','FFPROBE','CONCAT_ROOT'];
  const env=Object.fromEntries(allowed.filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
  execFileSync('/usr/bin/sandbox-exec',['-p','(version 1)(allow default)(deny network*)',
    process.execPath,fileURLToPath(import.meta.url),'--restricted'],{cwd:root,stdio:'inherit',env});
} else {
  // Check a loopback bind without sending any traffic. Fail closed if the
  // child did not inherit the restriction or another failure masked the test.
  await assert.rejects(new Promise((resolve,reject)=>{
    const s=createServer().once('error',reject);
    s.listen(0,'127.0.0.1',()=>s.close(resolve));
  }),{code:'EPERM'});
  console.log('已确认子进程禁止网络，开始运行 Mac 本地回归');
  for(const suite of ['analysis','media-index','director','drafts']) {
    execFileSync(process.execPath,['tests/e2e/'+suite+'.mjs'],{cwd:root,stdio:'inherit'});
  }
}
