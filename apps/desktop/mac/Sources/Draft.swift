import Foundation
import CryptoKit
import ImageIO

struct CutError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

enum CanvasFormat: String, CaseIterable, Identifiable {
    case portrait = "9:16", landscape = "16:9", square = "1:1"
    var id: String { rawValue }
    var width: Int { self == .landscape ? 1920 : 1080 }
    var height: Int { self == .portrait ? 1920 : 1080 }
    var size: CGSize { CGSize(width: Double(width), height: Double(height)) }
    var title: String {
        switch self {
        case .portrait: "竖屏"
        case .landscape: "横屏"
        case .square: "方形"
        }
    }
}

enum MediaFormat {
    private static let videos = ["mov", "mp4", "m4v"]
    private static let images = ["jpg", "jpeg", "png", "heic", "heif"]
    private static let audio = ["wav", "mp3", "m4a", "aif", "aiff"]
    static let extensions = videos + images + audio
    static func kind(_ url: URL) -> String? {
        let ext = url.pathExtension.lowercased()
        if videos.contains(ext) { return "video" }
        if images.contains(ext) { return "image" }
        if audio.contains(ext) { return "audio" }
        return nil
    }

    // Some HEIC files are tiled. The engine can pick a 512px tile as its image.
    // Decode the full primary image and bake in orientation before importing it.
    // A replacement at the same path creates a new asset without changing old clips.
    static func prepare(_ url: URL, in root: URL) throws -> URL {
        guard kind(url) == "image" else { return url }
        let bytes = try Data(contentsOf: url, options: .mappedIfSafe)
        let failure = CutError("无法解码「\(url.lastPathComponent)」的完整图像。")
        guard let input = CGImageSourceCreateWithData(bytes as CFData, nil) else { throw failure }
        let index = CGImageSourceGetPrimaryImageIndex(input)
        guard let info = CGImageSourceCopyPropertiesAtIndex(input, index, nil) as? [CFString: Any],
              let w = info[kCGImagePropertyPixelWidth] as? Int,
              let h = info[kCGImagePropertyPixelHeight] as? Int else { throw failure }
        let orientation = info[kCGImagePropertyOrientation] as? Int ?? 1
        guard ["heic", "heif"].contains(url.pathExtension.lowercased()) || orientation != 1 else { return url }
        var hash = SHA256()
        hash.update(data: Data(url.path.utf8))
        hash.update(data: bytes)
        let key = hash.finalize().map { String(format: "%02x", $0) }.joined()
        let folder = root.appendingPathComponent(".vite-cut/stills/\(key)", isDirectory: true)
        let png = folder.appendingPathComponent("image.png")
        let original = folder.appendingPathComponent("source.txt")
        let fm = FileManager.default
        try fm.createDirectory(at: folder, withIntermediateDirectories: true)
        guard folder.resolvingSymlinksInPath().path == folder.path else { throw failure }
        if fm.fileExists(atPath: png.path), (try? String(contentsOf: original, encoding: .utf8)) == url.path {
            return png
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: max(w, h)
        ]
        guard let frame = CGImageSourceCreateThumbnailAtIndex(input, index, options as CFDictionary),
              frame.width == (orientation >= 5 ? h : w), frame.height == (orientation >= 5 ? w : h) else { throw failure }
        let data = NSMutableData()
        guard let output = CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil) else { throw failure }
        CGImageDestinationAddImage(output, frame, nil)
        guard CGImageDestinationFinalize(output) else { throw failure }
        try (data as Data).write(to: png, options: .atomic)
        try url.path.write(to: original, atomically: true, encoding: .utf8)
        return png
    }
}

struct Source: Decodable, Identifiable {
    let id, path, kind: String
    var name: String
    let duration: Double?
    let width, height: Int?
    let hasAudio: Bool?
    var url: URL { URL(fileURLWithPath: path) }
    private var originalPath: String?
    var originalURL: URL { originalPath.map { URL(fileURLWithPath: $0) } ?? url }

    mutating func resolveOriginal(in root: URL) {
        let folder = url.deletingLastPathComponent()
        let stills = folder.deletingLastPathComponent()
        let owner = stills.deletingLastPathComponent().deletingLastPathComponent()
        let versioned = owner.deletingLastPathComponent().lastPathComponent == "DirectorDrafts"
            && UUID(uuidString: owner.lastPathComponent) != nil
            && stills.path == owner.appendingPathComponent(".vite-cut/stills").path
        guard kind == "image", url.lastPathComponent == "image.png",
              versioned || stills.path == root.appendingPathComponent(".vite-cut/stills").path,
              let original = try? String(contentsOf: folder.appendingPathComponent("source.txt"), encoding: .utf8),
              original.hasPrefix("/"), MediaFormat.kind(URL(fileURLWithPath: original)) == "image" else { return }
        originalPath = original
        name = originalURL.lastPathComponent
    }
}

struct Clip: Codable, Identifiable, Equatable {
    struct Gain: Codable, Equatable {
        let seconds, value: Double
    }
    let id, media, track, kind: String
    var start, sourceStart, duration, end: Double
    let muted: Bool?
    let volume: Double?
    var gainKeys: [Gain]?
}

struct Snapshot: Decodable {
    struct Settings: Decodable { let width, height, fps: Int }
    struct Track: Decodable { let id: String }
    struct Timeline: Decodable {
        let id: String
        let tracks: [Track]
        var clips: [Clip]
    }
    let project: Settings
    var timeline: Timeline
    var media: [Source]
    let canUndo, canRedo: Bool
    var clips: [Clip] { timeline.clips }
    var visualClips: [Clip] { clips.filter { $0.kind != "audio" } }
    var audioClips: [Clip] { clips.filter { $0.kind == "audio" } }
    var duration: Double { clips.map(\.end).max() ?? 0 }
    var format: CanvasFormat {
        CanvasFormat.allCases.first { $0.width == project.width && $0.height == project.height } ?? .portrait
    }
    func source(_ clip: Clip) -> Source? { media.first { $0.id == clip.media } }

    static func read(_ reply: [String: Any], root: URL) throws -> Snapshot {
        var value = try JSONDecoder().decode(Self.self, from: JSONSerialization.data(withJSONObject: reply))
        guard value.project.fps == 30, value.format.width == value.project.width,
              value.format.height == value.project.height,
              value.clips.allSatisfy({ ["video", "audio", "image"].contains($0.kind) && value.source($0)?.kind == $0.kind }),
              Set(value.visualClips.map(\.track)).count <= 1, Set(value.audioClips.map(\.track)).count <= 1,
              value.visualClips.isEmpty || value.audioClips.first?.track != value.visualClips.first?.track else {
            throw CutError("此草稿的画布或轨道暂不支持。")
        }
        for i in value.media.indices { value.media[i].resolveOriginal(in: root) }
        return value
    }
}

struct RecentDraft: Identifiable {
    let id: URL
    let modified: Date
    var title: String {
        (try? String(contentsOf: id.appendingPathComponent("title.txt"), encoding: .utf8)) ?? "未命名草稿"
    }

    static func list(in library: URL) -> [Self] {
        let folders = (try? FileManager.default.contentsOfDirectory(
            at: library, includingPropertiesForKeys: [.isSymbolicLinkKey])) ?? []
        return folders.compactMap { folder -> Self? in
            guard UUID(uuidString: folder.lastPathComponent) != nil,
                  (try? folder.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == false,
                  let date = try? folder.appendingPathComponent("draft/project.concat")
                    .resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate else { return nil }
            return Self(id: folder, modified: date)
        }.sorted { $0.modified > $1.modified }
    }
}

enum Edit {
    case append(String), split(Double), remove(Clip), mute(Clip), swap(Clip, Clip), shorten, undo, redo
    case splitClip(Clip, Double), volume(Clip, Double), trimEnd(Clip, Double)
}

// One process per draft. Only the engine's saved timeline drives the interface.
actor Draft {
    nonisolated let root: URL
    private let engine: Engine
    private let path: String
    private var exportJob: String?
    private(set) var revision = 0
    private var mutations = 0
    private var reviewing = false

    private init(root: URL, executable: URL) throws {
        self.root = root
        self.path = root.appendingPathComponent("draft").path
        self.engine = try Engine(root: root, executable: executable)
    }

    static func open(root: URL, executable: URL, create format: CanvasFormat? = nil) async throws -> (Draft, Snapshot) {
        let url = root.standardizedFileURL.resolvingSymlinksInPath()
        let draft = try Draft(root: url, executable: executable)
        do {
            let reply: [String: Any]
            if let format {
                reply = try await draft.engine.call("project_create", [
                    "location": url.path, "name": "draft",
                    "video": ["width": format.width, "height": format.height, "rateNum": 30, "rateDen": 1]
                ])
            } else {
                reply = try await draft.engine.call("project_open", ["path": draft.path])
            }
            return (draft, try await draft.decode(reply))
        } catch {
            await draft.engine.close()
            throw error
        }
    }

    // Open an editable branch in the user's library. Never attach the editor
    // to the versioned project that the director used as a revision baseline.
    static func openCopy(file: URL, library: URL, executable: URL) async throws -> (Draft, Snapshot) {
        let fm = FileManager.default
        let props = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        let settings = file.deletingLastPathComponent().appendingPathComponent("concat.json")
        let info = try settings.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        guard file.isFileURL, file.lastPathComponent == "project.concat",
              props.isRegularFile == true, props.isSymbolicLink != true,
              info.isRegularFile == true, info.isSymbolicLink != true else {
            throw CutError("请选择导演草稿中的 project.concat 文件。")
        }
        let root = library.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let destination = root.appendingPathComponent("draft", isDirectory: true)
        try fm.createDirectory(at: destination, withIntermediateDirectories: true)
        do {
            try fm.copyItem(at: settings, to: destination.appendingPathComponent("concat.json"))
            try fm.copyItem(at: file, to: destination.appendingPathComponent("project.concat"))
            try "导演草稿 · 副本".write(to: root.appendingPathComponent("title.txt"), atomically: true, encoding: .utf8)
            return try await open(root: root, executable: executable)
        } catch {
            try? fm.removeItem(at: root)
            throw error
        }
    }

    func close() async {
        _ = try? await engine.call("project_close", ["path": path, "save": false])
        await engine.close()
    }

    func snapshot() async throws -> Snapshot {
        try await decode(engine.call("timeline_read", ["path": path]))
    }

    // Prevent actor reentrancy from racing a disk copy with an unfinished save.
    func beginReview() throws {
        guard !reviewing, mutations == 0, exportJob == nil else { throw CutError("请等待草稿保存或导出完成。") }
        reviewing = true
    }

    func endReview() { reviewing = false }

    private func beginMutation() throws {
        guard !reviewing else { throw CutError("正在核对草稿副本，请稍后再编辑。") }
        mutations += 1
    }

    func projectDocument() async throws -> [String: Any] {
        let reply = try await engine.call("project_get", ["path": path])
        guard let project = reply["project"] as? [String: Any] else { throw CutError("无法核对草稿文档。") }
        return project
    }

    func compositePreview(frame: Int) async throws -> Data {
        guard frame >= 0 else { throw CutError("预览位置无效。") }
        let time = Double(frame) / 30
        let state = try await snapshot()
        guard time < state.duration else { throw CutError("预览位置超出时间线。") }
        let reply = try await engine.call("preview_frame", ["path": path, "time": time,
            "width": state.project.width / 6, "height": state.project.height / 6])
        guard let png = reply["png"] as? Data, let actual = reply["time"] as? Double,
              abs(actual - time) < 0.0001 else { throw CutError("预览回读位置不符。") }
        return png
    }

    // MCP's summary rounds seconds to four places. An append at 1.0333 instead
    // of 31/30 can overlap by one tick and send the next clip to a new track.
    private func decode(_ reply: [String: Any]) async throws -> Snapshot {
        var state = try Snapshot.read(reply, root: root)
        guard !state.clips.isEmpty else { return state }
        let document = try await engine.call("project_get", ["path": path])
        let project = document["project"] as? [String: Any]
        let items = project?["items"] as? [String: [String: Any]]
        let rate = 705_600_000.0
        for i in state.timeline.clips.indices {
            let id = state.timeline.clips[i].id
            guard let item = items?[id], let ticks = item["len"] as? Double else {
                throw CutError("无法读取片段时长，请重新打开草稿。")
            }
            let start = item["start"] as? Double ?? 0
            if let sound = item["sound"] as? [String: Any],
               let volume = sound["volume"] as? [String: Any],
               let keys = volume["keys"] as? [[String: Any]] {
                let offset = item["offset"] as? Double ?? 0
                state.timeline.clips[i].gainKeys = try keys.map { key in
                    guard let at = key["at"] as? Double, let value = key["value"] as? Double else {
                        throw CutError("无法读取音量关键帧。")
                    }
                    return Clip.Gain(seconds: (at - offset) / rate, value: value)
                }
            }
            // A replacement can change the linear source origin while
            // retaining the clip's content offset and its volume keys.
            let content = item["content"] as? [String: Any]
            let media = content?["media"] as? [String: Any]
            let time = media?["time"] as? [String: Any]
            let linear = time?["linear"] as? [String: Any]
            let source = (item["offset"] as? Double ?? 0) + (linear?["src_in"] as? Double ?? 0)
            if (time == nil || (linear != nil && linear?["speed"] == nil)),
               abs(source / rate - state.timeline.clips[i].sourceStart) < 0.0001 {
                state.timeline.clips[i].sourceStart = source / rate
            }
            state.timeline.clips[i].start = start / rate
            state.timeline.clips[i].duration = ticks / rate
            state.timeline.clips[i].end = (start + ticks) / rate
        }
        return state
    }

    private func saved(_ reply: [String: Any], guardSave: Engine.WriteGuard? = nil) async throws -> Snapshot {
        let state = try await decode(reply)
        _ = try await engine.call("project_save", ["path": path], guardWrite: guardSave)
        revision += 1
        return state
    }

    func add(_ files: [URL]) async throws -> Snapshot {
        try beginMutation()
        defer { mutations -= 1 }
        var state = try await snapshot()
        var ids = [String]()
        for file in files {
            let original = file.standardizedFileURL.resolvingSymlinksInPath()
            guard original.isFileURL, let kind = MediaFormat.kind(original),
                  try original.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
                throw CutError("请选择支持的视频、图片或音频文件。")
            }
            let url = try MediaFormat.prepare(original, in: root)
            if let existing = state.media.first(where: { $0.path == url.path }) {
                ids.append(existing.id)
            } else {
                let reply = try await engine.call("media_import", ["path": path, "file": url.path])
                state = try .read(reply, root: root)
                guard let item = state.media.first(where: { $0.id == reply["createdId"] as? String }),
                      item.kind == kind, kind == "image" || (item.duration ?? 0) > 0 else {
                    throw CutError("无法读取素材「\(original.lastPathComponent)」。")
                }
                ids.append(item.id)
            }
        }
        // Restore precise clip boundaries after decoding the last media_import summary.
        if !state.clips.isEmpty { state = try await snapshot() }
        return try await append(ids, to: state)
    }

    private func append(_ ids: [String], to state: Snapshot) async throws -> Snapshot {
        guard !ids.isEmpty else { return state }
        let tracks = state.timeline.tracks.reversed().map(\.id)
        let visual = state.visualClips, audio = state.audioClips
        // Existing video-only drafts may use the bottom track. Keep that lane.
        guard let soundLane = audio.first?.track ?? tracks.first(where: { $0 != visual.first?.track }),
              let pictureLane = visual.first?.track ?? tracks.first(where: { $0 != soundLane }) else {
            throw CutError("当前草稿没有足够的轨道。")
        }
        var commands: [[String: Any]] = [
            ["op": "setTimelineLinkage", "timelineId": state.timeline.id, "on": false]
        ]
        for (isAudio, track, clips) in [(false, pictureLane, visual), (true, soundLane, audio)] {
            let sequence = ids.filter { id in
                (state.media.first { $0.id == id }?.kind == "audio") == isAudio
            }
            if !sequence.isEmpty {
                commands.append(["op": "addClipsInSequence", "trackId": track,
                                 "mediaIds": sequence, "start": clips.last?.end ?? 0])
            }
        }
        return try await apply(["op": "batch", "commands": commands])
    }

    private func apply(_ command: [String: Any]) async throws -> Snapshot {
        try await saved(engine.call("edit_apply", ["path": path, "command": command]))
    }

    func edit(_ edit: Edit, guardSplit: Engine.WriteGuard? = nil,
              guardSave: Engine.WriteGuard? = nil) async throws -> Snapshot {
        try beginMutation()
        defer { mutations -= 1 }
        switch edit {
        case .undo, .redo:
            let method: String
            if case .undo = edit { method = "edit_undo" } else { method = "edit_redo" }
            return try await saved(engine.call(method, ["path": path]))
        case .append(let id):
            return try await append([id], to: snapshot())
        case .split(let seconds):
            let state = try await snapshot()
            let t = (seconds * 30).rounded() / 30
            guard let clip = (state.visualClips + state.audioClips).first(where: { t > $0.start && t < $0.end }) else {
                throw CutError("请将播放头移到片段内部。")
            }
            return try await self.edit(.splitClip(clip, t))
        case .splitClip(let clip, let seconds):
            let t = (seconds * 30).rounded() / 30
            guard t >= clip.start + 1.0 / 60, t <= clip.end - 1.0 / 60 else {
                throw CutError("请将播放头移到所选片段内部。")
            }
            let command: [String: Any] = ["op": "splitClips", "clipIds": [clip.id], "time": t]
            let reply = try await engine.call("edit_apply", ["path": path, "command": command], guardWrite: guardSplit)
            return try await saved(reply, guardSave: guardSave)
        case .volume(let clip, let gain):
            guard clip.kind != "image", (0...1).contains(gain) else { throw CutError("音量应在 0% 到 100% 之间。") }
            return try await apply(["op": "updateClip", "clipId": clip.id, "patch": ["volume": gain]])
        case .trimEnd(let clip, let duration):
            let length = (duration * 30).rounded() / 30
            guard length.isFinite, length >= 1.0 / 30,
                  clip.kind == "image" || duration <= clip.duration else { throw CutError("片段时长超出可用范围。") }
            let state = try await snapshot()
            let delta = (clip.kind == "image" ? length : min(length, clip.duration)) - clip.duration
            let commands: [[String: Any]] = [
                ["op": "setTimelineLinkage", "timelineId": state.timeline.id, "on": false],
                ["op": "trimClip", "clipId": clip.id, "edge": "end", "delta": delta, "ripple": true]
            ]
            return try await apply(["op": "batch", "commands": commands])
        case .remove(let clip):
            return try await apply(["op": "removeClips", "clipIds": [clip.id], "ripple": true])
        case .mute(let clip):
            return try await apply(["op": "updateClip", "clipId": clip.id, "patch": ["muted": clip.muted != true]])
        case .swap(let left, let right):
            guard left.track == right.track, abs(left.end - right.start) < 0.001 else {
                throw CutError("只能交换同一轨道上的相邻片段。")
            }
            let moves: [[String: Any]] = [
                ["clipId": right.id, "start": left.start],
                ["clipId": left.id, "start": left.start + right.duration]
            ]
            return try await apply(["op": "moveClips", "moves": moves])
        case .shorten:
            let state = try await snapshot()
            let pictures = state.visualClips
            let pictureEnd = pictures.last?.end ?? 0
            let limit = pictures.isEmpty ? 30 : min(30, pictureEnd)
            var commands = pictureEnd > 30 ? try Self.shortCut(pictures) : []
            // Keep the audio continuous, ending at the last picture without a black tail.
            let beyond = state.audioClips.filter { $0.start >= limit }.map(\.id)
            if !beyond.isEmpty { commands.append(["op": "removeClips", "clipIds": beyond]) }
            if let tail = state.audioClips.first(where: { $0.start < limit && $0.end > limit }) {
                commands.append(["op": "trimClip", "clipId": tail.id, "edge": "end", "delta": limit - tail.end])
            }
            if commands.isEmpty { return state }
            return try await apply(["op": "batch", "commands": commands])
        }
    }

    // Share 900 frames fairly. A short shot gives its unused frames to longer shots.
    // Keep the start of each clip and apply the whole change as one undoable edit.
    static func shortCut(_ clips: [Clip]) throws -> [[String: Any]] {
        let capacities = clips.map { Int(($0.duration * 30 + 0.000001).rounded(.down)) }
        guard clips.count <= 900, capacities.allSatisfy({ $0 > 0 }), capacities.reduce(0,+) >= 900 else {
            throw CutError("需要至少 30 秒的完整画面，每段至少一帧，最多 900 段。")
        }
        var frames = Array(repeating: 0, count: clips.count)
        var remaining = 900
        while remaining > 0 {
            for i in frames.indices where frames[i] < capacities[i] && remaining > 0 {
                frames[i] += 1
                remaining -= 1
            }
        }
        var commands = [[String: Any]](), moves = [[String: Any]]()
        var cursor = 0
        for (i, clip) in clips.enumerated() {
            let delta = Double(frames[i]) / 30 - clip.duration
            if delta < -0.0000001 {
                commands.append(["op": "trimClip", "clipId": clip.id, "edge": "end", "delta": delta])
            }
            moves.append(["clipId": clip.id, "start": Double(cursor) / 30])
            cursor += frames[i]
        }
        commands.append(["op": "moveClips", "moves": moves])
        return commands
    }

    // Only invoked on a new branch. Restrict the plan to the just-imported
    // clip order, integer frames, original tracks and source bounds.
    func assemble(_ plan: [(start: Int, offset: Int, length: Int)]) async throws -> Snapshot {
        try beginMutation()
        defer { mutations -= 1 }
        let state = try await snapshot()
        let rows = state.visualClips + state.audioClips
        guard rows.count == plan.count, !state.visualClips.isEmpty else { throw CutError("素材与试剪方案不一致。") }
        var cursor = 0, audioCursor = 0
        var commands = [[String: Any]](), moves = [[String:Any]]()
        for (clip, p) in zip(rows, plan) {
            let audio = clip.kind == "audio"
            guard p.start == (audio ? audioCursor : cursor), (1...9000).contains(p.length),
                  p.offset >= 0, p.offset <= 86400 * 30, p.start + p.length <= (audio ? cursor : 9000),
                  Double(p.offset + p.length) <= clip.duration * 30 + 0.0001 else {
                throw CutError("试剪区间超出原片或时间线范围。")
            }
            let delta = Double(p.offset + p.length) / 30 - clip.duration
            if delta < -0.0000001 {
                commands.append(["op":"trimClip", "clipId":clip.id, "edge":"end", "delta":delta])
            }
            if p.offset > 0 {
                commands.append(["op":"trimClip", "clipId":clip.id, "edge":"start", "delta":Double(p.offset)/30])
            }
            if audio && !state.visualClips.isEmpty {
                commands.append(["op":"updateClip","clipId":clip.id,"patch":["volume":0.35]])
            }
            moves.append(["clipId":clip.id, "start":Double(p.start)/30])
            if audio { audioCursor += p.length } else { cursor += p.length }
        }
        commands.append(["op":"moveClips", "moves":moves])
        let next = try await apply(["op":"batch","commands":commands])
        let after = next.visualClips + next.audioClips
        guard after.map(\.id) == rows.map(\.id), zip(after, plan).allSatisfy({ c,p in
            abs(c.start*30 - Double(p.start)) < 0.001 && abs(c.sourceStart*30 - Double(p.offset)) < 0.001 &&
            abs(c.duration*30 - Double(p.length)) < 0.001
        }) else { throw CutError("试剪回读与方案不一致，原草稿未变。") }
        return next
    }

    func export(to destination: URL, stage: @Sendable (String) async -> Void = { _ in },
                progress: @Sendable (Double) async -> Void) async throws {
        try beginMutation()
        defer { mutations -= 1 }
        let files = FileManager.default
        guard !files.fileExists(atPath: destination.path) else {
            throw CutError("已存在同名文件，请换一个文件名以保留原件。")
        }
        let temp = root.appendingPathComponent(UUID().uuidString + ".mp4")
        await stage("正在启动导出")
        let reply = try await engine.call("export_start", ["path": path, "output": temp.path, "codec": "h264"])
        guard let job = reply["job"] as? String else { throw CutError("没有收到导出任务编号。") }
        exportJob = job
        defer { exportJob = nil }
        while true {
            let status = try await engine.call("export_status", ["job": job])
            switch status["state"] as? String {
            case "done":
                await stage("渲染完成，尚未移到目标位置")
                // moveItem refuses to replace an existing file, including another source.
                do { try files.moveItem(at: temp, to: destination) }
                catch { throw CutError("成片已保存在 \(temp.path)\n\(error.localizedDescription)") }
                return
            case "cancelled":
                throw CancellationError()
            case "running":
                await progress(status["fraction"] as? Double ?? 0)
                try await Task.sleep(for: .milliseconds(250))
            default:
                let error = status["error"] as? [String: Any]
                let code = (error?["code"] as? String).flatMap {
                    $0.range(of: "^[A-Za-z0-9_-]{1,48}$", options: .regularExpression) != nil ? $0 : nil
                }
                await stage("渲染失败" + (code.map { " · " + $0 } ?? ""))
                throw CutError(error?["message"] as? String ?? "导出失败，请检查可用空间与媒体文件。")
            }
        }
    }

    func cancelExport() async throws {
        guard let job = exportJob else { return }
        _ = try await engine.call("export_cancel", ["job": job])
    }
}
