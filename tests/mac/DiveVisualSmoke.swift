import Foundation
import CoreGraphics
import CoreText
import CryptoKit

enum DiveVisualSmoke {
    private enum Failure: Error { case fixture, image }
    private struct Sample: Decodable {
        let v, annotationVersion, fps, frames, width, height, sceneFrame, demoStart, demoDuration, negativeFramesEach: Int
        let rect, firstFrames, durations: [Int]
        let text: String
        let negatives: [String]
        var bounds: CGRect {
            CGRect(x: CGFloat(rect[0]) / CGFloat(width), y: CGFloat(rect[1]) / CGFloat(height),
                   width: CGFloat(rect[2]) / CGFloat(width), height: CGFloat(rect[3]) / CGFloat(height))
        }
        init(_ fixtures: URL) throws {
            self = try JSONDecoder().decode(Sample.self, from: Data(contentsOf: fixtures.appendingPathComponent("visual.json")))
            guard v == 1, annotationVersion == 1, fps == 30, frames == 180, width == 1280, height == 720,
                  rect == [460,328,360,64], firstFrames == [30,59], durations == [3,6,15,30,60], sceneFrame == 120,
                  demoStart == 32, demoDuration == 3, negatives == ["none","flash","hover","scroll"],
                  negativeFramesEach == 600 * fps / negatives.count else { throw Failure.fixture }
        }
    }
    typealias Event = (frame: Int, change: DiveDelta.Change)
    private typealias Trace = (events: [Event], dropped: Int)

    // Each sequence gets a fresh detector. Generated stills and their thumbnails are shared.
    private static func detect(_ count: Int, at: (Int) -> DiveDelta.Frame) throws -> Trace {
        var detector = DiveDelta()
        var events = [Event]()
        for frame in 0..<count {
            for change in try detector.push(at(frame)) { events.append((frame, change)) }
        }
        return (events, detector.dropped)
    }

    private static func positive(_ s: Sample, _ samples: [DiveDelta.Frame], start: Int, duration: Int) throws -> Trace {
        try detect(s.frames) { frame in
            if frame >= s.sceneFrame { return samples[2] }
            return (start..<(start + duration)).contains(frame) ? samples[1] : samples[0]
        }
    }

    static func trace(fixtures: URL) throws -> [Event] {
        let s = try Sample(fixtures)
        return try positive(s, render(s), start: s.demoStart, duration: s.demoDuration).events
    }

    static func checkTransitions(fixtures: URL) throws -> Bool {
        let s = try Sample(fixtures)
        let samples = try render(s)
        // A → B → original background → A. Only banners may acquire new IDs.
        let sequence = [0, 1, 8, 0, 1, 0]
        let events = try detect(sequence.count) { samples[sequence[$0]] }.events
        guard events.map(\.frame) == [1, 2, 2, 3, 4, 5],
              case let .appeared(first, _, _) = events[0].change,
              case .disappeared(first) = events[1].change,
              case let .appeared(second, _, _) = events[2].change,
              case .disappeared(second) = events[3].change,
              case let .appeared(third, _, _) = events[4].change,
              case .disappeared(third) = events[5].change,
              Set([first, second, third]).count == 3 else { return false }
        let sample = try positive(s, samples, start: s.demoStart, duration: s.demoDuration).events
        func attempt(_ batch: inout VisionBatch, fail: Bool) -> [String: Any] {
            batch.evaluate(sample, s, start: s.demoStart, duration: s.demoDuration) { _ in
                if fail { throw Failure.image }
                return s.text
            }
        }
        var cold = VisionBatch.pending, warm = VisionBatch.pending
        guard attempt(&cold, fail: true)["reason"] as? String == "vision_unavailable",
              attempt(&cold, fail: false)["status"] as? String == "untested",
              attempt(&warm, fail: false)["status"] as? String == "passed" else { return false }
        let failed = attempt(&warm, fail: true)
        return failed["status"] as? String == "failed" && failed["reason"] as? String == "vision_read" &&
               attempt(&warm, fail: false)["status"] as? String == "passed"
    }

    private enum VisionBatch {
        case pending, ready, unavailable

        mutating func evaluate(_ events: [Event], _ s: Sample, start: Int?, duration: Int,
                               read: (CGImage) throws -> String?) -> [String: Any] {
            if self != .unavailable {
                do {
                    return try score(events, s, start: start, duration: duration) { crop in
                        let text = try read(crop)
                        self = .ready
                        return text
                    }
                } catch {
                    // A working service that fails on one crop still owes us all later samples.
                    if self == .ready { return ["status": "failed", "reason": "vision_read"] }
                    self = .unavailable
                }
            }
            return ["status": "untested", "reason": "vision_unavailable"]
        }
    }

    private static func normalized(_ text: String) -> String {
        text.precomposedStringWithCanonicalMapping.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }

    // All crops are read *after* replay. An OCR result must still describe the original region.
    private static func score(_ events: [Event], _ s: Sample, start: Int?, duration: Int,
                              read: (CGImage) throws -> String?) throws -> [String: Any] {
        let region = s.bounds
        var hits = 0, reads = 0, ends = 0, scene = [Int](), falseTexts = 0, regions = 0
        for (frame, change) in events {
            switch change {
            case let .appeared(id, rect, crop):
                regions += 1
                let text = try read(crop)
                guard let start else {
                    if let text, !text.isEmpty { falseTexts += 1 }
                    continue
                }
                let common = rect.intersection(region)
                let area = common.isNull ? 0 : common.width * common.height
                let iou = area / (rect.width * rect.height + region.width * region.height - area)
                guard frame == start, iou >= 0.5 else { continue }
                hits += 1
                if let text, normalized(text) == normalized(s.text) { reads += 1 }
                if events.contains(where: {
                    if case let .disappeared(ref) = $0.change { return ref == id && $0.frame == start + duration }
                    return false
                }) { ends += 1 }
            case .scene: scene.append(frame)
            case .disappeared: break
            }
        }
        if start == nil {
            var row: [String: Any] = ["status": falseTexts == 0 ? "passed" : "failed",
                                      "falseTexts": falseTexts, "regions": regions, "frames": s.negativeFramesEach]
            if falseTexts > 0 { row["reason"] = "false_positive" }
            return row
        }
        let checks = [("appearance", hits == 1 && regions == 1), ("recognition", reads == 1),
                      ("disappearance", ends == 1), ("scene", scene == [s.sceneFrame])]
        var row = Dictionary(uniqueKeysWithValues: checks) as [String: Any]
        if let failed = checks.first(where: { !$0.1 }) {
            row["status"] = "failed"
            row["reason"] = failed.0
        } else { row["status"] = "passed" }
        return row
    }
}

extension DiveVisualSmoke {
    // 0 empty, 1 banner, 2 scene change, 3 flash, 4 cursor, 5–7 scroll phases, 8 replacement.
    private static func render(_ s: Sample) throws -> [DiveDelta.Frame] {
        try (0...8).map { variant in
            guard let g = CGContext(data: nil, width: s.width, height: s.height, bitsPerComponent: 8,
                                    bytesPerRow: s.width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { throw Failure.image }
            func box(_ x: Int, _ y: Int, _ w: Int, _ h: Int, _ luma: CGFloat) {
                g.setFillColor(gray: luma, alpha: 1)
                g.fill(CGRect(x: x, y: s.height-y-h, width: w, height: h))
            }
            box(0, 0, s.width, s.height, 0.16)
            box(0, 0, s.width, 64, 0.33)
            box(32, 88, 280, 598, 0.25)
            box(338, 88, 914, 444, 0.10)
            for i in 0..<9 { box(338 + i*102, 556, 96, 130, 0.4) }
            if variant == 1 {
                let r = s.rect
                box(r[0], r[1], r[2], r[3], 1)
                let font = CTFontCreateWithName("PingFangSC-Medium" as CFString, 26, nil)
                let title = NSAttributedString(string: s.text, attributes: [
                    NSAttributedString.Key(kCTFontAttributeName as String): font,
                    NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 0, alpha: 1)
                ])
                let line = CTLineCreateWithAttributedString(title)
                let length = CTLineGetTypographicBounds(line, nil, nil, nil)
                g.textPosition = CGPoint(x: CGFloat(r[0]) + (CGFloat(r[2])-length)/2,
                                         y: CGFloat(s.height-r[1]-r[3]/2) - 10)
                CTLineDraw(line, g)
            }
            if variant == 2 { box(0, 0, s.width, s.height, 0.78) }
            if variant == 3 { box(0, 0, s.width, s.height, 1) }
            if variant == 4 {
                g.setFillColor(gray: 1, alpha: 1)
                g.move(to: CGPoint(x: 512, y: 420))
                g.addLine(to: CGPoint(x: 512, y: 388))
                g.addLine(to: CGPoint(x: 536, y: 396))
                g.fillPath()
            }
            if (5...7).contains(variant) {
                for j in 0..<14 { box(42, 88+j*42+(variant-5)*8, 244, 20, 0.72) }
            }
            if variant == 8 { box(s.rect[0], s.rect[1], s.rect[2], s.rect[3], 0.55) }
            guard let image = g.makeImage() else { throw Failure.image }
            return try DiveDelta.Frame(image)
        }
    }

    // The mock models a successful read only for a retained high-contrast banner.
    // It never receives the event's frame, duration, label, or expected score.
    static func mockText(_ crop: CGImage) throws -> String? {
        guard let data = crop.dataProvider?.data, let bytes = CFDataGetBytePtr(data), crop.bitsPerPixel == 32,
              crop.bytesPerRow * crop.height <= CFDataGetLength(data) else { throw Failure.image }
        var ink = 0, paper = 0
        for y in 0..<crop.height {
            for x in 0..<crop.width {
                let value = bytes[y*crop.bytesPerRow + x*4]
                if value < 8 { ink += 1 }
                if value > 248 { paper += 1 }
            }
        }
        return ink > 200 && paper > 2000 ? "导出失败：磁盘空间不足" : nil
    }

    static func run(fixtures: URL, vision: Bool) throws -> [String: Any] {
        let s = try Sample(fixtures)
        func now() -> UInt64 { DispatchTime.now().uptimeNanoseconds }
        func ms(_ start: UInt64) -> Double { Double(now()-start) / 1e6 }
        let begin = now()
        let samples = try render(s)
        var digest = SHA256()
        for sample in samples {
            guard let bytes = sample.image.dataProvider?.data else { throw Failure.image }
            digest.update(data: bytes as Data)
        }
        let renderMs = ms(begin)
        var cases = [[String: Any]](), detectMs = 0.0, mockMs = 0.0, visionTimes = [Double]()
        let ocr = DiveOCR()
        var batch = VisionBatch.pending, dropped = 0
        func check(_ name: String, start: Int?, duration: Int, replay: () throws -> Trace) throws {
            let t = now()
            let (events, missing) = try replay()
            dropped += missing
            detectMs += ms(t)
            for mode in ["mock", "vision"] {
                var row: [String: Any] = ["id": "t02-\(mode)-\(name)", "mode": mode, "durationFrames": duration,
                                          "frames": start == nil ? s.negativeFramesEach : s.frames]
                if let start { row["startFrame"] = start }
                if mode == "mock" {
                    let m = now()
                    let outcome = try score(events, s, start: start, duration: duration, read: mockText)
                    mockMs += ms(m)
                    row.merge(outcome) { _, new in new }
                } else if vision {
                    let outcome = batch.evaluate(events, s, start: start, duration: duration) { crop in
                        let v = now()
                        defer { visionTimes.append(ms(v)) }
                        return try autoreleasepool { try ocr.read(crop).map(\.text).joined() }
                    }
                    row.merge(outcome) { _, new in new }
                } else {
                    row["status"] = "untested"
                    row["reason"] = "vision_disabled"
                }
                if missing > 0 && row["status"] as? String != "untested" {
                    row["status"] = "failed"
                    row["reason"] = "region_limit"
                    row["dropped"] = missing
                }
                cases.append(row)
            }
        }
        for duration in s.durations {
            for start in s.firstFrames[0]...s.firstFrames[1] {
                try check("\(start)-\(duration)", start: start, duration: duration) {
                    try positive(s, samples, start: start, duration: duration)
                }
            }
        }
        for kind in s.negatives {
            try check(kind, start: nil, duration: 0) {
                try detect(s.negativeFramesEach) { frame in
                    let phase = frame % s.frames
                    switch kind {
                    case "flash" where phase == 32: return samples[3]
                    case "hover" where (32..<82).contains(phase): return samples[4]
                    case "scroll" where (32..<47).contains(phase): return samples[5 + (phase - 32)/5]
                    default: return samples[0]
                    }
                }
            }
        }
        var groups = [[String: Any]]()
        for mode in ["mock", "vision"] {
            for duration in s.durations + [0] {
                let rows = cases.filter { $0["mode"] as? String == mode && $0["durationFrames"] as? Int == duration }
                groups.append(["mode": mode, "durationFrames": duration, "samples": rows.count,
                               "passed": rows.filter { $0["status"] as? String == "passed" }.count,
                               "untested": rows.filter { $0["status"] as? String == "untested" }.count])
            }
        }
        var timing: [String: Any] = ["renderAndHash": renderMs, "detect": detectMs, "mock": mockMs,
                                     "vision": visionTimes.reduce(0, +)]
        if let cold = visionTimes.first { timing["visionCold"] = cold }
        let warm = visionTimes.dropFirst().sorted()
        if !warm.isEmpty { timing["visionWarmP95"] = warm[(warm.count*95-1)/100] }
        return ["cases": cases, "groups": groups, "timingMs": timing, "fps": s.fps, "visionCalls": visionTimes.count,
                "imageSHA256": digest.finalize().map { String(format: "%02x", $0) }.joined(),
                "annotationVersion": s.annotationVersion, "drops": ["region_limit": dropped]]
    }
}
