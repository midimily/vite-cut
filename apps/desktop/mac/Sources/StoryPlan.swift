import Foundation

struct StoryDraft: Codable, Equatable {
    var subject, question, synopsis, approach, ending, check: String
}

struct StoryScene: Codable, Equatable {
    var picture, sound: String
}

struct StoryOption: Codable, Equatable, Identifiable {
    var id: String
    var title: String
    var summary: String
    var beats: [StoryBeat]
    // Optional for reading projects and trial receipts created by 0.6.0.
    var draft: StoryDraft? = nil
    enum Revision: String, Codable { case manual, recomposed, legacy }
    var revision: Revision? = nil

    mutating func invalidateWriting() {
        draft = nil
        revision = nil
        for i in beats.indices { beats[i].scene = nil }
    }

    func byline(_ author: String) -> String {
        switch revision {
        case .manual: return "我的改稿"
        case .recomposed: return "自选片段 · 本机重写"
        case .legacy: return "旧版方向 · 本机补写"
        case nil: return author
        }
    }
}

struct StoryBeat: Codable, Equatable, Identifiable {
    var momentID: String
    var title: String
    var purpose: String
    var scene: StoryScene? = nil
    var id: String { momentID }
}

struct StorySegment: Codable, Equatable {
    let momentID: String
    let sourceID: String
    let start: Int
    let offset: Int
    let length: Int
    var isAudio: Bool { momentID.hasPrefix("audio:") }
}

/// Visuals followed by the independent sound lane. All intervals are [start, end) at 30 fps.
struct StoryPlan: Codable, Equatable {
    let segments: [StorySegment]
    var duration: Int
    let warnings: [String]

    static func validate(_ option: StoryOption, moments: [StoryMoment]) throws {
        _ = try resolve(option, moments: moments)
    }

    private static func resolve(_ option: StoryOption, moments: [StoryMoment]) throws -> [StoryMoment] {
        func valid(_ value: String, _ limit: Int) -> Bool {
            value.count <= limit && !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        guard valid(option.id, 128), valid(option.title, 120), valid(option.summary, 800),
              (1...6).contains(option.beats.count),
              option.beats.allSatisfy({ valid($0.title, 120) && valid($0.purpose, 350) }) else {
            throw CutError("请补全故事标题、梗概和每段的用途，保留 1 至 6 个段落。")
        }
        if let draft = option.draft {
            func line(_ value: String, _ limit: Int) -> Bool {
                valid(value,limit) && value.rangeOfCharacter(from:.controlCharacters) == nil &&
                    value.rangeOfCharacter(from:.newlines) == nil
            }
            guard line(option.title,120), line(option.summary,150),
                  [draft.subject,draft.question,draft.approach,draft.ending,draft.check].allSatisfy({ line($0,180) }),
                  line(draft.synopsis,600), option.beats.allSatisfy({ beat in
                    guard let scene = beat.scene else { return false }
                    return line(beat.title,120) && line(beat.purpose,350) && line(scene.picture,160) && line(scene.sound,160)
                  }) else { throw CutError("剧本有缺项、换行或文字过长。请检查一句话故事、梗概和每场的画面、声音与作用。") }
        } else if option.beats.contains(where: { $0.scene != nil }) {
            throw CutError("分场缺少对应的故事梗概。")
        }
        var index = [String: StoryMoment]()
        for moment in moments {
            guard index.updateValue(moment, forKey: moment.id) == nil else {
                throw CutError("片段编号重复，请重新审看素材。")
            }
        }
        var seen = Set<String>(), lastEnd = [String: Int]()
        return try option.beats.map { beat in
            guard let moment = index[beat.momentID], !moment.id.isEmpty, !moment.id.hasPrefix("audio:"),
                  !moment.sourceID.isEmpty, ["image", "video"].contains(moment.kind),
                  moment.start >= 0, moment.end > moment.start, moment.end <= 86400 * 30,
                  moment.kind != "image" || (moment.start == 0 && moment.end <= 150 && moment.speech.isEmpty),
                  moment.speech.allSatisfy({ !$0.isEmpty && $0.lowerBound >= moment.start && $0.upperBound <= moment.end })
            else { throw CutError("「\(beat.title)」缺少有效原片依据，请换一段或重新审看。") }
            guard seen.insert(moment.id).inserted else {
                throw CutError("「\(beat.title)」已在故事中使用，请换一个片段。")
            }
            guard moment.start >= lastEnd[moment.sourceID, default: 0] else {
                throw CutError("「\(beat.title)」与同一原片的前段重叠或顺序相反，请换一段。")
            }
            lastEnd[moment.sourceID] = moment.end
            return moment
        }
    }

    static func replacing(_ option: StoryOption, at index: Int, with beat: StoryBeat,
                          moments: [StoryMoment]) throws -> StoryOption {
        guard option.beats.indices.contains(index) else { throw CutError("请选择要替换的段落。") }
        let original = try resolve(option, moments: moments)[index]
        guard original.id != beat.id else { throw CutError("已在使用这个片段。") }
        guard original.speech.isEmpty else {
            throw CutError("换掉这段会移除疑似语音。请先回听，或改选其他故事方向。")
        }
        var result = option
        result.beats[index] = beat
        result.invalidateWriting()
        try validate(result, moments: moments)
        return result
    }

    static func local(moments: [StoryMoment]) -> [StoryOption] {
        guard !moments.isEmpty else { return [] }
        var options = [StoryOption]()
        var selections = Set<Set<String>>()
        // Sample across the entire selection, keeping both ends and source order.
        func spaced(_ rows: [StoryMoment]) -> [StoryMoment] {
            guard rows.count > 6 else { return rows }
            return (0..<6).map { rows[$0 * (rows.count - 1) / 5] }
        }
        func offer(_ id: String, _ rows: [StoryMoment]) {
            guard !rows.isEmpty, options.count < 3 else { return }
            let chosen = spaced(rows)
            let key = Set(chosen.map(\.id))
            guard !selections.contains(key) else { return }
            let option = StoryWriting.compose(id:id,rows:chosen)
            guard (try? validate(option, moments:moments)) != nil else { return }
            selections.insert(key)
            options.append(option)
        }

        if moments.count == 1 {
            offer("sequence",moments)
            return options
        }
        let photos = moments.filter { $0.kind == "image" }
        let videos = moments.filter { $0.kind == "video" }
        let voices = videos.filter { !$0.speech.isEmpty }
        let people = moments.filter { ($0.still?.faces ?? 0) > 0 }
        offer("sequence",moments)
        // A recurring visual subject can connect two sources without implying
        // that they depict the same person, object, place or event.
        if moments.count > 3 {
            let byMotif = Dictionary(grouping:moments.indices.compactMap { i in moments[i].motif.map { ($0,i) } },by:{ $0.0 })
            for (i,m) in moments.enumerated() {
                guard let motif = m.motif, let end = byMotif[motif]?.last?.1, end > i+1,
                      let bridge = moments[(i+1)..<end].first(where:{ $0.motif != motif }) else { continue }
                offer("motif",[m,bridge,moments[end]])
                break
            }
        }
        if voices.count == moments.count {
            // If all shots have speech, keep the focus on one passage instead of retitling the same shots.
            if let focus = voices.max(by: { voiceFrames($0) < voiceFrames($1) }) {
                offer("voice",[focus])
            }
        } else {
            if voices.count == 1, let focus = voices.first, let index = moments.firstIndex(where:{ $0.id == focus.id }) {
                var scene = [focus]
                if index > 0 { scene.insert(moments[index-1],at:0) }
                if index+1 < moments.count { scene.append(moments[index+1]) }
                offer("voice",scene)
            }
            if !options.contains(where:{ $0.id == "voice" }) {
                offer("voice",voices)
            }
        }
        if let photo = photos.last, let first = videos.first {
            offer("photo",[first, photo])
        }
        offer("faces",people)
        if photos.count > 1 {
            offer("album",photos)
        }
        let grouped = Dictionary(grouping: videos, by: \.sourceID)
        if let id = videos.first(where: { (grouped[$0.sourceID]?.count ?? 0) >= 2 })?.sourceID,
           let same = grouped[id], let first = same.first, let last = same.last {
            offer("compare",[first, last])
        }
        // Give short silent clips and albums a second edit even without faces or speech.
        // Preserve source order after ranking so we never imply a different chronology.
        if options.count < 3, moments.count >= 3 {
            let ranked = moments.enumerated().sorted { a,b in
                let lhs = a.element.still?.merit ?? 0, rhs = b.element.still?.merit ?? 0
                return lhs == rhs ? a.offset < b.offset : lhs > rhs
            }
            var sources = Set<String>()
            let best = ranked.filter { sources.insert($0.element.sourceID).inserted }
            let count = min(4,max(2,moments.count/2))
            let picks = (best.count >= 2 ? best : ranked).prefix(count).sorted { $0.offset < $1.offset }
            offer("highlights",picks.map(\.element))
            if let first = moments.first, let last = moments.last {
                offer("bookends",[first,last])
            }
        }
        return options
    }

    private static func voiceFrames(_ moment: StoryMoment) -> Int {
        moment.speech.reduce(0) { $0 + $1.count }
    }

    private struct Window {
        let moment: StoryMoment
        let required: Range<Int>
        var minimum: Int { max(min(30, moment.capacity), required.count) }

        func offset(length: Int) -> Int {
            // Centre spare frames around the evidence, clamped to the original shot.
            let ideal = required.lowerBound - (length - required.count) / 2
            return min(moment.end - length, max(moment.start, ideal))
        }
    }

    // Equalise flexible lengths after reserving every protected frame. The
    // largest permissible level leaves at most one frame per flexible shot.
    private static func lengths(_ windows: [Window], duration: Int, shorterIntro: Bool) throws -> [Int] {
        let minimum = windows.reduce(0) { $0 + $1.minimum }
        guard duration >= minimum else {
            let seconds = (minimum + 29) / 30
            let action = seconds <= 300 ? "请延长到至少 \(seconds) 秒，或回编剧删减段落。" : "请回编剧删减段落。"
            throw CutError("要留住每段的依据画面和疑似语音，当前时长太短。" + action)
        }
        func level(_ frames: Int) -> [Int] {
            windows.map { min($0.moment.capacity, max($0.minimum, frames)) }
        }
        var low = 0, high = duration
        while low < high {
            let mid = (low + high + 1) / 2
            if level(mid).reduce(0,+) <= duration { low = mid } else { high = mid - 1 }
        }
        var result = level(low)
        var remainder = duration - result.reduce(0,+)
        for i in windows.indices where remainder > 0 && result[i] == low && result[i] < windows[i].moment.capacity {
            result[i] += 1
            remainder -= 1
        }
        if shorterIntro {
            guard result.count > 1, result[0] - 60 >= windows[0].minimum else {
                throw CutError("保留开场画面和疑似语音后，开头无法再缩短 2 秒。")
            }
            result[0] -= 60
            var left = 60
            // Give the time back to the nearest shot first, leaving the ending untouched if possible.
            for i in windows.indices.dropFirst() where left > 0 {
                let extra = min(left, windows[i].moment.capacity - result[i])
                result[i] += extra
                left -= extra
            }
            guard left == 0 else { throw CutError("后面的画面不够补回 2 秒。请缩短总时长，或换一段更长的画面。") }
        }
        return result
    }

    static func compile(option: StoryOption, moments: [StoryMoment], sources: [Source],
                        reads: [String: LocalRead], seconds: Int, shorterIntro: Bool) throws -> StoryPlan {
        guard (1...300).contains(seconds) else { throw CutError("试剪时长应在 1 至 300 秒之间。") }
        let selected = try resolve(option, moments: moments)
        var files = [String: Source]()
        for source in sources {
            guard !source.id.isEmpty, files.updateValue(source, forKey: source.id) == nil else {
                throw CutError("素材编号缺失或重复，请重新审看。")
            }
        }
        func capacity(_ source: Source) throws -> Int {
            if source.kind == "image" { return 150 }
            guard let value = source.duration, value.isFinite, value > 0 else {
                throw CutError("无法确定原片时长，请重新审看。")
            }
            return Int(min(value, 86400) * 30 + 0.00001)
        }
        var speech = [String: [Range<Int>]]()
        var uncertain = false, protected = false
        let windows = try selected.map { m -> Window in
            guard let source = files[m.sourceID], source.kind == m.kind, let read = reads[m.sourceID],
                  m.fingerprint.isEmpty || m.fingerprint == read.fingerprint else {
                throw CutError("故事引用的素材不在当前范围内，或内容已变化。请重新审看。")
            }
            let limit = try capacity(source)
            guard m.end <= limit else { throw CutError("画面超出原片范围，请重新审看。") }
            if m.kind == "image" { return Window(moment: m, required: 0..<1) }
            if speech[m.sourceID] == nil {
                speech[m.sourceID] = try StoryIndex.speech(read, capacity: limit)
            }
            let detected = speech[m.sourceID, default: []].filter { $0.overlaps(m.start..<m.end) }
            let voices = m.speech + detected
            guard voices.allSatisfy({ $0.lowerBound >= m.start && $0.upperBound <= m.end }) else {
                throw CutError("片段边界落在疑似语音中，请重新审看或换一段。")
            }
            if source.hasAudio == true && !read.heard { uncertain = true }
            if !voices.isEmpty { protected = true }
            var first = voices.map(\.lowerBound).min() ?? m.end
            var last = voices.map(\.upperBound).max() ?? m.start
            if let still = m.still {
                // At a VFR hold the actual PTS may precede the selected interval.
                // The still's display time is on the edit grid, inside the shot.
                let frame = (still.seconds * 30 + 0.00001).rounded(.down)
                guard frame >= Double(m.start), frame < Double(m.end) else {
                    throw CutError("故事所用的样图不在当前片段内，请重新审看。")
                }
                first = min(first, Int(frame))
                last = max(last, Int(frame) + 1)
            }
            let middle = m.start + m.capacity / 2
            return Window(moment: m, required: first < last ? first..<last : middle..<(middle + 1))
        }
        let duration = min(seconds * 30, selected.reduce(0) { $0 + $1.capacity })
        let lengths = try lengths(windows, duration: duration, shorterIntro: shorterIntro)
        var warnings = [String]()
        if duration < seconds * 30 {
            let actual = String(format: "%.2f", Double(duration) / 30)
            warnings.append("目标 \(seconds) 秒，所选画面最多可剪 \(actual) 秒。可按实际时长生成，或回编剧换更长的片段。")
        }
        var cursor = 0, segments = [StorySegment]()
        for (w, length) in zip(windows, lengths) {
            segments.append(StorySegment(momentID: w.moment.id, sourceID: w.moment.sourceID, start: cursor,
                                         offset: w.offset(length: length), length: length))
            cursor += length
        }
        guard cursor == duration else { throw CutError("画面时长与计划不一致，请调整后重试。") }

        // Independent audio is a separate, contiguous lane in the selected source order.
        // Only use safe prefixes, never cutting through a detected voice at picture end.
        var audio = 0, omitted = 0, trimmed = false
        for source in sources where source.kind == "audio" {
            guard let read = reads[source.id] else { throw CutError("独立声音尚未审听，请重新审看。") }
            let limit = try capacity(source)
            var length = min(limit, duration - audio)
            let ranges = try StoryIndex.speech(read, capacity: limit)
            if let crossing = ranges.first(where: { $0.lowerBound < length && length < $0.upperBound }) {
                length = crossing.lowerBound
            }
            guard length > 0 else { omitted += 1; continue }
            if length < limit { trimmed = true }
            if !read.heard { uncertain = true }
            if ranges.contains(where: { $0.upperBound <= length }) { protected = true }
            segments.append(StorySegment(momentID: "audio:" + source.id, sourceID: source.id,
                                         start: audio, offset: 0, length: length))
            audio += length
        }
        if trimmed || omitted > 0 {
            let skipped = omitted > 0 ? "有 \(omitted) 条未铺入。" : ""
            warnings.append("独立声音受画面时长和语音边界限制，仅取可用部分。" + skipped)
        }
        if protected { warnings.append("已为检测到的疑似语音留出时间，内容与衔接请回听。") }
        if uncertain { warnings.append("部分声音未完成语音检测，请回听切点附近的原声。") }
        return StoryPlan(segments: segments, duration: duration, warnings: warnings)
    }
}
