// Mac only. Measure cold process runs with independent work directories.
// Never reads user drafts. The fixed samples come from test:analysis.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants, copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { verifyNative } from '../../packages/concat-adapter/native.mjs';
import { modelFile, checkModel } from '../../scripts/whisper.mjs';

const local = resolve(import.meta.dirname,'../../.local');
const { binary, binarySha256 } = verifyNative(join(local,'analysis'),'analysis');
const runs = {};
for (const action of ['shots','vad','whisper','beats','framing']) {
  const cwd = mkdtempSync(join(local,'profile-job-'));
  try {
    const [sample,ext] = action === 'beats' ? ['clock.wav','wav'] : ['dialogue.mov','mov'];
    copyFileSync(join(local,'analysis-fixture',sample),join(cwd,'input.'+ext));
    if (action === 'whisper') {
      const dir = join(cwd,'whisper-models');
      mkdirSync(dir);
      const dst = modelFile('base',dir);
      copyFileSync(modelFile('base'), dst, constants.COPYFILE_FICLONE);
      await checkModel(dst,'base');
    }
    const r = spawnSync('/usr/bin/time', ['-l',binary,action,ext,'base'],{
      cwd, env:{ HOME:cwd,TMPDIR:cwd,LANG:'C' }, encoding:'utf8',timeout:60000,
    });
    if (r.status !== 0) throw new Error(r.stderr.slice(-350));
    const output = JSON.parse(r.stdout.trim().split('\n').at(-1));
    assert.equal(output.data.result.status,'completed');
    const peak = Number(r.stderr.match(/(\d+)\s+maximum resident set size/)?.[1]);
    assert.ok(peak>0);
    runs[action] = { sample, elapsedMs:output.elapsedMs, peakRssBytes:peak };
  } finally {
    rmSync(cwd,{recursive:true,force:true});
  }
}
console.log(JSON.stringify({binarySha256,runs},null,2));
