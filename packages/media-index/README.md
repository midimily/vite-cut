# Mac Alpha.2 · 按原片查证据

[验收进度](../../docs/alpha.md#alpha-2) · [实测摘要](../../docs/index-smoke.json) · [计划校验](../edit-plan/README.md)

在仓库根目录使用 Node 22.19 以上版本。先按[原生分析进程说明](../../native/analysis/README.md)构建当前版本，准备本地 Base 权重、Pi 与校准工具。用 `npm run test:index` 生成校准素材并实测。已有依赖时可用 `npm run test:offline` 在 macOS 禁网子进程中复跑分析、索引和导演测试，需先构建 Alpha.3 的 Pi 运行时。测试需要相邻的 Concat 仓库或 `CONCAT_ROOT` 指定的本地仓库，会读取锁定提交的测试片和四段英语朗读。不会调用模型 API。

## 从一句对白回到素材

以下命令在本地建立演示项目，输出均为 JSON。示例音轨是校准脉冲。视频、图片和音频可分别登记，也可按需选择子集。

```sh
project=.local/index-demo
npm run --silent media -- add clip .local/analysis-fixture/dialogue.mov --project "$project"
npm run --silent media -- add bed .local/analysis-fixture/clock.wav --project "$project"
npm run --silent media -- add photo .local/analysis-fixture/portrait-v1.heic --project "$project"
npm run --silent media -- build --project "$project" --all --progress
npm run --silent media -- query clip --project "$project" --ids clip --text 一家人
npm run --silent media -- query bed --project "$project" --ids bed --type beat --from 0 --to 1000000
npm run --silent media -- review clip bed --project "$project" --ids clip,bed --lock 5500000,6500000
```

- 在查询结果中取出 `evidenceId`。执行 `npm run --silent media -- preview "$id" --project "$project" --ids clip` 将当前证据写到新的私有预览目录。可用 `--at` 指定证据范围内的源微秒。音频一次最多回读 30 秒，返回实际样本数。拍点附带前后试听片段。照片没有源时间码。
- 用 `correct "$id" --text '人工复核内容'` 追加审片记录，沿用同一组工程和选择参数。搜索默认查转写原文、简体检索副本和人工修正。显式加 `--include-inferences` 才会用模型推断匹配。检查 `matchedBy`，模型推断不能充当人工确认。
- 每次命令使用 `--ids clip,bed` 或 `--all` 明确指定范围。全选在调用时冻结。指定其他 Whisper 权重需在构建、查询和预览时使用相同的 `--model` 参数。可用 `build --json` 查看完整索引，`list` 查看当前登记和近期任务。Ctrl-C 后重跑同一构建即可继续。
- 文件移动后用 `relink clip 新路径`，校验全文件摘要。原片替换则重新 `add`。用 `revoke clip` 撤回该 ID 的访问权，已打开的选择会失效。以上命令均需 `--project 工程目录`。

## 宿主与证据

[入口](index.mjs)的 `openMediaIndex(project)`、`register`、`select` 和 `revoke` 只交给受信任宿主。选择对象提供 `build`、`read`、`query`、`preview` 和 `annotate`。宿主应从本地索引重新读取事实，不能把模型回传的索引或路径当成授权。早期 Pi 切点评审只接收时间点、约束范围和证据 ID，使用固定脚本、原速双轨、共同起点和最长 60 秒的共同区间。另见 [Alpha.3 的 Pi 导演任务](../agent/README.md)。

- [契约](contract.mjs)使用 `schemaVersion: 2`。源时间以整数微秒表示。区间左闭右开，点事件用 `atUs`。画面在给定时间显示哪一帧由实际解码时间戳决定，预览同时给出精确有理数 PTS。照片保留主图方向和像素尺寸，剪辑计划另定展示帧数。
- [事件生成](events.mjs)保留原词、时间锚点和近似性质。按标点和词间隔分组，并扩展到重叠语音区间供保守回听。停顿、赘词、强拍及平色变化均需复核。模型笔记和人工修正与原始检测分开存储，不改变证据编号。
- 工程内的缓存按内容、分析器构建、源流和参数隔离。转写还绑定语音分析、语言、规范化工具和权重摘要。相同内容可共享分析，但不同素材 ID 的证据与批注分开。重复查询会重新校验所选原片的内容，缓存命中仍有文件读取成本。
- 各分析步骤完成即保存。连续语音保留上下文，检测到至少 10 秒间隔才为转写拆分窗口，两侧各留 0.5 秒。中断后复用已识别窗口，把原始结果交回 Concat 整理词位和赘词。镜头、时间戳、语音检测和节拍按整项恢复。缺权重或失败会报告并在下次构建重试，未完成的结果不能作为已证实的事实。
- 工程目录下的 `.vite-cut-index/` 包含 SQLite 数据库、原片路径、转写和人工意见，命令行预览另存 JPEG 或 WAV。这些数据留在本机，未加密。撤权会阻止继续访问，已写入的缓存、预览和先前交付的副本仍会保留。仅对受信任的本地工程使用此开发入口。
