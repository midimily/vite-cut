import Foundation
import ImageIO

@main
enum DiveMediaSmoke {
    enum Failure: Error { case assertion }
    static func main() async throws {
        let args = CommandLine.arguments
        guard args.count == 5 else { throw Failure.assertion }
        let urls = args.dropFirst().map { URL(fileURLWithPath: $0) }
        let (analysis, dialogue, vfr, run) = (urls[0], urls[1], urls[2], urls[3])
        let fm = FileManager.default
        let work = run.appendingPathComponent("media-" + UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: work, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: work) }
        let source = work.appendingPathComponent("calibration.mov")
        try fm.copyItem(at: dialogue, to: source)
        let media = DiveMedia(analysis: analysis, staging: work)
        var checks = [String]()
        func check(_ id: String, _ success: Bool) throws {
            guard success else {
                FileHandle.standardError.write(Data(("DiveMedia " + id + "\n").utf8))
                throw Failure.assertion
            }
            checks.append(id)
        }
        let start = ContinuousClock.now
        let review = try await media.review(file: source, sourceID: "dialogue", clipID: "c7")
        let original = review.scan.fingerprint
        let shots = review.scan.events.filter { $0.kind == "shot" }
        let speech = review.scan.events.filter { $0.kind == "speech" }
        try check("shots", shots.map(\.sourceUs) == [2_000_000, 4_000_000, 6_000_000])
        try check("speech", speech.map { [$0.sourceUs, $0.endUs ?? -1] } == [[1_030_000,2_620_000], [2_820_000,5_090_000]])
        guard case let .suggest(frame, refs) = review.decision.result else { throw Failure.assertion }
        try check("safe", frame == 180 && !review.muted && refs.contains(shots[2].id)
                  && review.decision.rejections.map(\.blockingId) == speech.map(\.id))
        try check("pictures", review.pictures.map(\.pts) == [[179,30],[6,1]] &&
                  review.pictures[0].jpeg != review.pictures[1].jpeg &&
                  review.pictures.allSatisfy {
                      guard let src = CGImageSourceCreateWithData($0.jpeg as CFData,nil) else { return false }
                      return CGImageSourceCreateImageAtIndex(src,0,nil) != nil
                  })
        let lock = DiveCutLock(id:"lock", frames:[165,195])
        let blocked = try await media.review(file: source, sourceID: "dialogue", clipID: "c7",
                                             locks: [lock], expectedFingerprint: original)
        try check("no_safe_cut", blocked.decision.result == .noSafeCut(rejected: shots.map(\.id)) && blocked.pictures.isEmpty)
        let muted = try await media.review(file: source, sourceID: "dialogue", clipID: "c7", muted: true)
        guard case let .suggest(quiet, _) = muted.decision.result else { throw Failure.assertion }
        try check("muted", muted.muted && quiet == 60 && muted.scan.events.filter { $0.kind == "speech" }.count == 2)
        let shift = try await media.review(file: source, sourceID: "dialogue", clipID: "c8",
                                           timelineStartTick: 8 * DiveCutClip.ticksPerSecond,
                                           sourceStartTick: DiveCutClip.ticksPerSecond)
        try check("trim", shift.decision.previewFrames == [389,390] && shift.pictures.map(\.pts) == review.pictures.map(\.pts))
        let silent = try await media.review(file: vfr, sourceID: "vfr", clipID: "v1")
        try check("no_audio", silent.scan.events.contains { $0.kind == "no_audio" } &&
                  !silent.scan.events.contains { $0.kind == "speech" })
        let requests = [1_000_000, 1_999_999, 2_000_000, 2_299_999]
        let frames = try await media.pictures(file: vfr, atUs: requests, expectedFingerprint: silent.scan.fingerprint)
        try check("vfr", frames.map(\.requestedUs) == requests && frames.map(\.pts) == [[4,15],[4,15],[2,1],[34,15]] &&
                  frames[0].jpeg == frames[1].jpeg && frames[1].jpeg != frames[2].jpeg &&
                  frames[0].untilUs == 2_000_000 && frames.allSatisfy { $0.atUs <= $0.requestedUs && $0.requestedUs < $0.untilUs })
        let index = try await media.pictures(file: source, atUs: [3_033_333])
        try check("roundtrip", index.map(\.pts) == [[91,30]])
        for (i, times) in [[-1], [Int.max], [2_300_000], [], Array(repeating: 0, count: 7)].enumerated() {
            do {
                _ = try await media.pictures(file: vfr, atUs: times)
                throw Failure.assertion
            } catch DiveMedia.Failure.range { try check("range-\(i)", true) }
        }
        try Data([0]).write(to: source, options: .atomic)
        do {
            _ = try await media.review(file: source, sourceID: "dialogue", clipID: "c7", expectedFingerprint: original)
            throw Failure.assertion
        } catch DiveMedia.Failure.changed { try check("stale", true) }
        // An allowed extension does not prove a video stream exists. Write one second of silent PCM.
        var audio = Data("RIFF".utf8) + Data([36,125,0,0]) + Data("WAVEfmt ".utf8)
        audio += Data([16,0,0,0, 1,0, 1,0, 128,62,0,0, 0,125,0,0, 2,0, 16,0])
        audio += Data("data".utf8) + Data([0,125,0,0]) + Data(repeating: 0, count: 32_000)
        try audio.write(to: source, options: .atomic)
        do {
            _ = try await media.review(file: source, sourceID: "audio", clipID: "missing")
            throw Failure.assertion
        } catch DiveMedia.Failure.stream { try check("no_video", true) }
        let quick = DiveMedia(analysis: analysis, staging: work, timeout: .nanoseconds(1))
        do {
            _ = try await quick.review(file: dialogue, sourceID: "dialogue", clipID: "c7")
            throw Failure.assertion
        } catch DiveMedia.Failure.limit { try check("timeout", true) }
        let job = Task { try await media.review(file: dialogue, sourceID: "dialogue", clipID: "c7") }
        // Cancel after the real worker has begun and before the result can be published.
        let deadline = ContinuousClock.now + .seconds(5)
        var active = false
        while !active && ContinuousClock.now < deadline {
            let items = try fm.contentsOfDirectory(at: work, includingPropertiesForKeys: nil)
            active = items.contains { fm.fileExists(atPath: $0.appendingPathComponent("worker.out").path) }
            if !active { try await Task.sleep(for: .milliseconds(2)) }
        }
        job.cancel()
        do {
            _ = try await job.value
            throw Failure.assertion
        } catch is CancellationError { try check("cancel", active) }
        try check("cleanup", try fm.contentsOfDirectory(atPath: work.path) == [source.lastPathComponent])
        let elapsed = (ContinuousClock.now - start).components
        let summary: [String:Any] = [
            "v":1, "status":"passed", "passed":checks.count, "checks":checks, "elapsedMs":Double(elapsed.seconds)*1000 +
                Double(elapsed.attoseconds)/1e15, "inputs":["dialogue":original,"vfr":silent.scan.fingerprint],
            "safeFrame":frame, "cutPTS":review.pictures.map(\.pts), "requestedUs":requests, "vfrPTS":frames.map(\.pts)
        ]
        print(String(decoding: try JSONSerialization.data(withJSONObject: summary, options: .sortedKeys), as: UTF8.self))
    }
}
