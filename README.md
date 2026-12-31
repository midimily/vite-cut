# vite-cut

**[0.6.1 编剧与剪辑试用版](docs/mac-story-0.6.md)** 支持看完整故事、逐场对照画面与声音、改写和导出剧本。应用在 `artifacts/mac/0.6.1-story/vite-cut.app`。推荐先读[同一桌家宴的两种讲法和行业依据](docs/screenwriting-practice.md)。

Mac 优先的本地剪辑应用。[0.5.0 Alpha 试用指南](docs/mac-alpha-0.5.md)介绍了导演台、本机素材分析、可选的 OpenAI 全组判断、方案对照和试剪记录。可直接编辑图片、视频与独立音轨，导出 MP4。Windows 研发暂缓。

**[研发执行计划](PLAN.md)** · [Mac Alpha 四版任务与验收](docs/alpha.md) · [启动说明书 v0.1](KICKOFF.md) · [自有引擎验证](docs/native-run.md) · [首次验证记录](docs/first-run.md) · [来源与版本](upstreams.lock.json)

## Mac Alpha 研发

Alpha.4 已完成[一组真实 OpenAI 创作验收](docs/openai-acceptance.md)，覆盖多图理解、Pi 脚本、追问、Concat 草稿、局部换镜和两版导出。真实工程仍需听审，撤销与恢复另由离线回归验证。导演任务及确认由开发机宿主执行，Mac 端可按 ⌘O 打开草稿副本。

[聚会纪实复验](docs/chronology.md)在独立分支按拍摄时间和事件顺序重剪。Concat 提供取景、语音和节拍数据，Pi 复用视觉缓存，通过一次 OpenAI 规划完成 8 镜候选。

[导演审片与自主纠错](docs/director-review.md)支持按事件关系、局部人物轨迹和运动区域比较替代镜头。独立分支保留旧版，项目内的明确反馈参与后续排序。[本机运行和反馈](packages/review/README.md)

[导演叙事与三版对照](docs/narrative.md)接入 Mac 多帧姿态检测，结合 Concat 的人物、镜头和节拍信息，由 Pi Code Mode 在本地生成四段式剪辑候选。真实工程的三份草稿已复检，本轮未调用外部模型。

[导演语义与情绪](docs/director-semantics.md)在三版基础上增加情绪起伏版、人物主次与回应候选、强度曲线和可撤销的版本偏好。

[多叙事路线与自动重剪](docs/routes.md)支持人物纪实、氛围短片和事件故事。Pi 按路线选取镜头，结合本机环境声和配乐，导出后复查画面与声音，保留初剪与重剪对照。

[导演审美与成片复审](docs/craft.md)增加 Mac 本地构图、明暗、色彩、视觉重心和景别分析。可从对照页回放可疑切点，按版本记录可撤销的明确评价。只有本地无法确定的对白时间省略才进入可选的 OpenAI 复核。

[草稿与审片](packages/drafts/README.md) · [实测数据](docs/draft-smoke.json) · [构建与使用](native/analysis/README.md) · [素材索引](packages/media-index/README.md) · [导演任务与八秒演示](packages/agent/README.md) · [能力复核与反例](docs/concat-review.md)

## Mac 开发版

当前构建面向 **Apple Silicon 和 macOS 26 及以上**。本机可双击 `artifacts/mac/0.5.0/vite-cut.app`。应用内置剪辑引擎、素材分析进程与本地组接规则，无需安装 Node、Pi 或 Concat。上文中的完整 Pi 导演任务仍在开发机宿主运行。旧版本保留在原目录。使用本机临时签名，尚未公证，仅限内部试用。

1. 选择竖屏、横屏或方形。拖入视频、照片或音频，或按 ⌘I 导入。图片默认停留 5 秒，音频可与视频原声叠加。草稿会引用原片，请保留原路径。
2. 在「导演台」勾选素材，设定目标时长，在本机分析。右栏按全组、单条或前后对照查看依据。可直接手调并生成试剪副本。
3. 可选按 ⌘, 打开「模型设置」，填写自己的 OpenAI API Key 并同步。填入创作要求，点「全组判断」，核对样本、型号和预估费用后确认。单条深入理解有单独的发送预览。无需密钥也可本地试剪和导出。
4. 在「时间线」中按空格播放、⌘B 分割、⌘E 导出。通过「试剪记录」回看生成时的取舍，返回导演台修改。详见[试用指南](docs/mac-alpha-0.5.md)。

从源码构建时，先按[引擎构建指南](native/engine/README.md)准备 `.local/engine`，并安装带 macOS 26 SDK 的 Xcode。请在退出旧版本后重建。

```sh
npm run build:analysis
npm run setup:whisper -- base   # 可选，打包中文转写所需权重
npm run build:mac
open artifacts/mac/0.5.0/vite-cut.app
npm run test:mac
npm run test:mac -- --desk --export
npm run test:mac -- --export
```

测试命令使用合成视频、本机测试音和 Logo，独立于应用的用户草稿目录。OpenAI 测试使用本地模拟响应，无需密钥。导出测试还需要 FFprobe、本机 AVFoundation 和可用的图形设备。完整导出回归包含导演台测试。

### vite-dive 本机实验版

准备好上面的引擎与分析进程后，用 `npm run build:mac:dive` 单独构建，再运行 `open artifacts/mac/0.5.0-dive/vite-cut.app`。实验版使用独立的应用标识与草稿目录。导入视频，点「Dive」和「找下一刀」，可以核对原片时间戳、查看两侧画面，在新副本里确认分割。窗口观察和麦克风均需单独开启。桌面写入关闭，语音停止仍有漏识别和误停。见[实测结果、使用范围与复测步骤](docs/vite-dive-evaluation.md)。

**试剪回顾**　已有试剪副本可在时间线打开「Dive」后按空格播放。从导演台新建时，先开启项目观察，再点「生成试剪副本」并选「生成并用 Dive 试播」。暂停播放或播完后，面板自动显示回顾。可定位到衔接或明显画面变化处。面板上的「暂停」会停止观察并清除回顾。

在 Apple Silicon、macOS 26 上准备 Node ≥ 22.19 和 Xcode 后，运行 `npm run test:dive` 测试切点推荐、保护区、乱序回放及合成画面差分。该命令不读取应用制品、原片、模型权重或用户草稿。加 `-- --vision` 使用本机 Apple Vision 单独计分。已准备原生分析进程和校准片时，还可用 `npm run test:dive:baseline` 读回切点两侧的原片帧。详见[验收结果和报告字段](docs/vite-dive.md#offline)。

`npm run test:dive:integration` 核验实验版签名、时间映射、副本回读、故障恢复、界面、播放器及并发导出。`npm run test:dive:stream` 单独测合成语音关闸。用 `npm run test:dive:benchmark` 生成三赛道的测试计划。缺测不会自动计为通过。

## 运行检查

需要 Node.js ≥ 22.19.0、npm、Git 和 tar。根项目无需安装依赖。单测只用 Node 内置模块和临时 Git 仓库，源码核验默认读取平级的 `../pi` 和 `../concat`。

```sh
npm test
npm run verify
npm run --silent verify -- --json
```

也可以用 `npm run verify -- --pi <Pi目录> --concat <Concat目录>`。提交、源码树、受跟踪文件或锁定摘要偏差会导致失败。缺少 Rust 工具链、未取得模型制品或当前平台缺少观测程序会给出诊断。[自动构建配置](.github/workflows/baseline.yml)当前仅运行 macOS 任务。

## 使用自有引擎

已准备好的启动机可直接从探针开始。新环境先按[构建指南](native/engine/README.md)安装工具链与编解码依赖，运行 `npm run setup:pi` 和 `npm run build:engine`。已有完整缓存时可在构建命令后加 `-- --offline`。下列命令使用 `.local/engine`，无需启动或安装 Concat.app。

```sh
npm run engine -- probe
npm run engine -- isolation
npm run engine -- renderer
npm run engine -- replay
npm run engine -- recovery
npm run engine -- replay --export
```

回放和恢复测试需要下节第 3 步的 FFmpeg 命令行工具。导出需要可用的渲染器。`isolation` 检查越界写入与工程独占，`recovery` 仅终止自己创建的测试宿主，在保存成功但确认信息尚未落盘时重连。重复确认不得增加片段或版本，检测到外部修改时只报告差异。

## 在启动机回放

本节为原 Concat 开发版对照组。它和自有引擎共用同一套固定计划和验收脚本。

1. 首次执行 `npm run setup:pi`，从 Git 锁定提交导出隔离副本，按 Pi 自己的锁文件安装构建所需依赖并编译 `pi-schema`、`pi-mcp` 和 `pi-codemode`。可追加 `-- --pi <Pi目录>`，缓存齐全时可追加 `-- --offline`。npm 可能提示 Roam 的 Node 版本要求，基础回放只需要上述三个工作区。Alpha.3 在准备好模型目录制品后再执行 `npm run setup:pi -- --agent`。
2. 对照组需要 `../concat/target/Concat.app/Contents/MacOS/concat` 和原配动态库。用 `npm run probe` 检查隔离目录、版本、能力和工具参数。
3. 确保 FFmpeg（含 lavfi、libx264、AAC）和 FFprobe 在 PATH 中，或在本机 `.local/media.env` 写入两行 `FFMPEG=/绝对路径/ffmpeg` 和 `FFPROBE=/绝对路径/ffprobe`。这些工具仅用于生成合成素材和检查成片。工程操作与导出由所选媒体进程执行。
4. 用以下命令之一运行。每次新建独立的中文空格路径，不打开已有工程。完整测试会先取消一次导出，确认取消后再启动成片导出。

```sh
npm run replay
npm run replay -- --export
```

命令输出本次目录 `.local/runs/离线 回放-*/`。保留整个目录和原路径，工程引用其中的素材。默认只生成草稿和预览，显式传入 `--export` 时才生成测试成片。示例音轨为连续校准音和两段原声测试音，试听时请调低音量。

| 文件 | 用途 |
|---|---|
| `vite-cut/project.concat` | 已关闭并经新进程打开核对的工程 |
| `frame-9.png`、`frame-16.png` | 切点前后的时间线合成预览 |
| `index.json`、`plan.json` | 本次回放的[证据与计划](packages/edit-plan/README.md) |
| `run.json` | 模式、提交、素材指纹、操作 ID、状态、工程版本、失败阶段或测量结果 |
| `draft.mp4` | 可选的 30 秒竖屏测试成片 |

## 模型目录与上游维护

固定回放不使用模型、密钥或模型目录。Pi 的源仓库保持原状，`sources.pi.modelData` 记录启动时的缺失状态。隔离副本的[制品清单](docs/model-catalog.json)记录本次取得的目录和摘要。制品本体在 `.local/catalog/<artifactSha256>.json`，不进 Git。

- 本机用 `npm run catalog` 只读核验。新机器先取得同一份制品，放入上述目录，再用 `npm run catalog -- restore` 恢复到已准备且缺少数据的隔离副本，随后运行 `npm --prefix .local/pi run check:model-data`。
- `npm run --silent models:inspect` 离线列出 OpenAI 和 DeepSeek 在该制品中声明的聊天模型、API 和图片输入候选。结果不表示账号有权调用或模型已实测。
- 仅在主动更新目录时，在隔离副本运行 `npm --prefix .local/pi run hydrate:model-data` 获取公开目录。执行 `npm run catalog -- archive` 会核验并更新制品清单。新快照可能与历史数据不同，需复核差异。
- 升级 Pi 时保留旧隔离副本作回退，将其移出 `.local/pi` 后重新准备。升级任一上游时按[来源登记流程](KICKOFF.md#6-来源登记和升级流程)更新实际集成清单，先用副本重放，再考虑迁移工程。

请将私有样本、预览、日志和密钥留在仓库外或忽略目录内。公共回归只使用自制样本。对外发布之前还要完成许可、签名及隐私核查。
