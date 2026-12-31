// The host advances this clock on delivery, seek or timer tick. Nothing waits on wall time.
struct DiveReplay {
    private static let reorderUs = 100_000
    private var memory = DiveMemory()
    private(set) var nowUs = 0
    private(set) var scope: DiveScope
    private(set) var drops: [String: Int] = [:]
    private(set) var stopped = false

    init(scope: DiveScope) { self.scope = scope }

    var history: [DiveObservation] { memory.events }
    var summaries: [DiveMemory.Summary] { memory.summaries(nowUs: nowUs) }

    func evidence(_ id: String) -> DiveObservation? {
        guard let event = memory.lookup(id), event.scope == scope else { return nil }
        return event
    }

    // The end is a tombstone even while waiting for its OCR. Recompute from capture
    // order so inserting a late start can enrich history but cannot undo an end.
    var activeText: [DiveObservation] {
        var visible: [String: DiveObservation] = [:]
        for event in history where event.scope == scope {
            switch event.kind {
            case .appeared where nowUs - event.monoUs >= Self.reorderUs:
                visible[event.id] = event
            case .disappeared:
                if let id = event.appearedId { visible[id] = nil }
            case .scene: visible.removeAll()
            default: break
            }
        }
        return visible.values.sorted(by: DiveObservation.precedes)
    }

    struct Gap {
        let id: String
        let startUs: Int
        let endUs: Int
        let reason: String
    }

    var gaps: [Gap] {
        history.compactMap { end in
            guard end.scope == scope, end.appearedId != nil, !memory.pairedEnds.contains(end.id),
                  nowUs - end.receivedUs >= Self.reorderUs else { return nil }
            let deadline = end.receivedUs + Self.reorderUs
            return Gap(id: end.id, startUs: end.monoUs, endUs: deadline, reason: "missing_start")
        }
    }

    @discardableResult
    mutating func advance(to time: Int) -> Bool {
        guard !stopped, diveInteger(time), time >= nowUs else { return false }
        if time > nowUs {
            nowUs = time
            memory.expire(nowUs: time)
        }
        return true
    }

    @discardableResult
    mutating func receive(_ event: DiveObservation) -> Bool {
        guard !stopped else { return false }
        let reason: String?
        if !event.valid || event.receivedUs > nowUs { reason = "invalid" }
        else if event.scope != scope { reason = "scope" }
        else { reason = memory.insert(event, nowUs: nowUs, reorderUs: Self.reorderUs) }
        if let reason {
            drops[reason, default: 0] += 1
            return false
        }
        return true
    }

    mutating func play(_ events: [DiveObservation]) {
        for event in events.sorted(by: { ($0.receivedUs, $0.id) < ($1.receivedUs, $1.id) }) {
            if event.scope == scope && event.valid { advance(to: max(nowUs, event.receivedUs)) }
            receive(event)
        }
        advance(to: min(9_007_199_254_740_991, nowUs + Self.reorderUs))
    }

    mutating func changeGeneration(to value: Int) -> Bool {
        guard !stopped, diveInteger(value), value > scope.generation else { return false }
        scope.generation = value
        memory.releaseAllFrames()
        return true
    }

    mutating func changeEpoch(to value: Int) -> Bool {
        guard !stopped, diveInteger(value), value > scope.epoch else { return false }
        scope.epoch = value
        memory = DiveMemory()
        return true
    }

    mutating func retainFrame(_ ref: String, seq: Int, monoUs: Int) {
        guard !stopped, !ref.isEmpty, ref.utf8.count <= 128, diveInteger(seq), diveInteger(monoUs),
              monoUs <= nowUs, nowUs - monoUs < 8_000_000 else { return }
        memory.retain(ref, seq: seq, monoUs: monoUs)
    }

    mutating func releaseFrame(_ ref: String) { memory.release(ref) }

    mutating func stop() {
        stopped = true
        memory = DiveMemory()
        drops.removeAll()
    }
}
