import { aspects } from './memory.mjs';
import { hash } from '../media-index/contract.mjs';
import { noteLabels } from '../routes/critic.mjs';

const scales={establishing:'环境',wide:'远',medium:'中',close:'近',unknown:'待核'};
const number=x=>Number(x).toFixed(0);
const percent=x=>number(x*100)+'%';
const look={compatible:'朝向相容',review:'朝向待复看',unknown:'朝向不明'};
const motion={aligned:'运动同向',opposed:'运动反向',unknown:''};
const action={gesture:'动作相似',response:'可能回应',unknown:''};
const advice={ABSTAIN:'保留待核',BRIDGE:'建议明确时间过渡',KEEP:'可保留省略'};

export function craftPanel(review,critique) {
  if(!review.narrative.craft) return '';
  const v=(critique.accepted?critique.retry:critique.initial).measured.visual;
  const jump=(frame,caption)=>'<button type="button" data-replay="'+Math.max(0,Number(frame)-30)+'">'+caption+'</button>';
  const warnings=new Map();
  const flag=(frame,caption)=>warnings.set(frame,[...warnings.get(frame)??[],caption]);
  const shots=v.shots.map((s,i)=>{
    const xy=s.centre?s.centre.map(percent).join(' / '):'不明';
    const risks=review.narrative.shots[i].risks;
    if(risks.includes('主体候选有出框风险')) flag(review.shots[i].timelineFrames[0],'检查裁切');
    return '<li>'+scales[s.scale]+' · 亮度 '+number(s.luma)+' · 反差 '+number(s.contrast)+
      ' · 色彩浓度 '+number(s.saturation)+'<br>重心 '+xy+' · 高光及暗部截断 '+percent(s.clip)+
      (s.placement===null?' · 主体待核':' · 可见主体布局 '+percent(s.placement))+
      (risks.includes('主体候选有出框风险')?'<br>另有人物轨迹靠近裁框，请复查边缘。':'')+'</li>';
  }).join('');
  const cuts=v.cuts.map((c,i)=>{
    const at=(review.shots[i+1].timelineFrames[0]/30).toFixed(2);
    if(c.light>52 || c.color>36) flag(review.shots[i+1].timelineFrames[0],c.light>52?'明暗变化':'色调变化');
    const tags=[look[c.eyeline],action[c.action],motion[c.movement],
      c.axis==='consistent'?'位置连续':c.axis==='unknown'?'空间待核':'复查轴线',...c.issues.map(x=>noteLabels[x])].filter(Boolean);
    return '<li><b>'+at+' 秒</b>　'+scales[v.shots[i].scale]+' → '+scales[v.shots[i+1].scale]+
      '　明暗差 '+number(c.light)+' · 色差 '+number(c.color)+'<br>'+tags.join(' · ')+'</li>';
  }).join('');
  const s=critique.story;
  const remote=['openai','cached'].includes(s.mode);
  const risk=s.gaps.map(g=>'在 '+(g.cutFrame/30).toFixed(2)+' 秒切到约 '+number(g.seconds)+' 秒后拍摄的画面。仅有主题关联，不能确认即时回应。').join('');
  for(const g of s.gaps) flag(g.cutFrame,'时间省略');
  const links=[...warnings].sort(([a],[b])=>a-b).map(([f,labels])=>jump(f,(f/30).toFixed(2)+' 秒 · '+labels.join(' / ')));
  const replay=links.length?'<div class="replay"><strong>从切点前一秒复看</strong><div>'+links.join(' ')+'</div></div>':'';
  return replay+'<details class="optics"><summary>镜头语言 · '+v.shots.map(x=>scales[x.scale]).join(' → ')+
    '</summary><p>成片逐帧测明暗、色彩与重心。景别按可见头部占比估计。头部朝向仅供参考，无法确认真实视线。</p>'+
    '<ol>'+shots+'</ol><strong>切点复核</strong><ul>'+cuts+'</ul></details>'+
    '<details open><summary>故事与时间衔接</summary><div>'+
    (s.setup?'有事件先后依据':'事件先后依据较少')+' · '+(s.closing?'有收尾线索':'结尾待核')+'</div>'+
    '<div>'+(risk||'未发现紧接对白的可疑时间省略。')+'</div>'+
    (risk?'<div>'+(remote?'OpenAI 建议 · '+advice[s.winner]:s.mode==='local-unavailable'?'OpenAI 暂不可用 · 请人工复看':'本地标记 · 需人工复看')+'</div>':'')+'</details>';
}

export function ratingPanel(data,style) {
  const prefix='npm run narrative -- rate --project "$PROJECT" --batch '+data.batch+' --confirm '+hash(data)+' --style '+style+' --stars ';
  return '<details class="rating"><summary>评价这一版</summary><p>可直接告诉助手版本、星级和评价维度。也可在下方生成本地命令，设置好 PROJECT 后在项目根目录执行。勾选和播放都不会保存。</p>'+
    '<label>星级 <select><option value="">请选择</option>'+[5,4,3,2,1].map(n=>'<option value="'+n+'">'+n+' 星</option>').join('')+
    '<option value="clear">撤销整版评价</option></select></label><div>'+
    Object.entries(aspects).map(([key,v])=>'<label><input type="checkbox" value="'+key+'">'+v+'</label> ').join('')+
    '</div><pre class="command" data-prefix=\''+prefix+'\'>请选择星级和至少一个维度</pre>新评价会替换该版本之前的整组评价。3 星为中性。</details>';
}
export const ratingScript=`
for(const button of document.querySelectorAll('[data-replay]')) {
  button.addEventListener('click',()=>{
    const player=button.closest('article').querySelector('video');
    player.currentTime=Number(button.dataset.replay)/30;
    player.scrollIntoView({block:'nearest'});
    player.play().catch(()=>player.focus());
  });
}
for(const box of document.querySelectorAll('.rating')) {
  box.addEventListener('change',()=>{
    const stars=box.querySelector('select').value;
    const keys=Array.from(box.querySelectorAll('input:checked'),x=>x.value);
    const out=box.querySelector('pre');
    out.textContent=stars==='clear'?out.dataset.prefix+'clear':
      stars && keys.length?out.dataset.prefix+stars+' --aspects '+keys.join(','):'请选择星级和至少一个维度';
  });
}`;
