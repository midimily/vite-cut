import AVFoundation
import Combine
import CoreText
import Darwin

// T08 load, not desktop certification. The two independent local sources are
// a looping 1080p H.264 player and computer-generated 720p window frames.
@main @MainActor
enum DiveStressSmoke {
    private enum Failure: String, Error { case arguments, image, writer, output, memory, injected, release }
    private static let fps = 30
    private static let message = "导出失败：磁盘空间不足"

    private static func rss() throws -> Int {
        var data = mach_task_basic_info()
        var count = mach_msg_type_number_t(MemoryLayout.size(ofValue: data) / MemoryLayout<integer_t>.size)
        let result = withUnsafeMutablePointer(to: &data) { ptr in
            ptr.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(MACH_TASK_BASIC_INFO), $0, &count)
            }
        }
        guard result == KERN_SUCCESS else { throw Failure.memory }
        return Int(data.resident_size)
    }

    private static func pixels(movie: Bool, position: Int, alert: Bool) throws -> CVPixelBuffer {
        let w = movie ? 1920 : 1280, h = movie ? 1080 : 720
        var result: CVPixelBuffer?
        guard CVPixelBufferCreate(nil, w, h, kCVPixelFormatType_32BGRA, nil, &result) == kCVReturnSuccess,
              let buffer = result, CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess else { throw Failure.image }
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        guard let context = CGContext(data: CVPixelBufferGetBaseAddress(buffer), width: w, height: h, bitsPerComponent: 8,
                                      bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), space: CGColorSpaceCreateDeviceRGB(),
                                      bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue |
                                                  CGBitmapInfo.byteOrder32Little.rawValue) else { throw Failure.image }
        func fill(_ x: Int, _ y: Int, _ width: Int, _ height: Int, _ value: CGFloat) {
            context.setFillColor(gray: value, alpha: 1)
            context.fill(CGRect(x: x, y: y, width: width, height: height))
        }
        fill(0, 0, w, h, movie && position >= 4 ? 0.69 : 0.12)
        fill(50, h-100, 100 + 64 * (position % 4), 55, 0.96)
        if alert {
            fill(460, 328, 360, 64, 1)
            let title = NSAttributedString(string: message, attributes: [
                NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName("PingFangSC-Medium" as CFString, 26, nil),
                NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 0, alpha: 1)
            ])
            let line = CTLineCreateWithAttributedString(title)
            context.textPosition = CGPoint(x: 640 - CTLineGetTypographicBounds(line, nil, nil, nil)/2, y: 350)
            CTLineDraw(line, context)
        }
        return buffer
    }

    private static func fixture(_ url: URL) async throws {
        let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 1920, AVVideoHeightKey: 1080
        ])
        let sink = writer.inputPixelBufferReceiver(for: input, pixelBufferAttributes: nil)
        try writer.start()
        writer.startSession(atSourceTime: .zero)
        for block in 0..<24 {
            let buffer = try pixels(movie: true, position: block % 8, alert: false)
            for i in 0..<15 {
                try await sink.append(CVReadOnlyPixelBuffer(unsafeBuffer: buffer),
                                      with: CMTime(value: Int64(block*15+i), timescale: 30))
            }
        }
        writer.endSession(atSourceTime: CMTime(value: 12, timescale: 1))
        sink.finish()
        await writer.finishWriting()
        guard writer.status == .completed else { throw Failure.writer }
    }

    private static func write(_ data: [String: Any], _ url: URL) throws {
        try JSONSerialization.data(withJSONObject: data, options: [.sortedKeys, .prettyPrinted]).write(to: url, options: .atomic)
    }

    private static func run(_ folder: URL, seconds: Int) async throws -> [String: Any] {
        let asset = folder.appendingPathComponent("load.mov")
        try await fixture(asset)
        let screens = try (0..<8).map { try pixels(movie: false, position: $0 % 4, alert: $0 >= 4) }
        let player = AVQueuePlayer()
        player.isMuted = true
        let looper = AVPlayerLooper(player: player, templateItem: AVPlayerItem(url: asset))
        let synthetic = AVPlayer()
        player.play()
        defer { player.pause(); looper.disableLooping() }
        for _ in 0..<100 {
            if player.currentTime().seconds > 0.5 { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        guard player.currentTime().seconds > 0.5 else { throw Failure.output }
        let baseline = try rss()
        var peak = baseline
        let video = DiveCapture()
        var reads = 0
        let window = DiveCapture { image in
            // This closure is invoked on a single OCR queue. Periodic stalls
            // and errors are injected only for moving background regions.
            if image.width < 330 {
                reads += 1
                if reads.isMultiple(of: 17) { Thread.sleep(forTimeInterval: 0.45) }
                if reads.isMultiple(of: 31) { throw Failure.injected }
            }
            return try DiveOCR().read(image).map(\.text).joined()
        }
        var movieFrames = 0
        let subscription = video.$frames.sink { if $0 > 0 { movieFrames += 1 } }
        video.observe(player)
        window.observe(synthetic)
        var tick = 0, sent = 0, nextReport = 0, delivered = 0, previous = -1, failures = 0
        var latencies = [Int]()
        var closed = 0
        var lastClosed = -1
        let start = DiveCapture.hostUs()
        var previousGap = 0, previousVideoGap = 0
        var reasons = [String: Int]()
        func tally(_ capture: DiveCapture, _ last: inout Int) {
            for gap in capture.gaps where gap.endUs > last {
                reasons[gap.reason, default: 0] += 1
                last = max(last, gap.endUs)
            }
        }
        func report(_ status: String) throws -> [String: Any] {
            let current = try rss()
            peak = max(peak, current)
            tally(video, &previousVideoGap)
            tally(window, &previousGap)
            let sorted = latencies.sorted()
            let elapsed = Double(DiveCapture.hostUs() - start) / 1e6
            return ["v": 1, "suite": "T08-local", "status": status, "pid": getpid(), "targetSeconds": seconds,
                    "elapsedSeconds": elapsed, "fps": fps, "loops": looper.loopCount,
                    "playerFrames": movieFrames, "playerFPS": Double(movieFrames) / max(0.01, elapsed),
                    "playerDrops": video.dropped, "syntheticSent": sent, "syntheticFrames": window.frames,
                    "syntheticSkipped": tick-sent, "syntheticDrops": window.dropped, "gapReasons": reasons,
                    "alertOpportunities": seconds / 2, "detected": delivered, "closed": closed, "misreads": failures,
                    "latencyP95Ms": sorted.isEmpty ? -1 : sorted[(sorted.count*95-1)/100],
                    "latencyMaxMs": sorted.last ?? -1, "baselineRSS": baseline, "currentRSS": current, "peakRSS": peak,
                    "extraPeakBytes": peak-baseline, "within256MiB": peak-baseline <= 256 << 20,
                    "windowCapture": "untested", "desktopActions": false, "vision": true, "faultInjection": true]
        }
        let progress = folder.appendingPathComponent("progress.json")
        while tick < seconds * fps {
            let due = start + tick * 1_000_000 / fps
            let delay = due - DiveCapture.hostUs()
            if delay > 0 { try await Task.sleep(for: .microseconds(delay)) }
            let now = DiveCapture.hostUs()
            tick = max(tick, (now-start)*fps/1_000_000)
            if tick >= seconds * fps { break }
            let alert = (32..<35).contains(tick%60)
            let index = (tick/8)%4 + (alert ? 4 : 0)
            window.accept(screens[index], capturedUs: now, frame: tick)
            sent += 1
            if let frame = window.lastFrame, (32..<35).contains(frame%60) {
                if frame != previous {
                    previous = frame
                    if window.text == message {
                        delivered += 1
                        latencies.append((now-start-frame*1_000_000/fps)/1000)
                    } else { failures += 1 }
                }
                if frame != lastClosed && tick >= frame + 4 && !window.visible && window.text == message {
                    closed += 1
                    lastClosed = frame
                }
            }
            tick += 1
            if tick >= nextReport {
                let sample = try report("running")
                try write(sample, progress)
                nextReport = tick + 5*fps
            }
        }
        try await Task.sleep(for: .milliseconds(500))
        var final = try report("completed")
        subscription.cancel()
        let stopping = DiveCapture.hostUs()
        video.stop()
        window.stop()
        for _ in 0..<150 {
            if video.released && window.released { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        final["drainUs"] = DiveCapture.hostUs() - stopping
        guard video.released, window.released, video.text.isEmpty, window.text.isEmpty,
              player.items().allSatisfy({ $0.outputs.isEmpty }) else {
            throw Failure.release
        }
        final["released"] = true
        final["postStopRSS"] = try rss()
        guard movieFrames > 0, sent > 0, delivered > 0 else { throw Failure.output }
        try write(final, progress)
        return final
    }

    static func main() async throws {
        let args = CommandLine.arguments
        guard args.count == 3, let seconds = Int(args[2]), (10...7200).contains(seconds) else { throw Failure.arguments }
        let folder = URL(fileURLWithPath: args[1], isDirectory: true)
        let summary = folder.appendingPathComponent("summary.json")
        do {
            let result = try await run(folder, seconds: seconds)
            try write(result, summary)
            print(String(decoding: try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys]), as: UTF8.self))
        } catch {
            try? write(["status": "failed", "reason": (error as? Failure)?.rawValue ?? "runtime"], summary)
            throw error
        }
    }
}
