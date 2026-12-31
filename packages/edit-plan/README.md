# 离线剪辑计划与素材证据

## v2 计划校验

[项目级索引](../media-index/README.md)与计划的 `schemaVersion` 必须一致。照片引用 `photo` 证据，`sourceUs` 为 null，`keepSourceAudio` 为 false，展示长度由 `timelineFrames` 决定。视频可引用具备画面证据的镜头、对白或语音事件，独立音轨引用 `audio` 事件。单个拍点和切点只提供参考。使用宿主从当前授权范围重新读取的索引校验计划，保留原有锁定和修订检查。v2 经确认后由[草稿宿主](../drafts/README.md)写入独立副本。旧版回放接口仍拒绝直接写入 v2。

## v1 固定回放

[素材索引](../../tests/fixtures/asset-index.json)和[固定计划](../../tests/fixtures/edit-plan.json)是可运行样例。宿主先调用 `validateEditPlan(plan, index, { baseRevision: 0 })`，通过后再把逻辑 ID 映射到已授权的文件。校验失败会抛出含字段位置的错误。单独检查索引可调用 `validateAssetIndex(index)`。

- 索引按合成素材的生成条件预先标注。`timeBase` 是归一化微秒时基，`frameUs` 是证据帧在原视频中的位置。视频片段必须包含引用事件的一张证据帧。真实素材的指纹、原始显示时间戳和变帧率解码留给素材索引服务。
- 计划只有一条连续画面轨和一段独立音频。所有区间左闭右开，源区间用微秒，落点用帧。只支持原速，源时长允许 1 微秒的边界舍入误差。每段画面独立指定是否保留原声。
- `compileGainPoints(plan)` 把 `bgm.bgmGainDb` 的绝对帧号和 dB 转为音频片段内的帧偏移和线性增益。适配器将帧偏移除以片段帧数得到归一化位置。校准音位于独立音轨，锁定的第 240 至 329 帧内降幅为 12 dB。
- 修改已有版本时，由宿主传入当前 `baseRevision` 和对应的、已校验的 `previousPlan`。候选计划不能移除原锁或更改锁内的素材、源位置、证据、原声、影响锁内插值的音量关键点。有锁时保留原时间线规格。

运行 `node --test tests/edit-plan.test.mjs tests/check-audio.test.mjs` 可离线检查契约和信号分析。实际导出后，[音频检查](../../tests/e2e/check-audio.mjs)在第 5、9、12、16、20 秒分别测量半秒。220 Hz 降幅与恢复容差为 2 dB，原声测试音在各自窗口内应高于 −50 dBFS，且比其他窗口至少高 20 dB。这些阈值仅适用于本组校准信号。
