# vite-cut 0.3.0 · Mac 开发版

> 以下为早期版本的历史记录。当前试用版请看 [0.5.0 Alpha 使用指南](mac-alpha-0.5.md)，API Key 已移至「模型设置」。

**2026-12-29 · Apple M1 Max · macOS 26.6.2**　[研发计划](../PLAN.md) · [构建说明](../README.md#mac-开发版) · [媒体引擎](native-run.md)

## 剪辑与导出

打开 `artifacts/mac/0.3.0/vite-cut.app`。旧版应用仍在原位置。各版本共用草稿目录，建议用当前版本编辑混合素材草稿。切换版本前先关闭正在编辑的草稿。

| 素材 | 本版可选格式 | 加入时间线后的行为 |
|---|---|---|
| 视频 | MOV、MP4、M4V | 加入蓝色画面轨。原声跟随片段，可以单独调音量或静音。 |
| 图片 | JPEG、JPG、PNG、HEIC、HEIF | 和视频按顺序排列。每张默认 5 秒，点击左下角的时长即可调整。 |
| 独立音频 | WAV、MP3、M4A、AIF、AIFF | 在绿色音轨上依次排列，从第 0 秒起与画面叠加。支持单独导入后再添加图片、视频。 |

1. 首次导入前选择竖屏 9∶16、横屏 16∶9 或方形 1∶1，分别为 1080 × 1920、1920 × 1080 和 1080 × 1080。均为 30 fps。用 ⌘I 或拖入本机文件混合导入。编解码格式需要同时能由系统和包内引擎读取。
2. 按空格播放或暂停，点击时间线或拖动播放头定位。时间码末两位是帧。点击素材可定位到首次使用处，加号可再次追加。
3. 选中需要修改的轨道和片段。⌘B 分割，左右箭头换序，Delete 移除。左下角显示原片入出点，可缩短片段、设置图片时长、调整音量。对一轨的修改保留另一轨的位置。
4. 画面超过 30 秒可用「剪到 30 秒」，按顺序分配 900 帧，从每个片段的当前入点取用，短片段未用的时间分给其他片段。超过 30 秒的独立音频也会裁掉。画面不超过 30 秒且音频更长时，可用「音轨对齐画面」去掉声音尾段。只有声音的区间以黑色画面导出。
5. ⌘Z 撤销，⇧⌘Z 重做。添加混合素材可一次撤销上轨，素材库中仍保留引用。编辑会自动保存，撤销历史仅在本次打开期间可用。点击草稿名重命名，点击左上角 Logo 或按 ⌘N 返回最近草稿。
6. ⌘E 选择新的文件名，导出 H.264 MP4。可在进度窗口取消。引擎先在草稿目录内完成导出，成功后移到目标位置，拒绝覆盖同名文件。

## 让 OpenAI 理解素材

点击素材库的星光按钮分析原始素材，或在时间线选中片段，再点「素材理解」限定区间。本地剪辑、预览和导出无需密钥。

1. 在面板上方选择分析模式。视频的「画面」和「声音」分开选择、分开发送。照片始终只生成一张长边不超过 1024 像素的 JPEG。视频按所选范围均匀抽帧，点片段样本可定位到时间线。声音按区间生成单声道 WAV，可在发送前试听，包含时间线静音前的原声。
2. 在安全输入框填入自己的 OpenAI API Key，点「同步模型」。这一步只获取模型资料。同步前展示的型号仅供预览。勾选保存后，账号清单获取成功即写入本机钥匙串，并启用自动同步。未勾选时，密钥仅在当前面板中使用。
3. 核对实际型号、样本及预估费用。可填写关注的问题，例如“哪些镜头适合做开场？” 点击「发送并分析」才会提交一次素材分析。失败或取消不会自动重试，已发出的请求仍可能计费。
4. 结果包含观察、可用片段和剪辑建议。经济模式的结果可点「专业复核」，先重新准备样本，再由你确认发送。两份结果分别保留。相同模式重新分析同一样本会覆盖该模式的上次结果。可用「清除记录」移除。0.2.0 的旧记录可在自定义模式匹配原样本时读取，视频用 6 帧、声音用 30 秒。

| 模式 | 自动选择依据 | 视频画面 | 声音区间 | 输出上限 | 单次预估预算 |
|---|---|---|---|---|---|
| 经济（默认） | 优先预估费用最低的兼容型号 | 最多 3 帧，低细节 | 15 秒 | 1000 tokens | 0.05 美元 |
| 专业 | 预算内优先官方推荐的型号，支持时使用高强度推理 | 最多 9 帧，高细节 | 30 秒 | 3200 tokens | 0.60 美元 |
| 自定义 | 默认跟随推荐，可分别为画面和声音指定型号，按支持范围调整推理强度 | 1 至 12 帧，可调细节 | 1 至 30 秒 | 256 至 8192 tokens 范围内调节 | 0.01 至 5 美元 |

### 模型如何更新

- [账号清单](../apps/desktop/mac/Sources/AccountModels.swift) 来自 OpenAI 的 [List models](https://developers.openai.com/api/reference/resources/models/methods/list)。启用自动同步后，每次打开面板都会检查缓存，超过 24 小时会尝试更新，也可以点「刷新模型」立即检查。没有读取清单的权限时无法发送。
- [公开资料](../apps/desktop/mac/Sources/ModelCards.swift) 读取 [模型目录](https://developers.openai.com/api/docs/models)、[全部型号](https://developers.openai.com/api/docs/models/all)、各型号的能力页与[价格表](https://developers.openai.com/api/docs/pricing)。该请求不使用密钥。应用内含 [24 个型号的资料快照](../apps/desktop/mac/Resources/model-cards.json)，其中 5 个已标记弃用。公开资料页访问或解析失败时会提示并沿用已有资料。若个别页面暂时不可读，会保留已有的对应字段。官方页面格式或接口变化可能需要适配。
- [匹配规则](../apps/desktop/mac/Sources/ModelRouting.swift) 仅使用账号清单中能核实输入、文本输出、接口和价格的型号或已登记快照。新型号具备上述资料后可自动入选。官方宣布关停的型号不再使用，已标为弃用但仍有权限的仅可手动指定。手动指定的型号失效时需重新选择，应用不会擅自替换。推荐顺序参考官方展示顺序、推理支持、通用型号与发布时间，实际效果需用素材验证。
- 无法访问资料页时，可点「自动匹配」或「模型与参数」旁的「…」，选择「导入模型资料…」，使用可信来源的完整 JSON 目录。导入只更新能力和价格，账号权限仍须同步。可从同一菜单恢复随附资料。维护人员可用 [PackModelCards.swift](../scripts/mac/PackModelCards.swift) 从官方文档生成独立更新文件。
- 预估值按标准价格、本地估算的提示词与图片或音频用量、完整输出额度计算。估算超出单次预算时会阻止发送。实际计费取决于 OpenAI 对输入、推理及输出的计量和当时的价格，可能超过预估值。应用未限制累计账单。

[请求实现](../apps/desktop/mac/Sources/OpenAI.swift) 通过 HTTPS 直连 OpenAI。画面使用 [Responses 图片输入](https://developers.openai.com/api/docs/guides/images-vision)，声音按型号使用 [Responses 音频输入](https://developers.openai.com/api/docs/guides/audio-understanding) 或 [Chat Completions 音频输入](https://developers.openai.com/api/docs/guides/audio-chat-completions)。请求设为 `store: false`，只发送所选样本、必要的时间信息、分析指令和当前问题。文件路径、文件名、其他素材与历史记录均不加入请求。服务端的数据保留规则以 OpenAI 的服务条款和账号设置为准。结果不会修改时间线。

### 维护独立模型资料

可在项目根目录用 Xcode 命令行工具构建资料打包器，单独发布 JSON。该工具仅处理公开资料，无需账号或用户素材。

```sh
mkdir -p .local/swift-cache
xcrun swiftc -parse-as-library -swift-version 5 -module-cache-path .local/swift-cache \
  apps/desktop/mac/Sources/ModelCards.swift scripts/mac/PackModelCards.swift -o .local/PackModelCards
.local/PackModelCards > .local/model-cards.json
```

也可使用 `.local/PackModelCards pages.json > .local/model-cards.json` 离线生成。输入文件为 JSON 对象，键为 `models.md`、`models/all.md`、`pricing.md` 及每个 `models/<型号>.md` 的相对路径，值为对应的 OpenAI 官方 Markdown 正文。只使用成功退出并核对过型号、价格、弃用状态的输出。该文件不会自动改动应用包或用户设置。

## 本机文件

- 草稿放在 `~/Library/Application Support/vite-cut/Drafts/<UUID>/`。其中 `draft/project.concat` 保存剪辑，`title.txt` 保存显示名。普通文件按路径引用，请保留原路径。HEIC、HEIF 和需要方向校正的照片会在 `.vite-cut/stills/` 内保存完整方向校正 PNG 和原路径映射。
- 公开模型资料和按密钥摘要隔离的账号型号清单缓存于 `~/Library/Application Support/vite-cut/Models/v1/`。该目录不保存密钥和素材。移除钥匙串中的密钥时一并清除其账号清单。
- [分析样本](../apps/desktop/mac/Sources/MediaSample.swift) 在内存中生成。成功响应的文本、模型、模式、时间和可用的计数以 `insight-<摘要>.<模式>.json` 保存在草稿目录内。草稿和模型结果可能含私人内容，请勿直接分享草稿目录。
- [混合预览](../apps/desktop/mac/Sources/Playback.swift) 使用 AVFoundation。静态图片在临时目录中生成单帧预览，导出使用工程引用的图像。HDR、罕见编码和可变帧率的画面一致性仍需专门核验。
- [构建脚本](../scripts/build-mac.mjs) 根据用户提供的 [2048 像素透明 PNG](../apps/desktop/mac/Resources/Logo.png) 生成 10 个尺寸的图标，并嵌入 Rust 引擎和 10 个动态库。应用约 78 MiB，使用本地临时签名。当前需要 Apple Silicon 和 macOS 26 或更高版本，尚未完成 Developer ID 签名、公证及发行核查。

## 复验记录

运行 `npm run build:mac`，再运行 `npm run test:mac -- --export`。独立测试目录为 `.local/runs/Mac 剪辑-*/`。测试不读取个人草稿或真实密钥。省略 `--export` 可跳过图形设备和系统媒体服务相关测试。

- 两段视频粗剪为 30 秒，逐帧验证 900 帧，零起点第 450 帧切换。取消、再次导出、拒绝覆盖均通过。
- 图片 5 秒、视频 16 秒、独立测试音共 21 秒，逐帧验证 630 帧，第 150 帧切换。独立音轨增益为 50%，视频原声静音。另核验了同轨调整、跨轨隔离、重开、纯音频与纯图片预览。
- [接口离线测试](../tests/mac/OpenAISmoke.swift) 通过 URLProtocol 拦截请求，核对载荷、响应、错误脱敏、取消与缓存。真实账号权限、线上分析质量、费用及钥匙串持久化未实测。
- [账号](../tests/mac/AccountModelsSmoke.swift)、[公开资料](../tests/mac/ModelCardsSmoke.swift) 和[目录缓存](../tests/mac/ModelDirectorySmoke.swift) 测试覆盖新型号、分页、权限变化、停用、缓存过期、导入和异常回退。本次用 OpenAI 官方文档工具核对随附资料。本机直连文档页返回 HTTP 403，尚未在本机验证在线资料刷新成功。
