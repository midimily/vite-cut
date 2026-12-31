import Foundation

enum DiveIntent: Equatable {
    case stop, guide, next, previous, text, compare, motion, exportStatus, speech, split, splitAt(Int), unknown
    case inspect(Int?), splitHere
}

enum DivePlanner {
    enum Origin { case typed, microphone, observed }
    static func parse(_ words: String, origin: Origin, final: Bool = true) -> DiveIntent {
        guard origin != .observed, words.utf8.count <= 2048 else { return .unknown }
        let s = words.lowercased().filter { !$0.isWhitespace && !$0.isPunctuation }
        if ["停","取消","接管","别动","別動","stop"].contains(where:s.contains) { return .stop }
        guard final else { return .unknown }
        if ["只标","只標","引导","引導","只告诉","只告訴"].contains(where:s.contains) { return .guide }
        if s.contains("提示") || s.contains("弹窗") || s.contains("文字") { return .text }
        if s.contains("导出") || s.contains("匯出") { return .exportStatus }
        if ["分开","分開","分割","切开","切開"].contains(where:s.contains) {
            // A stale recommendation is never a substitute for a requested time.
            // Keep punctuation inside numbers, so 1.8 cannot silently become 18.
            let command = words.trimmingCharacters(in:.whitespacesAndNewlines)
            let pattern = #"^(?:请)?(?:把|在)?\s*第?\s*([0-9]{1,8})\s*(秒|帧|幀)(?:处)?\s*(?:分开|分開|分割|切开|切開)(?:[，,]?\s*(?:原声音量不要动|保留原声))?[。！!]?$"#
            if let regex = try? NSRegularExpression(pattern:pattern),
               let match = regex.firstMatch(in:command,range:NSRange(command.startIndex...,in:command)),
               let digits = Range(match.range(at:1),in:command), let n = Int(command[digits]),
               let unit = Range(match.range(at:2),in:command) {
                return .splitAt(command[unit] == "秒" ? n*30 : n)
            }
            if ["分开这里","在这里分割","切开这里"].contains(s) { return .splitHere }
            return ["分开","分割","切开","在建议处分割","按建议分割"].contains(s) ? .split : .unknown
        }
        if ["前一","上一"].contains(where:s.contains) { return .previous }
        if ["举手","抬手","举杯","放下","动作","動作"].contains(where:s.contains) { return .motion }
        if ["当前帧","查看当前帧","回看这一帧","原片帧"].contains(s) { return .inspect(nil) }
        let position = words.filter { !$0.isWhitespace }
        let pattern = #"^(?:查看|回看|检查|定位|预览)?(?:时间线)?第?([0-9]{1,8})(秒|帧|幀)(?:的画面|显示哪一帧)?[。？?]?$"#
        if let regex = try? NSRegularExpression(pattern:pattern),
           let match = regex.firstMatch(in:position,range:NSRange(position.startIndex...,in:position)),
           let digits = Range(match.range(at:1),in:position), let n = Int(position[digits]),
           let unit = Range(match.range(at:2),in:position) {
            return .inspect(position[unit] == "秒" ? n*30 : n)
        }
        if ["画面","三帧","三幀","对比","比较"].contains(where:s.contains) { return .compare }
        if ["这里","当前","刚才","此处"].contains(where:s.contains) &&
            ["语音","对白","讲话","说话","一句话"].contains(where:s.contains) { return .speech }
        if ["切点","切點","下一","对白","對白","说话","說話","镜头","鏡頭"].contains(where:s.contains) { return .next }
        return .unknown
    }
}

enum DiveContext {
    static func samples(_ clip: DiveCutClip) -> [Int] {
        guard clip.valid else { return [] }
        let first = clip.sourceStartTick
        let last = first + max(0, clip.durationTick - DiveCutClip.ticksPerFrame)
        return Set([first, (first + last)/2, last].map { ($0 * 5 + 1764) / 3528 }).sorted()
    }

    // Six samples spanning up to four seconds around the paused playhead.
    static func motionSamples(_ clip: DiveCutClip, at frame: Int) -> [Int] {
        guard clip.valid, (0...(Int.max/DiveCutClip.ticksPerFrame)).contains(frame) else { return [] }
        let length = max(0,clip.durationTick - DiveCutClip.ticksPerFrame)
        let span = min(length, 4 * DiveCutClip.ticksPerSecond)
        let cursor = frame * DiveCutClip.ticksPerFrame - clip.timelineStartTick
        guard cursor >= 0, cursor < clip.durationTick else { return [] }
        let first = clip.sourceStartTick + min(length-span,max(0,cursor-span/2))
        return Set((0..<6).map { (first * 5 + $0 * span + 1764) / 3528 }).sorted()
    }

    static func motion(_ features: [DiveWire.Feature], scan: DiveCutScan, muted: Bool) -> String {
        guard features.count >= 2, zip(features,features.dropFirst()).allSatisfy({ $0.ref < $1.ref }) else {
            return "可区分的原片帧不足，无法判断先后。"
        }
        let values = features.filter { $0.posture == .raised || $0.posture == .lowered }
        func time(_ f: DiveWire.Feature) -> String { String(format:"%.2f 秒",Double(f.ref)/1e6) }
        var facts = [String]()
        if let first = values.first, let second = values.first(where:{ $0.posture != first.posture }) {
            let order = first.posture == .raised ? "先高于肩再低于肩" : "先低于肩再高于肩"
            facts.append("原片 \(time(first)) → \(time(second))，手腕\(order)。")
            if scan.events.contains(where:{ $0.kind == "shot" && $0.sourceUs > first.ref && $0.sourceUs <= second.ref }) {
                facts.append("两次采样间有切镜，不能确认动作连续。")
            }
        } else if let raised = values.first(where:{ $0.posture == .raised }) {
            facts.append("原片 \(time(raised)) 有手腕高于肩，未见完整起落。")
        } else {
            facts.append("未从采样确认举手，短动作可能落在两帧之间。")
        }
        if !muted, let raised = values.first(where:{ $0.posture == .raised }),
           let voice = scan.events.filter({ $0.kind == "speech" && $0.sourceUs > raised.ref &&
                  $0.sourceUs <= features.last!.ref }).map(\.sourceUs).min() {
            facts.append(String(format:"其后 %.2f 秒处有疑似语音。",Double(voice)/1e6))
        }
        facts.append("姿态和语音无法证明举杯、身份或回应关系。")
        return facts.joined(separator:"\n")
    }

    static func describe(_ features: [DiveWire.Feature]) -> String {
        guard !features.isEmpty else { return "画面证据不足" }
        let facts = features.map { f -> String in
            let at = String(format:"%.2f 秒", Double(f.ref)/1e6)
            let labels = f.labels.isEmpty ? "" : " · " + f.labels.joined(separator:"、")
            return "\(at) · 检测到 \(f.faces) 张脸" + labels
        }
        let pairs = zip(features,features.dropFirst()).map { ($0.ref,$1.ref,$1.distance ?? 0) }
        guard let peak = pairs.max(by:{ $0.2 < $1.2 }), peak.2 > 0 else {
            return facts.joined(separator:"\n")
        }
        let summary = String(format:"采样间视觉差异最大在 %.2f–%.2f 秒",Double(peak.0)/1e6,Double(peak.1)/1e6)
        return ([summary] + facts).joined(separator:"\n")
    }
}
