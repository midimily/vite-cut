// Retain structured evidence only. The capture adapter owns all actual pixel buffers.
struct DiveMemory {
    struct Summary {
        let startUs: Int
        let evidence: [String]
    }

    private static let lifetimeUs = 600_000_000
    private static let capacity = 2_000
    private(set) var events: [DiveObservation] = []
    private(set) var pairedEnds = Set<String>()
    private var frames: [String: (seq: Int, monoUs: Int)] = [:]

    func lookup(_ id: String) -> DiveObservation? { events.first { $0.id == id } }

    mutating func insert(_ event: DiveObservation, nowUs: Int, reorderUs: Int) -> String? {
        var event = event
        if nowUs - event.monoUs >= Self.lifetimeUs { return "expired" }
        if let ref = event.frameRef, frames[ref]?.seq != event.seq || frames[ref]?.monoUs != event.monoUs {
            event.frameRef = nil
        }
        if let old = lookup(event.id) {
            return old == event ? "duplicate" : "conflict"
        }
        if events.count == Self.capacity, let first = events.first, DiveObservation.precedes(event, first) {
            return "capacity"
        }
        let index = events.lastIndex { DiveObservation.precedes($0, event) }
        events.insert(event, at: index.map { $0 + 1 } ?? 0)
        // Remember successful pairing until the *end* expires. Removing the older
        // opening must not retrospectively create a time gap.
        if event.kind == .appeared || event.kind == .disappeared {
            let start = event.kind == .appeared ? event : event.appearedId.flatMap(lookup)
            if let start, start.kind == .appeared {
                for end in events where end.appearedId == start.id && start.scope == end.scope &&
                    DiveObservation.precedes(start, end) && start.receivedUs - end.receivedUs <= reorderUs {
                    pairedEnds.insert(end.id)
                }
            }
        }
        if events.count > Self.capacity { pairedEnds.remove(events.removeFirst().id) }
        return nil
    }

    mutating func expire(nowUs: Int) {
        let expired = events.prefix { nowUs - $0.monoUs >= Self.lifetimeUs }
        for event in expired { pairedEnds.remove(event.id) }
        events.removeFirst(expired.count)
        for (ref, frame) in frames where nowUs - frame.monoUs >= 8_000_000 { release(ref) }
    }

    // Only the host registers buffers. Receiving a late OCR result cannot renew a handle.
    mutating func retain(_ ref: String, seq: Int, monoUs: Int) {
        guard frames[ref] == nil else { return }
        frames[ref] = (seq, monoUs)
        if frames.count > 240, let oldest = frames.min(by: { ($0.value.monoUs, $0.key) < ($1.value.monoUs, $1.key) }) {
            release(oldest.key)
        }
    }

    mutating func release(_ ref: String) {
        frames[ref] = nil
        for i in events.indices where events[i].frameRef == ref { events[i].frameRef = nil }
    }

    mutating func releaseAllFrames() {
        frames.removeAll()
        for i in events.indices { events[i].frameRef = nil }
    }

    // Derived on demand, so expiry and clearing cannot leave a second copy of the text.
    func summaries(nowUs: Int) -> [Summary] {
        let duration = 30_000_000
        let groups = Dictionary(grouping: events) { $0.monoUs / duration }
        return groups.keys.sorted().compactMap { bucket in
            guard bucket < nowUs / duration, let items = groups[bucket] else { return nil }
            return Summary(startUs: bucket * duration, evidence: items.map(\.id))
        }
    }
}
