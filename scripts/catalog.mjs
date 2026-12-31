import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const repoRoot = resolve(import.meta.dirname, '..');
const manifest = '.manifest.json';
const dataPath = '.local/pi/packages/ai/src/providers/data';
const sha256 = content => createHash('sha256').update(content).digest('hex');
const read = path => readFileSync(path, 'utf8');
const stat = path => lstatSync(path, { throwIfNoEntry: false });

// Only operate on real directories inside this checkout. In particular, an
// isolated copy must never point back at the sibling upstream repository.
function localPath(root, relative) {
  let path = root;
  for (const part of relative.split('/')) {
    path = join(path, part);
    if (stat(path)?.isSymbolicLink()) throw new Error(`拒绝符号链接 ${relative}`);
  }
  return path;
}

function readData(dir) {
  const files = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || (entry.name !== manifest && !/^[a-z0-9-]+\.json$/.test(entry.name))) {
      throw new Error('Pi 模型目录含非预期文件或链接');
    }
    files[entry.name] = read(join(dir, entry.name));
  }
  return files;
}

// One flat UTF-8 JSON object, sorted by filename. Preserve every file's
// original bytes, including the generation timestamp and trailing newlines.
const encode = files => JSON.stringify(files, Object.keys(files).sort()) + '\n';

function metadata(files, commit) {
  const info = JSON.parse(files[manifest]);
  const names = Object.keys(info.files);
  if (info.schemaVersion !== 6 || !names.length || names.length + 1 !== Object.keys(files).length) {
    throw new Error('Pi 模型目录与清单不一致');
  }
  for (const name of names) {
    if (!/^[a-z0-9-]+\.json$/.test(name) || typeof files[name] !== 'string' ||
        sha256(files[name]) !== info.files[name]) {
      throw new Error('Pi 供应商文件名或摘要无效');
    }
  }
  return {
    schemaVersion: 1,
    source: 'pi',
    commit,
    generator: 'npm run hydrate:model-data',
    sourceDefinitions: 'packages/ai/catalog/sources/index.ts',
    check: 'npm run check:model-data',
    generatedAt: new Date(info.generatedAt).toISOString(),
    providerCount: names.length,
    manifestSha256: sha256(files[manifest]),
    artifactSha256: sha256(encode(files)),
  };
}

export function catalog(operation = 'verify', root = repoRoot) {
  if (!['archive', 'verify', 'restore'].includes(operation)) {
    throw new Error('用法 npm run catalog -- [verify|archive|restore]');
  }
  const pi = JSON.parse(read(join(root, 'upstreams.lock.json'))).sources.pi;
  const docs = localPath(root, 'docs/model-catalog.json');
  const dir = localPath(root, dataPath);
  const storage = localPath(root, '.local/catalog');
  const artifact = hash => {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('模型制品摘要无效');
    return localPath(root, `.local/catalog/${hash}.json`);
  };

  if (operation !== 'verify' || stat(dir)) {
    const marker = localPath(root, '.local/pi/.vite-cut-commit');
    if (!stat(marker)?.isFile() || read(marker).trim() !== pi.commit) {
      throw new Error('Pi 隔离副本来源不匹配，请先运行 npm run setup:pi');
    }
    for (const [file, expected] of Object.entries(pi.inputSha256)) {
      if (sha256(readFileSync(localPath(root, `.local/pi/${file}`))) !== expected) {
        throw new Error(`Pi 隔离副本与基线不符 ${file}`);
      }
    }
  }
  if (operation === 'archive') {
    const files = readData(dir);
    const record = metadata(files, pi.commit);
    // The locked Pi check:model-data entry point is local and needs no npm install.
    execFileSync(process.execPath, [localPath(root, '.local/pi/packages/ai/scripts/check-model-data.ts')], {
      cwd: join(root, '.local/pi'), stdio: 'inherit',
    });
    mkdirSync(storage, { recursive: true });
    const path = artifact(record.artifactSha256);
    if (!stat(path)) writeFileSync(path, encode(files), { flag: 'wx', mode: 0o600 });
    if (sha256(readFileSync(path)) !== record.artifactSha256) throw new Error('现有模型制品损坏');
    writeFileSync(docs, JSON.stringify(record, null, 2) + '\n');
    return record;
  }

  const record = JSON.parse(read(docs));
  const bytes = readFileSync(artifact(record.artifactSha256));
  if (sha256(bytes) !== record.artifactSha256) throw new Error('模型制品摘要不匹配');
  const files = JSON.parse(bytes);
  if (!isDeepStrictEqual(metadata(files, pi.commit), record)) throw new Error('归档与来源记录不匹配');
  if (operation === 'restore') {
    if (stat(dir)) throw new Error('隔离副本已有模型目录，拒绝覆盖');
    mkdirSync(dir);
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(dir, name), text, { flag: 'wx' });
    }
  }
  if (stat(dir) && sha256(encode(readData(dir))) !== record.artifactSha256) {
    throw new Error('隔离副本的模型目录与制品不匹配');
  }
  return record;
}

if (import.meta.main) {
  try {
    const record = catalog(process.argv[2]);
    console.log(`Pi 模型目录 ${process.argv[2] ?? 'verify'} 通过 · ${record.providerCount} 个供应商文件 · ${record.artifactSha256}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
