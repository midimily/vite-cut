# Mac · OpenAI 真实创作验收

[验收记录](../../docs/openai-acceptance.md) · [导演任务](../agent/README.md) · [审片与导出](../drafts/README.md)

本流程只接 OpenAI。开发机需要已经构建的 Mac 应用、Pi、Concat、分析引擎与 Whisper Base。每轮先确认工程、可外发的内容和预估费用上限。不要把 API Key 写进命令、工程或聊天。可在 Mac 应用内勾选同步成功后保存到钥匙串，点击“同步模型”。命令里的 `--key keychain` 读取该条目，`--key env` 仅读取已设置的环境变量。

## 先做本地筛选

1. 将 `draft` 设为选定 Mac 草稿目录的唯一 UUID 前缀，至少八位。命令按时间线登记实际使用的媒体，给视频、照片、独立音频分配匿名编号。不会改写原工程。结果只写入忽略提交的 `private/openai-*/`。
2. 从本地索引按原声复核必保句，并将其证据 ID 设为 `line`。选句应能留出前后余量。核实入点前是否还有上一句尾音。
3. 执行 `inspect` 查看范围。每个视频只选一帧，必保句占用所在视频的名额。其余名额按照片顺序均匀抽取。也可以在各阶段使用相同的 `--photos` 逗号列表。所有图片合计不超过九张。

```sh
npm run --silent accept:openai -- prepare --draft "$draft"
npm run --silent accept:openai -- inspect --project "$project" --dialogue "$line" > "$project/outbound.json"
```

## 受控的真实调用

确认外发范围与预算后，将 `outbound.json` 中的 `approvalKey` 设为 `grant`。该摘要用于检查选择是否变化，不能代替授权。以下示例为本轮 2 美元上限。模型从账号实取清单、Mac 模型资料、Pi Responses 适配器与价格记录的交集中按经济模式选择。模型清单本身无法证明工具能用，需以实际调用记录判断。

```sh
npm run --silent accept:openai -- plan --project "$project" --dialogue "$line" --approve "$grant" --usd 2 --key keychain
```

- 图片只通过第一次视觉请求发送。用本机解码后的 JPEG，最长边 1024 像素，移除元数据段。后续追问与换镜复用描述，缓存缺失则停止。原片、独立音频、未选对白与本机路径留在本地。图片本身仍可能包含可识别人物和文字。
- 成本按每次返回的用量和已核对的目录单价向上取整到百万分之一美元。每次调用前预留模型上下文和输出额度，累计扣减。超时且用量不明时停止，不另开任务重复调用。实际金额以服务商账单为准。
- 只有达到工具或轮数上限的暂停可以加 `--resume 任务ID` 按原参数恢复，达到现有硬上限后不再重试。针对本轮的非整帧问题，可以在原命令追加 `--reply 已追问的任务ID`，将前一候选与本地计算的合法区间交回模型。对已完成首剪使用该参数会发起一次混音复核。
- 必保句必须完整落在保留原声的镜头里。时长、证据帧、锁区或音量错误会返回模型修订。模型提交后用 [draft inspect 和 apply](../drafts/README.md) 检视并确认写入，导出首版后再发起局改。
- 如 Node 直连超时，先核对 Mac 网络设置。仅在已确认的网络环境使用 Node 的 `--use-env-proxy` 选项，始终保留 TLS 验证。

## 换镜及本地复核

示例中的第 3 镜为静态照片。局改使用首版相同的项目、素材、模型、预算和对白，`--shot` 从 1 开始计数。如果模型要求明确照片能否用作构图对照，在确认这一意图后，可追加 `--reply 局改任务ID`。不要把构图判断当成已证实的当事人情绪。

```sh
npm run --silent accept:openai -- revise --project "$project" --dialogue "$line" --approve "$grant" --usd 2 --key keychain --revision 1 --shot 3
```

检查差异，按第 3 镜的确切帧段应用新版并导出。下列检查读取两版实际视频，确认只有一个镜头改变、其余决定不变，比较 900 帧的 RGB 采样与解码音频，并核对用量汇总。它不调用 OpenAI。

```sh
npm run check:openai -- "$project"
```

目录里有私人媒体的引用、缩略图、审片文字与任务数据库。请保留目录与原片，勿上传。仓库只登记去除路径、素材编号、画面和转写内容的统计。

## 纪实重剪

开发机运行，先构建含 Portrait.swift 的 Mac 工具。此入口复用同项目现有的真实 OpenAI 视觉描述与累计用量，上一轮有完整记录且没有未决请求时可用。要求一条必保对白、足够的带时区素材和 30 秒配乐。一次性调用前核对相同外发范围和剩余额度。模型最多两轮，取景、排镜和混音在本机完成。没有可复用的描述就停止。该验收分支作为本项目最后一次在线重剪，后续可以离线核验。

```sh
npm run --silent accept:openai -- chronology --project "$project" --dialogue "$line" --approve "$grant" --usd 2 --key keychain
npm run --silent draft -- inspect --project "$project" --ids "$ids" --branch chronology --run "$run"
```

运行时需要本机 FFmpeg 和 FFprobe。将本次任务 ID 作为 run，素材列表 ids 按原授权顺序用逗号连接。审查取景与镜头后使用本次检查结果里的 confirmation。分支与主草稿共用素材权限，分别管理版本。下面的核验脚本面向已有两版导出、含 9 个视觉样本的本轮工程，不再请求模型。

```sh
npm run --silent draft -- apply --project "$project" --ids "$ids" --branch chronology --run "$run" --confirm "$confirmation"
npm run --silent draft -- export --project "$project" --ids "$ids" --branch chronology --revision 1
npm run check:chronology -- "$project"
```
