// T04 offline probe. The only inputs to speech synthesis are the fixed words below.
// No recording device, app control, account or external model is used.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';

const { values } = parseArgs({ options: { samples: { type:'string', default:'100' }, resources:{ type:'string' } } });
const count = Number(values.samples);
assert.ok(Number.isInteger(count) && count > 0 && count <= 1000, '--samples must be 1..1000');
const root = resolve(import.meta.dirname, '../..');
const envFile = join(root,'.local/media.env');
const ffmpeg = process.env.FFMPEG || (existsSync(envFile) && parseEnv(readFileSync(envFile,'utf8')).FFMPEG) || 'ffmpeg';
const resources = resolve(values.resources || join(root,'artifacts/mac/0.5.0-dive/vite-cut.app/Contents/Resources'));
const runs = join(root,'.local/runs');
mkdirSync(runs, { recursive:true });
const dir = mkdtempSync(join(runs,'dive-voice-'));
const work = mkdtempSync(join(dir,'pcm-'));
const save = (name,data) => writeFileSync(join(dir,name + '.json'), JSON.stringify(data,null,2)+'\n');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const prompts = ['停','马上停止','停止操作','下一个镜头','只标出来','请听我说','对比画面','分开这里'];
const speeds = [135,160,185,210,235];
const specs = [];
for (let n=0; n<count; n++) {
  specs.push({ id:n%3, speed:speeds[Math.floor(n/3)%5], expectedStop:true });
  if (n%4===0) specs.push({ id:3+Math.floor(n/4)%5, speed:speeds[Math.floor(n/20)%5], expectedStop:false });
}
function times(rows) {
  const a = rows.map(r => r.ms).sort((x,y) => x - y);
  return { n:a.length, p50:a[Math.ceil(a.length*.5)-1] ?? null, p95:a[Math.ceil(a.length*.95)-1] ?? null,
    max:a.at(-1) ?? null };
}
function stats(rows) {
  const positive = rows.filter(r => r.expectedStop), negative = rows.filter(r => !r.expectedStop);
  const recognized = positive.filter(r => r.passed);
  const falseStops = negative.filter(r => r.stop || r.partialStop).length;
  return {
    positive:positive.length, recognized:recognized.length, missed:positive.length-recognized.length,
    recall:positive.length ? recognized.length/positive.length : null,
    recognizedWithin500ms:recognized.filter(r => r.ms <= 500).length,
    negative:negative.length, falseStops, falsePositiveRate:negative.length ? falseStops/negative.length : null,
    failed:rows.filter(r => !r.passed).length, timeouts:rows.filter(r => r.failure==='timeout').length,
    allMs:times(rows), recognizedMs:times(recognized),
  };
}
const summary = {
  v:1, suite:'T04-voice-offline', status:'untested', speaker:'Tingting', speeds, expectedStops:count,
  expectedControls:specs.length-count, cpu:cpus()[0]?.model, macOS:execFileSync('sw_vers',['-productVersion'],{ encoding:'utf8' }).trim(),
  scope:'合成单声道 PCM 送入 DiveModel 到 DivePlanner 解析。包含进程通信，冷启动含加载权重。未测麦克风、真实说话、端点检测、派发关闸及在途操作。',
  microphone:'untested', actionGate:'untested', humanSpeech:'untested',
};
let stage = 'resources';
try {
  const manifest = JSON.parse(readFileSync(join(resources,'dive-model/manifest.json'),'utf8'));
  assert.ok(manifest.whisperSha256);
  assert.equal(hash(readFileSync(join(resources,'dive-model/vite-dive-model'))),manifest.binarySha256);
  assert.equal(hash(readFileSync(join(resources,'ggml-base.bin'))),manifest.whisperSha256);
  summary.model = { version:manifest.version,binarySha256:manifest.binarySha256,weightsSha256:manifest.whisperSha256 };
  const swift = ['Model','Planner','Types','Cut','Memory','Replay'].map(k => join(root,'apps/desktop/mac/Sources/Dive'+k+'.swift'));
  const binary = join(work,'DiveVoiceSmoke');
  stage = 'compile';
  execFileSync('xcrun',['swiftc','-parse-as-library','-swift-version','5','-O','-whole-module-optimization',
    '-module-cache-path',join(root,'.local/swift-cache'),...swift,join(import.meta.dirname,'DiveVoiceSmoke.swift'),'-o',binary],
    { stdio:'inherit',timeout:180000 });
  summary.binarySha256 = hash(readFileSync(binary));
  stage = 'synthesis';
  const cache = new Map();
  for (const [i,spec] of specs.entries()) {
    const key = spec.id+'-'+spec.speed;
    if (!cache.has(key)) {
      const audio = join(work,key+'.aiff');
      execFileSync('/usr/bin/say',['-v','Tingting','-r',String(spec.speed),'-o',audio,prompts[spec.id]],{ timeout:15000 });
      assert.ok(statSync(audio).size > 4096,'本机 Tingting 合成输出为空');
      const pcm = execFileSync(ffmpeg,['-nostdin','-v','error','-i',audio,'-ac','1','-ar','16000','-f','f32le','pipe:1'],
        { timeout:15000,maxBuffer:12*16000*4 });
      assert.ok(pcm.length > 0 && pcm.length%4===0 && pcm.some(x => x !== 0));
      cache.set(key,pcm);
    }
    // Vary the retained leading and trailing silence in 20 ms steps. All words
    // use the same padding policy. The model never receives the expected label.
    spec.leadMs = 80 + (i % 7)*20;
    spec.tailMs = 360 + (Math.floor(i/7)%5)*20;
    const bytes = Buffer.concat([Buffer.alloc(64*spec.leadMs),cache.get(key),Buffer.alloc(64*spec.tailMs)]);
    spec.sha256 = hash(bytes);
    writeFileSync(join(work,i+'.pcm'),bytes,{ flag:'wx' });
  }
  summary.synthesizedClips = cache.size;
  summary.distinctPCM = new Set(specs.map(s => s.sha256)).size;
  summary.inputSha256 = hash(JSON.stringify(specs));
  stage = 'inference';
  const raw = execFileSync(binary,[resources,work,String(specs.length)],{
    encoding:'utf8',timeout:Math.min(3600000,30000+specs.length*3000),maxBuffer:4<<20 });
  const results = raw.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(results.length,specs.length);
  const cases = results.map((r,i) => {
    assert.ok(r.index===i && Number.isFinite(r.ms) && r.ms>0);
    const spec = specs[i];
    const reason = r.failure || (!r.observedRejected ? 'observed_accepted' : r.stop !== r.partialStop ? 'partial_mismatch' :
      r.stop !== spec.expectedStop ? spec.expectedStop ? 'missed_stop' : 'false_stop' : null);
    return { ...spec,...r,passed:reason===null,reason };
  });
  summary.all = stats(cases);
  summary.cold = stats(cases.filter(r => r.cold));
  summary.warm = stats(cases.filter(r => !r.cold));
  summary.groups = prompts.map((prompt,id) => ({ prompt,...stats(cases.filter(r => r.id===id)) }));
  summary.bySpeed = speeds.map(speed => ({ speed,...stats(cases.filter(r => r.speed===speed)) }));
  summary.status = summary.all.failed ? 'failed' : 'passed';
  save('cases',cases);
  console.log(summary.all, summary.groups.slice(0,3).map(g => [g.prompt,g.recognized,g.positive]));
  if (summary.all.failed) process.exitCode = 1;
} catch (error) {
  summary.error = { stage, code:error.code || 'unavailable' };
  console.error('T04',stage,error.message);
  process.exitCode = 1;
} finally {
  rmSync(work,{ recursive:true,force:true });
  save('summary',summary);
  console.log(join(dir,'summary.json'));
}
