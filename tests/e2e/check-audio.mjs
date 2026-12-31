import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const rate = 8000;
const samples = rate / 2;
const windows = [5, 9, 12, 16, 20];

// Half a second contains an integer number of cycles of each calibration tone.
// Measuring each frequency separately keeps the 880 Hz source out of the bed level.
export function levelDbFS(pcm, second, hz) {
  const omega = 2 * Math.PI * hz / rate;
  let re = 0;
  let im = 0;
  for (let i = 0; i < samples; i++) {
    const sample = pcm.readFloatLE(4 * (second * rate + i));
    re += sample * Math.cos(omega * i);
    im += sample * Math.sin(omega * i);
  }
  const amplitude = 2 * Math.hypot(re, im) / samples;
  return 20 * Math.log10(Math.max(amplitude, 1e-6));
}

export function checkCalibration(pcm) {
  assert.ok(pcm.length >= 4 * (windows.at(-1) * rate + samples), '音轨不足 20.5 秒，无法核验校准音');
  const levels = windows.map(second => ({
    second,
    bedDbFS: levelDbFS(pcm, second, 220),
    aDbFS: levelDbFS(pcm, second, 880),
    bDbFS: levelDbFS(pcm, second, 660),
  }));
  const [before, a, after, b] = levels;
  const duckDb = before.bedDbFS - a.bedDbFS;
  assert.ok(before.bedDbFS > -50, '未检测到 220 Hz 校准音');
  assert.ok(Math.abs(duckDb - 12) <= 2, `校准音应降低 12 dB，实际 ${duckDb.toFixed(2)} dB`);
  for (const point of levels.slice(2)) {
    assert.ok(Math.abs(point.bedDbFS - before.bedDbFS) <= 2, `${point.second} 秒处校准音未恢复`);
  }
  for (const [hz, key, expected] of [[880, 'aDbFS', a], [660, 'bDbFS', b]]) {
    assert.ok(expected[key] > -50, `${expected.second} 秒处缺少 ${hz} Hz 原声`);
    for (const point of levels) {
      if (point === expected) continue;
      assert.ok(expected[key] - point[key] >= 20, `${point.second} 秒处有额外的 ${hz} Hz 原声`);
    }
  }
  return { duckDb, windowSeconds: samples / rate, levels };
}

export function checkAudio(file) {
  const pcm = execFileSync(process.env.FFMPEG || 'ffmpeg', [
    '-nostdin', '-v', 'error', '-i', file, '-map', '0:a:0', '-t', '21',
    '-ac', '1', '-ar', String(rate), '-f', 'f32le', 'pipe:1',
  ], { timeout: 30_000 });
  return checkCalibration(pcm);
}
