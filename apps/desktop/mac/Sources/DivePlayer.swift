import AppKit
import AVFoundation
import Combine
import VideoToolbox

/// Own only our output. Playback, audio and transport remain with the editor.
@MainActor
private final class DivePlayer {
    private weak var owner: DiveCapture?
    private weak var player: AVPlayer?
    private var item: AVPlayerItem?
    private var output: AVPlayerItemVideoOutput?
    private var jump: NSObjectProtocol?
    private var timer: DispatchSourceTimer?
    private var lastDisplay: Int?
    var current: Bool { player?.currentItem === item }

    init(_ player: AVPlayer, owner: DiveCapture) {
        self.owner = owner
        self.player = player
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.setEventHandler { [weak self] in self?.sample() }
        timer.schedule(deadline: .now(), repeating: .milliseconds(16), leeway: .milliseconds(2))
        timer.resume()
        self.timer = timer
    }

    private func detach() {
        lastDisplay = nil
        if let item, let output { item.remove(output) }
        if let jump { NotificationCenter.default.removeObserver(jump) }
        jump = nil
        output = nil
        item = nil
    }

    func stop() {
        timer?.cancel()
        timer = nil
        detach()
    }

    private func sample() {
        guard let player, let owner else { stop(); return }
        if player.currentItem !== item {
            detach()
            owner.remap()
            guard let current = player.currentItem else { return }
            item = current
            let tap = AVPlayerItemVideoOutput(pixelBufferAttributes: [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA
            ])
            output = tap
            current.add(tap)
            jump = NotificationCenter.default.addObserver(forName: AVPlayerItem.timeJumpedNotification,
                                                           object: current, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, self.current else { return }
                    self.lastDisplay = nil
                    self.owner?.remap()
                }
            }
        }
        guard let item, let output, item.status == .readyToPlay else { return }
        let time = item.currentTime()
        var shown = CMTime.invalid
        guard time.isNumeric, output.hasNewPixelBuffer(forItemTime: time),
              let pixels = output.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: &shown),
              shown.isNumeric, shown >= .zero else { return }
        let index = Int(shown.convertScale(30, method: .roundHalfAwayFromZero).value)
        if let previous = lastDisplay, player.rate == 1, index > previous + 1 {
            owner.skipped(index - previous - 1)
        }
        lastDisplay = index
        owner.accept(pixels, capturedUs: DiveCapture.hostUs(), frame: index)
    }
}

// The detector is confined to one serial queue. A seek drops the previous
// worker, so queued callbacks for an old mapping cannot mutate the new one.
private final class DiveFrameWorker: @unchecked Sendable {
    private var delta = DiveDelta()

    func changes(_ buffer: CVPixelBuffer, area: CGRect?) throws -> ([DiveDelta.Change], Int) {
        var image: CGImage?
        guard VTCreateCGImageFromCVPixelBuffer(buffer, options: nil, imageOut: &image) == noErr,
              let original = image else { throw DiveDelta.Failure.image }
        let input: CGImage
        if let area {
            guard let cropped = original.cropping(to: area) else { throw DiveDelta.Failure.image }
            input = cropped
        } else { input = original }
        let before = delta.dropped
        let events = try delta.push(DiveDelta.Frame(input))
        return (events, delta.dropped - before)
    }
}

@MainActor
final class DiveCapture: ObservableObject {
    @Published private(set) var source: DiveSource?
    @Published private(set) var status = "未观察"
    @Published private(set) var frames = 0
    @Published private(set) var dropped = 0
    @Published private(set) var text = ""
    @Published private(set) var rect: CGRect?
    @Published private(set) var visible = false
    @Published private(set) var preview: CGImage?
    @Published private(set) var lastFrame: Int?
    @Published private(set) var timeUs: Int?
    private(set) var generation = 0
    private(set) var scenes = 0

    // Count only work enqueued after play. A frame requested while parked
    // can still be in flight when the next pass starts.
    private var playbackSequence = 0
    private var playbackFrame: ((Int, Bool) -> Void)?
    func trackPlayback(_ handler: ((Int, Bool) -> Void)?) {
        playbackSequence = sequence
        playbackFrame = handler
    }

    struct Gap {
        let startUs, endUs: Int
        let reason: String
    }
    private(set) var gaps: [Gap] = []

    private struct Ticket {
        let seq, time: Int
        let frame: Int?
    }
    private struct Region {
        let ref: String
        let start: Ticket
        let rect: CGRect
        let crop: CGImage
        var bytes: Int { crop.bytesPerRow * crop.height }
    }

    private var player: DivePlayer?
    private var screen: DiveScreen?
    private let desktop = DiveDesktop()
    private var geometry: DiveWindowGeometry?
    private var replay: DiveReplay?
    private var anchor = 0, sequence = 0
    private var size: CGSize?
    private var heartbeat: Task<Void, Never>?
    private let detection = DispatchQueue(label: "vite-cut.dive.delta", qos: .userInitiated)
    private let recognition = DispatchQueue(label: "vite-cut.dive.ocr", qos: .utility)
    private var worker = DiveFrameWorker()
    private var inFlight = 0, frameBytes = 0, regionBytes = 0
    private var pending: [String: Region] = [:]
    private var reading = false
    private var ended: [String: Ticket] = [:]
    private var evidence: [Region] = []
    private var positions: [String: Int] = [:]
    private let read: (CGImage) throws -> String
    var released: Bool {
        source == nil && player == nil && screen == nil && replay == nil && heartbeat == nil &&
        inFlight == 0 && frameBytes == 0 && regionBytes == 0 && !reading &&
        preview == nil && evidence.isEmpty && pending.isEmpty && ended.isEmpty
    }

    init(read: @escaping (CGImage) throws -> String = { try DiveOCR().read($0).map(\.text).joined(separator: " ") }) {
        self.read = read
    }

    isolated deinit { stop() }

    static func hostUs() -> Int { Int(DispatchTime.now().uptimeNanoseconds / 1_000) }

    func observe(_ player: AVPlayer) {
        begin(.player)
        self.player = DivePlayer(player, owner: self)
    }

    func chooseWindow() {
        begin(.window)
        status = "请在系统面板中选择一个非敏感窗口"
        let screen = DiveScreen(owner: self)
        self.screen = screen
        screen.present()
    }

    func highlight() {
        guard source == .window, let rect, let target = screen?.target, let geometry else { return }
        desktop.show(rect, on: target, geometry: geometry)
        status = "请切换到共享窗口，位置确认后将框选两秒"
    }

    func stop() {
        trackPlayback(nil)
        player?.stop()
        player = nil
        screen?.stop()
        screen = nil
        heartbeat?.cancel()
        heartbeat = nil
        replay?.stop()
        replay = nil
        source = nil
        remap()
        sequence = 0
        dropped = 0
        gaps.removeAll()
        status = "已停止观察"
    }

    func terminate(_ reason: String) {
        stop()
        status = reason
    }

    private func begin(_ kind: DiveSource) {
        stop()
        source = kind
        anchor = Self.hostUs()
        replay = DiveReplay(scope: DiveScope(session: UUID().uuidString, epoch: 1, source: kind,
                                            sourceId: UUID().uuidString, generation: generation))
        status = "等待画面"
        heartbeat = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(80))
                if Task.isCancelled { break }
                self?.refresh()
            }
        }
    }

    func remap() {
        generation += 1
        _ = replay?.changeGeneration(to: generation)
        worker = DiveFrameWorker()
        geometry = nil
        size = nil
        pending.removeAll()
        ended.removeAll()
        evidence.removeAll()
        positions.removeAll()
        regionBytes = 0
        desktop.clear()
        text = ""
        rect = nil
        visible = false
        preview = nil
        timeUs = nil
        lastFrame = nil
        frames = 0
        scenes = 0
        if source != nil { status = "等待新画面" }
    }

    private func gap(_ ticket: Ticket, _ reason: String, count: Int = 1) {
        dropped += count
        gaps.append(Gap(startUs: ticket.time, endUs: max(ticket.time, Self.hostUs() - anchor), reason: reason))
        if gaps.count > 256 { gaps.removeFirst() }
    }

    fileprivate func skipped(_ count: Int) {
        let start = max(0, Self.hostUs() - anchor - count * 1_000_000 / 30)
        gap(Ticket(seq: sequence, time: start, frame: nil), "player_skip", count: count)
    }

    /// The callback only enqueues a retained buffer. Decoding and Vision have
    /// independent queues. Neither a slow recognizer nor a seek blocks stop().
    func accept(_ buffer: CVPixelBuffer, capturedUs: Int, frame: Int? = nil, window: DiveWindowGeometry? = nil) {
        guard source != nil, (source == .window) == (window != nil), capturedUs >= anchor else { return }
        let dimensions = CGSize(width: CVPixelBufferGetWidth(buffer), height: CVPixelBufferGetHeight(buffer))
        if size != nil && (size != dimensions || geometry != window) { remap() }
        size = dimensions
        geometry = window
        sequence += 1
        let ticket = Ticket(seq: sequence, time: capturedUs - anchor, frame: frame)
        let bytes = CVPixelBufferGetBytesPerRow(buffer) * CVPixelBufferGetHeight(buffer)
        guard inFlight < 3, bytes > 0, frameBytes + bytes <= 96 << 20 else { gap(ticket, "frame_limit"); return }
        inFlight += 1
        frameBytes += bytes
        let pixels = CVReadOnlyPixelBuffer(unsafeBuffer: buffer)
        detection.async { [weak self, weak worker] in
            let outcome = autoreleasepool {
                pixels.withUnsafeBuffer { try? worker?.changes($0, area: window?.pixels) }
            }
            DispatchQueue.main.async { [weak self, weak worker] in
                guard let self else { return }
                self.inFlight -= 1
                self.frameBytes -= bytes
                guard let worker, worker === self.worker, self.player?.current != false else { return }
                guard let (events, lost) = outcome else { self.gap(ticket, "decode"); return }
                if lost > 0 { self.gap(ticket, "region_limit", count: lost) }
                self.frames += 1
                if let frame = ticket.frame, ticket.seq > self.playbackSequence, let handler = self.playbackFrame {
                    let changed = events.contains { event in
                        switch event {
                        case .scene: return true
                        // A landscape source may only fill a third of a portrait canvas.
                        case let .appeared(_, rect, _): return rect.width * rect.height >= 0.15
                        case .disappeared: return false
                        }
                    }
                    handler(frame, changed)
                }
                if self.frames == 1 {
                    self.status = window == nil ? "正在观察预览变化" : "正在观察所选窗口 · 只读"
                }
                self.apply(events, at: ticket)
            }
        }
    }

    private func record(_ kind: DiveKind, _ ref: String, _ ticket: Ticket, region: Region? = nil, text: String? = nil) {
        guard let scope = replay?.scope else { return }
        let instant = max(ticket.time, Self.hostUs() - anchor)
        replay?.advance(to: instant)
        let box = region?.rect
        let event = DiveObservation(v: 1, type: "observation", session: scope.session, epoch: scope.epoch,
            id: kind == .disappeared ? "end-\(ref)" : ref, seq: ticket.seq, source: scope.source,
            sourceId: scope.sourceId, generation: generation, monoUs: ticket.time, receivedUs: instant, kind: kind,
            origin: kind == .appeared ? .ocr : .delta,
            rect: box.map { [$0.minX, $0.minY, min($0.width, 1 - $0.minX), min($0.height, 1 - $0.minY)] },
            text: text, frameRef: region?.ref, appearedId: kind == .disappeared ? ref : nil)
        if replay?.receive(event) != true { gap(ticket, "replay") }
    }

    private func apply(_ changes: [DiveDelta.Change], at ticket: Ticket) {
        for change in changes {
            switch change {
            case .scene:
                scenes += 1
                record(.scene, "scene-\(ticket.seq)", ticket)
            case let .disappeared(id):
                let ref = "r-\(generation)-\(id)"
                if pending[ref] != nil { ended[ref] = ticket }
                else if replay?.evidence(ref) != nil { record(.disappeared, ref, ticket) }
            case let .appeared(id, rect, crop):
                let region = Region(ref: "r-\(generation)-\(id)", start: ticket, rect: rect, crop: crop)
                while !evidence.isEmpty && (regionBytes + region.bytes > 32 << 20 || evidence.count + pending.count >= 32) {
                    expireOldest()
                }
                guard pending.count < 9, region.bytes + regionBytes <= 32 << 20 else {
                    gap(ticket, "ocr_limit")
                    continue
                }
                pending[region.ref] = region
                regionBytes += region.bytes
            }
        }
        if !changes.isEmpty { refresh(); startRead() }
    }

    // Keep waiting crops in the revocable dictionary, not as queued blocks. A
    // hung system recognizer can only retain its own crop after stop or seek.
    private func startRead() {
        guard !reading, let region = pending.values.min(by: {
            ($0.start.seq, $0.ref) < ($1.start.seq, $1.ref)
        }) else { return }
        let ref = region.ref
        reading = true
        recognition.async { [weak self, weak worker, weak crop = region.crop, read] in
            let result = autoreleasepool { () -> String? in
                guard worker != nil, let crop else { return nil }
                return try? read(crop)
            }
            DispatchQueue.main.async { [weak self, weak worker] in
                guard let self else { return }
                self.reading = false
                if let worker, self.worker === worker, self.player?.current != false { self.received(ref, result) }
                self.startRead()
            }
        }
    }

    private func received(_ ref: String, _ result: String?) {
        guard let region = pending.removeValue(forKey: ref) else { return }
        regionBytes -= region.bytes
        let end = ended.removeValue(forKey: ref)
        guard let result else {
            gap(region.start, "ocr")
            status = "文字识别失败，画面记录可能不完整"
            return
        }
        let value = result.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return }
        if source == .window && DiveDesktop.sensitive(value) {
            terminate("遇到敏感内容，已结束观察并清空记录")
            return
        }
        let now = Self.hostUs() - anchor
        replay?.advance(to: now)
        if now - region.start.time < 8_000_000 {
            replay?.retainFrame(ref, seq: region.start.seq, monoUs: region.start.time)
            evidence.append(region)
            regionBytes += region.bytes
        }
        positions[ref] = region.start.frame
        record(.appeared, ref, region.start, region: region, text: String(value.prefix(1_024)))
        if let end { record(.disappeared, ref, end) }
        refresh()
    }

    private func expireOldest() {
        let old = evidence.removeFirst()
        regionBytes -= old.bytes
        replay?.releaseFrame(old.ref)
    }

    private func refresh() {
        guard source != nil else { return }
        if screen?.isUnsafe == true { terminate("共享已失效或正在安全输入，已结束观察"); return }
        let now = Self.hostUs() - anchor
        replay?.advance(to: now)
        for (ref, region) in pending where now - region.start.time >= 8_000_000 {
            gap(region.start, "ocr_timeout")
            regionBytes -= region.bytes
            pending[ref] = nil
            ended[ref] = nil
        }
        while let first = evidence.first, now - first.start.time >= 8_000_000 { expireOldest() }
        guard let replay else { return }
        if positions.count > 2_000 {
            let ids = Set(replay.history.map(\.id))
            positions = positions.filter { ids.contains($0.key) }
        }
        // Until the reorder window closes, an early read is still pending,
        // not a disappeared cue.
        let latest = replay.history.last {
            $0.generation == generation && $0.kind == .appeared && now - $0.monoUs >= 100_000
        }
        let active = latest.map { event in replay.activeText.contains { $0.id == event.id } } ?? false
        let next = latest?.text ?? ""
        if text != next { text = next }
        if timeUs != latest?.monoUs {
            desktop.clear()
            timeUs = latest?.monoUs
            lastFrame = latest.flatMap { positions[$0.id] }
        }
        let crop = evidence.last { $0.ref == latest?.frameRef }?.crop
        if preview !== crop { preview = crop }
        if !active && visible { desktop.clear() }
        if visible != active { visible = active }
        let box = active ? latest?.rect.map { CGRect(x: $0[0], y: $0[1], width: $0[2], height: $0[3]) } : nil
        if rect != box { rect = box }
    }
}
