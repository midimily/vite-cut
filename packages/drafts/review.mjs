import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { renameSync,writeFileSync } from 'node:fs';

// Untrusted model text is always plain text. No script, external assets,
// source paths, transcript or model-provided URL is written to the page.
const esc=text=>String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const seconds=(range,rate=30)=>range.map(v=>Number((v/rate).toFixed(3))).join(' – ')+' 秒';
const frames=span=>'第 '+span[0]+' 至 '+(span[1]-1)+' 帧';
const state={keep:'保留',locked:'已锁定',accepted:'用户已采纳',rejected:'已否决，待替换',review:'建议复看',
  trim:'调整源区间',reframe:'重新取景',trimAndReframe:'调整源区间和取景',replace:'同类换镜'};
function auditPanel(row,clip) {
  if(!row) return '';
  const {before,after}=row;
  const metric=k=>[before[k],after[k]].map(v=>v===null?'证据不足':Math.round(100*v)+'%').join(' → ');
  const time=(clip.timelineFrames[0]/30).toFixed(3);
  return `<div class="audit"><strong>${esc(state[row.status])}</strong> · <a href="output.mp4#t=${time}">从此镜播放</a>
    ${after.personSamples?`<p>主候选头部框保留比例　${metric('visibility')}<br>出框采样　${before.primaryCuts}/${before.personSamples} → ${after.primaryCuts}/${after.personSamples}</p>`:''}
    ${after.motion!==null?`<p>局部运动保留比例　${metric('motion')}</p>`:''}
    ${after.warnings.map(w=>`<p class="voice">${esc(w)}</p>`).join('')}
    ${row.alternatives?`<small>已比较 ${row.alternatives} 种候选</small>`:''}</div>`;
}
export function reviewPage(view,exported=false,parentVideo=false) {
  const {timeline:t,changes,shots,lockedRanges,bgm,parent}=view;
  const prev=parent && /^[a-f0-9-]{36}$/.test(parent)?'../'+parent+'/':null;
  const player=(path,label)=>`<figure><video controls preload="metadata" src="${path}output.mp4" poster="${path}shot-${changes[0].index+1}.png"></video><figcaption>${label}</figcaption></figure>`;
  const cards=shots.map((c,i)=>{
    const path='shot-'+(i+1)+'.png';
    const old=changes.find(x=>x.index===i)?.before;
    const source=c.sourceUs?seconds(c.sourceUs,1e6):'静态照片';
    const f=c.framing;
    const stamp=f?[Math.floor(f.elapsed/3600),Math.floor(f.elapsed/60)%60,f.elapsed%60]
      .map(n=>String(n).padStart(2,'0')).join(':'):'';
    const framing=f?`<p>拍摄相隔首镜 +${stamp} · ${f.retainedWidth===1?'原生竖屏':'保留原宽 '+Math.round(f.retainedWidth*100)+'%'}</p>
      ${f.reviewEdges?'<small class="voice">建议复看画面边缘和主体位置</small>':''}`:'';
    const lines=c.dialogue.map(e=>`<p class="voice">${e.required?'必保对白':'对白'} · ${frames(e.timelineFrames)}${e.clipped?' · 仅保留部分，需复听':''}</p>`).join('');
    return `<article class="${old?'changed':''}"><h2>${String(i+1).padStart(2,'0')}　${seconds(c.timelineFrames)}</h2>
      <div class="frames">${old && prev?`<figure><img src="${prev+path}" alt="前版画面"><figcaption>前版 · ${esc(old.assetId)}</figcaption></figure>`:''}
      <figure><a href="${path}"><img src="${path}" alt="合成预览"></a><figcaption>${old?'本版':'素材'} · ${esc(c.assetId)}</figcaption></figure></div>
      <p>${esc(c.reason)}</p>${framing}${lines}${exported?auditPanel(view.review?.shots[i],c):''}${storyPanel(view.narrative?.shots[i])}<small>源片　${source}${c.sourceUs?c.keepSourceAudio?' · 保留原声':' · 静音':''}</small>
      <details><summary>镜头来源</summary>${frames(c.timelineFrames)}<br>${esc(c.evidenceId)}</details></article>`;
  }).join('');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self' file:; media-src 'self' file:; base-uri 'none'">
<title>vite-cut · 草稿审片</title>
<style>
*{box-sizing:border-box}body{background:#f4f6fa;color:#192233;font:16px/1.6 system-ui;margin:0 auto;max-width:1250px;padding:4vw}
header{display:flex;justify-content:space-between;align-items:center;gap:1em;flex-wrap:wrap}strong,a,.voice{color:#065bc5}
h1{font-size:clamp(24px,4vw,38px);margin:.6em 0 .15em}h2{font-size:17px;margin:0 0 12px}p{margin:8px 0}a{text-underline-offset:3px}
section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(240px,100%),1fr));gap:12px;margin:24px 0}
article,footer{background:white;padding:16px;border-radius:14px;overflow-wrap:anywhere}.changed{box-shadow:inset 0 0 0 2px #076af6}
.audit{font-size:14px;background:#eff5ff;border-radius:10px;padding:12px;margin:12px 0}
.frames,aside{display:flex;gap:8px}figure{margin:0;flex:1;min-width:0}figcaption,details,small,header{color:#506076;font-size:13px}
img,video{width:100%;height:220px;display:block;object-fit:contain;background:#151921;border-radius:8px}video{height:min(54vh,520px)}
aside{margin-top:24px}aside figure{text-align:center}summary{cursor:pointer}details{margin-top:6px}footer{margin-top:16px}
</style>
<header><strong>vite-cut　/　草稿审片</strong><span>${view.provider==='faux'?'本地模拟回复 · ':''}${t.width} × ${t.height}　30 fps　${t.durationFrames} 帧</span></header>
<h1>${view.narrative?'叙事候选 · 逐镜审片':view.review?'导演审片 · 纠错前后':prev?'换镜对照':shots[0]?.framing?'纪实短片 · 按拍摄时间审片':'首版镜头清单'}</h1>
${view.review?`<p>本地核对 ${view.review.edges.length} 条事件关系，参考 ${view.review.feedbackCount} 条明确反馈。下方数值由原片采样和裁框计算。人物框只作构图参考，运动位置无法证明具体动作。</p>`:''}
<p>${prev?'修改第 '+changes.map(c=>c.index+1).join('、')+' 镜　·　获准区间 '+seconds(view.allowedFrames):shots.length+' 个镜头　·　'+Number((t.durationFrames/30).toFixed(3))+' 秒'}　${prev?'<a href="'+prev+'review.html">查看前版</a>':''}</p>
<p>锁定区间　${lockedRanges.map(r=>seconds(r)).join('、')||'未设置'}</p>
${exported?'<aside>'+(prev && parentVideo?player(prev,'前版'):'')+player('','本版')+'</aside>':''}
<section>${cards}</section>
<footer><h2>独立音轨 · ${esc(bgm.assetId)}</h2><p>${esc(bgm.reason)}</p>
<p>源片　${seconds(bgm.sourceUs,1e6)}　→　时间线　${seconds(bgm.timelineFrames)}</p>
<p>${bgm.bgmGainDb.map(([f,db])=>Number((f/30).toFixed(3))+' 秒　'+db+' dB').join('　·　')}</p>
<details><summary>音轨来源</summary>${esc(bgm.evidenceId)}</details></footer>
<p><small>预览取自每个镜头的中间帧。用 Mac 版 ⌘O 打开 draft/project.concat 的副本继续编辑。<a href="review.json">查看完整记录</a></small></p>
</html>`;
}

export function writeReview(root,view,exported,parentVideo) {
  const temp=join(root,randomUUID()+'.tmp');
  writeFileSync(temp,reviewPage(view,exported,parentVideo),{flag:'wx',mode:0o600});
  renameSync(temp,join(root,'review.html'));
}

function storyPanel(shot) {
  if(!shot) return '';
  const phases=shot.events.filter(e=>e.state==='complete').map(e=>
    `<p>${e.kind==='lift'?'抬手与回落':'双人手部接近与分开'}候选<br>原片起势、发展与结束<br>${[e.startUs,e.peakUs,e.endUs].map(t=>(t/1e6).toFixed(2)).join(' → ')} 秒</p>`).join('');
  const seen=shot.visibleTogether?'竖裁内有多人同框证据':shot.together?'原片多人同框，竖裁内证据不足':'';
  return `<div class="audit"><strong>${['铺垫','发展','高潮','收尾'][shot.chapter]}</strong>${shot.fixed?' · 锁定':''}
    ${phases}${seen?'<p>'+seen+'</p>':''}${shot.risks.map(r=>'<p>'+esc(r)+'</p>').join('')}</div>`;
}
