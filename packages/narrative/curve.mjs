import { hash } from '../media-index/contract.mjs';
import { requireThat } from '../agent/guard.mjs';

const cast={lead:'单人主导',group:'群像',uncertain:'主次待核',unknown:'主体未定'};
const tones={warm:'温暖',tense:'紧张',call:'原声',gather:'聚集',motion:'动作',neutral:'平稳'};
const labels={echo:'内容呼应，不能确认直接回应',trigger:'触发与行动候选',reply:'短时回应候选',
  reaction:'动作与反应候选',prerequisite:'流程先后',nearby:'时间邻近',wardrobe:'衣着延续候选'};
const seconds=f=>(f/30).toFixed(2);
const n=Number;
export const chartStyle=`
.grid{grid-template-columns:repeat(2,minmax(0,1fr))}
@media(min-width:1120px){.grid{grid-template-columns:repeat(4,minmax(0,1fr))}}
@media(max-width:650px){.grid{grid-template-columns:1fr}}
header{min-height:60px}.curve{width:100%;display:block;margin-top:9px;background:#121617;border-radius:6px}
small.level{display:block;color:#c9d0d4;font-size:12px;line-height:1.5}
.points{font-size:13px;padding-left:18px}.points strong{color:#bde3d2;font-weight:500}
.command{white-space:pre-wrap;word-break:break-all;user-select:all;padding:9px;background:#101214}
`;
export function chart(v) {
  const {shots,curve,peak,links}=v.narrative.semantics;
  const pos=f=>n(f);
  const y=r=>208-2*n(r.level);
  const points=curve.map(r=>[(pos(r.start)+pos(r.end))/2,y(r)].join(',')).join(' ');
  const cuts=v.shots.slice(1).map(s=>pos(s.timelineFrames[0]));
  const index=id=>v.shots.findIndex(s=>s.assetId===id)+1;
  const details=shots.map((s,i)=>{
    const main=s.people.find(p=>p.role==='lead');
    const roles=main?'，另有 '+s.people.filter(p=>p.role==='support').length+' 条辅助轨迹':'';
    const reply=s.replies.length?'，有动作回应候选':'';
    return `<li><strong>${i+1} · ${cast[s.focus]}</strong>　${tones[s.tone]} · ${Math.round(100*s.intensity)}${roles}${reply}</li>`;
  }).join('');
  const connections=links.map(r=>`<li>${index(r.from)} → ${index(r.to)}　${labels[r.kind]}${
    r.match && r.kind!=='wardrobe'?'，有衣着相似线索':''}</li>`).join('');
  const peakTime=seconds(peak.start);
  return `<svg viewBox="0 0 900 220" class="curve" role="img" aria-label="剪辑强度峰值 ${n(peak.level)}，出现在第 ${n(peak.shot)+1} 镜">
    <path d="M0 108H900 ${cuts.map(x=>'M'+x+' 12V208').join(' ')}" stroke="#344346" stroke-width="3"/>
    <polyline fill="none" stroke="#95e7c4" stroke-linejoin="round" stroke-width="7" points="${points}"/>
    <circle cx="${(pos(peak.start)+pos(peak.end))/2}" cy="${y(peak)}" fill="#f8af83" r="12"/>
    <line class="cursor" x1="0" x2="0" y1="10" y2="209" stroke="#fff" stroke-width="5"/>
  </svg><small class="level">强度峰值 ${n(peak.level)} / 100　·　${peakTime}–${seconds(peak.end)} 秒</small>
  <details><summary>人物、情绪与转场</summary><ol class="points">${details}</ol><ul>${connections}</ul></details>`;
}

export function feedbackHelp(data,style) {
  requireThat(/^[a-f0-9-]{36}$/.test(data.batch) && /^[a-z]+$/.test(style),'invalid_choice');
  const command='npm run narrative -- choose --project "$PROJECT" --batch '+data.batch+' --confirm '+hash(data)+' --style ';
  return `<details><summary>如何记住这一版</summary>告诉开发助手你选择的版本，或在项目根目录运行以下命令。PROJECT 指向本轮的私有工程目录。改选会替换原选择，撤销时把最后的版本名换成 clear。
    <pre class="command">${command+style}</pre></details>`;
}

export const cursorScript=`
for(const video of videos) {
  const line=video.closest('article').querySelector('.cursor');
  const update=()=>line.setAttribute('transform','translate('+video.currentTime*30+' 0)');
  video.addEventListener('timeupdate',update);
  video.addEventListener('seeked',update);
}`;
