import Foundation

// Values shared by file and visual replay. A source time is never a playback time.
enum DiveSource: String, Codable { case media, player, window }
enum DiveOrigin: String, Codable { case ocr, delta, analysis, user }
enum DiveKind: String, Codable {
    case appeared = "text.appeared"
    case disappeared = "text.disappeared"
    case scene = "scene.changed"
    case shot, speech, coverage, lock, gap
    case noAudio = "no_audio"
}

private func validID(_ value: String) -> Bool {
    !value.isEmpty && value.utf8.count <= 128 &&
        !value.unicodeScalars.contains { CharacterSet.whitespacesAndNewlines.contains($0) || $0.value < 32 }
}

func diveInteger(_ n: Int) -> Bool { (0...9_007_199_254_740_991).contains(n) }

struct DiveScope: Codable, Equatable {
    let session: String
    var epoch: Int
    let source: DiveSource
    let sourceId: String
    var generation: Int

    var valid: Bool { validID(session) && validID(sourceId) && diveInteger(epoch) && diveInteger(generation) }
}

struct DiveObservation: Codable, Equatable {
    var v: Int
    var type: String
    var session: String
    var epoch: Int
    var id: String
    var seq: Int
    var source: DiveSource
    var sourceId: String
    var generation: Int
    var monoUs: Int
    var receivedUs: Int
    var kind: DiveKind
    var origin: DiveOrigin
    var confidence: Double?
    var rect: [Double]?
    var text: String?
    var frameRef: String?
    var appearedId: String?
    var sourceUs: Int?
    var endUs: Int?
    var timelineFrames: [Int]?
    var fingerprint: String?

    var scope: DiveScope {
        DiveScope(session: session, epoch: epoch, source: source, sourceId: sourceId, generation: generation)
    }

    var latencyUs: Int { receivedUs - monoUs }

    var valid: Bool {
        guard v == 1, type == "observation", scope.valid, validID(id), diveInteger(seq),
              diveInteger(monoUs), diveInteger(receivedUs), monoUs <= receivedUs else { return false }
        if let confidence, !(0...1).contains(confidence) { return false }
        if let frameRef, !validID(frameRef) { return false }
        if let rect {
            guard rect.count == 4, rect.allSatisfy({ (0...1).contains($0) }),
                  rect[2] > 0, rect[3] > 0, rect[0] + rect[2] <= 1, rect[1] + rect[3] <= 1 else { return false }
        }
        if kind != .appeared && text != nil || kind != .disappeared && appearedId != nil { return false }
        if kind != .lock && timelineFrames != nil { return false }
        if source == .media {
            guard let fingerprint, validID(fingerprint) else { return false }
        } else if fingerprint != nil { return false }
        switch kind {
        case .shot, .speech, .coverage, .noAudio, .gap:
            guard source == .media, origin == .analysis, let sourceUs, diveInteger(sourceUs) else { return false }
            if kind == .shot { return endUs == nil }
            return endUs.map { diveInteger($0) && $0 > sourceUs } ?? false
        case .lock:
            guard source == .media, origin == .user, let frames = timelineFrames,
                  frames.count == 2, frames.allSatisfy(diveInteger), frames[0] < frames[1] else { return false }
        case .appeared:
            guard origin == .ocr, let text, !text.isEmpty, text.utf8.count <= 4096, rect != nil else { return false }
        case .disappeared:
            guard origin == .delta, let appearedId, validID(appearedId), appearedId != id else { return false }
        case .scene:
            guard origin == .delta else { return false }
        }
        return sourceUs == nil && endUs == nil
    }

    static func precedes(_ a: Self, _ b: Self) -> Bool {
        // A close on the same frame wins even if its ID sorts before the opening.
        (a.monoUs, a.seq, a.kind == .appeared ? 0 : 1, a.id) <
        (b.monoUs, b.seq, b.kind == .appeared ? 0 : 1, b.id)
    }
}
