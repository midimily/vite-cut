import SwiftUI
import AVFoundation

@MainActor
final class DiveSession: ObservableObject {
    enum Mode: String, CaseIterable { case read = "只看", guide = "引导", edit = "副本编辑" }
    struct Sample {
        let frame: Int
        let image: Data
        let facts: DiveWire.Feature
    }

    let capture = DiveCapture()
    let mic = DiveMic()
    let resources: URL
    private let media: DiveMedia
    private let model: DiveModel
    private var task: Task<Void,Never>?
    private var gate = DiveGate()
    private(set) var epoch = 0
    private var approvedPosition: Int?
    private var recoveryTask: Task<Void,Never>?
    private var playbackRun: DivePlaybackRun?

    @Published private(set) var playbackReport: DivePlaybackReport?
    @Published private(set) var paused = true
    @Published private(set) var mode: Mode = .read
    @Published private(set) var busy = false
    @Published private(set) var review: DiveMedia.Review?
    @Published private(set) var samples = [Sample]()
    @Published private(set) var inspected: (frame: Int, picture: DiveMedia.Picture)?
    @Published private(set) var proposal: DiveSplitProposal?
    @Published private(set) var branch: URL?
    @Published private(set) var pending = [UUID]()
    @Published private(set) var recoveryReady = false
    @Published private(set) var message = ""
    @Published private(set) var markedFrame: Int?
    @Published private(set) var exportStatus = "本次观察还没有导出记录"
    @Published var lockEnabled = false { didSet { invalidate() } }
    @Published var lower = "" { didSet { invalidate() } }
    @Published var upper = "" { didSet { invalidate() } }
    @Published var input = ""

    init(resources: URL) {
        self.resources = resources
        media = DiveMedia(analysis:resources.appendingPathComponent("analysis"))
        model = DiveModel(resources:resources, mode:.vision)
    }

    var locks: [Range<Int>]? {
        guard lockEnabled else { return [] }
        guard let a = Int(lower), let b = Int(upper), diveInteger(a), diveInteger(b), a < b else { return nil }
        return [a..<b]
    }
    var recommended: Int? {
        if case .suggest(let frame, _) = review?.decision.result { return frame }
        return nil
    }
    var canPropose: Bool {
        !paused && !busy && mode == .edit && capture.source == .player && recommended != nil &&
            proposal == nil && recoveryReady && pending.isEmpty && branch == nil
    }

    func begin(_ editor: Editor) {
        guard let draft = editor.draft else { return }
        resetPlayback()
        invalidate()
        paused = false
        mode = .read
        capture.observe(editor.playback.player)
        if editor.playback.isPlaying { playbackEvent(.started,editor:editor) }
        refreshPending(draft)
    }

    func resetPlayback() {
        capture.trackPlayback(nil)
        playbackRun = nil
        playbackReport = nil
    }

    func playbackEvent(_ event: Playback.Event, editor: Editor) {
        guard !paused, capture.source == .player, let state = editor.state else { return }
        let player = editor.playback
        switch event {
        case .started:
            mic.stop()
            if busy || proposal != nil { invalidate() }
            playbackReport = nil
            let run = playbackRun ?? DivePlaybackRun(start:player.time,duration:player.duration,clips:state.visualClips,
                                                     trial:editor.trial != nil || editor.storyTrial != nil,dropped:capture.dropped)
            playbackRun = run
            capture.trackPlayback { frame, changed in run.accept(frame,changed:changed) }
        case .ended, .paused, .failed:
            guard let run = playbackRun else { return }
            capture.trackPlayback(nil)
            playbackReport = run.report(end:event == .ended ? player.duration : player.time,
                                       finished:event == .ended,failed:event == .failed,dropped:capture.dropped)
            if event != .paused { playbackRun = nil }
        }
    }

    private func refreshPending(_ draft: Draft) {
        recoveryTask?.cancel()
        recoveryReady = false
        recoveryTask = Task { [weak self] in
            let list = try? await DiveEdit.pending(parent:draft)
            guard !Task.isCancelled, let self else { return }
            guard let list else {
                self.message = "未能读取副本回执，编辑已暂停。请检查草稿目录后再继续。"
                return
            }
            self.pending = list
            self.recoveryReady = true
        }
    }

    // Stop is synchronous and does not enter the Draft actor. An already-sent
    // operation may still have saved a branch and must report its actual outcome.
    func invalidate(clearReview: Bool = true) {
        gate.stop()
        epoch += 1
        task?.cancel()
        task = nil
        busy = false
        proposal = nil
        approvedPosition = nil
        markedFrame = nil
        if clearReview { review = nil; samples = []; inspected = nil; message = "" }
    }

    func pause() {
        resetPlayback()
        invalidate()
        mic.stop()
        capture.stop()
        paused = true
        mode = .read
        input = ""
        Task { await model.stop() }
    }

    func end() {
        pause()
        recoveryTask?.cancel()
        recoveryReady = false
        pending = []
        branch = nil
        exportStatus = "本次观察还没有导出记录"
        lockEnabled = false
        lower = ""
        upper = ""
    }

    func switchMode(_ value: Mode) {
        guard !paused, let source = capture.source, source == .player || value != .edit else { return }
        invalidate(clearReview:false)
        mic.stop()
        if samples.isEmpty && inspected == nil { message = "" }
        mode = value
        if mode == .guide { markedFrame = recommended ?? inspected?.frame }
    }

    func window() {
        pause()
        paused = false
        mode = .guide
        capture.chooseWindow()
    }

    func toggleMic(_ editor: Editor) {
        if mic.active { mic.stop(); return }
        guard !paused, capture.source == .player else { return }
        editor.playback.pause()
        let anchor = Int((editor.playback.time*30).rounded())
        mic.start(resources:resources) { [weak self, weak editor] words, final in
            guard let self, let editor, !self.paused, self.mic.active, self.capture.source == .player else { return }
            let intent = DivePlanner.parse(words,origin:.microphone,final:final)
            if intent == .stop { self.pause(); return }
            // Speaker bleed and partial hypotheses can never authorize a change.
            guard final, !editor.playback.isPlaying, !editor.isBusy else { return }
            guard Int((editor.playback.time*30).rounded()) == anchor else {
                self.mic.stop("播放位置已变，请重新开启语音")
                return
            }
            self.submit(intent,editor:editor,voice:true)
        }
    }

    func ask(_ editor: Editor) {
        let words = input
        input = ""
        submit(DivePlanner.parse(words,origin:.typed),editor:editor)
    }

    func submit(_ intent: DiveIntent, editor: Editor, voice: Bool = false) {
        if intent == .stop { pause(); return }
        guard !paused, !editor.isBusy, !editor.directing, editor.analysis == nil else { return }
        if !voice { gate.stop(); mic.stop() }
        playbackReport = nil
        if intent == .guide { switchMode(.guide); return }
        if intent == .split {
            if !voice && canPropose { prepare(editor); return }
            invalidate(clearReview:false)
            message = "请先查找切点，再在副本编辑模式中预览并手动确认。"
            return
        }
        invalidate()
        if intent == .exportStatus { message = exportStatus; return }
        if intent == .text {
            if capture.text.isEmpty { message = capture.dropped > 0 ? "采集有缺口，无法确认提示" : "未读到可引用的提示" }
            else { message = capture.visible ? "文字当前可见，未核实其内容" : "此前出现过，当前已不可见" }
            return
        }
        guard capture.source == .player else { message = "窗口模式只支持文字回看和框选"; return }
        var target: Int?
        if case .splitAt(let frame) = intent { target = frame }
        if intent == .splitHere { target = Int((editor.playback.time*30).rounded()) }
        var inspection: Int?
        if case .inspect(let frame) = intent { inspection = frame ?? Int((editor.playback.time*30).rounded()) }
        guard [.next,.previous,.compare,.speech,.motion].contains(intent) || target != nil || inspection != nil else {
            message = "支持「下一刀」「上一刀」「对比三帧」「刚才的提示」和「停止」"
            return
        }
        guard let draft = editor.draft, let state = editor.state, let clip = editor.selection,
              clip.kind == "video", let source = state.source(clip) else {
            message = "请在时间线选中一个视频片段"; return
        }
        guard let locks, locks.allSatisfy({ $0.upperBound <= Int(ceil(state.duration*30)) }) else {
            message = "保护区需要时间线内两个递增的非负帧号"; return
        }
        if let target, target <= 0 || target >= Int(ceil(state.duration*30)) {
            message = "指定位置必须在时间线内部"; return
        }
        guard intent == .compare || inspection != nil || !state.audioClips.contains(where: {
            $0.start < clip.end && $0.end > clip.start && $0.muted != true
        }) else { message = "另有独立音轨，尚无法核实全部可听对白"; return }
        editor.playback.pause()
        // At the out point there are no future frames. An explicit search
        // there reviews the selected clip without moving the playhead.
        let fromStart = intent == .next && editor.playback.time >= editor.playback.duration
        let cursor = Int(((fromStart ? clip.start : editor.playback.time) * 30).rounded())
        let token = epoch
        busy = true
        task = Task { [weak self] in
            guard let self else { return }
            defer { if token == epoch { busy = false } }
            do {
                let hash = try await Scout.fingerprint(source.url)
                try Task.checkCancellation()
                let mapping = try await DiveEdit.clip(in:draft, id:clip.id, fingerprint:hash)
                try Task.checkCancellation()
                if let frame = inspection {
                    let unit = DiveCutClip.ticksPerFrame
                    guard frame >= 0 && frame <= Int.max/unit else { throw DiveMedia.Failure.range }
                    let tick = frame * unit - mapping.timelineStartTick
                    guard tick >= 0, tick < mapping.durationTick else {
                        message = "第 \(frame) 帧不在所选片段内，请先选择对应片段。"
                        return
                    }
                    let us = ((mapping.sourceStartTick+tick)*5+1764)/3528
                    let packets = try await media.pictures(file:source.url,atUs:[us],expectedFingerprint:hash)
                    guard token == epoch, let picture = packets.first else { return }
                    inspected = (frame,picture)
                    if mode == .guide { markedFrame = frame }
                    message = "时间线第 \(frame) 帧 · 原片 PTS \(picture.pts[0])/\(picture.pts[1])\n" +
                        String(format:"原片显示区间 [%.6f, %.6f) 秒",Double(picture.atUs)/1e6,Double(picture.untilUs)/1e6)
                    return
                }
                if intent == .compare || intent == .motion {
                    message = "正在读取原片，首次加载本机视觉模型最长等待 30 秒。"
                    let times = intent == .motion ? DiveContext.motionSamples(mapping,at:cursor) : DiveContext.samples(mapping)
                    guard !times.isEmpty else { message = "请把播放头移到所选视频片段内"; return }
                    var unique = Set<Int>()
                    let pictures = try await media.pictures(file:source.url, atUs:times,
                                                            expectedFingerprint:hash).filter { unique.insert($0.atUs).inserted }
                    try Task.checkCancellation()
                    let answer = try await model.infer(epoch:token,refs:pictures.map(\.atUs),inputs:pictures.map(\.jpeg))
                    guard epoch == token else { return }
                    if intent == .motion {
                        let result = try await media.review(file:source.url,sourceID:source.id,clipID:clip.id,
                            timelineStartTick:mapping.timelineStartTick,sourceStartTick:mapping.sourceStartTick,
                            durationTick:mapping.durationTick,expectedFingerprint:hash,muted:clip.muted == true,includePreview:false)
                        guard epoch == token else { return }
                        message = DiveContext.motion(answer.features,scan:result.scan,muted:result.muted)
                    } else {
                        message = "原片 · Vision 采样\n" + DiveContext.describe(answer.features)
                    }
                    samples = zip(pictures,answer.features).map { picture,facts in
                        let unit = DiveCutClip.ticksPerFrame
                        let tick = picture.requestedUs * 3528 / 5 - mapping.sourceStartTick + mapping.timelineStartTick
                        return Sample(frame:(tick+unit/2)/unit,image:picture.jpeg,facts:facts)
                    }
                    return
                }
                let lockEvents = locks.map { DiveCutLock(id:"protected", frames:[$0.lowerBound,$0.upperBound]) }
                let result = try await media.review(file:source.url,sourceID:source.id,clipID:clip.id,
                    timelineStartTick:mapping.timelineStartTick,sourceStartTick:mapping.sourceStartTick,
                    durationTick:mapping.durationTick,afterFrame:target.map { $0-1 } ?? (intent == .next ? cursor : 0),
                    locks:lockEvents,expectedFingerprint:hash,muted:clip.muted == true,
                    includePreview:intent == .next || target != nil)
                guard epoch == token, editor.draft === draft, editor.selected == clip.id else { return }
                if intent == .speech {
                    message = Self.speech(at:cursor,review:result)
                } else if intent == .previous {
                    let earlier = result.scan.events.filter { $0.kind == "shot" }.compactMap { event -> Int? in
                        let tick = Int(Int128(event.sourceUs)*3528/5) - mapping.sourceStartTick
                        guard tick > 0, tick < mapping.durationTick else { return nil }
                        let frame = (tick + mapping.timelineStartTick + DiveCutClip.ticksPerFrame/2) / DiveCutClip.ticksPerFrame
                        return frame < cursor ? frame : nil
                    }.max()
                    markedFrame = earlier
                    message = earlier.map { "前一个镜头在第 \($0) 帧，仅供定位" } ?? "片段内没有更早的镜头"
                } else if let target {
                    guard case .suggest(let frame,_) = result.decision.result, frame == target else {
                        message = "无法核实第 \(target) 帧是避开疑似语音和保护区的镜头切点，未生成分割。"
                        return
                    }
                    review = result
                    if mode == .guide { markedFrame = target }
                    message = mode == .edit ? "指定位置已核实，可预览副本分割。" : "指定位置已核实。切到副本编辑模式可预览。"
                } else {
                    review = result
                    if mode == .guide { markedFrame = recommended }
                }
            } catch {
                guard epoch == token else { return }
                if case DiveWire.Failure.timeout = error {
                    message = "本机视觉推理超时。可重试，也可直接查切点和原片帧。"
                    return
                }
                message = (error as? DiveMedia.Failure)?.errorDescription ?? (error as? CutError)?.errorDescription
                    ?? "本机分析不可用，请重试或使用切点查询"
            }
        }
    }

    private static func speech(at frame: Int, review: DiveMedia.Review) -> String {
        let clip = review.clip
        let tick = frame * DiveCutClip.ticksPerFrame - clip.timelineStartTick
        guard tick >= 0, tick < clip.durationTick else { return "播放头不在所选片段内" }
        if review.muted { return "所选片段已静音" }
        let point = Int128(tick + clip.sourceStartTick)*5
        func covers(_ event: DiveCutEvent) -> Bool {
            Int128(event.sourceUs)*3528 <= point && point < Int128(event.endUs ?? 0)*3528
        }
        let events = review.scan.events
        guard events.contains(where:{ ($0.kind == "coverage" || $0.kind == "no_audio") && covers($0) }) else {
            return "该位置缺少声音分析依据"
        }
        guard let hit = events.first(where:{ $0.kind == "speech" && covers($0) }), let end = hit.endUs else {
            return "第 \(frame) 帧未检测到原声语音。"
        }
        return "第 \(frame) 帧落在疑似语音中。" + String(format:"原片 %.3f–%.3f 秒。",Double(hit.sourceUs)/1e6,Double(end)/1e6)
            + "尚未核实句子是否完整。"
    }

    func prepare(_ editor: Editor) {
        guard canPropose, let draft = editor.draft, let review, let locks, let frame = recommended,
              editor.selected == review.clip.id, !editor.isBusy, !editor.directing else { return }
        editor.playback.pause()
        invalidate(clearReview:false)
        message = ""
        gate = DiveGate()
        let permission = gate, token = epoch
        let position = Int((editor.playback.time*30).rounded())
        busy = true
        task = Task {
            defer { if token == epoch { busy = false } }
            do {
                let plan = try await DiveEdit.prepare(parent:draft,clipID:review.clip.id,frame:frame,locks:locks,
                                                      gate:permission,expectedFingerprint:review.scan.fingerprint)
                guard token == epoch, !editor.playback.isPlaying, position == Int((editor.playback.time*30).rounded()),
                      editor.draft === draft, editor.selected == plan.clipID else { return }
                approvedPosition = position
                proposal = plan
            } catch {
                if epoch == token { message = "副本预检未通过，请检查素材、轨道和保护区" }
            }
        }
    }

    func confirm(_ id: UUID, editor: Editor) {
        // A second click or stale confirmation cannot cancel another in-flight operation.
        guard let plan = proposal, plan.id == id else { return }
        guard !paused, !editor.isBusy, !editor.directing, editor.analysis == nil, mode == .edit, capture.source == .player,
              let draft = editor.draft, let locks, editor.selected == plan.clipID,
              !editor.playback.isPlaying, approvedPosition == Int((editor.playback.time*30).rounded()) else {
            invalidate(); return
        }
        proposal = nil
        execute(editor, draft:draft) { [gate] in
            try await DiveEdit.confirm(plan,parent:draft,executable:editor.executable,locks:locks,gate:gate)
        }
    }

    func reconcile(_ id: UUID, editor: Editor) {
        guard !paused, capture.source == .player, recoveryReady, let draft = editor.draft,
              pending.contains(id), !editor.isBusy else { return }
        invalidate()
        execute(editor,draft:draft) { try await DiveEdit.reconcile(id:id,parent:draft,executable:editor.executable) }
    }

    private func execute(_ editor: Editor, draft: Draft, operation: @escaping @MainActor () async throws -> URL) {
        editor.perform("正在核对 Dive 副本", keepDive:true) { [self] in
            defer { if editor.showDive && editor.draft === draft { refreshPending(draft) } }
            do {
                let result = try await operation()
                guard editor.showDive, editor.draft === draft else { return }
                branch = result
                message = "副本已重开核对，切点两侧画面与原稿一致。"
            } catch {
                guard editor.showDive, editor.draft === draft else { return }
                message = "未能确认分割完成，原稿保留。请先核对回执。"
            }
        }
    }

    func export(_ message: String) { exportStatus = message }
}
