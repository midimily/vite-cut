import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import lock from '../upstreams.lock.json' with { type: 'json' };
import { digest, whisper } from './whisper.mjs';

const root = resolve(import.meta.dirname, '..');
const spec = lock.sources.concat;
const { values } = parseArgs({options:{concat:{type:'string'}}});
const dir = resolve(values.concat ?? join(root,spec.localHint));
const audit = readFileSync(join(root,'docs/concat-review.md'),'utf8');
const read = path => execFileSync('git',['--no-optional-locks','-C',dir,'show',spec.commit+':'+path],
  {encoding:'utf8'});
const crates = ['footage','speech','vision','media'];
const register = Object.fromEntries(crates.map(name => [name,[]]));
for (const line of audit.split('\n')) {
  const match = line.match(/^\| (footage|speech|vision|media) \| ([a-z_0-9, ]+) \|/);
  if (match) register[match[1]].push(...match[2].split(',').map(x=>x.trim()));
}
let count = 0;
for (const crate of crates) {
  const source = read('src/crates/concat-'+crate+'/src/lib.rs');
  const modules = [...source.matchAll(/^pub mod (\w+)[; {]/gm)].map(m=>m[1]);
  assert.ok(modules.length);
  assert.deepEqual(register[crate].sort(), modules.sort(), '请复核 concat-'+crate+' 的公开模块与能力清单');
  console.log('concat-'+crate, modules.length);
  count += modules.length;
}
const speech = read('src/crates/concat-speech/src/transcribe.rs');
for (const [id,hash] of Object.entries(whisper)) {
  const block = speech.split('id: "'+id+'",')[1]?.split('}')[0];
  assert.ok(block?.includes(hash) && block.includes('english_only: false'), '权重登记有变 '+id);
}
for (const [path,sha] of Object.entries(spec.analysisAssetSha256)) {
  assert.equal(await digest(join(dir,path)),sha,path);
}
console.log(count+' 个公开模块已登记，4 个内嵌资源和 3 项多语 Whisper 来源摘要一致。实际效果请运行 test:analysis。');
