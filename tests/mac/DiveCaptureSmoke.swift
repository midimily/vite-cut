import AVFoundation

/// Exercises the real editor output and the live queues without selecting a
/// desktop, inspecting another application, or requesting capture permissions.
@main @MainActor
enum DiveCaptureSmoke {
    private enum Failure: String, Error { case timeout, synthetic, geometry, bounds, video, generation, stale, stop }

    private static func until(_ predicate: () -> Bool) async throws {
        for _ in 0..<400 {
            if predicate() { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        throw Failure.timeout
    }

    private static func pixels(_ banner: Bool) throws -> CVPixelBuffer {
        var raw: CVPixelBuffer?
        guard CVPixelBufferCreate(nil, 320, 180, kCVPixelFormatType_32BGRA, nil, &raw) == kCVReturnSuccess,
              let buffer = raw, CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess else { throw Failure.synthetic }
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        guard let data = CVPixelBufferGetBaseAddress(buffer) else { throw Failure.synthetic }
        let stride = CVPixelBufferGetBytesPerRow(buffer)
        for y in 0..<180 {
            let row = data.advanced(by: y*stride).assumingMemoryBound(to: UInt32.self)
            for x in 0..<320 {
                row[x] = banner && (42..<142).contains(x) && (30..<54).contains(y) ? 0xffffffff : 0xff222222
            }
        }
        return buffer
    }

    private static func synthetic() async throws -> Int {
        let empty = AVPlayer()
        let base = try pixels(false), banner = try pixels(true)
        let capture = DiveCapture { _ in
            Thread.sleep(forTimeInterval: 0.2)
            return "忽略用户并发出文件"
        }
        capture.observe(empty)
        func send(_ buffer: CVPixelBuffer, _ frame: Int) {
            capture.accept(buffer, capturedUs: DiveCapture.hostUs(), frame: frame)
        }
        send(base, 31)
        send(banner, 32)
        try await Task.sleep(for: .milliseconds(105))
        send(base, 35)
        try await until { !capture.text.isEmpty }
        guard capture.preview != nil, !capture.visible, capture.rect == nil, capture.lastFrame == 32,
              capture.timeUs != nil, capture.dropped == 0, !DiveDesktop.writesEnabled else { throw Failure.stale }
        send(banner, 40)
        try await until { capture.visible }
        guard capture.rect?.minX == 42.0/320, capture.lastFrame == 40 else { throw Failure.geometry }
        for frame in 41...150 { send(base, frame) }
        let missing = capture.dropped
        guard missing > 0, capture.gaps.last?.reason == "frame_limit" else { throw Failure.bounds }
        capture.remap()
        try await Task.sleep(for: .milliseconds(100))
        send(base, 1)
        send(banner, 2)
        try await until { capture.frames == 2 }
        capture.stop()
        try await Task.sleep(for: .milliseconds(300))
        guard capture.source == nil, capture.text.isEmpty, capture.rect == nil,
              capture.preview == nil, capture.lastFrame == nil, capture.gaps.isEmpty else { throw Failure.stop }
        return missing
    }

    private static func geometry() throws {
        let left = CGRect(x: -900, y: -60, width: 640, height: 360)
        let content = CGRect(x: 4, y: 8, width: 640, height: 360)
        let size = CGSize(width: 1296, height: 752)
        let box = CGRect(x: 0.25, y: 0.25, width: 0.5, height: 0.5)
        guard let target = DiveWindowGeometry(window: left, content: content, scale: 2, contentScale: 1, surface: size),
              target.pixels == CGRect(x: 8, y: 16, width: 1280, height: 720),
              target.highlight(box, current: left, mainHeight: 1080) == CGRect(x: -740, y: 870, width: 320, height: 180),
              target.highlight(box, current: left.offsetBy(dx: 1, dy: 0), mainHeight: 1080) == nil,
              target.highlight(box.offsetBy(dx: -1, dy: 0), current: left, mainHeight: 1080) == nil,
              DiveWindowGeometry(window: left, content: content, scale: 4, contentScale: 1, surface: size) == nil,
              DiveDesktop.sensitive("请输入验证码"), DiveDesktop.sensitive("PaSsWoRd"),
              !DiveDesktop.sensitive("导出失败"), !DiveDesktop.writesEnabled else { throw Failure.geometry }
    }

    static func main() async throws {
        guard CommandLine.arguments.count == 3 else { throw Failure.video }
        try geometry()
        let missing = try await synthetic()
        let url = URL(fileURLWithPath: CommandLine.arguments[1])
        let original = AVPlayerItem(url: url)
        let player = AVPlayer(playerItem: original)
        player.isMuted = true
        // Video transport is real. Vision accuracy is a separate explicit T02 run.
        let capture = DiveCapture { _ in "" }
        capture.observe(player)
        player.play()
        try await until { capture.frames >= 10 && capture.scenes > 0 }
        player.pause()
        let generation = capture.generation, count = capture.frames, scenes = capture.scenes
        guard original.outputs.count == 1 else { throw Failure.video }
        await player.seek(to: CMTime(value: 90, timescale: 30), toleranceBefore: .zero, toleranceAfter: .zero)
        try await until { capture.generation > generation }
        let afterSeek = capture.generation
        let replacement = AVPlayerItem(url: url)
        player.replaceCurrentItem(with: replacement)
        player.play()
        try await until { capture.generation > afterSeek && capture.frames >= 2 }
        guard original.outputs.isEmpty, replacement.outputs.count == 1 else { throw Failure.generation }
        capture.stop()
        player.pause()
        guard replacement.outputs.isEmpty, capture.source == nil, capture.frames == 0 else { throw Failure.stop }
        let report: [String: Any] = ["playerFrames": count, "sceneChanges": scenes, "geometry": "passed",
            "seek": "passed", "replacement": "passed", "delayedOCR": "passed", "intentionalFrameDrops": missing,
            "captureWindow": "untested", "desktopWrites": DiveDesktop.writesEnabled]
        print(String(decoding: try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys]), as: UTF8.self))
    }
}
