import Foundation

/// The writer supplies prose. Only the local plan supplies times and source names.
struct StoryPaper {
    let option: StoryOption
    let credit, status, displayStatus: String
    let rows: [Row]
    let notes: [String]
    struct Row {
        let number, source, cut, evidence: String
        var displaySource = "", displayCut = "待定"
    }

    static func clock(_ frames:Int) -> String {
        let f = max(frames,0)
        return String(format:"%02d:%02d:%02d:%02d",f/108000,(f/1800)%60,(f/30)%60,f%30)
    }

    private static func range(_ start:Int,_ length:Int) -> String {
        clock(start) + " – " + clock(start+length)
    }

    init(option:StoryOption,author:String,moments:[StoryMoment],sources:[Source],plan:StoryPlan?,
         format:CanvasFormat,approved:Bool,issue:String? = nil) {
        self.option = option
        credit = option.byline(author)
        let statusLabel = approved ? "已确认故事" : "候选故事"
        let pictures = plan?.segments.filter { !$0.isAudio } ?? []
        let aligned = plan != nil && pictures.map(\.momentID) == option.beats.map(\.id)
        let length = aligned ? "预计 \(Self.clock(plan?.duration ?? 0))" : "尚未定时"
        status = statusLabel + "  ·  " + format.title + "  ·  " + length
        let plain = aligned ? String(format:"约 %.1f 秒",Double(plan?.duration ?? 0)/30) : "尚未定时"
        displayStatus = statusLabel + "  ·  " + format.title + "  ·  " + plain
        func name(_ id:String) -> String { sources.first { $0.id == id }?.url.lastPathComponent ?? "未知素材" }
        rows = option.beats.enumerated().map { index,beat in
            let n = String(format:"%02d",index+1)
            guard let m = moments.first(where: { $0.id == beat.id }) else {
                return Row(number:n,source:"原片待核",cut:"",evidence:"")
            }
            let segment = aligned ? pictures[index] : nil
            let ref = m.kind == "image" ? "照片" : Self.range(segment?.offset ?? m.start,segment?.length ?? m.capacity)
            let start = segment.map { Self.range($0.start,$0.length) } ?? "待定"
            let evidence: String
            if m.kind == "image" { evidence = "照片无同期声" }
            else if !m.speech.isEmpty { evidence = "疑似人声，请回听原片" }
            else if m.hasAudio == false { evidence = "原片无音轨" }
            else { evidence = m.hasAudio == true ? "原片有音轨" : "原声待核" }
            let from = segment?.offset ?? m.start
            let until = from + (segment?.length ?? m.capacity)
            let human = m.kind == "image" ? "照片" : storyTime(Double(from)/30) + " – " + storyTime(Double(until)/30)
            let position = segment.map { storyTime(Double($0.start)/30) + " – " + storyTime(Double($0.start+$0.length)/30) }
            return Row(number:n,source:name(m.sourceID) + "  ·  " + ref,cut:start,evidence:evidence,
                       displaySource:name(m.sourceID) + "  ·  " + human,displayCut:position ?? "待定")
        }
        var tail = [String]()
        if let issue { tail.append(issue) }
        if let plan, aligned {
            for audio in plan.segments where audio.isAudio {
                tail.append("另叠加 \(name(audio.sourceID))，原片 \(Self.range(audio.offset,audio.length))，成片 \(Self.range(audio.start,audio.length))，音量 35%。")
            }
            tail += plan.warnings
        }
        notes = tail
    }

    var markdown: String {
        // Model prose and file names are text, never Markdown embeds or HTML.
        func safe(_ source: String) -> String {
            var line = ""
            for c in source {
                if c.isNewline || c.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) {
                    line.append(" ")
                } else if c == "&" { line += "&amp;" }
                else if c == "<" { line += "&lt;" }
                else if c == ">" { line += "&gt;" }
                else {
                    if "\\|\u{60}*_[]()!#~".contains(c) { line.append("\\") }
                    line.append(c)
                }
            }
            return line
        }
        var text = ["# " + safe(option.title), "", safe(credit) + "  ·  " + status, "",
                    "**一句话故事**　" + safe(option.summary), ""]
        if let draft = option.draft {
            text += ["## 故事梗概", "", "**主体与视角**　" + safe(draft.subject), "",
                     "**观众想知道**　" + safe(draft.question), "", safe(draft.synopsis), "",
                     "**最后一场**　" + safe(draft.ending), "", "**视听构思**　" + safe(draft.approach), "",
                     "**需要核实**　" + safe(draft.check), ""]
        }
        text += ["## 分场视听稿", "", "| 场次 | 画面 | 声音建议 | 这一场的作用 |", "| --- | --- | --- | --- |"]
        for (row,beat) in zip(rows,option.beats) {
            text.append("| \(row.number) · \(safe(beat.title)) | \(safe(beat.scene?.picture ?? "待核")) | \(safe(beat.scene?.sound ?? "待核")) | \(safe(beat.purpose)) |")
        }
        text += ["", "## 剪辑对照", "", "时间码为时、分、秒、帧，按 30 帧每秒计算，终点不计入本段。未定时时列出候选范围。", "",
                 "| 场次 | 原片及范围 | 预计成片位置 | 声音依据 |", "| --- | --- | --- | --- |"]
        for row in rows { text.append("| \(row.number) | \(safe(row.source)) | \(row.cut) | \(row.evidence) |") }
        text += [""] + notes.map { "- " + safe($0) }
        text += ["","画面与声音文字用于创作和回听。自动试剪按引用片段及上表时间编排，未合成旁白、对白或音效。",""]
        return text.joined(separator:"\n")
    }
}

extension StorySession {
    func paper(for option:StoryOption, approved:Bool) -> StoryPaper {
        let current = approved ? confirmed?.author ?? author : author
        var plan: StoryPlan?, issue: String?
        do {
            plan = try StoryPlan.compile(option:option,moments:moments,sources:chosen,reads:reads,
                                         seconds:seconds,shorterIntro:approved && shorterIntro)
        } catch { issue = error.localizedDescription }
        return StoryPaper(option:option,author:current,moments:moments,sources:chosen,
                          plan:plan,format:format,approved:approved,issue:issue)
    }
}
