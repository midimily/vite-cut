import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

const ffmpeg = process.env.FFMPEG || 'ffmpeg';
const ffprobe = process.env.FFPROBE || 'ffprobe';

function run(program, args) {
  try {
    return execFileSync(program, args, { encoding: 'utf8', timeout: 120_000 });
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`找不到 ${program}，请检查 PATH 或设置 FFMPEG 和 FFPROBE。`);
    }
    throw error;
  }
}

export function mediaTools() {
  return Object.fromEntries([['ffmpeg', ffmpeg], ['ffprobe', ffprobe]].map(
    ([name, program]) => [name, run(program, ['-version']).split(/\r?\n/)[0]],
  ));
}

// Calibration signals only. The moving marker exposes a frozen frame during review.
export function makeAssets(dir) {
  const files = { A: join(dir, 'a.mp4'), B: join(dir, 'b.mp4'), bed: join(dir, 'bed.wav') };
  const options = ['-nostdin', '-n', '-v', 'error'];
  const lavfi = (filter) => ['-f', 'lavfi', '-i', filter];
  for (const [id, color, position, hz, audible] of [
    ['A', '0x1757A0', 'x=144+125*sin(PI*t/2):y=284', 880, 'between(t,8,11)'],
    ['B', '0xCE512D', 'x=144:y=284+245*sin(PI*t/2)', 660, 'lt(t,2)'],
  ]) {
    run(ffmpeg, [
      ...options,
      ...lavfi(`color=c=${color}:s=360x640:r=30:d=16[bg];color=white:s=72x72:r=30:d=16[fg];[bg][fg]overlay=${position}:shortest=1`),
      ...lavfi(`sine=frequency=${hz}:sample_rate=48000:duration=16,volume='if(${audible},1,0)':eval=frame`),
      '-c:v', 'libx264', '-threads', '2', '-pix_fmt', 'yuv420p', '-video_track_timescale', '30000',
      '-c:a', 'aac', '-t', '16', files[id],
    ]);
  }
  run(ffmpeg, [...options, ...lavfi('sine=frequency=220:sample_rate=48000:duration=30'), '-c:a', 'pcm_s16le', files.bed]);
  return files;
}

export function checkExport(file, timeline) {
  const { streams } = JSON.parse(run(ffprobe, [
    '-v', 'error', '-count_frames', '-show_entries',
    'stream=codec_type,codec_name,width,height,avg_frame_rate,nb_read_frames,duration', '-of', 'json', file,
  ]));
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');
  assert.ok(video && audio, '导出文件须同时包含视频和音频');
  const [num, den] = video.avg_frame_rate.split('/').map(Number);
  assert.equal(num / den, timeline.fpsNum / timeline.fpsDen);
  assert.equal(video.width, timeline.width);
  assert.equal(video.height, timeline.height);
  assert.equal(Number(video.nb_read_frames), timeline.durationFrames);
  assert.ok(Number(audio.nb_read_frames) > 0, '音轨解码失败');
  const seconds = timeline.durationFrames * den / num;
  assert.ok(Math.abs(Number(audio.duration) - seconds) < 0.05, '导出音轨时长不符');
  return { video, audio, sha256: sha256(file) };
}

// Sample a corner outside the moving marker on every decoded frame. A valid
// frame count alone would miss black output or a one-frame shift at the cut.
export function checkCut(file, plan) {
  const pixels = execFileSync(ffmpeg, [
    '-nostdin', '-v', 'error', '-i', file, '-map', '0:v:0', '-vsync', '0',
    '-vf', 'crop=2:2:16:16,format=rgb24', '-f', 'rawvideo', 'pipe:1',
  ], { timeout: 120_000 });
  assert.equal(pixels.length, plan.timeline.durationFrames * 12);
  for (const { timelineFrames: [from, to], assetId } of plan.decisions) {
    for (let frame = from; frame < to; frame++) {
      const red = pixels[frame * 12];
      const blue = pixels[frame * 12 + 2];
      const actual = blue - red > 70 ? 'A' : red - blue > 70 ? 'B' : 'unknown';
      assert.equal(actual, assetId, `第 ${frame} 帧的底色不符`);
    }
  }
  return plan.decisions.map(({ assetId, timelineFrames }) => ({ assetId, timelineFrames }));
}
