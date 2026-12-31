import { ratingPanel,ratingScript } from '../craft/panel.mjs';
import { createHash } from 'node:crypto';
import { chapterNames,titles } from './plan.mjs';
import { requireThat } from '../agent/guard.mjs';
import { chart,chartStyle,cursorScript,feedbackHelp } from './curve.mjs';
import { routePanel,routeCSS } from '../routes/panel.mjs';

const copy={
  gesture:'优先给动作留出起势和回落的时间。',
  voice:'侧重同框人物及对白前的停顿。',
  rhythm:'侧重交替镜头的长短和配乐节拍。',
  arc:'加快高潮前的转换，让动作与最后一幅画面多停留片刻。',
  portrait:'跟随人物动作与表情，把更多时间留给出场和停顿。',
  atmosphere:'从环境进入现场，用声音衔接空间变化。',
  event:'从准备到相聚，突出事情的先后与结果。',
};
const text=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');

// Timecodes here are projected from the source. Do not link track IDs
// across shots, even when the two events are close in wall-clock time.
function evidence({narrative:n,shots}) {
  const label=i=>text(shots[i].framing.stage);
  const items=[];
  for(const [i,s] of n.shots.entries()) {
    const shot=shots[i];
    const at=t=>(shot.timelineFrames[0]/30+(t-shot.sourceUs[0])/1e6).toFixed(2);
    const title='镜头 '+(i+1)+' · '+label(i);
    for(const e of s.events.filter(e=>e.state==='complete')) {
      const action=e.kind==='lift'?'抬手与回落':'两人手部靠近后分开';
      items.push(`${title}，${action}。按源帧推算，起势 ${at(e.startUs)} 秒，高点 ${at(e.peakUs)} 秒，结束 ${at(e.endUs)} 秒。`);
    }
    const pair=s.pairs.filter(p=>p.visible>=5).sort((a,b)=>b.visible-a.visible)[0];
    if(pair) items.push(`${title}，轨迹 ${pair.actors.map(Number).join(' 和 ')} 在 ${Number(pair.visible)} 个采样中同时入画，编号仅在本镜头内有效。`);
    if(s.connected && i>0) {
      const gap=shot.framing.elapsed-shots[i-1].framing.elapsed;
      items.push(`${label(i-1)} → ${label(i)}，两段拍摄时间相隔约 ${gap} 秒，作为可能连续的事件处理。`);
    }
  }
  for(const edge of n.edges) {
    const [a,b]=[edge.from,edge.to].map(id=>shots.findIndex(c=>c.assetId===id));
    if(a>=0 && b>a) items.push('先后约束 · '+label(a)+' → '+label(b));
  }
  return items.length?'<details><summary>查看动作与事件依据</summary><ul>'+
    items.map(t=>'<li>'+t+'</li>').join('')+'</ul></details>':'';
}
const controls=selector=>`
const videos=[...document.querySelectorAll('video')];
for (const v of videos) v.addEventListener('play',()=>videos.filter(x=>x!==v).forEach(x=>x.pause()));
for(const button of document.querySelectorAll('${selector}')) button.addEventListener('click',()=>{
  for(const video of videos) {
    video.pause();
    video.currentTime=Number(video.dataset[button.dataset.cue]);
  }
  document.querySelectorAll('${selector}').forEach(x=>x.setAttribute('aria-pressed',String(x===button)));
});`;
const sec=f=>(f/30).toFixed(2);
export function comparison(data,results) {
  const script=controls(data.craft?'button[data-cue]':'button')+(data.semantic?cursorScript:'')+(data.craft?ratingScript:'');
  const calls=Number(data.verdict.calls)+results.reduce((n,r)=>n+(r.critique?.story?.calls??0),0);
  const sha=createHash('sha256').update(script).digest('base64');
  const cards=results.map(({style,review:v,critique},i)=>{
    const {narrative:n,version}=v;
    requireThat(Object.hasOwn(titles,style) && /^[a-f0-9-]{36}$/.test(version) &&
      n.id===style && n.chapterFrames.length===4 && n.chapterFrames.every(Number.isSafeInteger),'bad_comparison');
    const highlight=n.shots.findIndex(s=>s.events.some(e=>e.state==='complete'));
    const cue=highlight<0?n.chapterFrames[0]:v.shots[highlight].timelineFrames[0];
    const poster=Math.max(1,highlight+1);
    const selected=style===data.verdict.winner;
    const score=data.routes?(critique.accepted?critique.retry:critique.initial).score:n.score;
    const bridge=n.route?.sound.bridges[0];
    const meter=n.chapterFrames.map((f,k)=>`<span style="flex:${f}" class="s${k}">${chapterNames[k]}<b>${sec(f)}s</b></span>`).join('');
    return `<article class="${selected?'chosen':''}">
      <header><div><small>版本 0${i+1}</small><h2>${titles[style]}</h2></div>
      <div class="score">${selected?'<em>推荐</em>':''}${Number(score).toFixed(2)}</div></header>
      <video controls playsinline preload="metadata" poster="${version}/shot-${poster}.png" src="${version}/output.mp4"
        data-start="0" ${data.routes?'data-bridge="'+Math.max(0,(bridge?.timelineFrames[0]??30)-30)/30+'" ':''}data-motion="${cue/30}" data-turn="${(n.chapterFrames[0]+n.chapterFrames[1])/30}"
        data-end="${(900-n.chapterFrames[3])/30}"${data.semantic?' data-peak="'+n.semantics.peak.start/30+'"':''} aria-label="${titles[style]}"></video>
      <p>${copy[style]}</p><div class="meter">${meter}</div>
      <div class="meta">完整动作候选 ${Number(n.full)}　·　切中节拍 ${Number(n.onBeat)} / ${v.shots.length-1}</div>${data.semantic?chart(v):''}
      <nav><a href="${version}/review.html">逐镜审片 ↗</a><a href="${version}/output.mp4">成片</a><a href="${version}/draft/project.concat">Mac 草稿</a></nav>
      ${data.routes?routePanel(v,critique):''}${evidence(v)}${data.craft?ratingPanel(data,style):''}${data.semantic?feedbackHelp(data,style):''}
    </article>`;
  }).join('');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${sha}'; style-src 'unsafe-inline'; media-src 'self' file:; img-src 'self' file:; base-uri 'none'">
<title>vite-cut · 导演审片</title>
<style>
*{box-sizing:border-box}body{background:#101214;color:#f5f5ee;max-width:1300px;margin:auto;padding:34px clamp(15px,4vw,56px);font:15px/1.55 -apple-system,BlinkMacSystemFont,sans-serif}
.top,header,.bar,nav{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}.top{border-bottom:1px solid #45484b;padding-bottom:16px;font-weight:650}
.top span,small,.meta,footer,.bar{color:#afb7bb;font-size:13px}.brand{color:#95e7c4;letter-spacing:.02em;font-size:19px}
h1{font-size:clamp(26px,3.8vw,48px);letter-spacing:-.045em;line-height:1.2;margin:26px 0 16px}
h2{font-size:21px;line-height:1.3;margin:3px 0}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,297px),1fr));gap:16px;margin:22px 0}
article{background:#1b1e21;border-radius:16px;padding:17px;border:1px solid #303438}.chosen{border-color:#94d3be}
video{margin:14px 0 0;width:100%;background:#0b0d0f;height:clamp(260px,42vh,550px);object-fit:contain;border-radius:9px}
button,a{font:inherit;cursor:pointer;color:inherit}button{border:1px solid #545b62;background:none;padding:6px 12px;border-radius:25px}
button:hover,button[aria-pressed=true]{background:#caecd9;border-color:#caecd9;color:#152220}nav{border-top:1px solid #393f43;padding-top:14px}
a{color:#c5ead8;text-underline-offset:4px}.score{font-variant-numeric:tabular-nums;font-size:20px}em{font:600 12px -apple-system,sans-serif;color:#112622;background:#a8eccf;border-radius:5px;padding:4px 7px;margin-right:8px}
.meter{display:flex;gap:3px}.meter span{font-size:12px;text-align:center;border-top:5px solid;padding-top:6px}.meter b{display:block;font-weight:400;color:#b6bcbf}.s0{color:#98b8fe}.s1{color:#b7ded7}.s2{color:#f8af83}.s3{color:#c7b0e4}p{min-height:46px}.meta{margin:14px 0}
details{margin-top:15px;font-size:14px;color:#c9d1d5}summary{cursor:pointer}li{margin:8px 0}ul{padding-left:19px}
${data.semantic?chartStyle:''}${data.routes?routeCSS:''}${data.craft?'.replay{margin-top:14px}.replay button{margin:6px 3px 0 0;font-size:12px}.rating label{display:inline-block;margin:4px 8px 4px 0}.rating select{color:inherit;background:#252c32;border:1px solid #545b62;border-radius:6px;padding:4px}.optics ol{padding-left:20px;font-variant-numeric:tabular-nums}':''}</style>
<div class="top"><div class="brand">vite-cut</div><span>导演审片　/　30 秒　·　9∶16　·　30 fps</span></div>
<h1>${data.routes?'同一批素材，三条叙事路线':'同一段故事，'+results.length+' 个剪辑版本'}</h1>
<div class="bar"><label>一起定位，逐版播放</label><div>
<button data-cue="start">开头</button> ${data.routes?'<button data-cue="bridge">环境声</button> ':''}<button data-cue="motion">动作</button> <button data-cue="turn">高潮</button> ${data.semantic?'<button data-cue="peak">强度峰值</button> ':''}<button data-cue="end">收尾</button>
</div></div>
<main class="grid">${cards}</main>
<footer>${data.craft?'本轮读取 '+Number(data.styleMemory.count)+' 份明确评分。至少两个版本给出方向一致的评价才影响后续审片。<br>':''}${data.semantic?'绿色曲线表示视听强度估计，橙点为峰值，竖线为切点。人物主次只描述画面焦点，无法据此确认身份或内心感受。<br>规划时已采纳 '+Number(data.taste.count)+' 组明确选择。播放和推荐不会写入偏好。<br>':''}分数仅用于本轮比较，综合构图、稳定度、段落长度、节拍、动作和同框证据。同框与手部接近不代表人物关系或实际接触。<br>
本轮读取 ${Number(data.observations)} 个源帧采样，新增 OpenAI 调用 ${calls} 次。${data.routes?'评分用于同一路线重剪前后对照。环境声混入配乐副本，保留锁定对白和原配乐音量关键帧。':'锁定的对白、独立音轨和音量曲线保持一致。'}</footer>
<script>${script}</script></html>`;
}
