import Foundation

/// One continuous preview, including pauses. No screenshots, OCR or source paths.
struct DivePlaybackReport {
    let title: String
    let frames, clipCount: Int
    let start, end: Double
    let detail: String
    let jumpFrame: Int?
    let warning: Bool
    let coverage: String
}

final class DivePlaybackRun {
    let start: Double
    private let firstFrame, endFrame: Int
    private let clips: [Clip]
    private let trial: Bool
    private let initialDrops: Int
    private var index = 0
    private var lastClip: Int?
    private var firstJoin: Int?
    private var firstChange: Int?
    private var previous: Int?
    private var clipCount = 0
    private var frames = 0
    private var missed = false

    init(start: Double, duration: Double, clips: [Clip], trial: Bool, dropped: Int) {
        self.start = start
        firstFrame = Int((start * 30).rounded())
        endFrame = Int((duration * 30).rounded())
        self.clips = clips.sorted { $0.start < $1.start }
        self.trial = trial
        initialDrops = dropped
    }

    // Only advance on processed display timestamps, independent of the selection
    // and of any source offsets in the original trial plan.
    func accept(_ frame: Int, changed: Bool) {
        // AVPlayer may deliver a sample timestamped exactly at the out point.
        guard frame >= firstFrame && frame < endFrame && frame > (previous ?? -1) else { return }
        if let previous, frame > previous + 1 { missed = true }
        previous = frame
        frames += 1
        while index < clips.count && frame >= Int((clips[index].end * 30).rounded()) { index += 1 }
        guard index < clips.count else { return }
        let boundary = Int((clips[index].start * 30).rounded())
        guard frame >= boundary else { return }
        if lastClip != index {
            if lastClip == index - 1 && firstJoin == nil { firstJoin = index }
            lastClip = index
            clipCount += 1
        } else if changed && firstChange == nil {
            firstChange = frame
        }
    }

    func report(end: Double, finished: Bool, failed: Bool, dropped: Int) -> DivePlaybackReport {
        let title = failed ? "播放中断" : !finished ? "播放已暂停" : (trial ? "试剪播放完成" : "播放完成")
        let partial = missed || frames < Int((end * 30).rounded()) - firstFrame
        let coverage = partial ? " · 部分帧" : dropped > initialDrops ? " · 识别不全" : ""
        func result(_ text: String, jump: Int? = nil, warning: Bool = false) -> DivePlaybackReport {
            DivePlaybackReport(title:title, frames:frames, clipCount:clipCount, start:start, end:end,
                               detail:text, jumpFrame:jump, warning:warning, coverage:coverage)
        }
        if failed { return result("预览中断，未能看完。请检查素材后重播。",warning:true) }
        if clips.isEmpty { return result("时间线只有音频，无法判断画面衔接。") }
        if frames == 0 { return result("没收到本段的预览帧，请重播后再检查。",warning:true) }
        if clipCount == 0 { return result("这段时间没有画面片段，请检查画面轨。",warning:true) }
        if let last = clips.last, end - last.end >= 1.0 / 30 {
            return result(String(format:"末尾 %.2f 秒没有画面，请检查是否需要补齐。", end - last.end),
                          jump:Int((last.end * 30).rounded()),warning:true)
        }
        if let firstJoin {
            let left = clips[firstJoin - 1], right = clips[firstJoin]
            let boundary = Int((right.start * 30).rounded())
            let gap = boundary - Int((left.end * 30).rounded())
            if gap > 0 {
                return result("衔接处有 \(gap) 帧没有画面。请确认是否需要留黑。",jump:boundary - gap,warning:true)
            }
            if left.kind == "image" && right.kind == "video" {
                return result(String(format:"静图停留 %.1f 秒后转入视频。可回看衔接，判断静图是否停留过久。",left.duration),
                              jump:boundary)
            }
            let lengths = String(format:"首处衔接两侧分别为 %.1f 秒和 %.1f 秒。",left.duration,right.duration)
            let hint = right.duration * 2 < left.duration ? "后一段较短，检查节奏是否过快。" : "回看这里，检查节奏是否连贯。"
            return result(lengths + hint,jump:boundary)
        }
        if let firstChange {
            return result("画面有明显变化。建议回看这里，确认是否适合切镜。",jump:firstChange)
        }
        if frames < 2 { return result("只收到一帧，无法比较变化。请重播更长一段。",warning:true) }
        if let lastClip, clips[lastClip].kind == "image" {
            return result(String(format:"本段是静图，时间线设置为 %.1f 秒。可重播确认停留时长。",clips[lastClip].duration))
        }
        return result("采样中未发现明显画面变化。如需切镜，可选中视频再查找切点。")
    }
}
