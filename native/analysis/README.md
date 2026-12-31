# Mac 本地分析进程 · 0.4.0-alpha.2

分析进程独立安装到 `.local/analysis`，不覆盖 `.local/engine` 或 0.3.0 应用。它直接调用锁定的 Concat Rust 库。[能力判断与反例](../../docs/concat-review.md) · [本次构建清单](../../docs/index-build.darwin-arm64.json) · [素材索引调用方式](../../packages/media-index/README.md)

## 构建与运行

沿用[剪辑引擎的 Mac 依赖](../engine/README.md)，另需 Swift 编译器。首轮准备会联网获取锁定依赖和 ONNX Runtime。Whisper 权重需单独执行安装命令。已具备运行库、Cargo 和 FFmpeg 缓存时，构建命令可追加 `-- --offline`。

```sh
npm run verify
npm run audit:analysis
npm run build:analysis
npm run setup:whisper -- base
npm run setup:pi
npm run test:analysis
npm run test:index
npm run profile:analysis
```

- `setup:whisper` 从 Concat 登记的来源下载多语权重，`base` 约 148 MB。按锁定 SHA-256 验证，保存在 `.local/models`。可另选 `tiny` 或 `small`，本轮只运行了 Base。权重缺失时本地分析不会自动联网。
- `setup:pi` 为只读决策实验准备 Pi 工作区。单独调用分析进程无需 Pi。合成样本回归使用本机普通话 Tingting 语音和[测试用 FFmpeg](../../README.md#在启动机回放)。受限环境若无法合成语音，空文件会被拒绝。
- `test:analysis` 生成合成样本与逐项报告，输出目录为 `.local/runs/analysis-*`。比较已知切点与拍点，同时检查范围、取消、缺权重、无声轨和静音。检查简体检索准确度并另报原文差异。通过只表示合成回归成功，原始字错率和人工验收独立判定。
- `profile:analysis` 需要上一步合成文件、Base 权重和 macOS 系统计时权限。每项启动新进程，在独立副本上测量。耗时为进程内工作时间，峰值 RSS 由 `/usr/bin/time -l` 记录。

在仓库根目录对已生成的样本执行以下命令。标准输出为 JSON，`--progress` 把进度发往标准错误，Ctrl-C 取消。省略分析项时只读取媒体元信息。

```sh
npm run --silent analyze -- .local/analysis-fixture/dialogue.mov shots vad whisper --model base --progress
npm run --silent analyze -- .local/analysis-fixture/clock.wav beats
npm run --silent analyze -- .local/analysis-fixture/dialogue.mov framing
```

## 输入、结果与边界

[宿主](../../packages/concat-adapter/analysis.mjs)冻结传入的 ID 到文件映射。调用方负责选择已获准的文件。每次任务创建专用临时目录，复制本次源文件并计算完整 SHA-256。不同分析步骤按序启动，复用该任务的 Concat 事实缓存。正常结束、失败、受控取消和显式退出时清理副本。进程被强制杀死或断电后可能残留副本。目录隔离不能代替系统级沙箱，当前限于受信任的本地开发素材。撤权、增量缓存和重定位由[项目索引](../../packages/media-index/)处理。

[Rust 入口](src/main.rs)接收分析名称、扩展名和权重代号，[原片证据回读](src/evidence.rs)另接收源微秒。分析默认使用首条画面流和默认音轨。无适用流时跳过。每项单独报告 `completed`、`skipped`、`unavailable` 或 `failed`，后两项令命令退出码非零。取消终止本次子进程，命令退出码为 130。标准输出上限每项 32 MiB，显示时间戳上限 200 万个。转写支持按长停顿拆分并恢复，其他分析按整项缓存。

时间以原素材微秒表示，区间左闭右开。零时长词只提供 `anchorUs`，`sourceUs` 为 null。[简体转换](SearchText.swift)仅生成检索文本，保留原始转写。语音、镜头与拍点结果不能直接当作时间线落点。[照片工具](Photo.swift)用 ImageIO 读取主图元数据，预览复用 Mac 端取样流程。图片展示时长由计划给出。

## Alpha.1 独立进程测量

[原始构建清单](../../docs/analysis-build.darwin-arm64.json) · [合成样本实测](../../docs/analysis-smoke.json)

Apple Silicon 开发机，样本为 8 秒合成 MOV 和 20 秒校准音频。ONNX Runtime 1.28.0 静态链接，分析包约 74 MiB，外置 Base 约 141 MiB。运行库哈希见构建清单，内嵌权重和上游声明摘要见[来源登记](../../upstreams.lock.json)，外置多语权重见[下载与校验入口](../../scripts/whisper.mjs)。本地临时签名只供开发测试，未做发行核查。

| 分析 | 单次进程内耗时 | 峰值 RSS |
|---|---|---|
| 镜头 | 53 ms | 25.2 MiB |
| 语音活动 | 8453 ms | 65.1 MiB |
| Whisper 含语音分析 | 658 ms | 297.3 MiB |
| 节拍 | 482 ms | 436.6 MiB |
| 构图 | 1696 ms | 101.8 MiB |

语音活动耗时出现明显波动，另一轮受限环境合成回归仅为 38 ms。两次运行条件不同，原因尚未确认。节拍分析会一次解码整条音频，先按单任务执行。以上数据不能外推成设备性能承诺。
