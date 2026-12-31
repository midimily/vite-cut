import Foundation

struct Direction: Codable, Equatable {
    var scope: Set<String>
    var goal = ""
    var seconds = 30
    var transcribe = false
    var notes = [String: String]()
}

struct Adjustment: Codable {
    var included = [String: Bool]()
    var order = [String]()
    var modified: Bool { !included.isEmpty || !order.isEmpty }
}

struct PaperCut: Identifiable {
    let source: Source
    let index: Int
    let local: LocalRead
    let vote: GroupDecision.Vote?
    let manual: Bool
    var use: Bool
    var start = 0
    var length = 0
    var offset = 0
    var warning = ""
    var adjustment = ""
    var id: String { source.id }
    var audio: Bool { source.kind == "audio" }
    var capacity: Int {
        if source.kind == "image" { return 150 }
        return Int((max(0, min(source.duration ?? 0, 86400)) * 30 + 0.00001).rounded(.down))
    }
    var reason: String {
        if capacity == 0 { return "不足一帧，无法上轨" }
        if blocked { return "画面已结束，需调整声音顺序或增加画面" }
        if manual { return use ? "按你的选择保留" : "按你的选择略过" }
        if let vote { return vote.use ? "采纳全组建议" : "依全组建议略过" }
        if audio { return "单独铺在声音轨，最长至画面结束" }
        if source.kind == "image" { return "保留静帧，单张最多停留 5 秒" }
        if length == capacity { return "时长足够，保留整段画面" }
        if !adjustment.isEmpty { return adjustment }
        guard !local.stills.isEmpty else { return "按原顺序保留可用区间" }
        return String(format:"参考原片 %.2f 秒处的画面取段",local.stills[local.best].seconds)
    }
    var blocked = false
    var explanation: String {
        if capacity == 0 || blocked { return reason }
        if manual, let vote, use != vote.use {
            return use ? "模型建议略过，你选择保留" : "模型建议保留，你选择略过"
        }
        return manual ? reason : vote?.reason ?? reason
    }
    var decision: String {
        if manual { return explanation }
        if vote != nil || !use || capacity == 0 { return reason }
        return audio ? "按本机方案加入声音轨" : "按本机方案保留画面"
    }
    var timingEvidence: String {
        guard use, length > 0 else { return "" }
        if audio { return length < capacity ? "独立声音从头铺到画面结束，音量 35%。" : "完整铺入独立声音，音量 35%。" }
        if source.kind == "image" { return length == 150 ? "静帧已达 5 秒上限。" : "静帧按目标时长分配。" }
        guard length < capacity, !local.stills.isEmpty else { return "保留原片全部可用帧。" }
        let best = local.stills[local.best]
        let match = local.stills.filter { $0.merit == best.merit }.count
        let why = local.stills.count == 1 ? "仅取得一帧" :
            "按亮度、反差和人脸数量比较 \(local.stills.count) 帧" + (match > 1 ? "，同分时取较早一帧" : "")
        return why + String(format:"，以 %.2f 秒为参考。",best.seconds) + (adjustment.isEmpty ? "" : adjustment + "。")
    }

    mutating func chooseWindow() {
        guard use, length > 0, source.kind != "image" else { return }
        let margin = capacity - length
        let anchor = local.stills.isEmpty ? 0 : Int(local.stills[local.best].seconds * 30)
        let base = max(0, min(margin, anchor - length / 2))
        let speech = local.speech.filter { $0.count == 2 }
        let edges = local.cuts.compactMap(\.first).map { Int(($0 * 30).rounded()) }.filter { $0 > 0 }
        let inSpeech: (Int) -> Bool = { frame in
            speech.contains { $0[0] * 30 + 1 < Double(frame) && $0[1] * 30 - 1 > Double(frame) }
        }
        if !audio {
            let boundaries = speech.flatMap { [Int(($0[0]*30).rounded(.down)), Int(($0[1]*30).rounded(.up)) - length] }
            let options = Set([base] + edges + edges.map { $0-length } + boundaries)
            func breaks(_ f:Int) -> Int { (inSpeech(f) ? 1 : 0) + (inSpeech(f + length) ? 1 : 0) }
            func cuts(_ f:Int) -> Int { edges.filter { $0 > f && $0 < f + length }.count }
            let ranked = options.filter { $0 >= 0 && $0 <= margin && $0 <= anchor && $0+length > anchor }
                .map { frame -> (Int,Int) in
                    (frame, abs(frame-base) + 12*cuts(frame) + 120*breaks(frame))
                }
            offset = ranked.min { $0.1 == $1.1 ? $0.0 < $1.0 : $0.1 < $1.1 }?.0 ?? base
            if offset != base {
                let delta = String(format:"入点%@ %.2f 秒",offset < base ? "提前" : "推后",Double(abs(offset-base))/30)
                adjustment = delta + (breaks(offset) < breaks(base) ? "，减少对白截断" : "，减少跨镜头切换")
            }
        }
        if inSpeech(offset) || inSpeech(offset+length) { warning = "切点可能截断对白" }
    }
}

struct Assembly {
    var rows: [PaperCut]
    let target: Int
    var pictures: [PaperCut] { rows.filter { $0.use && !$0.audio } }
    var sound: [PaperCut] { rows.filter { $0.use && $0.audio } }
    var duration: Int { pictures.reduce(0) { $0 + $1.length } }
    var canCreate: Bool { duration > 0 && rows.filter(\.use).allSatisfy { $0.length > 0 } }

    init(sources: [Source], reads: [String:LocalRead], seconds: Int, group: ReviewedGroup?, changes: Adjustment) {
        target = seconds * 30
        let votes = group?.decision.items ?? []
        var items = sources.enumerated().compactMap { i, source -> PaperCut? in
            guard let read = reads[source.id] else { return nil }
            let vote = votes.first { $0.id == i + 1 }
            let force = changes.included[source.id]
            var item = PaperCut(source: source, index: i+1, local: read, vote: vote,
                                manual: force != nil, use: force ?? vote?.use ?? true)
            if item.capacity < 1 { item.use = false }
            return item
        }
        func order(_ item: PaperCut) -> Int {
            changes.order.firstIndex(of: item.id) ?? votes.firstIndex { $0.id == item.index } ?? item.index
        }
        items.sort { $0.audio == $1.audio ? order($0) < order($1) : !$0.audio }
        let pictures = items.indices.filter { items[$0].use && !items[$0].audio }
        var left = target
        while left > 0 {
            let available = pictures.filter { items[$0].length < items[$0].capacity }
            if available.isEmpty { break }
            let share = max(1, left / available.count)
            for i in available where left > 0 {
                let addition = min(share, left, items[i].capacity - items[i].length)
                items[i].length += addition
                left -= addition
            }
        }
        var visual = 0, audio = 0
        for i in items.indices where items[i].use {
            if items[i].audio {
                items[i].start = audio
                items[i].length = min(visual - audio, items[i].capacity)
                items[i].use = items[i].length > 0
                items[i].blocked = !items[i].use
                audio += items[i].length
            } else {
                items[i].start = visual
                visual += items[i].length
            }
            items[i].chooseWindow()
        }
        rows = items
    }
}

// Compare by draft source ID. M-numbers can change when the user edits the scope.
struct CutPosition: Codable, Equatable {
    let place: Int?
    let start: Int
    let length: Int
    let offset: Int
    let reason: String
    var label: String {
        guard let place else { return "略过" }
        return String(format:"第 %d 段 · %.1f 秒起 · 长 %.1f 秒",place,Double(start)/30,Double(length)/30)
    }
    static func difference(_ before:Self?, _ after:Self?) -> String? {
        guard let before else { return after == nil ? nil : "新选素材" }
        guard let after else { return "已移出范围" }
        if before.place != after.place {
            if before.place == nil { return "重新入选" }
            if after.place == nil { return "改为略过" }
            return "顺序变化"
        }
        if before.offset != after.offset { return "原片入点变化" }
        if before.length != after.length { return "时长变化" }
        if before.start != after.start { return "位置变化" }
        return nil
    }
}

extension Assembly {
    var layout: [String:CutPosition] {
        var frame = 0, sound = 0
        return Dictionary(uniqueKeysWithValues: rows.map { row in
            if row.use {
                if row.audio { sound += 1 } else { frame += 1 }
            }
            let place = row.use ? (row.audio ? sound : frame) : nil
            return (row.id, CutPosition(place:place, start:row.use ? row.start : 0, length:row.length,
                                        offset:row.offset, reason:row.explanation))
        })
    }
}
