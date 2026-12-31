# vite-cut 研发启动说明书

**Kick-off 讨论稿 v0.1 · 2026-12-29**　适用于产品、桌面端、智能体、媒体引擎与测试负责人。配套文件为 [上游版本基线](./upstreams.lock.json)。

> **首个产品目标**　用户导入一组照片、视频和一首配乐，用一句话讲清楚想表达什么。vite-cut 给出一版能播放、能追溯到原素材、能按意见局部修改的剪辑草稿。用户决定何时导出。

## 1. 启动会要对齐的事

| 状态 | 内容 |
|---|---|
| 已确定 | 产品统一使用 **vite-cut** 品牌，独立安装、启动和升级，支持 macOS 与 Windows。 |
| 已确定 | 首批接入 OpenAI、DeepSeek，允许后续增加其他模型服务。集成 Pi 和 Concat 的代码，持续记录来源、版本和本地改动。 |
| 延续前期工作方式 | 本机处理媒体。智能体可以动态编写程序、调用剪辑工具。首版由人检查画面、声音和故事，再决定是否采用。 |
| 本文建议，待会上确认 | 首批验证 macOS arm64 和 Windows x64。采用 TypeScript 智能体、独立 Rust 媒体进程，先交付 30 秒竖屏草稿，再验证整首配乐。 |
| 尚待决定 | 桌面框架、最低系统版本、模型费用承担方式、正式分发许可、各阶段负责人和排期。 |

**会议建议用时 45 分钟。** 前 10 分钟确认演示脚本与首版范围，接下来的 15 分钟确认进程分工、模型数据权限和代码来源，10 分钟确认双端验收与分发条件，最后 10 分钟认领任务、填写演示日期。第 8 节可以直接用作会议记录。

### 首版验收演示

1. 在一台没有安装 Pi 和 Concat 的电脑上启动 vite-cut，导入测试素材，输入“剪成 30 秒的竖屏家庭聚会短片，保留一句对话，音乐在人声出现时轻一点”。
2. 打开素材分析结果，点选一句对话。播放器跳到**原视频**的对应位置，可以核对表情、说话内容和上下文。
3. 生成 9∶16 草稿。点选一个镜头能看到所用素材、源入出点和选用理由。播放草稿时可以同时听到原声与配乐的音量变化。
4. 输入“保留这句话，把后面的镜头换成大家笑的画面”。先展示受影响的区间，再生成新版本。撤销后能回到上一版，已锁定的片段保持不变。
5. 关闭并重新打开项目，确认草稿和版本仍在。人工确认后导出 1080 × 1920、30 fps 的 MP4。

首版还需提供模型和权限设置。创作界面只需要素材列表、创作要求、计划与预览、版本和导出这几项界面。全功能手工时间线、多智能体并行、远程协作、第三方插件市场、自动发布留到后续评估。

## 2. 起点与上游版本

启动机工作区为 `/Users/macstudio/Documents/MidiMily`。三个目录平级，`vite-cut/` 是新产品仓库，`pi/` 和 `concat/` 是参考源码。开发时用相对路径或本机配置定位，安装包不依赖这三个目录。

| 上游 | 本机代码基线 | 最近发布标签 | 拟复用范围 |
|---|---|---|---|
| [Pi 源码][pi] | [`d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb`][pi] | `v1.12.0` 后 62 个提交 | `pi-ai`、`pi-agent-core`、`pi-codemode`、`pi-mcp`。借鉴 Roam 的会话、工具与插件设计。 |
| [Concat 源码][concat] | [`81012e14545df3854928043e831df9d190dc02ff`][concat] | `v0.2.15` 后 6 个提交 | 时间线、文档、媒体解码、合成、导出、MCP。按需接入镜头、声音与语音分析。 |

两份快照的包版本分别仍为 `1.12.0`、`0.2.15`。**重建时以完整 Git 提交号为准。** 同名 npm 发行包和本机提交须分别登记。两仓库的已跟踪文件均无改动。Concat 中本机另写的 `docs/ARCHITECTURE.zh-Hans.md` 未纳入上游快照。

### 前期验证的边界

| 证据 | 能说明什么 | 仍需验证 |
|---|---|---|
| Mac 上的 Pi MCP 客户端连接 `concat --mcp headless` | 返回 Concat 0.2.15、API 0.2、MCP 2025-11-25。本次两次复核均列出 50 个工具，工具的输入输出结构摘要一致。 | Windows、独立安装包和升级后的兼容性。 |
| 手写 JavaScript 在 Pi Code Mode 中运行 | 读到六段 MOV 的时长，合计约 147.18 秒。测试工程一次加入两个标题并整批撤销。 | 真实模型能否生成有效脚本，以及错误后的恢复。 |
| 旧工程副本在 Metal 环境下返回两张 270 × 480 PNG | 可以把指定时间的合成画面交回脚本。无可用 GPU 时曾出现 HDR 预览失败。 | 原片取帧精度、模型对事件的理解、Windows 图形设备与失败提示。 |
| 既有 SH-HP 现场声版 | 已有可供人比较的完整剪辑和混音样本。 | vite-cut 尚未自主完成该作品。此前的剪辑表、脚本和成片只用于事后对照。 |

## 3. 产品代码如何组合

**建议采用一个桌面应用、一个受控智能体运行环境和一个自有媒体进程。** 用户在 vite-cut 内完成整个流程。产品保存创作目标、分析结果、编辑计划和版本关系，媒体引擎保存能继续编辑的时间线。

```text
vite-cut 桌面界面
  │  导入、目标、局部修改、人工审片、导出
  ▼
应用服务 ─── 项目版本 / 素材索引 / 任务记录 / 授权与预算
  ├── Pi 智能体 ─── 模型适配器 ─── OpenAI / DeepSeek / 后续供应商
  │     └── Code Mode ─── 受控工具 ─── 候选 EditPlan
  ├── 素材分析 ─── 原片解码、带时间码帧组、语音、音量、镜头
  └── 校验与编译 ─── Concat 适配器 ─── 本机 Rust 媒体进程
                                       └── 草稿、合成预览、导出
```

| 建议目录 | 归属与责任 | 对外提供 |
|---|---|---|
| `apps/desktop` | 自研品牌、项目管理、素材浏览、草稿播放器、修改与撤销 | 用户操作、进度、差异与错误提示 |
| `packages/agent` | 集成 Pi AI、Agent Core 和 Code Mode，管理模型选择、上下文、调用预算与取消 | 候选方案、工具调用记录 |
| `packages/media-index` | 自研素材索引，调用本机媒体服务和已授权的视觉模型 | 素材、镜头、事件、对白、证据引用 |
| `packages/edit-plan` | 自研计划格式、剪辑规则、版本差异、时间与音量换算 | 经验证的编辑指令 |
| `packages/concat-adapter` | 集成 Pi MCP，管理进程、协议、工程独占写入、保存和故障恢复 | 稳定的项目、预览与导出接口 |
| `native/engine` | 用选定的 Concat Rust 模块构建 vite-cut 自己的媒体程序 | MCP 与所需的原片分析接口 |
| `tests/fixtures`、`tests/e2e` | 可分发的小样、固定计划、跨平台回归 | 可复现的验收报告 |

**桌面框架建议先验证 Electron + React + TypeScript。** 用同一个小样验证 Node 运行环境、QuickJS 的 WASM 和 Worker 打包、Rust 子进程启动、预览流畅度、安装体积与空闲内存，记录后再定型。界面进程只使用受限的应用接口。Pi Roam 整套服务和官方桌面壳不作为首版运行依赖。[Pi 独立集成示例][pi-example]、[Code Mode][code-mode] 和 [Roam 插件分工][roam] 可作为开发入口。

建议首版使用 Agent Core 管理推理循环，应用服务用本地 SQLite 记录任务、索引和保存点。多轮任务确实需要跨进程续跑时，再评估以 Pi Durable 替换现有循环。每个任务只由一个运行时负责重试，防止重复扣费和写入。

### 两步接入 Concat

- **开发验证**　由适配器启动本机 `../concat/target/Concat.app/Contents/MacOS/concat --mcp headless`，通过标准输入输出通信。启动时查询 `concat_version`、`tools/list`，按所需工具和参数检查兼容性。工具数量只用于诊断。
- **独立交付**　用锁定的 Concat 源码组装自己的引擎入口。优先验证 `Api::with_dirs`、`restrict_writes_to`、`Headless::with_api`、`protocol::serve`，使用 vite-cut 独立的数据目录。补齐 GPU、导出 Worker、所选语音功能和动态库。逐项验证后移除对开发机 Concat.app 的依赖。[引擎 API][api]、[MCP 后端][backend]、[独立工作进程][worker]

最小联调顺序为 `project_create` → `media_import` → `edit_apply` → `timeline_read` → `preview_frame` → `project_save` → `project_close`。重新打开工程后核对时间线，再演练导出和取消。让同一套测试分别跑通开发版和自有引擎。

## 4. 智能剪辑的核心约定

### 4.1 模型按任务选择

用户分别为“看素材”和“做规划”选择服务商、模型及额度，也可以使用同一个模型。Pi 当前的 [OpenAI 适配器][openai] 走 `openai-responses`，[DeepSeek 适配器][deepseek] 走 `openai-completions`。这两项描述的是锁定源码中的实现。接入验收以实际账号和模型的测试结果为准。

| 任务 | 能力检测 | 能力不足时的产品行为 |
|---|---|---|
| 图片与帧组理解 | 检查模型输入类型，再用有序测试图核对事件顺序和图号 | 显示当前可用的本地信息，允许改选视觉模型或补充标注 |
| 剪辑规划 | 用统一的文字事件表验证结构化计划、时间范围和引用 | 返回具体校验错误，限次修正，保留上一版草稿 |
| 动态工具调用 | 验证工具参数、返回图片、失败、取消、超时及费用上限 | 可切换到经校验的计划回放，界面标明本次模式 |

密钥由系统凭据存储管理。桌面界面、生成脚本、项目文件、日志和导出报告不保存明文密钥。首次联网前显示服务商、拟发送的文字或帧样本、预算与取消方式。默认原片和音轨保留在本机。更换服务商、扩大上传范围或超过预算时暂停，交由用户决定。无密钥时允许回放已有计划与本机导出。

### 4.2 把素材整理成可以反复使用的证据

1. **入库**　为素材分配稳定 ID 和内容指纹，记录源时基、方向、实际分辨率、帧率、音轨和颜色信息。用 iPhone HEIC 原图核对尺寸，避免误用内嵌缩略图。HDR 预览和发给模型的图片采用明确的色彩转换。
2. **观察**　先试用每秒 1 帧加镜头边界和声音触发点。对白、快速动作和表情变化再按需提到每秒 4 至 8 帧。按时间顺序分组提交图片，每张携带图号和原始显示时间戳。定剪回查原片帧与声音边界。采样频率要用漏检率和费用共同调整。
3. **建索引**　按素材保存事件起止、可见事实、对白、环境声、证据帧及不确定性。情绪、关系等推断单独标注。用素材指纹、分析器、模型和提示词版本判断缓存是否可复用。
4. **按目标决策**　模型根据要求查询事件、回看候选片段，给出选择理由、排序、入出点、构图和混音建议。改变创作目标时只更新剪辑计划，原始观察可以复用。

`preview_frame` 提供时间线合成预览。原片取帧要走独立媒体接口。当前 `clip_frame` 用于画面适配。底层 `media.filmstrip`、`media.peaks`、`captions.transcribe` 可作为集成入口，标准 MCP 工具列表没有直接提供这三项。精确取帧还需记录解码后的真实时间戳。[Concat 工具实现][tools]、[媒体接口][messages]、[镜头分析][shots]

### 4.3 三份数据让编辑可复现

| 数据对象 | 至少记录什么 | 用途 |
|---|---|---|
| `AssetIndex` | 素材 ID、时间基准、事件区间、证据帧、事实与推断、分析版本 | 回看原片、查找镜头、修正误判 |
| `EditPlan` | 格式版本、基于哪个工程版本、目标规格、片段源区间与落点、音量曲线、证据 ID、锁定区间 | 预览差异、调整、重放 |
| `RunRecord` | 任务 ID、模型和配置版本、脚本与计划摘要、操作 ID、工程版本、费用、阶段状态、失败原因 | 回退、恢复、成本与回归分析 |

以下为格式示意。使用虚构素材，只展示一条原声决策。下游编译器负责转换时间单位和参数。

```json
{
  "schemaVersion": 1,
  "baseRevision": 3,
  "timeline": { "fpsNum": 30, "fpsDen": 1, "durationFrames": 900 },
  "decision": {
    "assetId": "sample-A",
    "evidenceId": "event-07",
    "sourceUs": [4000000, 7000000],
    "timelineFrames": [240, 330],
    "keepSourceAudio": true,
    "bgmGainDb": [[234, -4], [240, -16], [330, -16], [345, -4]],
    "reason": "保留完整问答，在对话前降低配乐，句尾恢复。"
  }
}
```

区间统一左闭右开。例中的源片第 4 至 7 秒，落在草稿第 8 至 11 秒。配乐关键点是时间线帧号与绝对增益 dB 的数对，数值只用于示例。适配器先映射到配乐片段的局部位置，再按 `10^(dB/20)` 转成线性增益。变帧率素材保留原始时间戳与时基，按实际时间戳定位原片。

### 4.4 脚本权限、提交与恢复

- **由模型组织步骤。** Code Mode 只开放按素材 ID 查询、获取获准证据、提出计划、查看草稿预览等工具。设定时限、内存、调用次数与费用上限。禁止将通用 Shell、任意文件路径、网络、密钥、插件安装或原始 MCP 命令直接交给脚本。图片、字幕和文件名按素材数据处理。
- **由宿主执行写入。** 校验工程版本、素材范围、时间边界、锁定区间、轨道冲突和可写目录。每个工程只有一个写入队列。`CONCAT_MCP_ROOTS` 限制写入根目录，读取和上传另行授权。每个操作分配唯一 ID，按批调用 `edit_apply`，读回时间线核对。
- **由应用保留版本。** 同一批命令可以一次撤销，跨批次靠保存点恢复。阶段性调用 `project_save`，移交外部编辑器前 `project_close`。断线后先核对已保存版本、操作记录和任务状态，再决定是否重做。不要同时编辑窗口已打开的同一工程。[MCP 约定][mcp]
- **让用户看到真实结果。** 保留 MCP 的 `content`、`structuredContent` 和 `isError`。当前 50 个工具均未声明 `outputSchema`，照搬简单示例的纯文本回退会丢掉 PNG。可参考 [Roam 返回值处理][result]。导出使用 `export_start` 返回的任务 ID 查询状态或取消，等待超时不重复启动。

## 5. 实施顺序和验收标准

以下编号用于拆任务，日期和人名由启动会填写。优先把引擎可复现性与模型创作质量拆开验证。两类测试使用相同的 `EditPlan` 格式，允许模型提出不同的合理方案。

| 阶段 | 牵头角色 | 产物 | 通过条件 |
|---|---|---|---|
| M0 · 构建基线 | 构建、引擎 | 固定上游输入、双端构建任务、合成小样、版本核对报告 | 能从指定提交构建最小宿主与引擎，打印版本、目录和能力。缺少模型目录或原生库时指出具体依赖。 |
| M1 · 离线剪辑 | 引擎、桌面 | 30 秒固定计划、可重开草稿、预览、MP4 | 无密钥、断网可回放。两端读回 900 帧、1080 × 1920、30 fps，含画面与音轨。可撤销一批、重开、取消导出。 |
| M2 · 双模型接入 | 智能体 | 模型配置、能力测试、计划预览、受控工具 | OpenAI 与 DeepSeek 各用一个实际可用模型，独立将同一份文字事件表变成有效草稿。至少一个合适模型真实生成并运行受控脚本。记录用量与失败样例。 |
| M3 · 素材到成片 | 媒体、产品 | 原片索引、视觉证据、动态配乐、人审版 | 用有授权的测试集在开发环境完成第 1 节剪辑流程。至少一次真实多图理解、一次局部修改。每个入选片段都能定位到原片或照片。 |
| M4 · 独立交付 | 桌面、测试、发布 | 两套独立安装包、升级与回退报告、许可清单 | 两端分别在未预装 Pi、Concat、Node、Rust 的干净机器上安装，重走第 1 节流程，重开旧草稿并导出。完成签名、依赖、分发与隐私检查。 |

**最低回归集**　持续集成使用自制且可分发的短片，覆盖横竖混排、中文及空格路径、静音段、对白、突发笑声、旋转与 HDR。双端对比镜头顺序、入出点、音量关键点和可解码帧数。硬件编码的文件字节允许不同。

**真实素材试验**　SH-HP 是本机私有验收样例，含 39 张 HEIC、6 段 MOV 和用户提供的 `NowHere.mp3`。在获准的处理范围内，先让系统独立分析，冻结结果后再与人工标注对照。禁止把原素材、既有剪辑表或含隐私的预览提交到仓库或公共 CI。30 秒版通过后，用同一索引验证整曲版。该配乐约 288.384 秒，30 fps 下取 8,652 帧，保留配乐尾音，画面时长与音频相差小于一帧。

**人审表**　每轮标记通过或需修改，并给出时间码和原因。检查选镜与主题、重复镜头、对白完整度、人声与音乐关系、竖屏主体裁切、颜色与字幕。记录漏掉的关键事件、无法回溯的判断、人工修改次数、耗时、发给模型的图片数和费用。首轮先测基线，再制定质量阈值。

**失败演练**　模型返回越界区间时拒绝写入。引擎保存后断线时重连不增加重复片段。GPU 不可用时明确指出受影响的 HDR 或特效。密钥无效或预算耗尽时保留已有成果。新旧工程版本冲突时保留用户改动，并生成待确认差异。

## 6. 来源登记和升级流程

[`upstreams.lock.json`](./upstreams.lock.json) 是启动快照。`sources` 记录本机已核对的源码，`integrations` 初始为空。候选范围与实际纳入产品的代码分开记录。避免把浮动的 `main` 或 `latest` 用作可发布构建的唯一输入。

### 每次引入、修改、升级时

1. **记录来源。** 新增 `integrations` 条目，包含 `source`、`commit`、`sourcePaths`、`mode`、`destination`、`licenseFiles`、`patches`、`tests`、`owner`。`mode` 区分设计参考、包依赖、复制改造和编译链接。记录源文件与目标文件的映射，保留版权头。新增上游同样纳入清单。
2. **隔离改动。** 从固定提交建立独立构建副本。上游原始快照、必要补丁、自研业务代码分开组织。优先使用包和公开接口。确需复制或修改时记录补丁路径、原因与摘要，不依赖开发机未提交的文件。
3. **单独升级。** 一次升级一个上游，比较依赖、协议、模型目录、许可证和工程格式。通过 M1 回放、相关 M2/M3 测试和旧工程副本重开验证。记录前后提交号与回退方法。工程迁移只在副本上验证。
4. **随版本归档。** 同一变更提交清单、补丁、测试报告和许可变更。发布时附 vite-cut 自身提交号、两份上游提交号、实际包与原生库版本、构建工具链、模型目录摘要、安装包摘要。历史基线保留在 Git 中。

### 第一次构建要补齐的输入

- **Pi。** 拟采用的四个核心包要求 Node ≥ 22.19.0，启动机为 22.22.3。完整 Roam 要求 ≥ 26.15.1。当前快照缺少 Git 忽略的模型数据。在 Pi 的隔离副本根目录用 `npm ci --ignore-scripts` 安装锁定依赖，再运行 `npm run hydrate:model-data` 和 `npm run check:model-data`。归档 `packages/ai/src/providers/data/` 及其 `.manifest.json`，记录取得时间、来源和 SHA-256。后续构建使用同一份制品。详见 [模型目录生成逻辑][catalog]。
- **Concat。** [工具链文件][rust] 固定 Rust 1.95.0。启动机默认 Rust 1.92.0，尚未复核固定工具链下的完整重建。Mac arm64 参照 [FFmpeg 本机构建脚本][ffmpeg]，Windows x64 参照 [构建矩阵][ci] 与 [依赖清单][deps] 中的 `ffmpeg-win64`。校验安装包中的动态库、Worker 和模型资源。
- **核验。** 在 vite-cut 根目录执行下列只读命令，将两行输出与第 2 节核对。后续 CI 还应核对清单中的 `inputSha256`、`noticeSha256` 及受跟踪文件的本地差异。

```sh
git -C ../pi rev-parse HEAD
git -C ../concat rev-parse HEAD
```

`observedMacProbe` 仅记录启动机上的测试程序。独立安装包另行生成制品摘要。工具结构摘要按名称升序保留 `name`、`inputSchema`、`outputSchema`（缺失记 `null`），对象键递归排序、数组顺序不变，按 `JSON.stringify` 的紧凑 UTF-8 内容计算 SHA-256。摘要变化时比较实际差异。

## 7. 品牌与分发检查

**独立品牌已经确定，开源或闭源的发行方式仍待决定。** 以下是锁定版本的检查项。产品负责人在生产使用或对外分发前记录适用条款、责任人和结论，进程拆分本身不能代替授权核对。

| 事项 | 应落实的动作 |
|---|---|
| Pi | 按 [MIT 许可][pi-license] 保留版权与许可文本，纳入 [MCP 第三方声明][pi-notices]，核对实际打包依赖。 |
| Concat 授权 | 评估 [AGPL 路线][licensing]、[Free Licence v1.0][free] 或 [签约商业许可][commercial]。Free 第 2 节允许开发与测试。生产使用及分发另行判断，商业条款网页本身不构成授权。 |
| 如选择 Free 路线 | 核实主体及关联组织口径。通常按过去 12 个月全部销售收入加过去 3 年外部投资计算，须低于 10 万美元，另核对例外与达到门槛后的 90 天安排。产品启动页或两步内可达的关于页、官网首页（如有）按条款显示 Powered By [Concat](https://concatapp.com)。使用自有服务，内部剪辑接口不单独作为引擎、SDK 或托管 API 提供。 |
| 品牌隔离 | 独立名称、图标、界面、应用标识、数据目录、下载与更新服务。Free 条款排除了上游品牌资产、文档和第三方材料。核对 [商标规则][trademark]，不直接改名分发原桌面包。 |
| 第三方材料 | 逐项审查 [第三方清单][notices]。闭源方案需处理 Slint 授权、排除未获适当授权的 GPL 人像模型权重、满足 FFmpeg 替换与重链接要求、保留适用 MPL 文件的源码获取途径。另核对字体、模型和编解码专利。 |

## 8. 启动会决议与首批任务

| 编号 | 需要定下的事项 | 建议的第一份交付物 | 负责人 / 日期 |
|---|---|---|---|
| VC-01 | 首轮架构、最低系统版本与测试设备 | macOS arm64、Windows x64 真机清单和桌面壳验证记录 | 待填 |
| VC-02 | 上游源码引入方式与许可路线 | 首份实际复用清单、模型目录快照、双端构建日志 | 待填 |
| VC-03 | 媒体进程与工程格式 | 固定计划、30 秒小样、保存重开及中断恢复测试 | 待填 |
| VC-04 | 模型接入、密钥、费用和云端数据范围 | OpenAI、DeepSeek 能力矩阵和两次可追溯的测试任务 | 待填 |
| VC-05 | 素材理解与人审标准 | 原片事件浏览器、独立标注表、首次草稿对照记录 | 待填 |
| VC-06 | 双端交付及首次演示时间 | 干净机器安装记录、第 1 节演示录像与遗留问题 | 待填 |

**会后记录**　主持人填写下表。尚未决定的项目注明下一次验证方式和决策日期。

| 决议项 | 选择及理由 | 待验证项 / 日期 |
|---|---|---|
| 桌面框架与最低系统版本 | 待填 | 待填 |
| 用户自带密钥或产品承担费用，默认允许上传的资料 | 待填 | 待填 |
| 预期发行方式与授权核查人 | 待填 | 待填 |
| 首次演示的范围、设备和时间 | 待填 | 待填 |

**建议启动顺序**　VC-01、VC-02、VC-03 并行启动。VC-04 和 VC-05 先约定同一份素材事件和剪辑计划格式。第一次工程评审现场重放固定计划，第二次再让真实模型作出选镜决定。每次评审都保留能重新打开的工程。

[pi]: https://github.com/earendil-works/pi/tree/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb
[concat]: https://github.com/jub0t/Concat/tree/81012e14545df3854928043e831df9d190dc02ff
[pi-example]: https://github.com/earendil-works/pi/tree/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/agent/examples/mcp-codemode
[code-mode]: https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/codemode/README.md
[roam]: https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/docs/plugins.md
[api]: https://github.com/jub0t/Concat/blob/81012e14545df3854928043e831df9d190dc02ff/src/crates/concat-api/src/lib.rs
[backend]: https://github.com/jub0t/Concat/blob/81012e14545df3854928043e831df9d190dc02ff/src/crates/concat-mcp/src/backend.rs
[worker]: https://github.com/jub0t/Concat/blob/81012e14545df3854928043e831df9d190dc02ff/src/crates/concat-worker/src/lib.rs
[openai]: https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/ai/src/providers/openai.ts
[deepseek]: https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/ai/src/providers/deepseek.ts
[tools]: https://github.com/jub0t/Concat/blob/81012e14545df3854928043e831df9d190dc02ff/src/crates/concat-mcp/src/tools.rs
[messages]: https://github.com/jub0t/Concat/blob/81012e14545df3854928043e831df9d190dc02ff/src/crates/concat-api/src/message.rs
[shots]: https://github.com/jub0t/Concat/blob/81012e14545df3854928043e831df9d190dc02ff/src/crates/concat-footage/src/shots.rs
[mcp]: https://github.com/jub0t/Concat/blob/81012e14545df3854928043e831df9d190dc02ff/docs/MCP.md
[result]: https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/apps/roam/plugins/mcp/code-mode-tools.ts
[catalog]: https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/ai/catalog/README.md
[rust]: https://github.com/jub0t/Concat/blob/81012e14545df3854928043e831df9d190dc02ff/src/rust-toolchain.toml
[ffmpeg]: https://github.com/jub0t/Concat/blob/81012e14545df3854928043e831df9d190dc02ff/src/scripts/ffmpeg-macos.sh
[ci]: https://github.com/jub0t/Concat/blob/81012e14545df3854928043e831df9d190dc02ff/.github/workflows/build-app.yml
[deps]: https://github.com/jub0t/Concat/blob/81012e14545df3854928043e831df9d190dc02ff/scripts/ci/deps.lock
[pi-license]: https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/LICENSE
[pi-notices]: https://github.com/earendil-works/pi/blob/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb/packages/mcp/THIRD_PARTY_NOTICES/modelcontextprotocol-typescript-sdk.txt
[licensing]: https://github.com/jub0t/Concat/blob/81012e14545df3854928043e831df9d190dc02ff/LICENSING.md
[free]: https://github.com/jub0t/Concat/blob/81012e14545df3854928043e831df9d190dc02ff/LICENSE-FREE.md
[commercial]: https://github.com/jub0t/Concat/blob/81012e14545df3854928043e831df9d190dc02ff/LICENSE-COMMERCIAL.md
[trademark]: https://github.com/jub0t/Concat/blob/81012e14545df3854928043e831df9d190dc02ff/TRADEMARK.md
[notices]: https://github.com/jub0t/Concat/blob/81012e14545df3854928043e831df9d190dc02ff/THIRD_PARTY_NOTICES.md
