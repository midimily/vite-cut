import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

// Concat 81012e14, concat-speech/src/transcribe.rs, KNOWN_MODELS.
export const whisper = Object.freeze({
  tiny: 'be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21',
  base: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe',
  small: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b',
});
export const modelDir = resolve(import.meta.dirname, '../.local/models');

export async function digest(file, signal) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

export function modelFile(id, dir = modelDir) {
  if (!Object.hasOwn(whisper, id)) throw new Error('请选择多语 Whisper tiny、base 或 small');
  return join(dir, 'ggml-' + id + '.bin');
}

export async function checkModel(file, id, signal) {
  if (!Object.hasOwn(whisper, id) || !lstatSync(file).isFile() || await digest(file, signal) !== whisper[id]) {
    throw new Error('Whisper 模型摘要不符');
  }
}

// Only the explicit setup command has network access. Analysis never fetches weights.
async function install(id) {
  const file = modelFile(id);
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file)) return checkModel(file, id);
  const tmp = file + '.' + randomUUID();
  const name = 'ggml-' + id + '.bin';
  const sources = [
    'https://github.com/jub0t/Concat/releases/download/models-v1/' + name,
    'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/' + name,
    'https://hf-mirror.com/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/' + name,
  ];
  for (const url of sources) {
    try {
      execFileSync('curl', ['-q', '--proto', '=https', '--http1.1', '-fsSL', '--connect-timeout', '15',
        '--speed-limit', '1024', '--speed-time', '30', '--max-time', '480', url, '-o', tmp], { stdio: 'inherit' });
      await checkModel(tmp, id);
      renameSync(tmp, file);
      return;
    } catch (error) {
      console.error(error.message);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  throw new Error('未取得校验通过的多语 Whisper 权重');
}

if (import.meta.main) {
  const id = process.argv[2] ?? 'base';
  await install(id);
  console.log('Whisper', id, 'SHA-256', whisper[id]);
}
