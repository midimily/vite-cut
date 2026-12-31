import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import lock from '../../upstreams.lock.json' with { type: 'json' };

export const platform = `${process.platform}-${process.arch}`;
export const exe = 'vite-cut-engine' + (process.platform === 'win32' ? '.exe' : '');
const root = resolve(import.meta.dirname, '../..');
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');

export function engineInputs(component = 'engine') {
  if (!['engine', 'analysis'].includes(component)) throw new Error('未知的原生组件');
  const source = join(root, 'native', component);
  return {
    cargo: hash(join(source, 'Cargo.toml')),
    main: hash(join(source, 'src/main.rs')),
    ...(component === 'analysis' ? {
      evidence: hash(join(source, 'src/evidence.rs')), searchText: hash(join(source, 'SearchText.swift')),
      photo: hash(join(source, 'Photo.swift')), sample: hash(join(root, 'apps/desktop/mac/Sources/MediaSample.swift')),
    } : {}),
  };
}

// This local build manifest diagnoses stale and missing artifacts. Distribution
// still needs signed binaries and an authenticated update channel.
export function verifyNative(dir = join(root, '.local/engine'), component = 'engine') {
  const record = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  if (record.schemaVersion !== 1 || record.platform !== platform || record.commit !== lock.sources.concat.commit ||
      record.rustc?.split(' ')[1] !== lock.sources.concat.rustToolchain ||
      Object.entries(engineInputs(component)).some(([key, value]) => record.inputs?.[key] !== value)) {
    throw new Error('vite-cut-' + component + ' 构建输入与当前快照不符，请重新构建');
  }
  const binary = 'bin/' + (component === 'analysis' ? 'vite-cut-analysis' : exe);
  const folders = process.platform === 'win32' ? ['bin'] : ['bin', 'Frameworks'];
  const actual = [];
  for (const folder of folders) {
    const path = join(dir, folder);
    if (!lstatSync(path).isDirectory()) throw new Error('引擎目录不应是链接');
    for (const name of readdirSync(path)) {
      const rel = folder + '/' + name;
      const file = join(dir, rel);
      if (!lstatSync(file).isFile() || hash(file) !== record.files?.[rel]) {
        throw new Error(`引擎文件未登记或摘要不符 ${rel}`);
      }
      actual.push(rel);
    }
  }
  const missing = Object.keys(record.files).filter(name => !actual.includes(name));
  if (component === 'analysis' && !actual.includes('bin/vite-cut-search-text')) throw new Error('缺少中文检索工具');
  if (component === 'analysis' && !actual.includes('bin/vite-cut-photo')) throw new Error('缺少照片读取工具');
  if (!actual.includes(binary) || !actual.some(name => /\.(dll|dylib)$/i.test(name)) || missing.length) {
    throw new Error(`引擎或动态库缺失 ${missing.join(', ')}`);
  }
  return { binary: join(dir, binary), binarySha256: record.files[binary], version: record.version };
}
