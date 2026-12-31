import Foundation

/// Frozen inputs for a new draft. No paths or model instructions are read from
/// the receipt. A second cut resolves each source through the open snapshot.
struct StoryRecipe {
    let selection: StorySession.Selection
    let plan: StoryPlan
    let faster: StoryPlan?
    let inputs: [Source]
    let hashes: [String:String]
    let format: CanvasFormat
    let original: UUID
    let previous: UUID?
    let compact: Bool
    private let bounds: [String:StoryTrial.Bounds]

    @MainActor init(_ story: StorySession) throws {
        guard let version = story.confirmed, let id = UUID(uuidString:story.folder.lastPathComponent) else {
            throw CutError("请先确认一个故事方向。")
        }
        selection = version
        plan = try story.plan()
        faster = story.shorterIntro ? nil : try? story.plan(shorter:true)
        inputs = story.chosen
        hashes = story.fingerprints
        format = story.format
        original = id
        previous = nil
        compact = story.shorterIntro
        var saved = [String:StoryTrial.Bounds]()
        for beat in version.option.beats {
            guard let moment = story.moment(beat.id) else { throw CutError("故事片段已变化，请重新审看。") }
            saved[beat.id] = try StoryTrial.Bounds(moment)
        }
        bounds = saved
    }

    init(_ trial: StoryTrial, snapshot: Snapshot, current: URL) throws {
        guard let next = trial.faster, trial.matches(snapshot), let id = UUID(uuidString:current.lastPathComponent),
              id == trial.draft else {
            throw CutError("当前画面或声音已改变。为保留手动修改，请回编剧选择新的剪法。")
        }
        var files = [String:Source]()
        for (segment,clip) in zip(trial.plan.segments,snapshot.visualClips + snapshot.audioClips) {
            guard let s = snapshot.source(clip), trial.hashes[segment.sourceID] != nil else {
                throw CutError("找不到这一版的原片，请返回编剧重新核对。")
            }
            files[segment.sourceID] = s
        }
        selection = trial.selection
        plan = next
        faster = nil
        inputs = Array(files.values)
        var mapped = [String:String]()
        for (key,item) in files { mapped[item.id] = trial.hashes[key] }
        hashes = mapped
        format = snapshot.format
        original = trial.original
        previous = id
        compact = true
        bounds = trial.bounds
        remapping = files
    }
    private var remapping: [String:Source]?

    func render(root: URL, executable: URL) async throws -> (Draft,Snapshot) {
        guard root.isFileURL, let id = UUID(uuidString:root.lastPathComponent), id != original, id != previous else {
            throw CutError("请为试剪创建独立的草稿目录。")
        }
        try await DirectorSession.verify(inputs,digests:hashes)
        let sources = remapping ?? Dictionary(uniqueKeysWithValues:inputs.map { ($0.id,$0) })
        var used = [String:String]()
        let files = try plan.segments.map { segment -> URL in
            guard let file = sources[segment.sourceID], let digest = hashes[file.id] else {
                throw CutError("试剪引用了未选择的素材。")
            }
            used[segment.sourceID] = digest
            return file.url
        }
        // Never borrow an existing directory: failure cleanup owns only the new branch.
        try FileManager.default.createDirectory(at:root,withIntermediateDirectories:false,
                                                attributes:[.posixPermissions:0o700])
        var opened: Draft?
        do {
            let (copy,_) = try await Draft.open(root:root,executable:executable,create:format)
            opened = copy
            _ = try await copy.add(files)
            let result = try await copy.assemble(plan.segments.map { ($0.start,$0.offset,$0.length) })
            let clips = result.visualClips + result.audioClips
            guard clips.count == files.count, zip(clips,files).allSatisfy({ clip,file in
                result.source(clip)?.url.standardizedFileURL.resolvingSymlinksInPath() == file.standardizedFileURL.resolvingSymlinksInPath()
            }) else { throw CutError("试剪引用的原片顺序有变化，已保留原稿。") }
            try await DirectorSession.verify(inputs,digests:hashes)
            let record = StoryTrial(selection:selection,plan:plan,faster:faster,original:original,previous:previous,
                                    compact:compact,hashes:used,clips:clips,draft:id,bounds:bounds)
            guard record.matches(result) else { throw CutError("试剪回读不一致，请重新生成。") }
            let name = String(selection.option.title.prefix(40)) + (compact ? " · 紧凑开场" : " · 试剪") +
                " " + Date().formatted(date:.omitted,time:.standard)
            try name.write(to:root.appendingPathComponent("title.txt"),atomically:true,encoding:.utf8)
            try original.uuidString.write(to:root.appendingPathComponent("director-parent.txt"),atomically:true,encoding:.utf8)
            let receipt = try JSONEncoder().encode(record)
            guard receipt.count < StoryTrial.byteLimit else { throw CutError("试剪记录过大，请缩小素材范围。") }
            try receipt.write(to:root.appendingPathComponent(StoryTrial.file),options:.atomic)
            return (copy,result)
        } catch {
            await opened?.close()
            try? FileManager.default.removeItem(at:root)
            throw error
        }
    }
}

struct StoryTrial: Codable {
    static let file = "story-trial-v1.json"
    fileprivate static let byteLimit = 2_000_000
    let selection: StorySession.Selection
    let plan: StoryPlan
    let faster: StoryPlan?
    let original: UUID
    let previous: UUID?
    let compact: Bool
    let hashes: [String:String]
    let clips: [Clip]
    let draft: UUID
    let bounds: [String:Bounds]

    // Retain only source limits and the span covering the evidence frame and speech.
    // No thumbnails, source paths or transcripts are needed to check a retime.
    struct Bounds: Codable {
        let source, kind: String
        let start, end, first, last: Int

        init(_ m: StoryMoment) throws {
            source = m.sourceID
            kind = m.kind
            start = m.start
            end = m.end
            var lo = m.speech.map(\.lowerBound).min() ?? end
            var hi = m.speech.map(\.upperBound).max() ?? start
            if let still = m.still {
                let frame = (still.seconds * 30 + 0.00001).rounded(.down)
                guard frame >= Double(start), frame < Double(end) else { throw CutError("样图不在片段内。") }
                lo = min(lo,Int(frame))
                hi = max(hi,Int(frame)+1)
            }
            first = lo < hi ? lo : start + (end - start) / 2
            last = lo < hi ? hi : first + 1
        }
    }

    static func read(_ root: URL) -> Self? {
        let url = root.appendingPathComponent(file)
        guard let info = try? url.resourceValues(forKeys:[.fileSizeKey,.isRegularFileKey,.isSymbolicLinkKey]),
              info.isRegularFile == true, info.isSymbolicLink == false, let size = info.fileSize, size < byteLimit,
              let data = try? Data(contentsOf:url), let item = try? JSONDecoder().decode(Self.self,from:data),
              UUID(uuidString:root.lastPathComponent) == item.draft, item.valid else { return nil }
        return item
    }

    private func validPlan(_ value: StoryPlan) -> Bool {
        let beats = selection.option.beats
        guard (1...9000).contains(value.duration), (1...6).contains(beats.count),
              beats.count == bounds.count, value.segments.count == clips.count,
              Set(value.segments.map(\.momentID)).count == clips.count else { return false }
        var picture = 0, audio = 0, lastEnd = [String:Int]()
        for (i,part) in value.segments.enumerated() {
            guard (1...9000).contains(part.length), (0...2592000).contains(part.offset),
                  !part.sourceID.isEmpty, part.isAudio == (clips[i].kind == "audio") else { return false }
            if part.isAudio {
                guard i >= beats.count, part.momentID == "audio:" + part.sourceID,
                      part.start == audio, part.offset == 0 else { return false }
                audio += part.length
            } else {
                guard i < beats.count, beats[i].id == part.momentID, let b = bounds[part.momentID],
                      b.source == part.sourceID, b.kind == clips[i].kind, ["video","image"].contains(b.kind),
                      b.start >= lastEnd[b.source, default:0], b.end <= (b.kind == "image" ? 150 : 2592000),
                      b.start <= part.offset, part.offset <= b.first, b.first < b.last,
                      b.last <= part.offset + part.length, part.offset + part.length <= b.end,
                      part.length >= min(30,b.end-b.start), part.start == picture else { return false }
                lastEnd[b.source] = b.end
                picture += part.length
            }
        }
        return picture == value.duration && audio <= picture && lastEnd.count > 0
    }

    private var valid: Bool {
        guard validPlan(plan), selection.option.beats.count == clips.filter({ $0.kind != "audio" }).count,
              Set(clips.map(\.id)).count == clips.count, Set(plan.segments.map(\.sourceID)) == Set(hashes.keys),
              draft != original, draft != previous else { return false }
        var media = [String:String](), sources = [String:String]()
        for (clip,part) in zip(clips,plan.segments) {
            guard media[part.sourceID,default:clip.media] == clip.media,
                  sources[clip.media,default:part.sourceID] == part.sourceID,
                  abs(clip.start * 30 - Double(part.start)) < 0.001,
                  abs(clip.sourceStart * 30 - Double(part.offset)) < 0.001,
                  abs(clip.duration * 30 - Double(part.length)) < 0.001,
                  clip.muted != true, abs((clip.volume ?? 1) - (part.isAudio ? 0.35 : 1)) < 0.001,
                  clip.gainKeys?.isEmpty != false else { return false }
            media[part.sourceID] = clip.media
            sources[clip.media] = part.sourceID
        }
        guard let faster else { return true }
        guard !compact, validPlan(faster), faster.duration == plan.duration else { return false }
        for (i,part) in faster.segments.enumerated() {
            let old = plan.segments[i]
            if old.isAudio {
                guard old == part else { return false }
            } else if i == 0 {
                guard part.length == old.length - 60, part.offset >= old.offset,
                      part.offset + part.length <= old.offset + old.length else { return false }
            } else {
                guard part.offset <= old.offset, part.offset + part.length >= old.offset + old.length else { return false }
            }
        }
        return true
    }

    func matches(_ snapshot: Snapshot) -> Bool {
        valid && snapshot.visualClips + snapshot.audioClips == clips
    }
}
