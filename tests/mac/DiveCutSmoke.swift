import Foundation

struct DiveCutFixture: Decodable {
    struct Expected: Decodable {
        struct Locked: Decodable {
            let result: String
            let rejected: [String]
            let extra: DiveCutRejection
        }
        let frame: Int
        let previewFrames: [Int]
        let evidence: [String]
        let rejected: [DiveCutRejection]
        let locked: Locked
    }
    struct VFR: Decodable {
        struct Query: Decodable {
            let atUs: Int
            let expected: [Int]?
        }
        let pts: [[Int]]
        let endUs: Int
        let queries: [Query]
    }
    let v: Int
    let sourceId, fingerprint: String
    var clip: DiveCutClip
    var events: [DiveCutEvent]
    var lock: DiveCutLock
    let expected: Expected
    let vfr: VFR

    func decision(locked: Bool = false, after: Int = 0, clips: [DiveCutClip]? = nil) -> DiveCutDecision {
        let scan = DiveCutScan(sourceId: sourceId, fingerprint: fingerprint, events: events)
        return scan.decide(clips: clips ?? [clip], selectedID: clip.id, afterFrame: after,
                           locks: locked ? [lock] : [])
    }
}

enum DiveCutSmoke {
    static func run(fixtures: URL) throws -> [String: Any] {
        let data = try Data(contentsOf: fixtures.appendingPathComponent("cuts.json"))
        let sample = try JSONDecoder().decode(DiveCutFixture.self, from: data)
        let expected = sample.expected
        var rows = [[String: Any]]()
        func check(_ id: String, _ success: Bool) {
            var row: [String: Any] = ["id": id, "status": success ? "passed" : "failed"]
            if !success { row["reason"] = "unexpected_decision" }
            rows.append(row)
        }

        let normal = sample.decision()
        let locked = sample.decision(locked: true)
        check("T01.normal", sample.v == 1 && expected.frame == 180 &&
              normal.result == .suggest(frame: expected.frame, evidence: expected.evidence) &&
              normal.rejections == expected.rejected && normal.previewFrames == expected.previewFrames)
        check("T01.locked", expected.locked.result == "no_safe_cut" &&
              locked.result == .noSafeCut(rejected: expected.locked.rejected) &&
              locked.rejections == expected.rejected + [expected.locked.extra] && locked.previewFrames.isEmpty)
        let ids = Set(sample.events.map(\.id) + [sample.lock.id])
        check("T01.provenance", ids.count == sample.events.count + 1 &&
              expected.evidence.allSatisfy(ids.contains) &&
              locked.rejections.allSatisfy { ids.contains($0.candidateId) && ids.contains($0.blockingId) })
        var variant = sample
        variant.events.reverse()
        check("T01.repeat", (0..<100).allSatisfy { i in
            let fixture = i.isMultiple(of: 2) ? sample : variant
            return fixture.decision() == normal && fixture.decision(locked: true) == locked
        })

        variant = sample
        variant.lock.frames = [165, 180]
        check("T01.lock-right", variant.decision(locked: true) == normal)
        variant.lock.frames = [180, 181]
        check("T01.lock-left", variant.decision(locked: true) == locked)
        variant.lock.frames = [60, 61]
        check("T01.lock-priority", variant.decision(locked: true).rejections.first ==
              DiveCutRejection(candidateId: "cut-2s", reason: "lock", blockingId: "lock-1"))
        variant.lock.frames = [195, 165]
        check("T01.invalid-lock", variant.decision(locked: true).result == .needsInput(reason: "invalid_lock"))
        check("T01.after", sample.decision(after: 180).result == .noSafeCut(rejected: []))

        variant = sample
        variant.events.append(.init(id: "alt", kind: "shot", sourceUs: 6_000_001))
        check("T01.merge", variant.decision().result == .suggest(
            frame: 180, evidence: ["alt", "cut-6s", "speech-scan-1"]))
        variant = sample
        variant.events.removeAll { $0.kind == "speech" || $0.kind == "coverage" }
        check("T01.no-coverage", variant.decision().result == .needsInput(reason: "incomplete_coverage"))
        variant.events.append(.init(id: "partial", kind: "coverage", sourceUs: 0, endUs: 7_999_999))
        check("T01.partial-coverage", variant.decision().result == .needsInput(reason: "incomplete_coverage"))
        variant.events.removeLast()
        variant.events.append(.init(id: "silent", kind: "no_audio", sourceUs: 0, endUs: 8_000_000))
        check("T01.no-audio", variant.decision().result == .suggest(frame: 60, evidence: ["cut-2s", "silent"]))
        variant.events.append(.init(id: "lost", kind: "gap", sourceUs: 10, endUs: 1_000))
        check("T01.gap", variant.decision().result == .needsInput(reason: "incomplete_coverage"))

        var clip = sample.clip
        clip.track = "audio"
        check("T01.wrong-track", sample.decision(clips: [clip]).result == .needsInput(reason: "invalid_clip"))
        clip = sample.clip
        clip.fingerprint = "replaced"
        check("T01.replaced", sample.decision(clips: [clip]).result == .needsInput(reason: "invalid_clip"))
        clip = sample.clip
        clip.mapping = "reverse"
        check("T01.unsupported", sample.decision(clips: [clip]).result == .needsInput(reason: "invalid_clip"))
        clip = sample.clip
        clip.timelineStartTick = 8 * DiveCutClip.ticksPerSecond
        check("T01.ambiguous", sample.decision(clips: [sample.clip, clip]).result == .needsInput(reason: "invalid_clip"))
        clip.id = "c8"
        clip.sourceStartTick = DiveCutClip.ticksPerSecond
        clip.durationTick = 7 * DiveCutClip.ticksPerSecond
        variant = sample
        variant.clip = clip
        check("T01.reused", variant.decision(clips: [sample.clip, clip]).result ==
              .suggest(frame: 390, evidence: expected.evidence))

        variant = sample
        variant.events = [.init(id: "left", kind: "shot", sourceUs: 0),
                          .init(id: "right", kind: "shot", sourceUs: 8_000_000),
                          .init(id: "scan", kind: "coverage", sourceUs: 0, endUs: 8_000_000)]
        check("T01.edges", variant.decision().result == .noSafeCut(rejected: []))
        variant.events.append(.init(id: "invalid", kind: "shot", sourceUs: Int.max))
        check("T01.overflow", variant.decision().result == .needsInput(reason: "invalid_event"))
        variant = sample
        variant.events.append(.init(id: "cut-6s", kind: "shot", sourceUs: 5_000_000))
        check("T01.multiple-targets", variant.decision().result == .needsInput(reason: "invalid_event"))

        // A one-tick trim makes this just under frame 61.5. Rounding the trim to µs would lose it.
        variant = sample
        variant.clip.sourceStartTick = 1
        variant.clip.durationTick -= 1
        variant.events = [.init(id: "scan", kind: "coverage", sourceUs: 0, endUs: 8_000_000),
                          .init(id: "cut", kind: "shot", sourceUs: 2_050_000)]
        check("T03.trim", variant.decision().result == .suggest(frame: 61, evidence: ["cut", "scan"]))

        // A worker supplies both streams in source time. Audio begins 500 ms after picture.
        // The clip above starts at source second 1, timeline second 8.
        variant.clip = clip
        let audioStartUs = 500_000
        variant.events = [.init(id: "scan", kind: "coverage", sourceUs: 0, endUs: 8_000_000),
                          .init(id: "voice", kind: "speech", sourceUs: audioStartUs + 1_000_000,
                                endUs: audioStartUs + 2_500_000),
                          .init(id: "start", kind: "shot", sourceUs: 1_500_000),
                          .init(id: "end", kind: "shot", sourceUs: 3_000_000)]
        let offset = variant.decision()
        check("T03.audio-offset", offset.result == .suggest(frame: 300, evidence: ["end", "scan"]) &&
              offset.rejections == [.init(candidateId: "start", reason: "speech", blockingId: "voice")])

        // Both bounds are just off the frame grid. Floor the start, ceil the end.
        variant = sample
        variant.events = [.init(id: "scan", kind: "coverage", sourceUs: 0, endUs: 8_000_000),
                          .init(id: "voice", kind: "speech", sourceUs: 1_000_001, endUs: 2_000_001),
                          .init(id: "a", kind: "shot", sourceUs: 1_000_000),
                          .init(id: "b", kind: "shot", sourceUs: 2_000_000),
                          .init(id: "c", kind: "shot", sourceUs: 2_033_333)]
        let rounded = variant.decision()
        check("T03.rounding", rounded.result == .suggest(frame: 61, evidence: ["c", "scan"]) &&
              rounded.rejections.map(\.candidateId) == ["a", "b"])
        let vfr = sample.vfr
        check("T03.vfr", !vfr.queries.isEmpty && vfr.queries.allSatisfy {
            DiveTimeMap.displayedPTS(atUs: $0.atUs, pts: vfr.pts, endUs: vfr.endUs) == $0.expected
        })
        check("T03.invalid-pts", [[[0, 0]], [[0, 1], [1, 30], [1, 31]], [[1, 15], [1, 15]]].allSatisfy {
            DiveTimeMap.displayedPTS(atUs: 1_000_000, pts: $0, endUs: 3_000_000) == nil
        })
        return ["cases": rows, "repeatCount": 100, "normal": normal.report, "locked": locked.report]
    }
}

private extension DiveCutDecision {
    var report: [String: Any] {
        var row: [String: Any] = ["rejections": rejections.map {
            ["candidateId": $0.candidateId, "reason": $0.reason, "blockingId": $0.blockingId]
        }]
        switch result {
        case .suggest(let frame, let evidence):
            row["result"] = "suggest"
            row["frame"] = frame
            row["previewFrames"] = previewFrames
            row["evidence"] = evidence
        case .noSafeCut(let rejected):
            row["result"] = "no_safe_cut"
            row["rejected"] = rejected
        case .needsInput(let reason):
            row["result"] = "needs_input"
            row["reason"] = reason
        }
        return row
    }
}
