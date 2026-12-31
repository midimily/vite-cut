# Mac 本地审片

[复验与指标](../../docs/director-review.md) · [生成纪实首版](../acceptance/README.md#纪实重剪)

当前入口针对已做完纪实首版的 Mac 开发工程，要求有原始 OpenAI 任务记录、本地 Concat 取景缓存、媒体授权、原始文件和 FFmpeg。更新后用 npm run build:mac 构建。无需配置模型或访问钥匙串。下面的 project 指含 openai-chronology.json 的项目目录。

## 检查与生成副本

```sh
npm run --silent review -- inspect --project "$project"
npm run --silent review -- status --project "$project"
```

首次检查从 chronology 分支建立独立的 review 分支。记录中的 shots 逐镜列出原选与新选指标、风险和候选数量。changes 为空时无需写入。确需写入时使用这次检查的 runId 和 confirmation。导出前从写入结果读取 revision。

```sh
npm run --silent review -- apply --project "$project" --run "$run" --confirm "$confirmation"
npm run --silent review -- export --project "$project" --revision "$revision"
```

可用 recover 核对中断的副本。用 undo --revision 指定当前版本可恢复上一版，旧版本文件仍然保留。打开 review.html 对照画面，用 Mac 版 ⌘O 打开 draft/project.concat 继续编辑。如需核验本次第 6 镜的两版真实导出，运行 npm run check:review -- "$project"。

## 记录审片意见

只在用户明确表达偏好时记录。shot 从 1 开始，side 选 before 或 after，vote 选 accept、reject 或 clear。run 是相应审片检查的任务 ID。示例中的变量由实际决定提供。

```sh
npm run --silent review -- feedback --project "$project" --run "$run" --shot "$shot" --side "$side" --vote "$vote"
```

写入意见不修改已保存草稿。对同一决定重复投票不会累加权重，变更会替换原投票。记录更新后，旧候选的确认摘要不再可用，重新检查即可。受保护镜头的否决会保留待人工处理。记录保存在工程内部，不随媒体上传。

## 指定约束

inspect 可以加 --rules 本地文件路径。以下是结构示意，实际编号须在本次获准范围内。before 每项是先出现、后出现的素材编号，episodes 区分不同场次，protect 指定原片中不可裁掉的范围。atUs 使用源片微秒，照片填 0。left 和 right 是校正旋转后的水平相对坐标，取值 0 到 1。当前取景使用全部高度。

```json
{
  "before": [["v001", "v002"]],
  "episodes": {"v001": "outbound", "v002": "outbound"},
  "protect": [{"assetId": "v002", "atUs": 1500000, "left": 0.41, "right": 0.59}]
}
```

没有可行构图时保留提示，锁定画面不会因指定区域而自动解锁。新约束随已应用的版本保存。当前模式不会移动切点或替换原声。
