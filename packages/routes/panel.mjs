import { craftPanel } from '../craft/panel.mjs';
import { noteLabels } from './critic.mjs';
import { requireThat } from '../agent/guard.mjs';

const roles={mic:'持麦',call:'招呼',dialogue:'对白',table:'餐桌',seat:'席间',kitchen:'备餐',raise:'举杯',outside:'外景'};
const seconds=n=>(Number(n)/30).toFixed(2);
const labels=notes=>[...new Set(notes.map(n=>noteLabels[n.reason]))].join('、') || '未触发重剪条件';

export function routePanel(review,critique) {
  const {initial,retry,accepted}=critique;
  const chosen=accepted?retry:initial;
  const alt=accepted?initial:retry;
  if(alt) requireThat(/^[a-f0-9-]{36}$/.test(alt.version),'invalid_version');
  const {route,shots}=review.narrative;
  const bridge=route.sound.bridges[0];
  const mix=bridge?[
    bridge.lead?'提前 '+seconds(bridge.lead)+' 秒进入':'',
    bridge.tail?'画面切走后延续 '+seconds(bridge.tail)+' 秒':'',
  ].filter(Boolean).join('，'):'保留原声与配乐，未叠加环境声';
  const title=bridge?'环境声 '+seconds(bridge.timelineFrames[0])+'–'+seconds(bridge.timelineFrames[1])+' 秒':'声音';
  const stages=shots.map(s=>roles[s.stage]??'画面').join(' → ');
  return `<section class="route"><strong>${shots.length} 镜</strong>　${stages}
    <p><strong>${title}</strong>　${mix}。${bridge?'叠加时配乐最多降低 '+Math.abs(bridge.duckDb)+' dB。':''}</p>
    <details open><summary>导演复审 · ${accepted?'采纳重剪':retry?'保留初剪':'无需重剪'}</summary>
    <div>初剪 ${Number(initial.score).toFixed(2)}　${labels(initial.notes)}</div>
    ${retry?'<div>重剪 '+Number(retry.score).toFixed(2)+'　'+labels(retry.notes)+'</div>':''}
    ${alt?'<a href="'+alt.version+'/output.mp4">'+(accepted?'对照初剪':'查看未采纳版本')+' ↗</a>':''}
    <div>成片四段平均电平　${chosen.measured.chapters.map(x=>Number(x).toFixed(1)).join(' / ')} dBFS</div>
    </details>${craftPanel(review,critique)}</section>`;
}
export const routeCSS=`
@media(min-width:990px){.grid{grid-template-columns:repeat(3,minmax(0,1fr))}}
.route{font-size:13px;line-height:1.7;color:#b6bfc3;padding:14px 0}.route p{margin:8px 0;min-height:0}.route strong{color:#a9e7ce}
.route details div{margin-top:5px}.route a{display:inline-block;margin:6px 0}
`;
