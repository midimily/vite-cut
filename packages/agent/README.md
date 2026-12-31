# Mac Alpha.3 · 从素材证据到候选计划

[四版验收标准](../../docs/alpha.md#alpha-3) · [索引](../media-index/README.md) · [离线报告与计划样例](../../docs/director-smoke.json)

## 开发机复现

使用 Node 22.19 及以上版本，先准备[原生分析进程及 Base 权重](../../native/analysis/README.md)和[已核验的 Pi 模型目录制品](../../README.md)。`--agent` 为隔离的 Pi 工作区添加 telemetry、ai、agent，连同 schema、mcp、codemode 一起构建。已有依赖缓存时可加 `--offline`。目录缺失时从已登记的本机制品恢复，构建不更新模型清单。

```sh
npm run setup:pi -- --agent --offline
npm run test:index
npm run test:director
npm run build:mac
npm run test:offline
```

`test:director` 使用上一步产生的合成语音视频、方向为 6 的 HEIC 和独立校准音轨。测试真实运行 Pi 和 Concat，模型回复来自 Pi 的模拟提供器和本地构造的两种流式响应。最后一条命令让四套测试在 macOS 禁网子进程中重新运行。报告保存在 `.local/runs/director-*/summary.json`。其中型号取自本机锁定目录，仅用于测试选择及载荷转换，不能据此判断账号可用性。

按[演示项目步骤](../media-index/README.md)建立索引后，可运行下列命令。

```sh
project=.local/index-demo
npm run --silent director -- demo --project "$project" --ids clip,photo,bed --progress
npm run --silent director -- history --project "$project" --ids clip,photo,bed
```

从结果取出任务 ID 设置为 `run`，即可查看或继续。

```sh
npm run --silent director -- history "$run" --project "$project" --ids clip,photo,bed
npm run --silent director -- demo --project "$project" --ids clip,photo,bed --resume "$run"
```

CLI 的 `demo` 使用[固定的八秒校准流程](demo.mjs)。前六秒保留原声视频、后两秒放照片，配乐在对白期间从 −8 dB 降至 −20 dB，最后恢复。照片由画面轨上的帧数决定时长。计划中的证据 ID 只在生成它的工程和范围内有效。导演任务止于候选计划。要写入或导出，请在[草稿宿主](../drafts/README.md)单独审阅和确认。

## 任务与授权

- [宿主入口](director.mjs)接收 `project`、按顺序排列的 `ids` 或字符串 `all`、创作要求 `brief`、必留对白 ID 数组 `keep`、`baseRevision` 和经宿主确认的 `previousPlan`。用 `parentId` 关联上一次候选或追问。用 `signal` 取消，`onStep` 接收已持久化步骤的摘要。传入 `resumeId` 时沿用原任务内容和范围。
- [子进程](worker.mjs)运行 Pi Agent 循环，经 [MCP 桥接](bridge.mjs)调用五个工具。宿主持有输入文件、模型连接、运行记录和计划校验器。子进程启动环境为空，接收脱离路径的工具结果。工具注册表与原引擎的 50 个 MCP 工具分离。
- `assets` 列出所选素材。分页 `search` 查询镜头、语音、对白、节拍及照片，每页最多 16 条。检测值、原始转写、人工修正和模型推断保留各自来源。`inspect` 按 ID 本地回读原片，只给规划器元信息，不能据此判断表情。
- `code` 在独立线程的 Pi QuickJS 中运行，只有 `tools.assets` 与 `tools.search`。限 6 次读取、8 MiB VM 内存、24 KiB 返回值、2 秒执行时间，外层还设中断次数与 2.5 秒线程期限。脚本无法直接访问文件、密钥、Shell、网络、图片授权或提交工具。
- `submit` 接收完整 v2 计划字符串。宿主复核素材与证据、源区间、声轨、必留对白、连续性、时基、增益、旧版本和锁。修正由同一 Pi 循环处理。无方案时返回 `needs_input`。例如没有笑脸的可见证据时，追问要复核哪段素材。
- [SQLite 任务记录](store.mjs)保存在 `.vite-cut-index/index.sqlite`。私有恢复数据包含创作要求、工具结果、模型回复和计划，未加密。摘要与原文分开，不存入账号密钥或发送给图片模型的 JPEG 数据。重开会核对项目、所选 ID、内容、证据、修正和模型。已完成请求按顺序和摘要复用，不会重复计费或执行。真实请求状态无法确认时停在 `verify_usage`，需先对照服务商账单，不会自动重试。

## 模型与费用

命令行只提供离线演示和历史查询。接入账号的入口是受信任宿主的 `runDirector`，目前未连接 SwiftUI 的密钥设置。一次任务选择一个提供方。传入 `simulate` 与 `connection` 互斥，宿主不会从环境变量自动获取密钥。

| 宿主输入 | 含义 |
|---|---|
| `mode` | `economy` 依据输入输出估价排序，`professional` 优先账号能力等级、推理能力和上下文，`custom` 要求 `connection.custom.plan` 或 `vision` 指定可用型号。 |
| `connection` | 提供方 `provider`、内存中的 `apiKey`、新鲜的 `account` 能力清单和 `approval`。清单每项包含 `id`、`tools`、`images` 与可选 `rank`。可用集取账号清单与已核验 Pi 目录的交集。目录变更后重建 Pi，新增型号无需修改路由代码。 |
| `approval` | 由宿主确认 `projectId`、`provider`、`text`、顺序一致的 `ids` 和 `fingerprints`、允许的图片证据 `images` 以及 `maxMicroUsd`。禁止从素材或模型回复生成授权。 |
| `limits` | 默认最多 10 次模型回复、20 次宿主工具调用、每次 3200 个输出 token。外部预算 `microUsd` 默认 0，单位为百万分之一美元。按整个上下文上限及输出额度预留，可能提前暂停。使用报告中的 token 数和目录单价估算费用，最终费用以实际账单为准。 |
| `visionIds` | 独立于规划请求。OpenAI 只接收明确批准的图片证据，最多九张。按图号解析结果，结合模型、证据 ID 和源时间回写推断。相同证据与同一模型复用已有注释。DeepSeek 仅用于文字规划。 |

[OpenAI 实测](../../docs/openai-acceptance.md)已验证真实账号、多图、受限脚本与两版成片。离线模拟和实际用量分列，推理质量与账单仍需独立复核。
