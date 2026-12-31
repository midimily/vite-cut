import AVFoundation
import SwiftUI
import ImageIO

struct PlaybackSegment: Equatable {
    let url: URL
    let start, sourceStart, duration: Double
    let muted: Bool
    var kind = "video"
    var volume = 1.0
    var gainKeys: [Clip.Gain] = []
}

@MainActor
final class Playback: ObservableObject {
    enum Event { case started, paused, ended, failed }
    var onEvent: ((Event) -> Void)?
    let player = AVPlayer()
    @Published private(set) var time = 0.0
    @Published private(set) var isPlaying = false
    @Published private(set) var duration = 0.0
    @Published private(set) var errorMessage: String?

    private var stills = [URL?: Still]()
    private var generation = 0
    private var clock: Any?
    private var closing: NSObjectProtocol?
    private var notifications: [NSObjectProtocol] = []
    private var status: NSKeyValueObservation?

    init() {
        closing = NotificationCenter.default.addObserver(
            forName: NSApplication.willTerminateNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.stills.removeAll() }
        }
        clock = player.addPeriodicTimeObserver(
            forInterval: CMTime(value: 1, timescale: 30), queue: .main
        ) { [weak self] instant in
            MainActor.assumeIsolated {
                guard let self, self.isPlaying, instant.isNumeric else { return }
                self.time = min(self.duration, max(0, instant.seconds))
            }
        }
    }

    deinit {
        if let clock { player.removeTimeObserver(clock) }
        if let closing { NotificationCenter.default.removeObserver(closing) }
        for observer in notifications { NotificationCenter.default.removeObserver(observer) }
    }

    func load(_ segments: [PlaybackSegment], size: CGSize, at position: Double) async {
        generation += 1
        let request = generation
        pause()
        status = nil
        for observer in notifications { NotificationCenter.default.removeObserver(observer) }
        notifications.removeAll()
        player.replaceCurrentItem(with: nil)
        let images = Set(segments.filter { $0.kind == "image" }.map(\.url))
        stills = stills.filter { key, _ in key.map(images.contains) ?? !segments.isEmpty }
        errorMessage = nil
        duration = segments.map { $0.start + $0.duration }.max() ?? 0
        time = min(max(position, 0), duration)
        guard !segments.isEmpty else { return }

        do {
            let item = try await compose(segments, size: size, request: request)
            // A newer edit may have superseded this composition while loading its files.
            guard generation == request else { return }
            observe(item)
            player.replaceCurrentItem(with: item)
            seek(time)
        } catch {
            guard generation == request else { return }
            errorMessage = "无法预览，\(error.localizedDescription)"
        }
    }

    func pause() {
        stop(.paused)
    }

    private func stop(_ event: Event) {
        player.pause()
        guard isPlaying else { return }
        isPlaying = false
        onEvent?(event)
    }

    func toggle() {
        if isPlaying { pause(); return }
        guard player.currentItem != nil, errorMessage == nil else { return }
        if time >= duration { seek(0) }
        isPlaying = true
        onEvent?(.started)
        player.play()
    }

    func seek(_ seconds: Double) {
        guard seconds.isFinite else { return }
        time = max(0, min(seconds, duration))
        // Keep the final frame visible when the playhead is parked at the out point.
        let target = time >= duration ? max(0, duration - 1.0 / 30) : time
        player.seek(to: Self.timestamp(target), toleranceBefore: .zero, toleranceAfter: .zero)
    }

    private static func frameTime(_ seconds: Double) -> CMTime {
        CMTime(value: CMTimeValue((seconds * 30).rounded()), timescale: 30)
    }

    // MCP rounds to 4 decimals. A cut reported as 0.0333 must start on frame 1,
    // while a truly sub-frame source offset should retain its original timing.
    private static func timestamp(_ seconds: Double) -> CMTime {
        let frame = frameTime(seconds)
        if abs(seconds - frame.seconds) <= 0.0001 { return frame }
        return CMTime(seconds: seconds, preferredTimescale: 30_000)
    }

    private func observe(_ item: AVPlayerItem) {
        status = item.observe(\.status, options: [.initial, .new]) { [weak self] item, _ in
            guard item.status == .failed else { return }
            Task { @MainActor [weak self] in
                guard let self, self.player.currentItem === item else { return }
                self.errorMessage = item.error?.localizedDescription ?? "当前素材无法在 Mac 上预览"
                self.stop(.failed)
            }
        }
        let center = NotificationCenter.default
        notifications = [
            center.addObserver(forName: AVPlayerItem.didPlayToEndTimeNotification,
                               object: item, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, self.player.currentItem === item, self.isPlaying else { return }
                    // Notify observers before parking the last frame resets video outputs.
                    self.stop(.ended)
                    self.seek(self.duration)
                }
            },
            center.addObserver(forName: AVPlayerItem.failedToPlayToEndTimeNotification,
                               object: item, queue: .main) { [weak self] notification in
                MainActor.assumeIsolated {
                    guard let self, self.player.currentItem === item else { return }
                    let error = notification.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
                    self.errorMessage = error?.localizedDescription ?? "预览播放中断"
                    self.stop(.failed)
                }
            }
        ]
    }

    private func compose(_ segments: [PlaybackSegment], size: CGSize, request: Int) async throws -> AVPlayerItem {
        let movie = AVMutableComposition()
        func track(_ type: AVMediaType) throws -> AVMutableCompositionTrack {
            guard let track = movie.addMutableTrack(withMediaType: type, preferredTrackID: kCMPersistentTrackID_Invalid)
            else { throw CocoaError(.fileReadUnknown) }
            return track
        }
        guard size.width > 0, size.height > 0 else { throw CocoaError(.fileReadCorruptFile) }
        let video = try track(.video)
        let original = try track(.audio)
        let bed = try track(.audio)
        let originalGain = AVMutableAudioMixInputParameters(track: original)
        let bedGain = AVMutableAudioMixInputParameters(track: bed)
        var layer = AVVideoCompositionLayerInstruction.Configuration(assetTrack: video)
        var assets: [URL: AVURLAsset] = [:]
        var visualEnd = CMTime.zero

        // Insert a one-frame sample and stretch only that sample. This keeps seeking
        // independent of photo duration. A nil URL fills an audio-only span with black.
        func insertStill(_ url: URL?, until end: CMTime) async throws {
            guard end > visualEnd else { return }
            let metadata = try url?.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
            let proxy: Still
            if let cached = stills[url], cached.modified == metadata?.contentModificationDate,
               cached.byteCount == metadata?.fileSize {
                proxy = cached
            } else {
                proxy = try await Still(source: url, metadata: metadata)
                guard generation == request else { throw CancellationError() }
                stills[url] = proxy
            }
            guard let source = try await proxy.asset.loadTracks(withMediaType: .video).first else {
                throw CocoaError(.fileReadCorruptFile)
            }
            let (range, naturalSize) = try await source.load(.timeRange, .naturalSize)
            guard !range.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
            try video.insertTimeRange(range, of: source, at: visualEnd)
            video.scaleTimeRange(CMTimeRange(start: visualEnd, duration: range.duration), toDuration: end - visualEnd)
            layer.setTransform(Self.fit(naturalSize, .identity, in: size), at: visualEnd)
            visualEnd = end
        }

        for segment in segments.sorted(by: { $0.start < $1.start }) {
            try Task.checkCancellation()
            guard generation == request else { throw CancellationError() }
            guard segment.url.isFileURL, FileManager.default.isReadableFile(atPath: segment.url.path) else {
                throw CocoaError(.fileReadNoSuchFile, userInfo: [
                    NSLocalizedDescriptionKey: "请检查「\(segment.url.lastPathComponent)」是否仍在原位置。"
                ])
            }
            let audioOnly = segment.kind == "audio"
            let start = audioOnly ? Self.timestamp(segment.start) : Self.frameTime(segment.start)
            let endTime = segment.start + segment.duration
            let end = audioOnly ? Self.timestamp(endTime) : Self.frameTime(endTime)
            guard start < end else { continue }
            if !audioOnly { try await insertStill(nil, until: start) }
            if segment.kind == "image" {
                try await insertStill(segment.url, until: end)
                continue
            }
            let asset = assets[segment.url] ?? AVURLAsset(url: segment.url)
            assets[segment.url] = asset
            let range = CMTimeRange(start: Self.timestamp(segment.sourceStart), duration: end - start)
            if !audioOnly {
                guard let source = try await asset.loadTracks(withMediaType: .video).first else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                let (naturalSize, orientation, bounds) = try await source.load(.naturalSize, .preferredTransform, .timeRange)
                let available = range.intersection(bounds)
                guard !available.isEmpty, naturalSize.width > 0, naturalSize.height > 0 else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                let visualStart = start + (available.start - range.start)
                try video.insertTimeRange(available, of: source, at: visualStart)
                layer.setTransform(Self.fit(naturalSize, orientation, in: size), at: visualStart)
                visualEnd = visualStart + available.duration
            }
            guard !segment.muted else { continue }
            guard let audio = try await asset.loadTracks(withMediaType: .audio).first else {
                if audioOnly { throw CocoaError(.fileReadCorruptFile) }
                continue
            }
            let audible = range.intersection(try await audio.load(.timeRange))
            if !audible.isEmpty {
                let at = start + (audible.start - range.start)
                let destination = audioOnly ? bed : original
                let gain = audioOnly ? bedGain : originalGain
                try destination.insertTimeRange(audible, of: audio, at: at)
                // Concat stores linear gain values at source-relative ticks.
                // Clip each ramp to the audible range, including trimmed heads.
                let keys = segment.gainKeys
                func level(_ v: Double) -> Float { Float(min(1, max(0, v))) }
                gain.setVolume(level(keys.first?.value ?? segment.volume), at: at)
                for (left, right) in zip(keys, keys.dropFirst()) where right.seconds > left.seconds {
                    let from = max(left.seconds, (at - start).seconds)
                    let to = min(right.seconds, (at + audible.duration - start).seconds)
                    if to <= from {
                        if right.seconds <= (at - start).seconds { gain.setVolume(level(right.value), at: at) }
                        continue
                    }
                    func value(_ t: Double) -> Float {
                        level(left.value + (right.value - left.value) * (t - left.seconds) / (right.seconds - left.seconds))
                    }
                    let ramp = CMTimeRange(start: start + Self.timestamp(from), end: start + Self.timestamp(to))
                    if !ramp.isEmpty {
                        gain.setVolumeRamp(fromStartVolume: value(from), toEndVolume: value(to), timeRange: ramp)
                    }
                }
            }
        }
        guard generation == request else { throw CancellationError() }
        try await insertStill(nil, until: max(Self.frameTime(duration), CMTime(value: 1, timescale: 30)))
        let mix = AVMutableAudioMix()
        mix.inputParameters = [originalGain, bedGain]
        let instruction = AVVideoCompositionInstruction(configuration: .init(
            backgroundColor: CGColor(gray: 0, alpha: 1),
            layerInstructions: [AVVideoCompositionLayerInstruction(configuration: layer)],
            timeRange: CMTimeRange(start: .zero, duration: movie.duration)
        ))
        let item = AVPlayerItem(asset: movie)
        item.audioMix = mix
        item.videoComposition = AVVideoComposition(configuration: .init(
            frameDuration: CMTime(value: 1, timescale: 30), instructions: [instruction], renderSize: size
        ))
        return item
    }

    private static func fit(_ naturalSize: CGSize, _ orientation: CGAffineTransform, in size: CGSize) -> CGAffineTransform {
        let rect = CGRect(origin: .zero, size: naturalSize).applying(orientation)
        let scale = min(size.width / rect.width, size.height / rect.height)
        return orientation.concatenating(CGAffineTransform(scaleX: scale, y: scale))
            .concatenating(CGAffineTransform(translationX: size.width / 2 - rect.midX * scale,
                                             y: size.height / 2 - rect.midY * scale))
    }
}

// A single native preview frame, held for the duration of each occurrence.
// The original file remains the only input to engine exports.
private final class Still {
    let asset: AVURLAsset
    let modified: Date?
    let byteCount: Int?

    init(source: URL?, metadata: URLResourceValues?) async throws {
        modified = metadata?.contentModificationDate
        byteCount = metadata?.fileSize
        let target = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mov")
        do {
            let frame = try Self.frame(source)
            let writer = try AVAssetWriter(outputURL: target, fileType: .mov)
            let settings: [String: Any] = [
                AVVideoCodecKey: AVVideoCodecType.jpeg,
                AVVideoWidthKey: CVPixelBufferGetWidth(frame),
                AVVideoHeightKey: CVPixelBufferGetHeight(frame)
            ]
            guard writer.canApply(outputSettings: settings, forMediaType: .video) else {
                throw CocoaError(.fileWriteUnsupportedScheme)
            }
            let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
            let receiver = writer.inputPixelBufferReceiver(for: input, pixelBufferAttributes: nil)
            try writer.start()
            writer.startSession(atSourceTime: .zero)
            try await receiver.append(CVReadOnlyPixelBuffer(unsafeBuffer: frame), with: .zero)
            writer.endSession(atSourceTime: CMTime(value: 1, timescale: 30))
            receiver.finish()
            await writer.finishWriting()
            guard writer.status == .completed else { throw writer.error ?? CocoaError(.fileWriteUnknown) }
            asset = AVURLAsset(url: target)
        } catch {
            try? FileManager.default.removeItem(at: target)
            throw error
        }
    }

    deinit { try? FileManager.default.removeItem(at: asset.url) }

    private static func frame(_ url: URL?) throws -> CVPixelBuffer {
        var image: CGImage?
        if let url {
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 1920
            ]
            guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
                  let decoded = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
                throw CocoaError(.fileReadCorruptFile)
            }
            image = decoded
        }
        let width = max(16, image?.width ?? 16)
        let height = max(16, image?.height ?? 16)
        var raw: CVPixelBuffer?
        let code = CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, nil, &raw)
        guard code == kCVReturnSuccess, let buffer = raw,
              CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess else { throw CocoaError(.fileReadUnknown) }
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        let flags = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
        guard let ctx = CGContext(data: CVPixelBufferGetBaseAddress(buffer), width: width, height: height,
                                  bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
                                  space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: flags) else {
            throw CocoaError(.fileReadUnknown)
        }
        let rect = CGRect(x: 0, y: 0, width: width, height: height)
        ctx.setFillColor(gray: 0, alpha: 1)
        ctx.fill(rect)
        if let image { ctx.draw(image, in: rect) }
        return buffer
    }
}

struct PlayerSurface: NSViewRepresentable {
    let player: AVPlayer

    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        let layer = AVPlayerLayer(player: player)
        layer.videoGravity = .resizeAspect
        layer.backgroundColor = CGColor(gray: 0, alpha: 1)
        view.layer = layer
        view.wantsLayer = true
        return view
    }

    func updateNSView(_ view: NSView, context: Context) {
        if let layer = view.layer as? AVPlayerLayer, layer.player !== player { layer.player = player }
    }
}
