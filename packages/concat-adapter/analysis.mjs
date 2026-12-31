import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, existsSync, rmSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { verifyNative } from './native.mjs';
import { checkModel, digest, modelDir, modelFile, whisper } from '../../scripts/whisper.mjs';
import lock from '../../upstreams.lock.json' with { type: 'json' };

const local = resolve(import.meta.dirname, '../../.local');
export const analyses = Object.freeze(['probe', 'timestamps', 'shots', 'vad', 'whisper', 'beats', 'framing']);
const types = new Set(['mp4','mov','m4v','mkv','webm','wav','aiff','aif','mp3','m4a','flac','aac','ogg','png','jpg','jpeg','heic']);
const statuses = new Set(['skipped','completed','unavailable']);
const clone = constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL;

function searchText(worker, cwd, words, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(join(dirname(worker), 'vite-cut-search-text'), [],
      { cwd, env: { HOME: cwd, TMPDIR: cwd }, signal, timeout: 10000, maxBuffer: 8 * 1024 * 1024 },
      (error, data) => error ? reject(error) : resolve(data));
    child.stdin.on('error', reject);
    child.stdin.end(words.map(w => w.text).join(''));
  });
}

// The caller supplies a frozen selection of local files. No worker receives
// arbitrary path arguments, project handles, keys or the host environment.
export function selection(assets) {
  const selected = new Map();
  for (const { assetId, file } of assets) {
    if (typeof assetId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(assetId) || selected.has(assetId)) {
      throw new Error('无效或重复的素材 ID');
    }
    const extension = extname(file).slice(1).toLowerCase();
    if (!types.has(extension)) throw new Error('暂不支持该素材格式');
    selected.set(assetId, { file: resolve(file), extension });
  }
  return id => {
    if (!selected.has(id)) throw new Error('素材不在本次选择范围');
    return { ...selected.get(id) };
  };
}

async function execute(binary, args, cwd, signal, onProgress, onHearing) {
  signal.throwIfAborted();
  const child = spawn(binary, args, { cwd, env: { HOME: cwd, TMPDIR: cwd, LANG: 'en_US.UTF-8' },
    stdio: ['ignore', 'pipe', 'ignore'] });
  const stop = () => child.kill('SIGKILL');
  signal.addEventListener('abort', stop, { once: true });
  let final, error, percent = -1, bytes = 0;
  const closed = new Promise(resolve => {
    child.on('error', e => { error = e; });
    child.on('close', (code, killed) => resolve({ code, killed }));
  });
  child.stdout.on('data', chunk => {
    bytes += chunk.length;
    if (bytes > 32 * 1024 * 1024) {
      error = new Error('分析结果超过 32 MiB，请缩短素材');
      stop();
    }
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (error || signal.aborted) break;
      const message = JSON.parse(line);
      if (final) throw new Error('分析进程重复返回结果');
      if (message.event === 'progress') {
        if (!Number.isInteger(message.percent) || message.percent < percent || message.percent > 100) {
          throw new Error('分析进度无效');
        }
        percent = message.percent;
        onProgress(percent);
      } else if (message.event === 'hearing' && onHearing) {
        const range = message.sourceUs;
        if (!Array.isArray(range) || range.length!==2 || !range.every(Number.isSafeInteger) ||
            range[0]<0 || range[0]>=range[1] || (message.reused!==true && !Array.isArray(message.segments))) {
          throw new Error('分段转写结果无效');
        }
        onHearing(message);
      } else if (message.event === 'error') {
        error = new Error(message.message);
      } else if (message.event === 'result' && statuses.has(message.data?.result?.status)) {
        final = message;
      } else throw new Error('无法解析分析进程的输出');
    }
    const { code, killed } = await closed;
    signal.throwIfAborted();
    if (error) throw error;
    if (code !== 0 || !final) throw new Error('分析进程中断 ' + (killed ?? code));
    return final;
  } finally {
    signal.removeEventListener('abort', stop);
    if (child.exitCode === null && child.signalCode === null) stop();
    await closed;
  }
}

async function snapshot(file, extension, expected, signal, inspect) {
  signal.throwIfAborted();
  if (!types.has(extension) || !(await lstat(file)).isFile()) throw new Error('请选择普通素材文件');
  const work = await mkdtemp(join(local, 'analysis-job-' + process.pid + '-'));
  const input = join(work, 'input.' + extension);
  // Explicit process.exit() skips finally. Limit cleanup to this process's
  // private temporary copy and never derive its location from project data.
  const cleanup = () => rmSync(work, { recursive:true, force:true });
  process.once('exit',cleanup);
  try {
    await copyFile(file, input, clone);
    const fingerprint = await digest(input, signal);
    if (expected && expected !== fingerprint) throw new Error('原片内容已变化，请重新登记');
    return await inspect(work, fingerprint);
  } finally {
    await rm(work, { recursive: true, force: true });
    process.off('exit',cleanup);
  }
}

export function analysisSession(assets, { models = modelDir } = {}) {
  const lookup = selection(assets);
  const engine = verifyNative(join(local, 'analysis'), 'analysis');
  return async function analyze(assetId, actions, { model = 'base', signal, onEvent = () => {},
    expected, activity, checkpoint, hearing=[], onHearing } = {}) {
    const { file, extension } = lookup(assetId);
    if (!Array.isArray(actions) || !actions.length || actions.some(a => !analyses.includes(a))
      || new Set(actions).size !== actions.length) throw new Error('分析任务无效');
    const requested = [...actions];
    const weights = modelFile(model, models);
    const jobId = randomUUID();
    const emit = event => onEvent({ jobId, assetId, ...event });
    const jobSignal = signal ?? new AbortController().signal;
    const started = performance.now();
    return snapshot(file, extension, expected, jobSignal, async (work, fingerprint) => {
      const state = join(work, 'activity.json');
      if (activity && requested.includes('whisper') && !requested.includes('vad')) {
        await writeFile(state, activity, { flag: 'wx' });
      }
      if (onHearing && requested.includes('whisper')) {
        await writeFile(join(work,'hearing.json'),JSON.stringify(hearing),{flag:'wx'});
      }
      const results = {};
      let media;
      for (const action of requested) {
        jobSignal.throwIfAborted();
        emit({ action, status: 'running' });
        let record;
        try {
          if (action === 'whisper' && existsSync(weights)) {
            const dir = join(work, 'whisper-models');
            await mkdir(dir, { recursive: true });
            const staged = modelFile(model, dir);
            await copyFile(weights, staged, clone);
            await checkModel(staged, model, jobSignal);
          }
          const output = await execute(engine.binary, [action, extension, model], work, jobSignal,
            percent => emit({ action, status: 'progress', percent }),
            action==='whisper' && onHearing ? ({sourceUs,segments,reused})=>{
              if (!reused) onHearing(sourceUs,segments);
              emit({action,status:reused?'range_reused':'range_saved',sourceUs});
            } : undefined);
          const { result, ...meta } = output.data;
          media = meta;
          record = { ...result, elapsedMs: output.elapsedMs };
          if (action === 'whisper' && result.status === 'completed') {
            record.modelSha256 = whisper[model];
            try {
              record.searchText = await searchText(engine.binary, work, record.words, jobSignal);
            } catch {
              jobSignal.throwIfAborted();
              record.searchWarning = 'normalization_failed';
            }
          }
        } catch (err) {
          if (jobSignal.aborted) {
            emit({ action, status: 'cancelled' });
            jobSignal.throwIfAborted();
          }
          record = { status: 'failed', reason: err.message };
        }
        results[action] = record;
        if (checkpoint && (record.status === 'completed' || record.status === 'skipped')) {
          const saved = action === 'vad' && record.status === 'completed' ? await readFile(state, 'utf8') : null;
          await checkpoint({ action, record, media, activity: saved, fingerprint });
        }
        emit({ action, status: record.status, reason: record.reason });
      }
      return { schemaVersion: 1, jobId, assetId, fingerprint, timeBase: 'sourceUs',
        concat: lock.sources.concat.commit, worker: engine.version, binarySha256: engine.binarySha256,
        media, results, elapsedMs: Math.round(performance.now() - started) };
    });
  };
}

// The caller has already resolved an authorised evidence ID to a source.
// Output remains in memory. Never return local paths or the staged original.
export async function readEvidence(asset, mode, { atUs, endUs, signal = new AbortController().signal } = {}) {
  const { file, extension } = selection([asset])(asset.assetId);
  const { binary } = verifyNative(join(local, 'analysis'), 'analysis');
  return snapshot(file, extension, asset.fingerprint, signal, async work => {
    if (mode === 'photo' || mode === 'metadata') {
      const { stdout } = await promisify(execFile)(join(dirname(binary),'vite-cut-photo'),
        [extension, mode === 'photo' ? 'preview' : 'metadata'],
        { cwd: work, env: { HOME: work, TMPDIR: work }, signal, timeout: 30000 });
      const photo = JSON.parse(stdout);
      return mode === 'metadata' ? { photo } : { photo, jpeg: await readFile(join(work, 'evidence.jpg')) };
    }
    if (!['picture','sound'].includes(mode) || !Number.isSafeInteger(atUs) || atUs < 0 ||
        (mode === 'sound' && (!Number.isSafeInteger(endUs) || endUs <= atUs || endUs - atUs > 30_000_000))) {
      throw new Error('证据请求区间无效');
    }
    const args = [mode, extension, 'base', String(atUs)];
    if (mode === 'sound') args.push(String(endUs));
    const { data: { result } } = await execute(binary, args, work, signal, () => {});
    if (mode === 'picture') return { ...result, jpeg: await readFile(join(work, 'evidence.jpg')) };
    const pcm = await readFile(join(work, 'evidence.pcm'));
    if (pcm.length !== result.samples * 2 || result.rate !== 16000) throw new Error('音频样本长度不符');
    const header = Buffer.alloc(44);
    header.write('RIFF'); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
    header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28); header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
    return { ...result, wav: Buffer.concat([header, pcm]) };
  });
}
