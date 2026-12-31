import SwiftUI
import AVFoundation

/// Only the runner's generated media, private draft library and hidden windows.
@main @MainActor struct StorySmoke {
    static func main() async {
        do {
            let report = try await run()
            let bytes = try JSONSerialization.data(withJSONObject:report,options:.sortedKeys)
            print(String(decoding:bytes,as:UTF8.self))
        } catch {
            FileHandle.standardError.write(Data("故事验收失败 \(error.localizedDescription)\n".utf8))
            exit(1)
        }
    }

    static func run() async throws -> [String:Any] {
        _ = NSApplication.shared
        let args = CommandLine.arguments
        guard args.count == 4 else { throw CutError("需要 resources、dir 和 dialogue.mov。") }
        let resources = URL(fileURLWithPath:args[1],isDirectory:true)
        let dir = URL(fileURLWithPath:args[2],isDirectory:true)
        let movie = URL(fileURLWithPath:args[3]).standardizedFileURL.resolvingSymlinksInPath()
        let cards = try ModelCards.read(resources.appendingPathComponent("model-cards.json"))
        let account = ModelAccount(directory:ModelDirectory(folder:dir,bundled:cards),saved:false)
        let editor = Editor(library:dir.appendingPathComponent(UUID().uuidString),
                            executable:resources.appendingPathComponent("engine/bin/vite-cut-engine"),
                            account:account,diveResources:resources,storyEnabled:true)
        editor.playback.player.isMuted = true
        var checks = [String]()
        func check(_ key: String, _ condition: Bool) throws {
            guard condition else { throw CutError("StorySmoke.\(key)") }
            checks.append(key)
        }
        func wait() async throws {
            let deadline = ContinuousClock.now + .seconds(90)
            while editor.isBusy {
                guard ContinuousClock.now < deadline else { throw CutError("等待编辑任务超时。") }
                try await Task.sleep(for:.milliseconds(40))
            }
            if let message = editor.problem ?? editor.playback.errorMessage { throw CutError(message) }
        }
        func reviewed(_ story: StorySession) async throws {
            story.start()
            await story.task?.value
            guard story.ready else { throw CutError("审片未完成。\(story.message)") }
        }
        func render(_ name: String, width: CGFloat = 1230, height: CGFloat = 784,
                    reader: StoryReader? = nil, during: (@MainActor () async throws -> Void)? = nil) async throws {
            let bounds = CGRect(x:0,y:0,width:width,height:height)
            let root = reader.map { AnyView($0) } ?? AnyView(Studio(editor:editor))
            let host = NSHostingView(rootView:root.preferredColorScheme(.dark))
            let window = NSWindow(contentRect:bounds,styleMask:.borderless,backing:.buffered,defer:false)
            window.isReleasedWhenClosed = false
            window.appearance = NSAppearance(named:.darkAqua)
            window.contentView = host
            host.frame = bounds
            defer { window.close() }
            window.display()
            try await during?()
            try await Task.sleep(for:.milliseconds(650))
            host.layoutSubtreeIfNeeded()
            guard let rep = host.bitmapImageRepForCachingDisplay(in:host.bounds) else { throw CutError(name) }
            host.cacheDisplay(in:host.bounds,to:rep)
            guard let data = rep.representation(using:.png,properties:[:]) else { throw CutError(name) }
            try data.write(to:dir.appendingPathComponent(name+".png"),options:.atomic)
        }
        func document(_ root: URL) throws -> [Data] {
            try ["project.concat","concat.json"].map { try Data(contentsOf:root.appendingPathComponent("draft/"+$0)) }
        }
        try StoryPlanChecks.run()
        checks.append("plan")
        editor.add(["a.mp4","b.mp4","still.png","bed.wav"].map { dir.appendingPathComponent($0) } + [movie])
        try await wait()
        guard let original = editor.draft?.root, let initial = editor.state, let story = editor.story,
              let speech = initial.media.first(where:{ $0.url == movie }) else { throw CutError("原稿未载入。") }
        let untouched = try document(original)
        try check("writing",editor.showDirector && editor.storyTrial == nil && initial.media.count == 5)
        try await render("story-writing") {
            let deadline = ContinuousClock.now + .seconds(8)
            while !story.working && !story.ready && ContinuousClock.now < deadline {
                try await Task.sleep(for:.milliseconds(30))
            }
            await story.task?.value
            try check("automaticReview",story.ready && story.confirmed == nil && !editor.exportAllowed && !editor.manualEditingAllowed)
        }
        let momentCount = story.moments.count, optionCount = story.options.count
        let dialogue = story.moments.filter { $0.sourceID == speech.id }
        try check("evidence",dialogue.map { $0.start..<$0.end } == [0..<180,180..<240] &&
                  dialogue.map(\.speech) == [[30..<153],[]] && dialogue.compactMap(\.pts) == [[3,1],[7,1]])
        try check("pictureCoverage",story.moments.allSatisfy { m in
            guard let still = m.still, !still.jpeg.isEmpty, m.fingerprint == story.reads[m.sourceID]?.fingerprint else { return false }
            if m.kind == "image" { return m.start == 0 && m.end == 150 && m.pts == nil }
            let t = Int((still.seconds*1e6).rounded())
            return m.kind == "video" && (m.atUs ?? Int.max) <= t && t < (m.untilUs ?? 0)
        })
        try await StoryPacketChecks.run(moments:story.moments,sources:story.chosen,reads:story.reads,
            options:ModelRouter(cards:cards,account:nil).options(for:.vision))
        checks.append("offlinePacket")
        editor.showDirector = false
        editor.makeStoryTrial()
        try check("needsConfirmation",!editor.isBusy && editor.problem != nil && editor.draft?.root == original &&
                  RecentDraft.list(in:editor.library).count == 1 && story.confirmed == nil)
        editor.problem = nil
        editor.showDirector = true
        try await render("story-compact",width:910,height:610)
        guard let option = story.options.first(where:{ $0.id == "photo" }) else { throw CutError("缺少照片方向。") }
        try check("fullScripts",story.options.allSatisfy { $0.draft != nil && $0.beats.allSatisfy { $0.scene != nil } })
        try check("visualEvidence",story.moments.contains { $0.tone == "蓝色" } &&
                  story.moments.contains { $0.tone == "橙色" } && story.moments.allSatisfy { $0.motif == nil })
        try await render("story-outline",width:820,height:550,reader:StoryReader(story:story,option:option))
        try await render("story-scenes",width:820,height:550,reader:StoryReader(story:story,option:option,scenes:true))
        story.select(option)
        try check("select",story.selected == option && story.confirmed == nil)
        var revision = option
        revision.title = "改稿"
        revision.draft?.question = "画面停下后，还记得什么？"
        revision.beats[0].scene?.picture = "蓝底上有一个白方块。"
        var rejected = revision
        rejected.beats.reverse()
        let blocked: Bool
        do { try story.saveWriting(rejected,basedOn:option); blocked = false }
        catch { blocked = true }
        try check("editingKeepsEvidence",blocked && story.selected == option)
        try story.saveWriting(revision,basedOn:option)
        try check("rewrite",story.selected?.revision == .manual && story.selected?.draft == revision.draft &&
                  story.selected?.beats == revision.beats && story.confirmed == nil)
        story.undoWriting()
        try check("undoRewrite",story.selected == option && !story.custom)
        guard let other = story.alternatives(for:1).first else { throw CutError("缺少替换画面。") }
        story.replace(1,with:other)
        let swapped = story.custom && story.selected?.beats[1].id == other.id && story.confirmed == nil
        try check("swap",swapped)
        try check("freshEnding",story.selected?.revision == .recomposed && story.selected?.draft?.ending != option.draft?.ending)
        let changed = story.selected
        story.select(story.options[0])
        story.select(option)
        try check("rememberCombination",story.selected == changed && story.custom)
        story.omit(1)
        try check("omit",story.selected?.beats.count == 1 && story.selected?.beats.first?.id == option.beats.first?.id &&
                  story.selected?.draft != nil && story.selected?.beats.first?.scene != nil)
        story.restoreOriginal()
        try check("restoreOriginal",story.selected == option && !story.custom)
        try story.confirm()

        // Re-open a 0.6.0-shaped archive in the temporary test library, including
        // an already-approved direction. Its sequence and credit must survive.
        let savedFile = original.appendingPathComponent("story-directions-v1.json")
        let bytes = try Data(contentsOf:savedFile)
        func legacy(_ item:Any) -> Any {
            if let array = item as? [Any] { return array.map(legacy) }
            if let object = item as? [String:Any] {
                return object.filter { !["draft","scene","revision"].contains($0.key) }.mapValues(legacy)
            }
            return item
        }
        let oldArchive = try legacy(JSONSerialization.jsonObject(with:bytes))
        try JSONSerialization.data(withJSONObject:oldArchive).write(to:savedFile,options:.atomic)
        guard let oldBoard = editor.board else { throw CutError("缺少兼容性测试草稿。") }
        let migrated = StorySession(board:oldBoard,resources:resources)
        try await reviewed(migrated)
        try check("oldStoryUpgrade",migrated.confirmed?.option.revision == .legacy &&
                  migrated.selected?.beats.map(\.id) == option.beats.map(\.id) &&
                  migrated.confirmed?.option.title == option.title && migrated.selected?.draft != nil &&
                  migrated.selected?.beats.allSatisfy { $0.scene != nil } == true)
        try bytes.write(to:savedFile,options:.atomic)

        // One 16-second source provides multiple occurrences. With a photograph
        // and an independent sound lane, the opening can give two seconds back.
        let scope = Set(story.sources.filter { ["a.mp4","still.png","bed.wav"].contains($0.url.lastPathComponent) }.map(\.id))
        story.scan(scope,transcribe:false)
        story.stop()
        await story.task?.value
        guard let board = editor.board else { throw CutError("缺少原稿。") }
        let interrupted = StorySession(board:board,resources:resources)
        try await reviewed(interrupted)
        try check("cancelledScope",interrupted.scope == scope && interrupted.confirmed == nil &&
                  interrupted.chosen.count == 3 && !interrupted.moments.contains(where:{ $0.sourceID == speech.id }))
        story.scan(scope,transcribe:false)
        try await reviewed(story)
        try check("scope",story.chosen.count == 3 && story.confirmed == nil && !story.custom &&
                  !story.moments.contains(where:{ $0.sourceID == speech.id }))
        guard let sequence = story.options.first(where:{ $0.id == "sequence" }) else { throw CutError("缺少顺序方案。") }
        story.select(sequence)
        try story.confirm()
        editor.showDirector = false
        story.seconds = 12
        let plan = try story.plan()
        let compact = try story.plan(shorter:true)
        let pictures = plan.segments.filter { !$0.isAudio }
        try check("confirmed",story.confirmed?.option == sequence && plan.duration == 360 &&
                  pictures.count >= 3 && pictures[0].sourceID == pictures[1].sourceID &&
                  pictures[0].offset + pictures[0].length <= pictures[1].offset)
        let paper = story.paper(for:sequence,approved:true)
        let script = paper.markdown
        try check("paper",paper.rows.count == 4 && paper.rows.first?.source.contains("00:00:01:06") == true &&
                  paper.rows.last?.cut == "00:00:09:00 – 00:00:12:00" && script.contains("bed.wav") &&
                  script.contains("分场视听稿") && script.contains("需要核实") && !script.contains(dir.path))
        try script.write(to:dir.appendingPathComponent("story-script.md"),atomically:true,encoding:.utf8)
        var alternate = sequence
        alternate.title = "![link](https://example.invalid/img)"
        alternate.draft?.ending = "临时改稿。"
        try story.saveWriting(alternate,basedOn:sequence)
        guard let edited = story.selected else { throw CutError("未保存改稿。") }
        try check("approvalFrozen",story.confirmed?.option == sequence && edited != sequence &&
                  !story.paper(for:edited,approved:false).markdown.contains("![link]("))
        let reload = StorySession(board:board,resources:resources)
        try await reviewed(reload)
        try check("reopenRewrite",reload.selected == edited && reload.confirmed?.option == sequence)
        story.undoWriting()
        try await render("story-confirmed",width:820,height:550,reader:StoryReader(story:story,option:sequence,approved:true,scenes:true))
        try await render("story-setup")
        var observed = 0, jump = -1
        try await render("story-trial") {
            editor.makeStoryTrial()
            try await wait()
            guard let state = editor.state, let trial = editor.storyTrial else { throw CutError("缺少试剪回执。") }
            try check("receipt",editor.draft?.root != original && editor.parentDraft?.id == original &&
                      trial.matches(state) && trial.plan == plan && trial.faster == compact && trial.selection == story.confirmed &&
                      state.audioClips.count == 1 && state.visualClips.count == pictures.count)
            try check("autoPlay",editor.playback.isPlaying && editor.dive.playbackReport == nil &&
                      editor.exportAllowed && !editor.manualEditingAllowed)
            let deadline = ContinuousClock.now + .seconds(45)
            while editor.playback.isPlaying {
                guard editor.playback.player.isMuted, editor.showDive, editor.dive.mode == .read,
                      !editor.dive.mic.active, editor.dive.proposal == nil, ContinuousClock.now < deadline else {
                    throw CutError("自动播放超时或离开静音只看模式。")
                }
                try await Task.sleep(for:.milliseconds(40))
            }
            guard let report = editor.dive.playbackReport, let frame = report.jumpFrame else {
                throw CutError("播放结束后缺少回顾或定位点。")
            }
            observed = report.frames
            jump = frame
            try check("playbackReport",report.title == "试剪播放完成" && report.start == 0 &&
                      abs(report.end*30-Double(plan.duration)) < 0.001 && (1...plan.duration).contains(observed) &&
                      report.clipCount == pictures.count && frame == pictures[1].start)
        }
        guard let draft = editor.draft else { throw CutError("未能打开试剪副本。") }
        let first = draft.root, originalTrial = try document(first)
        editor.seek(Double(jump)/30,audio:false)
        try check("locate",editor.selected == editor.state?.visualClips[1].id &&
                  abs(editor.playback.time*30-Double(jump)) < 0.001)
        try await draft.export(to:dir.appendingPathComponent("trial.mp4")) { _ in }
        checks.append("export")
        editor.makeStoryTrial()
        try await wait()
        guard let short = editor.storyTrial, let revised = editor.state else { throw CutError("缺少紧凑开场版。") }
        let shorter = short.compact && short.previous == UUID(uuidString:first.lastPathComponent) &&
            short.matches(revised) && short.plan == compact && short.plan.duration == plan.duration &&
            short.plan.segments[0].length == pictures[0].length - 60 && short.faster == nil
        try check("shorter",shorter && editor.playback.isPlaying && editor.draft?.root != first)
        editor.playback.pause()
        editor.showManualCut()
        try check("manual",editor.manualEditingAllowed && editor.exportAllowed && !editor.showDive)
        editor.exitManualCut()
        try check("simple",!editor.manualEditingAllowed && editor.showDive && !editor.dive.paused)
        try check("preserved",try document(first) == originalTrial && document(original) == untouched)
        editor.storyWriting()
        try await wait()
        guard let restored = editor.story else { throw CutError("无法返回编剧。") }
        try await reviewed(restored)
        try check("reopened",editor.draft?.root == original && editor.state?.clips == initial.clips &&
                  editor.showDirector && restored.selected == sequence && restored.confirmed == story.confirmed &&
                  restored.scope == scope && restored.seconds == story.seconds && restored.moments.map(\.id) == story.moments.map(\.id))
        let extra = dir.appendingPathComponent("still.png")
        // A new path with different content avoids relying on decoder deduplication.
        let bitmap = NSBitmapImageRep(data:try Data(contentsOf:extra))
        if let jpeg = bitmap?.representation(using:.jpeg,properties:[:]) {
            let newImage = dir.appendingPathComponent("extra.jpg")
            try jpeg.write(to:newImage)
            try await render("story-added") {
                editor.add([newImage])
                try await wait()
                guard let next = editor.story else { throw CutError("增加素材失败。") }
                try await reviewed(next)
                try check("addToScope",next.scope.count == scope.count+1 && next.scope.isSuperset(of:scope) &&
                          !next.scope.contains(speech.id) && next.confirmed == nil && editor.showDirector)
            }
        } else { throw CutError("校准图片失效。") }
        await editor.draft?.close()
        return ["status":"passed","checks":checks,"duration":Double(plan.duration)/30,"frames":plan.duration,
                "observed":observed,"jumpFrame":jump,"moments":momentCount,"options":optionCount,
                "shorter":shorter,"swapped":swapped]
    }
}
