import AVFoundation
import Combine
import CryptoKit
import Darwin

// Independent model starts during real 8 s exports. All measurements are local
// to this test host and its own Vision child. No screen picker, audio input or UI.
@main @MainActor
enum DiveLoadSmoke {
    private enum Failure: String, Error { case arguments, fixture, player, inference, overlap, output, release, memory }
    private static let fingerprint = "fd662a4befccc562c7bef87aa66b5ae627eb32ceeb65c092a1f7c5ce76717370"
    private static func us() -> Int { DiveCapture.hostUs() }

    private static func resident(_ pid: pid_t) -> UInt64 {
        var info = proc_taskinfo()
        let size = Int32(MemoryLayout<proc_taskinfo>.size)
        return proc_pidinfo(pid, PROC_PIDTASKINFO, 0, &info, size) == size ? info.pti_resident_size : 0
    }

    private static func visionRSS() -> UInt64 {
        var children = [pid_t](repeating: 0, count: 16)
        let n = children.withUnsafeMutableBytes { proc_listchildpids(getpid(), $0.baseAddress, Int32($0.count)) }
        guard n > 0 else { return 0 }
        for pid in children where pid > 0 {
            var path = [CChar](repeating: 0, count: 4096)
            if proc_pidpath(pid, &path, 4096) > 0, String(cString: path).hasSuffix("/vite-dive-model") {
                return resident(pid)
            }
        }
        return 0
    }

    @MainActor private final class Window {
        var first = 0, last = 0, polls = 0, finished = 0
        var hostPeak: UInt64 = 0, modelPeak: UInt64 = 0
        func progress() {
            last = us()
            if first == 0 { first = last }
            polls += 1
        }
        func sample() {
            hostPeak = max(hostPeak, resident(getpid()))
            modelPeak = max(modelPeak, visionRSS())
        }
    }

    @MainActor private final class Drops {
        private var previous = 0, pending = 0
        private(set) var reasons: [String: Int] = [:]
        // @Published notifies synchronously before gap() appends its reason. Consume
        // that reason at the next notification, before the bounded gap log rotates.
        func update(_ count: Int, last: String?) {
            if pending > 0 { reasons[last ?? "unknown", default: 0] += pending }
            pending = count - previous
            previous = count
        }
    }

    @MainActor private final class Profile {
        let images: Int
        var samples = 0, concurrent = 0, overlapUs = 0
        var cold = [Double](), warm = [Double]()
        var modelPeak: UInt64 = 0, hostPeak: UInt64 = 0
        init(_ images: Int) { self.images = images }

        func report() throws -> [String: Any] {
            guard !warm.isEmpty else { throw Failure.overlap }
            let timing = warm.sorted()
            return ["images": images, "samples": samples, "fullyConcurrent": concurrent,
                    "inferenceOverlapUs": overlapUs, "coldMs": cold, "warmSamples": warm.count,
                    "warmP50Ms": timing[(timing.count - 1) / 2], "warmP95Ms": timing[(95 * timing.count - 1) / 100],
                    "modelPeakRSS": modelPeak, "modelRSSMeasured": modelPeak > 0, "hostPeakRSS": hostPeak]
        }
    }

    // Decode both tracks to completion. A successful export_status alone cannot prove readability.
    private static func verify(_ url: URL) async throws -> Int {
        let asset = AVURLAsset(url: url)
        guard try await asset.load(.isPlayable),
              let video = try await asset.loadTracks(withMediaType: .video).first,
              let audio = try await asset.loadTracks(withMediaType: .audio).first,
              try await video.load(.naturalSize) == CGSize(width: 1920, height: 1080),
              abs(try await asset.load(.duration).seconds - 8) < 0.04 else { throw Failure.output }
        for (track, settings) in [(video, [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange]),
                                  (audio, [AVFormatIDKey: kAudioFormatLinearPCM])] {
            let reader = try AVAssetReader(asset: asset)
            let output = AVAssetReaderTrackOutput(track: track, outputSettings: settings)
            let samples = reader.outputProvider(for: output)
            try reader.start()
            var count = 0
            while let sample = try await samples.next() {
                if track == video {
                    guard abs(sample.presentationTimeStamp.seconds - Double(count) / 30) < 0.001 else { throw Failure.output }
                }
                count += 1
            }
            guard reader.status == .completed, track == video ? count == 240 : count > 0 else { throw Failure.output }
        }
        return 240
    }

    private static func phase(_ profile: Profile, round: Int, draft: Draft, resources: URL, pictures: [DiveMedia.Picture],
                              work: URL, origin: Int, capture: DiveCapture, frames: @escaping () -> [Int]) async throws -> [String: Any] {
        let count = profile.images
        let model = DiveModel(resources: resources, mode: .vision)
        let target = work.appendingPathComponent("export-\(round)-\(count).mp4")
        let window = Window()
        let monitor = Task {
            while !Task.isCancelled {
                window.sample()
                try? await Task.sleep(for: .milliseconds(25))
            }
        }
        defer { monitor.cancel() }
        let start = us(), initialDrops = capture.dropped
        let export = Task {
            defer { window.finished = us() }
            try await draft.export(to: target) { _ in await window.progress() }
        }
        let refs = pictures.prefix(count).map(\.requestedUs), images = pictures.prefix(count).map(\.jpeg)
        var queries = [(start: Int, end: Int)]()
        do {
            while window.first == 0 && window.finished == 0 {
                guard us() - start < 30_000_000 else { throw Failure.overlap }
                try await Task.sleep(for: .milliseconds(10))
            }
            while window.finished == 0 {
                guard us() - start < 90_000_000 else { throw Failure.overlap }
                let at = us()
                let answer = try await model.infer(epoch: queries.count, refs: refs, inputs: images)
                guard answer.features.map(\.ref) == refs else { throw Failure.inference }
                queries.append((at, us()))
            }
            try await export.value
        } catch {
            try? await draft.cancelExport()
            export.cancel()
            _ = try? await export.value
            await model.stop()
            throw error
        }
        window.sample()
        monitor.cancel()
        let drops = capture.dropped - initialDrops
        await model.stop()
        for _ in 0..<100 {
            if visionRSS() == 0 { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        guard visionRSS() == 0 else { throw Failure.release }

        // Count a fully concurrent request only between two observed "running" replies.
        // Tail requests that straddle the final poll are retained separately.
        let playerTimes = frames().filter { $0 >= window.first && $0 <= window.last }
        let contained = queries.filter { $0.start >= window.first && $0.end <= window.last }
        let overlapUs = queries.reduce(0) { $0 + max(0, min($1.end, window.last) - max($1.start, window.first)) }
        guard let cold = queries.first, window.last > window.first, playerTimes.count > 0, overlapUs > 0 else {
            throw Failure.overlap
        }
        let warm = contained.dropFirst().map { Double($0.end - $0.start) / 1000 }.sorted()
        let decoded = try await verify(target)
        profile.samples += queries.count
        profile.concurrent += contained.count
        profile.overlapUs += overlapUs
        profile.cold.append(Double(cold.end - cold.start) / 1000)
        profile.warm += warm
        profile.modelPeak = max(profile.modelPeak, window.modelPeak)
        profile.hostPeak = max(profile.hostPeak, window.hostPeak)
        return [
            "round": round, "images": count, "samples": queries.count, "fullyConcurrent": contained.count,
            "warmSamples": warm.count,
            "coldMs": Double(cold.end - cold.start) / 1000, "coldFullyConcurrent": cold.end <= window.last,
            "warmMs": warm, "exportMs": Double(window.finished - start) / 1000, "runningPolls": window.polls,
            "runningIntervalUs": [window.first - origin, window.last - origin], "inferenceOverlapUs": overlapUs,
            "playerFramesBetweenPolls": playerTimes.count, "reportedDrops": drops, "videoFramesDecoded": decoded,
            "hostPeakRSS": window.hostPeak, "modelPeakRSS": window.modelPeak, "modelRSSMeasured": window.modelPeak > 0,
        ]
    }

    private static func run(_ resources: URL, _ source: URL, _ work: URL) async throws -> [String: Any] {
        let file = work.appendingPathComponent("calibration.mov")
        try FileManager.default.copyItem(at: source, to: file)
        guard SHA256.hash(data: try Data(contentsOf: file)).map({ String(format: "%02x", $0) }).joined() == fingerprint else {
            throw Failure.fixture
        }
        let media = DiveMedia(analysis: resources.appendingPathComponent("analysis"), staging: work)
        let pictures = try await media.pictures(file: file, atUs: [0,1_000_000,2_000_000,4_000_000,6_000_000,7_000_000],
                                                expectedFingerprint: fingerprint)
        guard pictures.count == 6 else { throw Failure.fixture }
        let (draft, _) = try await Draft.open(root: work.appendingPathComponent(UUID().uuidString),
                                               executable: resources.appendingPathComponent("engine/bin/vite-cut-engine"),
                                               create: .landscape)
        let player = AVQueuePlayer()
        player.isMuted = true
        let looper = AVPlayerLooper(player: player, templateItem: AVPlayerItem(url: file))
        let capture = DiveCapture()
        var frames = [Int]()
        let watch = capture.$frames.sink { if $0 > 0 { frames.append(us()) } }
        let drops = Drops()
        let missing = capture.$dropped.sink { drops.update($0, last: capture.gaps.last?.reason) }
        defer { watch.cancel(); missing.cancel(); capture.stop(); player.pause(); looper.disableLooping() }
        do {
            let original = try await draft.add([file])
            guard original.duration == 8 else { throw Failure.fixture }
            player.play()
            for _ in 0..<200 {
                if player.currentTime().seconds > 0.25 { break }
                try await Task.sleep(for: .milliseconds(25))
            }
            guard player.currentTime().seconds > 0.25 else { throw Failure.player }
            let baseline = resident(getpid())
            guard baseline > 0 else { throw Failure.memory }
            let origin = us()
            capture.observe(player)
            var phases = [[String: Any]]()
            let profiles = [Profile(1), Profile(3), Profile(6)]
            for round in 0..<3 {
                // Rotate the batch order so every size occupies each slot once.
                for slot in profiles.indices {
                    let profile = profiles[(slot + round) % profiles.count]
                    phases.append(try await phase(profile, round: round + 1, draft: draft, resources: resources,
                                                  pictures: pictures, work: work, origin: origin,
                                                  capture: capture, frames: { frames }))
                }
            }
            guard try await draft.snapshot().clips == original.clips else { throw Failure.output }
            await draft.close()
            player.pause()
            let elapsed = Double(us() - origin) / 1e6
            missing.cancel()
            drops.update(capture.dropped, last: capture.gaps.last?.reason)
            let reasons = drops.reasons
            let frameDrops = ["player_skip", "frame_limit", "decode"].reduce(0) { $0 + (reasons[$1] ?? 0) }
            let dropped = capture.dropped, loops = looper.loopCount
            guard reasons.values.reduce(0, +) == dropped else { throw Failure.player }
            watch.cancel()
            looper.disableLooping()
            capture.stop()
            for _ in 0..<200 {
                if capture.released { break }
                try await Task.sleep(for: .milliseconds(25))
            }
            guard capture.released, player.items().allSatisfy({ $0.outputs.isEmpty }) else { throw Failure.release }
            player.removeAllItems()
            return ["v": 1, "suite": "T08-export-vision", "status": "passed", "phases": phases,
                    "elapsedSeconds": elapsed, "loops": loops, "playerFrames": frames.count,
                    "profiles": try profiles.map { try $0.report() }, "frameDrops": frameDrops,
                    "playerFPS": Double(frames.count)/elapsed, "reportedDrops": dropped, "gapReasons": reasons,
                    "hostBaselineRSS": baseline, "hostAfterRSS": resident(getpid()), "released": true,
                    "exportsDecoded": phases.count, "fixtureSha256": fingerprint]
        } catch {
            await draft.close()
            throw error
        }
    }

    static func main() async {
        let args = CommandLine.arguments
        guard args.count == 4 else { exit(2) }
        let work = URL(fileURLWithPath: args[3], isDirectory: true)
        do {
            let result = try await run(URL(fileURLWithPath: args[1]), URL(fileURLWithPath: args[2]), work)
            let report = try JSONSerialization.data(withJSONObject: result, options: .sortedKeys)
            try report.write(to: work.appendingPathComponent("summary.json"), options: .withoutOverwriting)
            print(String(decoding: report, as: UTF8.self))
        } catch {
            print("{\"status\":\"failed\",\"reason\":\"\((error as? Failure)?.rawValue ?? "runtime")\"}")
            exit(1)
        }
    }
}
