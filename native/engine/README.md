# vite-cut-engine 开发构建

独立进程仅提供本机 stdio MCP、导出 Worker、版本和渲染设备探测。源码入口在 [src/main.rs](src/main.rs)，项目宿主在 [concat-adapter](../../packages/concat-adapter/)。当前为研发验证版本，不提供网络服务或桌面界面。

## 准备与构建

先按[项目入口](../../README.md)准备 Pi 和测试工具。引擎本身不依赖 Pi 或已安装的 Concat。构建需要 Git、tar、curl、CMake、rustup、Rust 1.95.0 和本机 C/C++ 工具链。

| 平台 | 依赖 |
|---|---|
| macOS arm64 | Xcode 或适配的开发工具，libclang、pkgconf、libvpx、svt-av1、opus、dav1d、dylibbundler 和 codesign。使用 Concat 锁定的脚本从 FFmpeg 源码生成共享库。 |
| Windows x64 | MSVC、Windows SDK、LLVM，配置 LIBCLANG_PATH 指向包含 libclang.dll 的目录。构建脚本下载锁定的 ffmpeg-win64 共享包并复制运行库。步骤见[双端 CI](../../.github/workflows/baseline.yml)，仍待实机验证。 |

```sh
npm run verify
npm run build:engine
npm run engine -- probe
npm run engine -- isolation
npm run engine -- renderer
npm run engine -- replay
npm run engine -- recovery
npm run engine -- replay --export
```

- 默认读取相邻的 `../concat`。可传 `npm run build:engine -- --concat <目录>`。只从 Git 导出完整提交指向的源文件，不使用工作区的脚本、模型下载目录或应用程序。编译时将本地包放入隔离工作区，向 Cargo.lock 副本追加本地包本身的依赖关系，Cargo 使用 `--locked`。不在原仓库运行构建或应用补丁。
- 构建脚本优先查找 `.local/toolchain` 下的独立 Rust 安装，否则使用 rustup 已安装的指定版本。若缺少，可用 `rustup toolchain install 1.95.0 --profile minimal --no-self-update` 安装。默认命令会取得缺失的公开构建依赖。制品和缓存齐全后可用 `npm run build:engine -- --offline`。
- 依赖下载、编译缓存、FFmpeg 前缀和引擎目录分别位于 `.local/downloads`、`.local/cargo` 与 `.local/target`、`.local/ffmpeg`、`.local/engine`。macOS 使用本地临时签名。可执行文件位于 `bin/`，动态库位于 `Frameworks/` 或 Windows 的 `bin/`。保留完整目录。生成的 manifest.json 标记目标平台、上游提交、工具链、实际锁摘要、FFmpeg 来源、入口和各文件摘要。宿主在启动前核对本地文件，此机制只用于发现本地漂移。
- 默认命令 `npm run probe`、`npm run replay`、`npm run recovery` 仍用开发机参考程序。通过 `npm run engine -- …` 选择自有进程，或者设置 `VITE_CUT_ENGINE=native`。构建缺失或指纹异常时会停止，禁止静默切回参考程序。
- 对老样例执行 `npm run engine -- reopen "离线 回放-9wz5T5"`，目录名替换为实际的成功回放名。只在副本中打开旧工程，比较媒体、片段、关键点、工具摘要与关闭后的工程文件。副本位于 `.local/runs/兼容 回放-*/`。

## 权限和功能范围

每个会话都使用专门的目录。进程要求工作目录与唯一的绝对写入根相符，应用配置和数据分开写到其中的 `.vite-cut/config` 与 `.vite-cut/data`，导出进程继承隔离的 `.home`。仅开放 `--mcp headless`，不连接正在运行的 Concat 窗口。写入限制不能替代素材读取、上传和模型工具的授权，现阶段只有开发宿主可以调用这些接口。

当前编译使用上游 quick 配置并关闭增量缓存。显式启用 GPU 合成和独立导出 Worker，渲染能力以本机探测与实际导出为准。固定计划不使用推理，ORT 按需加载，未随构建提供 ONNX Runtime，也未另行下载人像或语音模型。上游编译时内嵌的资源及所有原生依赖仍须纳入发布审查。未验证的模型工具不可据 MCP 工具列表直接标为可用。
