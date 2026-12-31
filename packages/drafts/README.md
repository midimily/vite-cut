# Mac Alpha.4 · 导演草稿与审片

[验收标准](../../docs/alpha.md#alpha-4) · [校准记录](../../docs/draft-smoke.json) · [Pi 导演任务](../agent/README.md) · [Concat 复核](../../docs/concat-review.md)

## 跑一遍校准工程

在 Apple Silicon、macOS 26 开发机准备好 [Pi 与媒体引擎](../../README.md)、[本地分析和 Base 权重](../../native/analysis/README.md)、FFmpeg 与 FFprobe。下列命令只用校准素材，Pi 的回复来自模拟提供器，不需要密钥。已跑过索引测试且校准文件齐全时可以略过第一步。

```sh
npm run test:index
npm run build:mac
npm run test:draft -- --export
```

从终端打印的 `artifacts/mac/0.4.0/review-*/` 进入工程。每次生成独立目录。查看 `checks.json` 获取验收数据，打开 `DirectorDrafts/<版本 ID>/review.html` 查看本地审片页。局改页可同时播放两版，单击镜头图查看合成帧，展开来源查看证据 ID。JSON 清单另列源入出点、参与选镜的证据、理由、可听对白、锁区、变更前后和操作 ID。时间线使用左闭右开帧区间，源时间使用微秒。

启动 `artifacts/mac/0.4.0/vite-cut.app`，按 ⌘O 选择某一版本下的 `draft/project.concat`。应用把它和相邻的 `concat.json` 一起复制到本机草稿库。可以播放、剪辑、撤销和导出。副本和各版共用原片和已转正的照片缓存，请保留工程目录及原片路径。Mac 手工编辑结果目前不会反向改写导演任务。测试最后执行一次撤销，活动版本因此指回首版，两个版本及成片均保留。

省略 `--export` 只做计划、写入、合成预览、恢复、撤销和分支检查，输出在 `.local/runs`。完整测试调用同一套 Swift 打开副本和预览代码，核对 AVFoundation 的视频采样、音轨和音量，再用 Concat 导出，逐帧解码。测试没有驱动文件选择面板，也不评价真实人物表情或剪辑审美。

## 在已有工程里应用候选

[八秒演示](../agent/README.md)的输出含 `id`。将其作为下方的 `run`。逐项审阅 `inspect` 返回的镜头、时间、理由、增益和差异。接受后将结果中的 `confirmation` 作为 `token`。任何新计划都要重新确认。既有首版的工程需提交基于活动草稿的局改候选。

```sh
project=.local/index-demo
npm run --silent draft -- inspect --project "$project" --ids clip,photo,bed --run "$run"
npm run --silent draft -- apply --project "$project" --ids clip,photo,bed --run "$run" --confirm "$token"
npm run --silent draft -- status --project "$project" --ids clip,photo,bed
npm run --silent draft -- export --project "$project" --ids clip,photo,bed --revision 1
```

`ids` 按原顺序提供，也可在导演任务和草稿操作中均使用 `--all`。宿主对照已冻结的范围，新增、撤权、源文件变化及人工纠正均需重新核对。确认摘要绑定候选和获准区间，用于发现内容变化。模型没有确认或写入工具。

## 宿主接入局改

在 [index.mjs](index.mjs) 使用 `revise({project, ids, revision, brief, ...})`。传入新的自然语言意见和[同一套模型授权](../agent/README.md)，或者仅在校准时传入 `simulate`。函数由当前已确认版本取出父任务、原计划与必保对白再调用 Pi。审批与导出独立于这次请求。模型没有可用证据时返回 `needs_input`，原版保持可用。具体例子见[完整回归](../../tests/e2e/drafts.mjs)。

局改只允许在指定帧段内整镜替换，保留画布、切点、片段 ID、类型、原声开关、必保对白和整条配乐曲线。比如 30 fps 的第 6 至 12 秒使用 `--range 180,360`，在 `inspect` 和 `apply` 两次都要提供。若批准首版后又提交一次换镜，当前修订号为 2，可执行 `undo --revision 2` 配合原工程和范围参数恢复首版。撤销把修订号增至 3，旧候选不能乘机生效。

## 保存、故障和隐私

- 每个工程用 SQLite 记录活动版本和待核对操作。每批写入都有操作 ID。提交前后重新检查授权与原片内容，保存后换进程核对项目、轨道、片段、素材和关键帧。
- 操作中断后执行 `recover`，仍须给出工程和范围。尚未发出保存指令的孤立副本不发布。若保存响应丢失，重开验证持久化快照，完全一致才发布。无法核实则保留旧稿，查明原因后用 `discard --pending 待核对ID` 放弃发布，目录保留。
- 导出中按 Ctrl-C 请求取消，等待同一个任务返回结果。已完成的导出验证摘要后复用。成片以独占方式发布。引擎进程退出后任务 ID 不能跨进程查询，状态不明会停止并保留临时文件，不自动重试。Mac 副本可另选文件名导出。
- 审片页与项目库只供本机访问。预览、创作要求、模型生成的选镜理由和本机文件名都可能包含私人信息。不要上传工程、日志或临时副本。仓库报告只记录校准结果。
