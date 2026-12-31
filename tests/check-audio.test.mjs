import assert from 'node:assert/strict';
import test from 'node:test';
import { checkCalibration } from './e2e/check-audio.mjs';

// Synthetic float PCM keeps the unit tests independent of FFmpeg and codecs.
function calibration({ duck = 12, recover = true, firstHz = 880, secondHz = 660 } = {}) {
  const rate = 8000;
  const pcm = Buffer.alloc(4 * 21 * rate);
  for (let i = 0; i < pcm.length / 4; i++) {
    const t = i / rate;
    const quieter = t >= 8 && (!recover || t < 11);
    const hz = t >= 8 && t < 11 ? firstHz : t >= 15 && t < 17 ? secondHz : 0;
    const bed = Math.sin(2 * Math.PI * 220 * t + 0.6) * (quieter ? 10 ** (-duck / 20) : 1);
    pcm.writeFloatLE((bed + Math.sin(2 * Math.PI * hz * t)) / 8, i * 4);
  }
  return pcm;
}

test('checks the bed independently of both source tones', () => {
  const { duckDb, levels } = checkCalibration(calibration());
  assert.ok(Math.abs(duckDb - 12) < 0.001);
  assert.deepEqual(levels.map(p => p.second), [5, 9, 12, 16, 20]);
});

test('detects missing ducking, failed recovery, misplaced tones and short audio', () => {
  assert.throws(() => checkCalibration(calibration({ duck: 0 })), /12 dB/);
  assert.throws(() => checkCalibration(calibration({ recover: false })), /未恢复/);
  assert.throws(() => checkCalibration(calibration({ firstHz: 660, secondHz: 880 })), /880 Hz/);
  assert.throws(() => checkCalibration(calibration({ secondHz: 0 })), /660 Hz/);
  assert.throws(() => checkCalibration(Buffer.alloc(0)), /20.5/);
});
