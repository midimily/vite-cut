import Foundation

/// Local drafts describe the viewing experience. A single sample can suggest
/// a motif or a contrast, but cannot establish motion, intent or who is speaking.
enum StoryWriting {
    private struct Cue {
        let m: StoryMoment
        var photo: Bool { m.kind == "image" }
        var voice: Bool { !m.speech.isEmpty }
        var faces: Int { m.still?.faces ?? 0 }
        var noun: String {
            if let motif = m.motif { return motif }
            if faces > 1 { return "几张面孔" }
            if faces == 1 { return "一张面孔" }
            if let color = m.tone { return color + (photo ? "照片" : "画面") }
            if photo { return "一张照片" }
            if let still = m.still {
                if still.brightness < 60 { return "暗处的细节" }
                if still.brightness > 195 { return "明亮的局部" }
                if still.contrast >= 70 { return "明暗交界处" }
            }
            return "这一幕"
        }
        var picture: String {
            var facts = [String]()
            if let motif = m.motif { facts.append("可能有\(motif)") }
            if let color = m.tone { facts.append("\(color)占了较大面积") }
            if let patch = m.lightPatch { facts.append("\(patch)有一小块亮色") }
            if faces > 0 { facts.append("检出 \(faces) 张人脸") }
            if facts.isEmpty, let still = m.still {
                facts.append(still.brightness < 60 ? "整体偏暗" : still.brightness > 195 ? "整体偏亮" :
                               still.contrast >= 70 ? "明暗反差明显" : "明暗较平缓")
            }
            if facts.isEmpty { return "缺少样图，请回原片核对。" }
            return (photo ? "照片中" : "取样画面中") + facts.joined(separator:"，") + "。"
        }
        var sound: String {
            if photo { return "照片本身没有同期声。" }
            if voice { return "保留疑似人声区间，回听起句和尾音，核对说话内容。" }
            if m.hasAudio == false { return "原片无音轨，这里给画面留白。" }
            if m.hasAudio == true { return "保留同期声，回听切换处的音量是否自然。" }
            return "先核对原片是否有可用的同期声。"
        }
    }

    static func compose(id: String, rows: [StoryMoment]) -> StoryOption {
        precondition(!rows.isEmpty)
        let cues = rows.map { Cue(m:$0) }
        let first = cues[0], last = cues[cues.count-1]
        let single = cues.count == 1
        let voice = cues.firstIndex(where:\.voice)
        let pivot = cues.indices.dropFirst().first { cues[$0].noun != first.noun }
        let other = pivot.map { cues[$0].noun }
        let oneSource = Set(rows.map(\.sourceID)).count == 1
        let onlyPhotos = cues.allSatisfy(\.photo)
        let opening = first.noun, closing = last.noun
        let focus = voice.map { "第 \($0+1) 场" } ?? ""
        let title, line, subject, question, synopsis, approach, ending: String
        let patches = cues.compactMap { $0.m.lightPatch }
        let distinct = Set(patches).count
        let coloredStudy = (id == "sequence" || id == "custom") && !single && distinct > 1 &&
            voice == nil && first.m.lightPatch != nil && cues.allSatisfy { $0.m.motif == nil && $0.faces == 0 }
        let shifts = cues.indices.dropFirst().first { cues[$0].m.tone != first.m.tone && cues[$0].m.tone != nil }

        if id == "voice", let at = voice {
            let hasLead = at > 0, hasTail = at < cues.count-1
            title = hasLead && hasTail ? "一句话的前后" : "把时间留给原声"
            subject = "以\(focus)的疑似人声为线索，听者的注意力跟着声音走。"
            question = "拿掉解释，只靠这段原声，能听出现场发生了什么吗？"
            line = (hasLead ? "从\(opening)切入，" : "") + "让一段待回听的原声成为主角" +
                   (hasTail ? "，再回到画面。" : "，听完再结束。")
            synopsis = (hasLead ? "\(opening)先出现，观众还不知道接下来会听见什么。" : "") +
                "\(focus)留出一段连续的时间，让观众自己听清原片。画面里能看到的是\(cues[at].noun)。" +
                (hasTail ? "随后转到\(closing)，把判断留给听者。" : "原片的这一段结束，短片也在此收住。")
            approach = "先听后看。用原声决定停留的长度，避免用下一幅画面暗示某人在回应。"
            ending = hasTail ? "以\(closing)收住，让人回想刚才的声音。" : "结束在最后一段原片，不替说话的人下结论。"
        } else if single {
            title = first.photo ? "一张照片里的线索" : "多看一眼"
            subject = "从一个观察者的视角看\(opening)。"
            question = "再看一眼，第一眼忽略了什么？"
            line = "短片只留下\(opening)，让视线从整体慢慢移到细节。"
            synopsis = first.picture + "开场先交代全貌，随后把寻找细节的时间留给观众。结尾仍是同一段素材，让第一眼的印象有机会改变。"
            approach = "保持一个段落的连续性。" + (first.photo ? "用停留的时间引导观看。" : first.sound)
            ending = "停在\(closing)，不引出新的事件。"
        } else if id == "photo" && last.photo {
            title = "照片之外的几秒"
            subject = "从拍摄者留下的两种记录，比较会动的画面和定格的瞬间。"
            question = "如果只留下最后这张照片，会错过什么？"
            line = "先看视频里的\(opening)，再把目光留在照片上，让观众找出只有视频才留得住的细节。"
            synopsis = "开篇先看\(opening)。" + first.picture +
                "紧接着，视频换成一张静止的照片。" + last.picture + "在照片上多停片刻，让观众回想前面那几秒，比较两种记录各自留下了什么。"
            approach = "只用一段视频和一张照片，省去中间过程。" + (first.m.hasAudio == true ? "让视频的同期声随画面一起结束。" : "从连续画面直接切入静图。")
            ending = "停在照片上，把开头那几秒留给观众回想。"
        } else if id == "motif", cues.count == 3, let motif = first.m.motif {
            title = "再次遇见" + motif
            subject = "以\(motif)作为贯穿首尾的视觉线索。"
            question = "同样是\(motif)，第二次出现时，旁边有什么不同？"
            line = "\(motif)先出现，隔了一场又回到眼前。对照两次出现时周围的细节，看看什么变了。"
            synopsis = "第一场里，观众先寻找\(motif)。" + first.picture +
                "随后画面切到\(cues[1].noun)，暂时把注意力从开头移开。最后再次找到\(motif)。" + last.picture
            approach = "选两个有相似线索的画面，中间只隔一场。声音按原片分开，避免暗示连续发生。"
            ending = "最后回到\(motif)，请对照原片核实两次出现是否真的相似。"
        } else if id == "faces" {
            title = "人群里的目光"
            subject = "把视线留给镜头里出现的面孔。"
            question = "先看人，再看周围，那些场面会显得有什么不同？"
            line = "从\(opening)出发，在不同画面中寻找面孔，最后把注意力留给\(closing)。"
            synopsis = "一开始，观众先在\(opening)里寻找人物。下一场仍能看到面孔，但周围的画面已经切换。短片最后停在\(closing)，让人自己比较首尾，不预设他们彼此认识。"
            approach = "用画面里人脸的出现串起不同片段。以各段自身的声音为准。"
            ending = "以最后一幅有人物的画面收束。"
        } else if id == "compare" || id == "bookends" {
            title = oneSource ? "中间省略的时间" : "只看两端"
            subject = oneSource ? "同一条原片里相隔一段时间的两个瞬间。" : "从观众的角度比较两幅画面的异同。"
            question = "只看首尾，什么变了，什么还在？"
            line = opening == closing ? "两次看到\(opening)，中间的一段时间由观众自己补上。" :
                "把\(opening)和\(closing)放在一起，观众要从首尾找出变化。"
            synopsis = "先给\(opening)足够的时间，让观众记住它的细节。" +
                (oneSource ? "随即跳到同一条原片的后段。" : "随即换到另一份素材。") +
                "第二场里的\(closing)就是结尾，给观众一个检验第一印象的机会。"
            approach = "省去中间的过渡，直接对照两幅画面。保留两段各自的声音边界。"
            ending = "停在第二场，让观众带着两幅画面的差别离开。"
        } else if onlyPhotos && id != "highlights" {
            title = "翻到最后一张"
            subject = "从翻阅相册的视角，寻找照片之间的呼应。"
            question = "哪一个细节能把这些照片连成同一段回忆？"
            line = "从\(opening)翻到最后一张照片，在静止的细节里找出几幅画面的联系。"
            synopsis = "开篇先让人看清\(opening)。" + (other.map { "翻到\($0)时，前一张照片成了对照。" } ?? "相似的画面接连出现，变化藏在小地方。") +
                "最后停在\(closing)，留给观众一点回想第一张照片的时间。"
            approach = "每张照片单独停留，照片自身没有同期声。"
            ending = "翻到最后一张就停下，让观众回想第一张。"
        } else if coloredStudy, let tint = first.m.tone, let spot = first.m.lightPatch {
            let shift = shifts.flatMap { cues[$0].m.tone }
            let positions = patches.reduce(into:[String]()) { if $0.last != $1 { $0.append($1) } }
            title = shift.map { "\(tint)与\($0)之间" } ?? "亮色落在哪里"
            subject = "跟着亮色看构图，在相邻画面里寻找它的位置。"
            question = "下一次，亮色会出现在哪里？"
            line = shift.map { "一小块亮色先在\(tint)中出现。换成\($0)后，眼睛还在找它。" } ??
                "一小块亮色在\(tint)的不同位置出现，观众试着猜下一次它会落在哪里。"
            let path = positions.dropFirst().prefix(3).joined(separator:"、")
            let turn = shift.map { "底色换成\($0)，目光却还在追着亮色走。" } ?? "几次重复之后，观众已经开始等下一次变化。"
            ending = last.photo ? "切到静止的照片，给刚才追着亮色跑的目光一个停顿。" :
                last.m.lightPatch.map { "最后一次，亮色落在画面\($0)。" } ?? "最后换一幅构图，让观众再找一次那块亮色。"
            synopsis = "\(tint)铺开，画面\(spot)有一块亮色。接下来几幅画面里，\(path)也出现了亮色。" + turn + ending
            approach = "用亮色的位置把几场串起来，先建立重复，再让构图变化打破预期。回听原声，检查它是否抢走注意力。"
        } else {
            let brief = id == "highlights"
            title = brief ? "只记得这几眼" : last.photo ? "按下快门之前" : (other.map { "从\(opening)到\($0)" } ?? (oneSource ? "前后几秒" : "再看一眼"))
            subject = oneSource ? "从同一条原片里看时间怎样流过。" : "一位旁观者从\(opening)出发，寻找几段画面之间的联系。"
            question = brief ? "把过程省去，哪些瞬间还能让人记住这段经历？" :
                (other.map { "当\(opening)换成\($0)，视线会先落在哪里？" } ?? "看似相同的几次出现，哪一次最让人意外？")
            line = other.map { "从\(opening)到\($0)，" + (last.photo ? "最终由一张照片把流动的时间定住。" :
                (closing == opening ? "结尾又回到\(opening)，看看第一印象是否改变。" : "让观众顺着画面的变化找到首尾的联系。")) } ??
                "几次看见\(opening)，直到最后一次，观众有机会发现第一眼漏掉的细节。"
            let change = pivot.map { "到第 \($0+1) 场，\(cues[$0].noun)第一次出现，观看的重点随之改变。" } ??
                "再次看到相近的画面时，前面留下的印象成了对照。"
            synopsis = "开场，\(opening)先占据视线。" + change +
                (voice != nil ? "\(focus)留出听原声的时间。" : "") +
                (last.photo ? "最后，连续的画面停在一张照片上，观众可以慢慢看清\(closing)。" : "短片在\(closing)上收束，留给观众回望开场。")
            approach = (brief ? "选取几个明暗和细节较清楚的样本，跳过中间过程。" : "按素材次序铺陈，让相邻两场互相对照。") +
                (voice != nil ? "在疑似人声处留足时间。" : "以各段原有的声音为准。")
            ending = last.photo ? "最后一张照片替视频收尾。" : "以\(closing)作为最后的印象。"
        }
        var checks = [String]()
        if voice != nil { checks.append("回听\(focus)，确认是否有人说话、语句是否完整。") }
        if cues.contains(where:{ $0.m.motif != nil }) { checks.append("物件和场景名由样图推测，请对照原片。") }
        if cues.contains(where:{ $0.faces > 0 }) { checks.append("人脸检测无法确定人物身份或关系。") }
        if !oneSource { checks.append("核对各素材的实际先后，避免误读成因果。") }
        if checks.isEmpty { checks.append(single ? "确认这一处细节能否单独撑起短片。" : "回看被省略的部分，确认没有遗漏关键动作。") }
        let draft = StoryDraft(subject:subject,question:question,synopsis:synopsis,approach:approach,ending:ending,check:checks.joined())
        let beats = cues.enumerated().map { i,cue -> StoryBeat in
            let name: String
            if cue.voice { name = "听一听此刻" }
            else if let spot = cue.m.lightPatch { name = "亮色在" + spot }
            else if cue.photo { name = cue.m.motif ?? cue.m.tone.map { $0 + "定格" } ?? "定格一瞬" }
            else { name = cue.noun }
            let purpose: String
            if single { purpose = "在同一幅画面里，从看全貌到找细节。" }
            else if i == 0 { purpose = "先让人记住\(opening)，给下一场留下对照。" }
            else if i == cues.count-1 { purpose = ending }
            else if coloredStudy, let patch = cue.m.lightPatch {
                if shifts == i { purpose = "底色改变，看看还能不能一眼找到亮色。" }
                else if cues[i-1].m.lightPatch == patch { purpose = "在\(patch)再停一拍，把变化留给下一场。" }
                else { purpose = "让视线落到\(patch)，改变上一场的视觉重心。" }
            }
            else if cue.voice { purpose = "从看画面转向听现场，给疑似人声留出连续时间。" }
            else if cue.photo { purpose = "暂时停在照片上，为下一段视频留一个停顿。" }
            else if cues[i-1].noun != cue.noun { purpose = "从\(cues[i-1].noun)转到\(cue.noun)，给观众新的观察对象。" }
            else if cue.m.sourceID == cues[i-1].m.sourceID { purpose = "再看同一条原片的后段，比较\(cue.noun)里的细节。" }
            else { purpose = "用另一份素材里的\(cue.noun)呼应上一场。" }
            let sound: String
            if !cue.voice && cue.m.hasAudio == true && !cue.photo && i > 0 && cues[i-1].m.sourceID == cue.m.sourceID {
                sound = i+1 < cues.count && cues[i+1].photo ? "回听切入静图前的末音，避免突然截断。" : "听接缝处的底声，判断省去一段时间后有没有跳变。"
            } else { sound = cue.sound }
            return StoryBeat(momentID:cue.m.id,title:name,purpose:purpose,scene:StoryScene(picture:cue.picture,sound:sound))
        }
        return StoryOption(id:id,title:title,summary:line,beats:beats,draft:draft)
    }
}
