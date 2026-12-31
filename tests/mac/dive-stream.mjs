// T04 streaming: only fixed synthetic commands. Nothing requests microphone access.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';

const { values } = parseArgs({ options: { samples: {type:'string', default:'100'}, resources: {type:'string'} } });
const count = Number(values.samples);
assert.ok(Number.isInteger(count) && count >= 1 && count <= 1000);
const root = resolve(import.meta.dirname,'../..');
const resources = resolve(values.resources || join(root,'artifacts/mac/0.5.0-dive/vite-cut.app/Contents/Resources'));
const env = join(root,'.local/media.env');
const ff = process.env.FFMPEG || (existsSync(env) && parseEnv(readFileSync(env,'utf8')).FFMPEG) || 'ffmpeg';
const runs = join(root,'.local/runs');
mkdirSync(runs,{recursive:true});
const dir = mkdtempSync(join(runs,'dive-stream-'));
const work = mkdtempSync(join(dir,'inputs-'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const save = (name,data) => writeFileSync(join(dir,name+'.json'),JSON.stringify(data,null,2)+'\n');
const voices = ['Tingting','Meijia'], rates = [160,210];
const commands = ['停','马上停止','停止操作'];
const controls = ['亭','听','请听我说','下一刀','庭院','听一下',''];
const cases = [];
function add(prompt, setup, kind) {
  const voice = voices[setup%2], speed = rates[Math.floor(setup/2)%2];
  cases.push({ prompt, voice, speed, kind, leadMs:100+(cases.length*17)%240 });
}
for (let i=0; i<count; i++) add(commands[i%3],Math.floor(i/3),i%3 ? 'phrase' : 'single');
for (const prompt of controls) for (let i=0;i<4;i++) add(prompt,i,prompt===''?'silence':prompt==='亭'?'homophone':'control');
function latency(values) {
  const a = values.slice().sort((a,b)=>a-b);
  return { n:a.length, p50:a[Math.ceil(a.length*.50)-1]??null, p95:a[Math.ceil(a.length*.95)-1]??null, max:a.at(-1)??null };
}
function metrics(rows) {
  const positive = rows.filter(r=>r.kind==='single'||r.kind==='phrase');
  const negative = rows.filter(r=>r.kind!=='single'&&r.kind!=='phrase');
  const recognized = positive.filter(r=>r.stopSource && Number.isFinite(r.signedLatencyMs));
  const missed = positive.length - recognized.length;
  const falseStops = negative.filter(r=>r.stopSource).length;
  const timeouts = rows.filter(r=>r.error?.endsWith('timeout')).length;
  return {
    positive:positive.length, recognized:recognized.length, missed,
    recall:positive.length ? recognized.length/positive.length : null,
    within500ms:recognized.filter(r=>r.signedLatencyMs<=500).length,
    negative:negative.length, falseStops, errors:rows.filter(r=>r.error).length, timeouts,
    partialStops:recognized.filter(r=>r.stopSource==='partial').length,
    earlyStops:recognized.filter(r=>r.signedLatencyMs<0).length,
    postStopWrites:rows.reduce((n,r)=>n+r.postStopWrites,0),
    observedMs:latency(recognized.map(r=>Math.max(0,r.signedLatencyMs))),
    signedMs:latency(recognized.map(r=>r.signedLatencyMs)),
    penalizedMs:latency(positive.map(r=>Number.isFinite(r.signedLatencyMs)?Math.max(0,r.signedLatencyMs):2000)),
    inferenceMs:latency(rows.flatMap(r=>r.inferMs)), maxScheduleLagMs:Math.max(0,...rows.map(r=>r.maxLateMs)),
  };
}
const report = {
  v:1,suite:'T04-stream',status:'untested',cpu:cpus()[0]?.model,expectedPositive:count,expectedNegative:cases.length-count,
  voices,rates,sampleRate:16000,blockMs:20,pollMs:40,modelTimeoutMs:2000,
  method:'独立测量最后一个 RMS 超过 0.005 的 20 毫秒音频块实际送达时刻，到调用 DiveGate.stop 返回。负延迟单列，observedMs 作零处理，penalizedMs 对漏检和超时记 2000 毫秒。',
  scope:'本机合成语音按实时时钟送入 DiveAudioWindow，流式推理和停止词解析后关闭实际动作闸。未使用真人、麦克风、硬件转换或真实编辑动作。',
  microphone:'untested', humanSpeech:'untested',
};
console.log(join(dir,'summary.json'));
let stage='verify';
try {
  const model = JSON.parse(readFileSync(join(resources,'dive-model/manifest.json'),'utf8'));
  for (const file of ['native/dive-model/Model.swift','apps/desktop/mac/Sources/DiveModel.swift','scripts/build-dive-model.mjs']) {
    assert.equal(model.inputs[file],hash(readFileSync(join(root,file))), 'rebuild the Dive app first');
  }
  assert.equal(model.binarySha256,hash(readFileSync(join(resources,'dive-model/vite-dive-model'))));
  assert.equal(model.whisperSha256,hash(readFileSync(join(resources,'ggml-base.bin'))));
  report.model = model;
  stage='compile';
  const binary=join(work,'DiveStreamSmoke');
  const sources = ['DiveModel','DivePlanner','DiveTypes','DiveCut','DiveMemory','DiveReplay','DiveGate','DiveMic','Draft','Engine']
    .map(n=>join(root,'apps/desktop/mac/Sources',n+'.swift'));
  const smoke = join(import.meta.dirname,'DiveStreamSmoke.swift');
  report.sourceSha256 = hash(JSON.stringify([...sources,smoke,import.meta.filename].map(f=>hash(readFileSync(f)))));
  execFileSync('xcrun',['swiftc','-parse-as-library','-swift-version','5','-O','-whole-module-optimization',
    '-module-cache-path',join(root,'.local/swift-cache'),...sources,smoke,'-o',binary],{stdio:'inherit',timeout:180000});
  report.binarySha256 = hash(readFileSync(binary));
  stage='synthesis';
  const cache = new Map();
  for (const [i,c] of cases.entries()) {
    const key=[c.voice,c.speed,c.prompt].join('-');
    if (!cache.has(key) && c.prompt) {
      const audio=join(work,i+'.aiff');
      execFileSync('/usr/bin/say',['-v',c.voice,'-r',String(c.speed),'-o',audio,c.prompt],{timeout:15000});
      assert.ok(statSync(audio).size>4096,'empty synthetic audio');
      const bytes=execFileSync(ff,['-nostdin','-v','error','-i',audio,'-ac','1','-ar','16000','-f','f32le','pipe:1'],
        {timeout:15000,maxBuffer:12*16000*4});
      assert.ok(bytes.length>0 && bytes.length%4===0 && bytes.some(b=>b!==0));
      cache.set(key,bytes);
    }
    const clip=cache.get(key) ?? Buffer.alloc(64*400);
    const raw=Buffer.concat([Buffer.alloc(64*c.leadMs),clip,Buffer.alloc(64*540)]);
    const bytes=Buffer.concat([raw,Buffer.alloc((1280-raw.length%1280)%1280)]);
    c.inputSha256=hash(bytes);
    c.playbackMs=bytes.length/64;
    writeFileSync(join(work,i+'.pcm'),bytes,{flag:'wx'});
  }
  report.synthesizedClips=cache.size;
  report.inputsSha256=hash(JSON.stringify(cases));
  save('schedule',cases);
  stage='stream';
  const log=join(dir,'delivery.ndjson');
  const fd=openSync(log,'wx');
  try {
    execFileSync(binary,[resources,work,String(cases.length)],{
      stdio:['ignore',fd,'inherit'],timeout:60000+cases.length*6500 });
  } finally { closeSync(fd); }
  const [warm,...data] = readFileSync(log,'utf8').trim().split('\n').map(s=>JSON.parse(s));
  assert.ok(warm.warmMs>0 && data.length===cases.length);
  report.warmMs=warm.warmMs;
  const rows=data.map((r,i)=>{
    assert.ok(r.index===i && r.elapsedMs>=cases[i].playbackMs-2 && r.maxLateMs>=0);
    return {...cases[i],...r};
  });
  save('cases',rows);
  report.all=metrics(rows);
  report.byKind=Object.fromEntries(['single','phrase','homophone','control','silence'].map(kind=>[kind,metrics(rows.filter(r=>r.kind===kind))]));
  report.byVoice=Object.fromEntries(voices.map(v=>[v,metrics(rows.filter(r=>r.voice===v))]));
  report.byPrompt=Object.fromEntries([...commands,...controls].map(p=>[p||'silence',metrics(rows.filter(r=>r.prompt===p))]));
  const { missed,falseStops,errors,postStopWrites,penalizedMs }=report.all;
  report.status=(missed || falseStops || errors || postStopWrites || penalizedMs.p95>500)?'failed':'passed';
  console.log(report.status,report.all);
  if (report.status==='failed') process.exitCode=1;
} catch (error) {
  report.error={stage,code:error.code||'unavailable'};
  console.error(stage,error.message);
  process.exitCode=1;
} finally {
  rmSync(work,{recursive:true,force:true});
  save('summary',report);
}
