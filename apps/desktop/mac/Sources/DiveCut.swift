// A read-only choice about a single occurrence of a source on the timeline.
enum DiveCutResult: Equatable {
    case suggest(frame: Int, evidence: [String])
    case noSafeCut(rejected: [String])
    case needsInput(reason: String)
}

struct DiveCutRejection: Decodable, Equatable {
    let candidateId, reason, blockingId: String
}

struct DiveCutDecision: Equatable {
    let result: DiveCutResult
    let rejections: [DiveCutRejection]

    // Timeline locations to inspect. These are not a claim that either image was decoded.
    var previewFrames: [Int] {
        guard case let .suggest(frame, _) = result else { return [] }
        return [frame - 1, frame]
    }

    static func needsInput(_ reason: String) -> Self {
        Self(result: .needsInput(reason: reason), rejections: [])
    }
}

struct DiveCutInput {
    let clipFrames: Range<Int>
    let afterFrame: Int
    var candidates: [(frame: Int, evidence: String)]
    var speech: [(frames: Range<Int>, evidence: String)]
    var locks: [Range<Int>]
    var speechCoverageVerified: Bool
    var coverageID: String?
    var lockIDs: [String] = []
}

protocol DiveCutChoosing {
    func choose(_ input: DiveCutInput) -> DiveCutResult
}

struct DiveCutChooser: DiveCutChoosing {
    func choose(_ input: DiveCutInput) -> DiveCutResult { evaluate(input).result }

    func evaluate(_ input: DiveCutInput) -> DiveCutDecision {
        guard input.speechCoverageVerified else { return .needsInput("incomplete_coverage") }
        guard diveInteger(input.afterFrame), !input.clipFrames.isEmpty,
              diveInteger(input.clipFrames.lowerBound), diveInteger(input.clipFrames.upperBound) else {
            return .needsInput("invalid_clip")
        }
        let ordered = input.candidates.sorted { ($0.frame, $0.evidence) < ($1.frame, $1.evidence) }
        let speech = input.speech.sorted { $0.evidence < $1.evidence }
        var rejected = [DiveCutRejection]()
        for (frame, id) in ordered {
            guard frame > input.afterFrame, frame > input.clipFrames.lowerBound,
                  frame < input.clipFrames.upperBound else { continue }
            if let index = input.locks.firstIndex(where: { $0.contains(frame) }) {
                let blocker = input.lockIDs.indices.contains(index) ? input.lockIDs[index] : "lock-\(index + 1)"
                rejected.append(.init(candidateId: id, reason: "lock", blockingId: blocker))
            } else if let blocker = speech.first(where: { $0.frames.contains(frame) }) {
                rejected.append(.init(candidateId: id, reason: "speech", blockingId: blocker.evidence))
            } else {
                var refs = ordered.filter { $0.frame == frame }.map(\.evidence)
                if let coverage = input.coverageID { refs.append(coverage) }
                return .init(result: .suggest(frame: frame, evidence: refs), rejections: rejected)
            }
        }
        return .init(result: .noSafeCut(rejected: rejected.map(\.candidateId)), rejections: rejected)
    }
}

struct DiveCutEvent: Decodable {
    let id, kind: String
    let sourceUs: Int
    var endUs: Int?
}

struct DiveCutLock: Decodable {
    let id: String
    var frames: [Int]
}

struct DiveCutClip: Decodable {
    static let ticksPerSecond = 705_600_000
    static let ticksPerFrame = ticksPerSecond / 30

    var id, sourceId, fingerprint, track, mapping: String
    var timelineStartTick, sourceStartTick, durationTick: Int

    var valid: Bool {
        !id.isEmpty && !sourceId.isEmpty && !fingerprint.isEmpty && track == "video" && mapping == "original"
        && [timelineStartTick, sourceStartTick, durationTick].allSatisfy(diveInteger) && durationTick > 0
        && diveInteger(timelineStartTick + durationTick) && diveInteger(sourceStartTick + durationTick)
    }
}

// Raw source observations share a fingerprint and one verified scan of the audible stream.
// The host must first resolve the clip occurrence and any independent audio on the timeline.
struct DiveCutScan {
    let sourceId, fingerprint: String
    let events: [DiveCutEvent]

    func decide(clips: [DiveCutClip], selectedID: String, afterFrame: Int,
                locks: [DiveCutLock]) -> DiveCutDecision {
        let matches = clips.filter { $0.id == selectedID }
        guard matches.count == 1, let clip = matches.first, clip.valid,
              clip.sourceId == sourceId, clip.fingerprint == fingerprint else {
            return .needsInput("invalid_clip")
        }
        let frame = DiveCutClip.ticksPerFrame
        let lower = clip.timelineStartTick / frame
        let upper = (clip.timelineStartTick + clip.durationTick + frame - 1) / frame
        var input = DiveCutInput(clipFrames: lower..<upper, afterFrame: afterFrame, candidates: [],
                                 speech: [], locks: [], speechCoverageVerified: false)
        var ids = Set<String>()
        for lock in locks.sorted(by: { $0.id < $1.id }) {
            guard !lock.id.isEmpty, ids.insert(lock.id).inserted, lock.frames.count == 2,
                  lock.frames.allSatisfy(diveInteger), lock.frames[0] < lock.frames[1] else {
                return .needsInput("invalid_lock")
            }
            input.lockIDs.append(lock.id)
            input.locks.append(lock.frames[0]..<lock.frames[1])
        }

        // Use fifths of a tick throughout. 1 µs = 3528/5 ticks, including for trimmed clips.
        let start = Int128(clip.sourceStartTick) * 5
        let end = start + Int128(clip.durationTick) * 5
        let offset = Int128(clip.timelineStartTick) * 5 - start
        let unit = Int128(frame) * 5
        var noAudio = false
        for event in events {
            guard !event.id.isEmpty, ids.insert(event.id).inserted, diveInteger(event.sourceUs) else {
                return .needsInput("invalid_event")
            }
            let a = Int128(event.sourceUs) * 3528
            if event.kind == "shot" {
                guard event.endUs == nil else { return .needsInput("invalid_event") }
                guard a > start, a < end, upper > lower + 1 else { continue }
                let nearest = Int((a + offset + unit / 2) / unit)
                input.candidates.append((min(upper - 1, max(lower + 1, nearest)), event.id))
                continue
            }
            guard let endUs = event.endUs, diveInteger(endUs), event.sourceUs < endUs else {
                return .needsInput("invalid_event")
            }
            let b = Int128(endUs) * 3528
            switch event.kind {
            case "coverage", "no_audio":
                guard input.coverageID == nil, a <= start, b >= end else {
                    return .needsInput("incomplete_coverage")
                }
                input.speechCoverageVerified = true
                input.coverageID = event.id
                noAudio = event.kind == "no_audio"
            case "speech":
                guard a < end, b > start else { continue }
                let first = Int((max(a, start) + offset) / unit)
                let last = Int((min(b, end) + offset + unit - 1) / unit)
                input.speech.append((first..<last, event.id))
            case "gap":
                if a < end && b > start { return .needsInput("incomplete_coverage") }
            default:
                return .needsInput("invalid_event")
            }
        }
        if noAudio && !input.speech.isEmpty { return .needsInput("incomplete_coverage") }
        return DiveCutChooser().evaluate(input)
    }
}

enum DiveTimeMap {
    // Rational PTS pairs are in display order. No assumed frame rate, including the final hold.
    static func displayedPTS(atUs: Int, pts: [[Int]], endUs: Int) -> [Int]? {
        guard diveInteger(atUs), diveInteger(endUs), atUs < endUs else { return nil }
        var previous: [Int]?
        var visible: [Int]?
        for pair in pts {
            guard pair.count == 2, pair.allSatisfy(diveInteger), pair[1] > 0 else { return nil }
            let n = Int128(pair[0]), d = Int128(pair[1])
            guard n * 1_000_000 < Int128(endUs) * d else { return nil }
            if let previous, n * Int128(previous[1]) <= Int128(previous[0]) * d { return nil }
            if n * 1_000_000 <= Int128(atUs) * d { visible = pair }
            previous = pair
        }
        return visible
    }
}

extension DiveReplay {
    // Compare the *whole* observation set with the host's scan and task manifest.
    // An expired speech interval or an omitted lock must never turn into a safe cut.
    func cut(clips: [DiveCutClip], selectedID: String, afterFrame: Int,
             fingerprint: String, expectedIDs: Set<String>) -> DiveCutDecision {
        let current = history.filter { $0.scope == scope }
        guard !stopped, scope.source == .media, !current.isEmpty,
              Set(current.map(\.id)) == expectedIDs, current.allSatisfy({ $0.fingerprint == fingerprint }) else {
            return .needsInput("missing_evidence")
        }
        var locks = [DiveCutLock]()
        var events = [DiveCutEvent]()
        for event in current {
            if let frames = event.timelineFrames {
                locks.append(.init(id: event.id, frames: frames))
            } else if let us = event.sourceUs {
                events.append(.init(id: event.id, kind: event.kind.rawValue, sourceUs: us, endUs: event.endUs))
            } else {
                return .needsInput("invalid_event")
            }
        }
        let scan = DiveCutScan(sourceId: scope.sourceId, fingerprint: fingerprint, events: events)
        return scan.decide(clips: clips, selectedID: selectedID, afterFrame: afterFrame, locks: locks)
    }
}
