import SwiftUI
import UniformTypeIdentifiers
import AVFoundation
import ImageIO

@MainActor
final class Editor: ObservableObject {
    let library: URL
    let executable: URL
    let playback = Playback()
    let dive: DiveSession
    let diveEnabled: Bool
    let storyEnabled: Bool
    @Published private(set) var story: StorySession?
    @Published private(set) var storyTrial: StoryTrial?
    @Published var storyManual = false
    @Published private(set) var showDive = false
    let account: ModelAccount
    @Published var board: DirectorSession?
    @Published var showDirector = false
    @Published var settings = false
    @Published var parentDraft: RecentDraft?
    @Published var trial: CutRecord?
    var directing: Bool { board?.working == true || board?.packet != nil || story?.working == true || story?.packet != nil }
    @Published private(set) var draft: Draft?
    @Published private(set) var state: Snapshot?
    @Published private(set) var recent = [RecentDraft]()
    @Published private(set) var title = ""
    @Published private(set) var busy: String?
    @Published private(set) var progress: Double?
    @Published private(set) var output: URL?
    @Published var format = CanvasFormat.portrait
    @Published var problem: String?
    @Published var selected: String? {
        didSet { if showDive && !dive.paused && oldValue != selected { dive.invalidate(); dive.mic.stop() } }
    }
    @Published var analysis: AnalysisTarget?
    var clips: [Clip] { state?.clips ?? [] }
    var selection: Clip? { clips.first { $0.id == selected } }
    var lane: [Clip] { (selection?.kind == "audio" ? state?.audioClips : state?.visualClips) ?? [] }
    var index: Int? { lane.firstIndex { $0.id == selected } }
    var manualEditingAllowed: Bool { !storyEnabled || storyManual }
    var exportAllowed: Bool { manualEditingAllowed || storyTrial != nil }
    var isBusy: Bool { busy != nil }

    init(library: URL = URL.applicationSupportDirectory.appendingPathComponent("vite-cut/Drafts"),
         executable: URL = Bundle.main.resourceURL!.appendingPathComponent("engine/bin/vite-cut-engine"),
         account: ModelAccount? = nil, diveResources: URL? = nil,
         storyEnabled: Bool = Bundle.main.object(forInfoDictionaryKey:"ViteStoryBuild") as? Bool == true) {
        self.storyEnabled = storyEnabled
        self.diveEnabled = storyEnabled || diveResources != nil || Bundle.main.object(forInfoDictionaryKey:"ViteDiveDevelopment") as? Bool == true
        self.dive = DiveSession(resources:diveResources ?? Bundle.main.resourceURL!)
        self.account = account ?? ModelAccount()
        self.library = library
        self.executable = executable
        recent = RecentDraft.list(in: library)
        playback.onEvent = { [weak self] event in
            guard let self, self.showDive else { return }
            self.dive.playbackEvent(event,editor:self)
        }
    }

    func toggleDive() {
        if showDive { dive.end(); showDive = false }
        else if diveEnabled && draft != nil && !isBusy {
            showDive = true
            focusDiveSource()
            dive.begin(self)
        }
    }

    func focusDiveSource() {
        guard showDive, showDirector, let source = board?.focused, selection?.media != source else { return }
        let matches = clips.filter { $0.media == source }
        // Duplicate occurrences must be disambiguated by selecting a timeline clip.
        selected = matches.count == 1 ? matches[0].id : nil
    }

    func perform(_ label: String, keepDive: Bool = false, action: @escaping @MainActor () async throws -> Void) {
        guard !isBusy, !directing, analysis == nil else { return }
        if showDive && !keepDive { dive.resetPlayback(); dive.invalidate(); dive.mic.stop() }
        playback.pause()
        busy = label
        output = nil
        Task {
            defer { busy = nil; progress = nil }
            do { try await action() }
            catch is CancellationError { return }
            catch { problem = error.localizedDescription }
        }
    }

    private func load(_ snapshot: Snapshot?, at t: Double = 0, select id: String? = nil) async {
        if let snapshot, let root = draft?.root {
            if board?.folder != root || Set(snapshot.media.map(\.id)) != Set(board?.sources.map(\.id) ?? []) {
                let session = DirectorSession(folder:root, snapshot:snapshot,scout:Scout(resources:dive.resources))
                board = session
                if storyEnabled {
                    storyTrial = StoryTrial.read(root)
                    story = storyTrial == nil ? StorySession(board:session,resources:dive.resources) : nil
                }
                trial = (try? Data(contentsOf:root.appendingPathComponent(CutRecord.file))).flatMap {
                    try? JSONDecoder().decode(CutRecord.self,from:$0)
                }
            }
            let link = root.appendingPathComponent("director-parent.txt")
            let parent = try? String(contentsOf:link, encoding:.utf8)
            parentDraft = RecentDraft.list(in:library).first { $0.id.lastPathComponent == parent }
        } else {
            if showDive { toggleDive() }
            board = nil; parentDraft = nil; trial = nil; showDirector = false
            story = nil; storyTrial = nil; storyManual = false
        }
        state = snapshot
        recent = RecentDraft.list(in: library)
        if let snapshot { format = snapshot.format }
        selected = clips.first { $0.id == id }?.id ?? clip(at: t)?.id
        let segments: [PlaybackSegment] = clips.compactMap { clip in
            guard let source = snapshot?.source(clip) else { return nil }
            return PlaybackSegment(url: source.url, start: clip.start, sourceStart: clip.sourceStart,
                                   duration: clip.duration, muted: clip.muted == true,
                                   kind: clip.kind, volume: clip.volume ?? 1, gainKeys: clip.gainKeys ?? [])
        }
        await playback.load(segments, size: format.size, at: t)
    }

    func home() {
        perform("正在关闭草稿") { [self] in
            if showDive { toggleDive() }
            await draft?.close()
            draft = nil
            title = ""
            await load(nil)
        }
    }

    func open(_ item: RecentDraft, director: Bool = false) {
        perform("正在打开草稿") { [self] in
            if showDive { toggleDive() }
            let (session, saved) = try await Draft.open(root: item.id, executable: executable)
            await draft?.close()
            draft = session
            title = item.title
            showDirector = director
            await load(saved)
            if storyEnabled {
                storyManual = false
                showDirector = storyTrial == nil
                if storyTrial != nil { beginStoryReview() }
            }
        }
    }

    func openDirectorDraft() {
        let panel = NSOpenPanel()
        panel.title = "选择导演草稿的 project.concat 文件"
        panel.prompt = "打开副本"
        panel.allowedContentTypes = [UTType(filenameExtension: "concat") ?? .data]
        guard panel.runModal() == .OK, let file = panel.url else { return }
        perform("正在打开导演草稿副本") { [self] in
            if showDive { toggleDive() }
            let (session, saved) = try await Draft.openCopy(file: file, library: library, executable: executable)
            await draft?.close()
            draft = session
            showDirector = false
            title = "导演草稿 · 副本"
            await load(saved)
            if storyEnabled { showDirector = true; storyManual = false }
        }
    }

    func rename(_ text: String) {
        guard let draft else { return }
        let name = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return }
        do {
            try name.write(to: draft.root.appendingPathComponent("title.txt"), atomically: true, encoding: .utf8)
            title = name
        } catch { problem = error.localizedDescription }
    }

    func chooseMedia() {
        guard !isBusy, !directing, analysis == nil else { return }
        playback.pause()
        let panel = NSOpenPanel()
        panel.title = "添加视频、图片和音频"
        panel.prompt = "导入"
        panel.allowedContentTypes = MediaFormat.extensions.compactMap { UTType(filenameExtension: $0) }
        panel.allowsMultipleSelection = true
        if panel.runModal() == .OK { add(panel.urls) }
    }

    func add(_ files: [URL]) {
        guard let first = files.first else { return }
        if storyTrial != nil && !storyManual {
            problem = "请回编剧添加素材，或在精细剪辑中修改这份副本。"
            return
        }
        let oldSources = Set(story?.sources.map(\.id) ?? [])
        let fresh = draft == nil
        perform("正在导入 \(files.count) 个素材") { [self] in
            for url in files {
                guard url.isFileURL, let kind = MediaFormat.kind(url),
                      try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else {
                    throw CutError("不支持「\(url.lastPathComponent)」。可用格式为 \(MediaFormat.extensions.joined(separator: "、"))。")
                }
                if kind == "image" {
                    guard let image = CGImageSourceCreateWithURL(url as CFURL, nil), CGImageSourceGetCount(image) > 0 else {
                        throw CutError("无法读取图片「\(url.lastPathComponent)」。")
                    }
                } else {
                    let asset = AVURLAsset(url: url)
                    let type: AVMediaType = kind == "audio" ? .audio : .video
                    guard try await asset.load(.isPlayable), try await !asset.loadTracks(withMediaType: type).isEmpty else {
                        throw CutError("无法在 Mac 上播放「\(url.lastPathComponent)」，请检查素材格式。")
                    }
                }
            }
            if draft == nil {
                let root = library.appendingPathComponent(UUID().uuidString, isDirectory: true)
                let (session, _) = try await Draft.open(root: root, executable: executable, create: format)
                draft = session
                rename(first.deletingPathExtension().lastPathComponent)
            }
            let old = Set(clips.map(\.id))
            try await change { try await $0.add(files) } position: { updated in
                let clip = (updated.visualClips + updated.audioClips).first { !old.contains($0.id) }
                return (clip?.start ?? 0, clip?.id)
            }
            if fresh {
                showDirector = true; storyManual = false
                if let story, let first = story.sources.first(where:{ $0.kind == "video" }) ?? story.sources.first(where:{ $0.kind == "image" }),
                   let width = first.width, let height = first.height, width > 0, height > 0 {
                    story.format = width == height ? .square : width > height ? .landscape : .portrait
                }
            } else if !storyManual, let story {
                let new = Set(story.sources.map(\.id)).subtracting(oldSources)
                showDirector = true
                if !new.isEmpty { story.scan(story.scope.union(new),transcribe:story.transcribe) }
            }
        }
    }

    func storyWriting() {
        guard !isBusy, !directing else { return }
        playback.pause()
        if showDive { toggleDive() }
        if storyTrial != nil, let parentDraft { open(parentDraft,director:true); return }
        guard story != nil else { problem = "找不到原稿，仍可在当前副本里精细剪辑。"; return }
        storyManual = false
        showDirector = true
    }

    func showManualCut() {
        guard !isBusy, !directing else { return }
        playback.pause()
        if showDive { toggleDive() }
        storyManual = true
        showDirector = false
    }

    func exitManualCut() {
        guard !isBusy, !directing else { return }
        playback.pause()
        if showDive { toggleDive() }
        storyManual = false
        if storyTrial != nil { beginStoryReview() }
        else { showDirector = story?.confirmed == nil }
    }

    private func beginStoryReview() {
        showDive = true
        dive.begin(self)
    }

    func makeStoryTrial() {
        guard !isBusy, !directing, storyEnabled, !showDirector, !storyManual,
              let parent = draft, let snapshot = state else { return }
        do {
            let request: StoryRecipe
            if let story, story.folder == parent.root {
                request = try StoryRecipe(story)
                story.save()
            } else if let storyTrial {
                request = try StoryRecipe(storyTrial,snapshot:snapshot,current:parent.root)
            } else { return }
            perform("正在按故事生成试剪副本") { [self] in
                let root = library.appendingPathComponent(UUID().uuidString,isDirectory:true)
                let (copy,ready) = try await request.render(root:root,executable:executable)
                if showDive { toggleDive() }
                await parent.close()
                draft = copy
                title = RecentDraft(id:root,modified:Date()).title
                await load(ready)
                beginStoryReview()
                playback.toggle()
            }
        } catch { problem = error.localizedDescription }
    }

    // On an interrupted or rejected edit, reload the last durable state. Never retry a write.
    private func change(_ operation: (Draft) async throws -> Snapshot,
                        position: (Snapshot) -> (Double, String?)) async throws {
        guard let session = draft else { return }
        do {
            let updated = try await operation(session)
            let (t, id) = position(updated)
            await load(updated, at: t, select: id)
        } catch {
            await session.close()
            if let (reopened, saved) = try? await Draft.open(root: session.root, executable: executable) {
                draft = reopened
                await load(saved, at: playback.time)
            } else {
                draft = nil
                await load(nil)
            }
            throw error
        }
    }

    func edit(_ command: Edit) {
        guard manualEditingAllowed else { return }
        perform("正在保存") { [self] in
            let t = playback.time
            try await change { try await $0.edit(command) } position: { next in
                switch command {
                case .append(let id):
                    let new = next.clips.last { $0.media == id }
                    return (new?.start ?? 0, new?.id)
                case .shorten: return (0, nil)
                case .remove(let clip): return (min(clip.start, next.duration), nil)
                case .swap: return (next.clips.first { $0.id == selected }?.start ?? 0, selected)
                case .mute, .volume, .trimEnd: return (min(next.duration, t), selected)
                case .splitClip(let clip, let at):
                    let cut = (at * 30).rounded() / 30
                    return (cut, next.clips.first { $0.track == clip.track && abs($0.start - cut) < 0.001 }?.id)
                case .split(let at): return ((at * 30).rounded() / 30, nil)
                default: return (min(t, next.duration), nil)
                }
            }
        }
    }

    func clip(at t: Double, audio: Bool = false) -> Clip? {
        guard let state else { return nil }
        let lanes = audio ? state.audioClips + state.visualClips : state.visualClips + state.audioClips
        return lanes.first { $0.start <= t + 0.0001 && $0.end > t + 0.0001 }
            ?? lanes.first { abs($0.end - t) < 0.0002 }
    }

    func seek(_ time: Double, audio: Bool? = nil) {
        if showDive { dive.resetPlayback(); dive.invalidate(); dive.mic.stop() }
        playback.pause()
        playback.seek(time)
        selected = clip(at: playback.time, audio: audio ?? (selection?.kind == "audio"))?.id
    }

    func analyze(_ item: Source, clip: Clip? = nil) {
        guard let draft, !isBusy, !directing else { return }
        if showDive { dive.pause() }
        playback.pause()
        analysis = AnalysisTarget(source: item, clip: clip, folder: draft.root)
    }

    var canPreviewWithDive: Bool {
        showDive && !dive.paused && dive.capture.source == .player
    }

    func tryCut(previewWithDive: Bool = false) {
        guard let board, board.complete, board.assembly.canCreate, let parent = draft else { return }
        let cuts = board.assembly.rows.filter(\.use)
        perform("正在生成可编辑的试剪副本") { [self] in
            let preview = previewWithDive && canPreviewWithDive
            // End the old grant. Keep the panel paused during creation so a
            // stop, screen lock or window closure can revoke the new request.
            if preview { dive.end() }
            else if showDive { toggleDive() }
            let request = dive.epoch
            try await DirectorSession.verify(board.chosen, digests:board.fingerprintMap)
            let root = library.appendingPathComponent(UUID().uuidString, isDirectory:true)
            let (copy, _) = try await Draft.open(root:root, executable:executable, create:format)
            do {
                _ = try await copy.add(cuts.map { $0.source.url })
                let ready = try await copy.assemble(cuts.map { ($0.start, $0.offset, $0.length) })
                let receipt = CutRecord(board:board,snapshot:ready)
                try JSONEncoder().encode(receipt).write(to:root.appendingPathComponent(CutRecord.file),options:.atomic)
                let name = title + " · 试剪 " + Date().formatted(date:.omitted, time:.standard)
                try name.write(to:root.appendingPathComponent("title.txt"), atomically:true, encoding:.utf8)
                try parent.root.lastPathComponent.write(to:root.appendingPathComponent("director-parent.txt"), atomically:true, encoding:.utf8)
                await parent.close()
                draft = copy
                title = name
                showDirector = false
                await load(ready)
                if preview && showDive && request == dive.epoch {
                    dive.begin(self)
                    playback.toggle()
                }
            } catch {
                await copy.close()
                try? FileManager.default.removeItem(at:root)
                throw error
            }
        }
    }

    func move(_ by: Int) {
        guard let index, lane.indices.contains(index + by) else { return }
        edit(.swap(lane[min(index, index + by)], lane[max(index, index + by)]))
    }

    func exportVideo() {
        guard exportAllowed else { return }
        guard let draft, !clips.isEmpty, !isBusy, !directing, analysis == nil else { return }
        playback.pause()
        let panel = NSSavePanel()
        panel.title = "导出 MP4"
        panel.prompt = "导出"
        panel.allowedContentTypes = [.mpeg4Movie]
        panel.nameFieldStringValue = title.replacingOccurrences(of: "/", with: "-") + "-剪辑.mp4"
        panel.message = "H.264  ·  \(format.width) × \(format.height)  ·  30 fps    请使用新的文件名"
        guard panel.runModal() == .OK, let destination = panel.url else { return }
        perform("正在导出 MP4") { [self] in
            recordExport("正在检查导出目标")
            do {
                try await draft.export(to: destination, stage: { [weak self] stage in
                    await self?.recordExport(stage)
                }) { [weak self] fraction in
                    await self?.update(fraction)
                }
            } catch {
                if showDive {
                    if error is CancellationError { dive.export("导出已取消") }
                    else if !dive.exportStatus.hasPrefix("渲染失败") {
                        dive.export(dive.exportStatus + " · 导出中断，未确认完成")
                    }
                }
                throw error
            }
            output = destination
            if showDive {
                let asset = AVURLAsset(url:destination)
                let readable = (try? await asset.load(.isPlayable)) == true
                dive.export(readable ? "文件已移到目标位置，可播放" : "文件已移到目标位置，尚未证实可播放")
            }
        }
    }

    private func recordExport(_ stage: String) {
        if showDive { dive.export(stage) }
    }
    private func update(_ value: Double) {
        progress = min(1, max(0, value))
        recordExport("正在渲染 \(Int((progress ?? 0)*100))%")
    }

    func cancel() {
        Task {
            do { try await draft?.cancelExport() }
            catch { problem = error.localizedDescription }
        }
    }
}
