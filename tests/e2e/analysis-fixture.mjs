import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const sentence = '今天我们一家人，终于又坐在一起吃饭了。';
const ff = (args, input) => execFileSync(process.env.FFMPEG || 'ffmpeg',
  ['-nostdin', '-loglevel', 'error', '-y', ...args], { input, timeout: 60000 });
const source = filter => ['-f','lavfi','-i', filter];

// An independent instrument calibration signal. A pulse every 500 ms, with
// a stronger first pulse in each group of four. No song or recorded material.
function pulses() {
  const rate = 24000;
  const count = 40;
  const frames = Buffer.alloc(2 * rate * count / 2);
  const times = [];
  for (let k = 0; k < count; k++) {
    const at = rate / 4 + k * rate / 2;
    times.push(250000 + 500000 * k);
    for (let i = 0; i < rate / 5; i++) {
      const t = i / rate;
      const pulse = Math.sin(2 * Math.PI * (65*t + 0.8*(1-Math.exp(-95*t)))) * Math.exp(-18*t);
      const edge = Math.sin(2 * Math.PI * (k % 2 ? 760 : 350) * t) * Math.exp(-48*t);
      const level = k % 4 === 0 ? 19000 : 12600;
      frames.writeInt16LE(Math.round(level * (pulse + 0.48 * edge)), 2*(at+i));
    }
  }
  return { times, frames };
}

export function prepare(dir) {
  mkdirSync(dir, { recursive: true });
  const paths = Object.fromEntries(['voice.aiff','cuts.mp4','flat.mp4','flash.mp4','dialogue.mov','silent.wav','clock.wav']
    .map(name => [name.split('.')[0], join(dir, name)]));
  if (!existsSync(paths.voice) || statSync(paths.voice).size < 10000) {
    execFileSync('/usr/bin/say', ['-v', 'Tingting', '-r', '160', '-o', paths.voice, sentence]);
  }
  if (statSync(paths.voice).size < 10000) throw new Error('系统语音样本为空，检查 Tingting 本地语音');
  const colors = ['0x161A32','0xDCF7AF','0x204192','0xF8A224'];
  function video(parts, output) {
    const labels = parts.map((_, i) => '[v'+i+']');
    const graph = parts.map((s,i)=>s+',format=yuv420p'+labels[i]).join(';')
      + ';' + labels.join('') + 'concat=n=' + parts.length + ':v=1:a=0';
    ff([...source(graph), '-c:v','libx264','-pix_fmt','yuv420p',output]);
  }
  video(colors.map(c => 'color=c=' + c + ':size=320x180:r=30:d=2'),paths.flat);
  video(['black:d=1','white:d=0.1','black:d=1'].map(c => 'color=c='+c+':size=320x180:r=30'),paths.flash);
  video(['testsrc2','smptebars','testsrc','rgbtestsrc'].map(s => s+'=size=320x180:rate=30:duration=2'),paths.cuts);
  ff(['-i', paths.cuts, '-i', paths.voice, '-map','0:v','-map','1:a', '-af','aresample=16000,adelay=1000,apad',
    '-t','8','-c:v','copy','-c:a','pcm_s16le', paths.dialogue]);
  ff([...source('anullsrc=r=16000:cl=mono'),'-t','3','-c:a','pcm_s16le', paths.silent]);
  const { times, frames: pcm } = pulses();
  ff(['-f','s16le','-ar','24000','-ac','1','-i','pipe:0', paths.clock], pcm);
  return { paths, expectedBeats: times, expectedCuts:[2000000,4000000,6000000] };
}

if (import.meta.main) prepare('.local/analysis-fixture');
