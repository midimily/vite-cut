import Foundation
import CryptoKit
import ImageIO

/// Read-only source evidence. One private snapshot per task, never a project or a live Draft.
struct DiveMedia {
    struct Picture {
        let requestedUs, atUs, untilUs: Int
        let pts: [Int]
        let jpeg: Data
    }

    struct Review {
        let decision: DiveCutDecision
        let scan: DiveCutScan
        let clip: DiveCutClip
        let durationUs: Int
        let pictures: [Picture]
        let muted: Bool
    }

    enum Failure: LocalizedError {
        case changed, range, stream, worker, limit, evidence
        var errorDescription: String? {
            switch self {
            case .changed: "素材已变更，请重新选择。"
            case .range: "原片时间或片段范围无效。"
            case .stream: "需要可核验的视频和明确的原声音轨。"
            case .worker: "本机分析进程或结果无效。"
            case .limit: "本次分析超出时间或容量限制。"
            case .evidence: "原片画面与显示时间无法相互核对。"
            }
        }
    }

    private let analysis, staging: URL
    private let timeout: Duration

    init(analysis: URL, staging: URL = FileManager.default.temporaryDirectory, timeout: Duration = .seconds(120)) {
        self.analysis = analysis
        self.staging = staging
        self.timeout = min(timeout, .seconds(120))
    }

    // The caller resolves the unique original-speed clip and excludes any additional audible track.
    func review(file: URL, sourceID: String, clipID: String, timelineStartTick: Int = 0,
                sourceStartTick: Int = 0, durationTick: Int? = nil, afterFrame: Int = 0,
                locks: [DiveCutLock] = [], expectedFingerprint: String? = nil, muted: Bool = false,
                includePreview: Bool = true) async throws -> Review {
        guard !sourceID.isEmpty, !clipID.isEmpty, [timelineStartTick, sourceStartTick, afterFrame].allSatisfy(diveInteger),
              locks.count <= 2000 else { throw Failure.range }
        return try await staged(file, expectedFingerprint) { job in
            let shots = try await job.read(.shots)
            let duration = shots.durationUs
            let ticks = Int(Int128(duration) * 3528 / 5)
            let clip = DiveCutClip(id: clipID, sourceId: sourceID, fingerprint: job.fingerprint, track: "video",
                                  mapping: "original", timelineStartTick: timelineStartTick,
                                  sourceStartTick: sourceStartTick, durationTick: durationTick ?? (ticks - sourceStartTick))
            guard clip.valid, sourceStartTick + clip.durationTick <= ticks else { throw Failure.range }
            guard let cuts = shots.result.cuts, shots.result.durationUs == duration, cuts.count <= 100_000,
                  cuts.allSatisfy({ (0..<duration).contains($0.atUs) }) else { throw Failure.worker }
            var events = cuts.enumerated().map {
                DiveCutEvent(id: "cut-\($0.offset+1)", kind: "shot", sourceUs: $0.element.atUs)
            }
            if shots.audioStreams == 0 && shots.audio == nil {
                events.append(.init(id: "no-audio", kind: "no_audio", sourceUs: 0, endUs: duration))
            } else {
                guard shots.audioStreams == 1, let audio = shots.audio else { throw Failure.stream }
                let vad = try await job.read(.vad)
                guard vad.audio?.stream == audio.stream, vad.durationUs == duration,
                      let coverage = vad.result.durationUs, (1...duration).contains(coverage),
                      let spans = vad.result.speechUs, spans.count <= 100_000 else { throw Failure.worker }
                for (i, span) in spans.enumerated() {
                    guard span.count == 2, span[0] >= 0, span[0] < span[1], span[1] <= coverage else { throw Failure.worker }
                    events.append(.init(id: "speech-\(i+1)", kind: "speech", sourceUs: span[0], endUs: span[1]))
                }
                events.append(.init(id: "speech-scan-1", kind: "coverage", sourceUs: 0, endUs: coverage))
            }
            let scan = DiveCutScan(sourceId: sourceID, fingerprint: job.fingerprint, events: events)
            // Preserve detected speech for inspection even when the host confirms the clip is muted.
            let audible = muted ? DiveCutScan(sourceId: sourceID, fingerprint: job.fingerprint,
                                               events: events.filter { $0.kind != "speech" }) : scan
            let decision = audible.decide(clips: [clip], selectedID: clipID, afterFrame: afterFrame, locks: locks)
            let requests = decision.previewFrames.map { frame in
                let relative = max(0, frame * DiveCutClip.ticksPerFrame - timelineStartTick)
                return Int((Int128(sourceStartTick + relative) * 5 + 1764) / 3528)
            }
            let pictures = !includePreview || requests.isEmpty ? [] : try await job.pictures(requests)
            return Review(decision: decision, scan: scan, clip: clip, durationUs: duration,
                          pictures: pictures, muted: muted)
        }
    }

    func pictures(file: URL, atUs: [Int], expectedFingerprint: String? = nil) async throws -> [Picture] {
        guard (1...6).contains(atUs.count), atUs.allSatisfy(diveInteger) else { throw Failure.range }
        return try await staged(file, expectedFingerprint) { try await $0.pictures(atUs) }
    }

    private struct Manifest: Decodable {
        let schemaVersion: Int
        let files: [String: String]
    }

    private static func hash(_ file: URL) throws -> String {
        try Task.checkCancellation()
        let info = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        guard info.isRegularFile == true, info.isSymbolicLink != true else { throw Failure.changed }
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        var digest = SHA256()
        while let block = try handle.read(upToCount: 2 << 20), !block.isEmpty {
            try Task.checkCancellation()
            digest.update(data: block)
        }
        return digest.finalize().map { String(format: "%02x", $0) }.joined()
    }

    private func staged<T>(_ file: URL, _ expected: String?, run: (Job) async throws -> T) async throws -> T {
        try Task.checkCancellation()
        let ext = file.pathExtension.lowercased()
        guard file.isFileURL, ["mov","mp4","m4v"].contains(ext) else { throw Failure.stream }
        let fingerprint = try Self.hash(file)
        guard expected == nil || fingerprint == expected else { throw Failure.changed }
        let key = "bin/vite-cut-analysis"
        let worker = analysis.appendingPathComponent(key)
        let manifest = try JSONDecoder().decode(Manifest.self, from: Data(contentsOf: analysis.appendingPathComponent("manifest.json")))
        guard manifest.schemaVersion == 1, try Self.hash(worker) == manifest.files[key] else { throw Failure.worker }
        let fm = FileManager.default
        let dir = staging.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: dir) }
        let copy = dir.appendingPathComponent("input." + ext)
        try fm.copyItem(at: file, to: copy)
        guard try Self.hash(copy) == fingerprint else { throw Failure.changed }
        let result = try await run(Job(dir: dir, worker: worker, ext: ext, fingerprint: fingerprint, timeout: timeout))
        guard try Self.hash(file) == fingerprint else { throw Failure.changed }
        try Task.checkCancellation()
        return result
    }
}

private extension DiveMedia {
    struct Packet: Decodable {
        struct Stream: Decodable { let stream: Int }
        struct Cut: Decodable { let atUs: Int }
        struct Result: Decodable {
            let status: String
            let durationUs, atUs: Int?
            let cuts: [Cut]?
            let speechUs: [[Int]]?
            let pts, frameUs: [Int]?
        }
        struct Media: Decodable {
            let video, audio: Stream?
            let durationUs, audioStreams: Int
            let result: Result
        }
        let event: String
        let data: Media
    }

    enum Action: String { case shots, vad, timestamps, picture }

    struct Job {
        let dir, worker: URL
        let ext, fingerprint: String
        let timeout: Duration

        func read(_ action: Action, atUs: Int? = nil) async throws -> Packet.Media {
            try Task.checkCancellation()
            let output = dir.appendingPathComponent("worker.out")
            try Data().write(to: output, options: .withoutOverwriting)
            defer { try? FileManager.default.removeItem(at: output) }
            let handle = try FileHandle(forWritingTo: output)
            defer { try? handle.close() }
            let process = Process()
            process.executableURL = worker
            process.arguments = [action.rawValue, ext, "base"] + (atUs.map { [String($0)] } ?? [])
            process.currentDirectoryURL = dir
            process.environment = ["HOME": dir.path, "TMPDIR": dir.path, "LANG": "en_US.UTF-8"]
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = handle
            process.standardError = FileHandle.nullDevice
            let start = ContinuousClock.now
            try process.run()
            defer {
                if process.isRunning {
                    // This is our own single-use worker. It has no project handles or shared state.
                    kill(process.processIdentifier, SIGKILL)
                    process.waitUntilExit()
                }
            }
            repeat {
                try Task.checkCancellation()
                guard ContinuousClock.now - start < timeout, try handle.offset() < 32 << 20 else { throw Failure.limit }
                if !process.isRunning { break }
                try await Task.sleep(for: .milliseconds(10))
            } while true
            guard process.terminationStatus == 0, try handle.offset() < 32 << 20,
                  let line = try Data(contentsOf: output).split(separator: 10).last,
                  let packet = try? JSONDecoder().decode(Packet.self, from: Data(line)),
                  packet.event == "result" else { throw Failure.worker }
            guard packet.data.video != nil, (1...86_400_000_000).contains(packet.data.durationUs) else {
                throw Failure.stream
            }
            guard packet.data.result.status == "completed" else { throw Failure.worker }
            return packet.data
        }

        // Resolve the displayed frame before seeking. Some codecs round a seek just before a
        // transition to the next keyframe. Never replace the requested evidence with that frame.
        func pictures(_ requests: [Int]) async throws -> [Picture] {
            let index = try await read(.timestamps)
            guard let times = index.result.frameUs, let last = times.last, times.count <= 2_000_000,
                  times[0] >= 0, last < index.durationUs,
                  zip(times, times.dropFirst()).allSatisfy({ $0 < $1 }) else { throw Failure.evidence }
            var pictures = [Picture]()
            let output = dir.appendingPathComponent("evidence.jpg")
            for requested in requests {
                guard requested >= times[0], requested < index.durationUs else { throw Failure.range }
                var lo = 0, hi = times.count
                while lo + 1 < hi {
                    let mid = (lo + hi) / 2
                    if times[mid] <= requested { lo = mid } else { hi = mid }
                }
                let at = times[lo]
                let picture = try await read(.picture, atUs: at)
                defer { try? FileManager.default.removeItem(at: output) }
                guard picture.result.atUs == at, let pts = picture.result.pts, pts.count == 2,
                      pts.allSatisfy(diveInteger), pts[1] > 0,
                      (Int128(pts[0]) * 2_000_000 + Int128(pts[1])) / (2 * Int128(pts[1])) == Int128(at),
                      let size = try output.resourceValues(forKeys: [.fileSizeKey]).fileSize, (1...(4 << 20)).contains(size)
                      else { throw Failure.evidence }
                let data = try Data(contentsOf: output)
                guard let source = CGImageSourceCreateWithData(data as CFData, nil),
                      CGImageSourceGetType(source) as String? == "public.jpeg",
                      let info = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString:Any],
                      let width = info[kCGImagePropertyPixelWidth] as? Int, (1...1024).contains(width),
                      let height = info[kCGImagePropertyPixelHeight] as? Int, (1...1024).contains(height),
                      CGImageSourceCreateImageAtIndex(source, 0, nil) != nil else { throw Failure.evidence }
                pictures.append(Picture(requestedUs:requested, atUs:at,
                    untilUs:lo+1 < times.count ? times[lo+1] : index.durationUs, pts:pts, jpeg:data))
            }
            return pictures
        }
    }
}
