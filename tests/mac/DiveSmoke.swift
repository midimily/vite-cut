import Foundation

private struct ReplayFixture: Decodable {
    struct Expected: Decodable {
        let history, visible, afterDisappearance: [String]
        let durationUs, lateByUs: Int
    }
    let v: Int
    let scope: DiveScope
    let events: [DiveObservation]
    let delayedReceiptUs: [Int]
    let expected: Expected
}

private func replayTests(_ fixtures: URL) throws -> [String: Any] {
    let data = try Data(contentsOf: fixtures.appendingPathComponent("replay.json"))
    let sample = try JSONDecoder().decode(ReplayFixture.self, from: data)
    guard sample.v == 1, sample.events.count == 3, sample.delayedReceiptUs.count == 3 else {
        throw CocoaError(.fileReadCorruptFile)
    }
    var cases: [[String: String]] = []
    func check(_ id: String, _ passed: Bool) {
        var row = ["id": id, "status": passed ? "passed" : "failed"]
        if !passed { row["reason"] = "assertion" }
        cases.append(row)
    }
    let start = sample.events[0], end = sample.events[1], scene = sample.events[2]
    let expected = sample.expected
    var replay = DiveReplay(scope: sample.scope)
    replay.advance(to: start.receivedUs)
    replay.retainFrame("buffer-32", seq: start.seq, monoUs: start.monoUs)
    check("buffer", replay.receive(start) && replay.activeText.isEmpty)
    check("registered-frame", replay.evidence(start.id)?.frameRef == "buffer-32")
    replay.advance(to: start.monoUs + 100_000)
    check("show", replay.activeText.map(\.id) == expected.visible)
    replay.advance(to: end.receivedUs)
    check("close", replay.receive(end) && replay.activeText.map(\.id) == expected.afterDisappearance &&
          replay.evidence(start.id)?.text == start.text && end.monoUs - start.monoUs == expected.durationUs)
    var released = replay
    released.releaseFrame("buffer-32")
    var extra = start
    extra.id = "second-text"
    check("released-frame", released.receive(extra) && released.history.allSatisfy { $0.frameRef == nil })
    var tie = DiveReplay(scope: sample.scope)
    var sameFrame = end
    sameFrame.seq = start.seq
    sameFrame.monoUs = start.monoUs
    tie.play([sameFrame, start])
    check("same-frame", tie.activeText.isEmpty && tie.gaps.isEmpty)
    var partial = replay
    partial.advance(to: start.monoUs + 600_000_000)
    check("expired-opening", partial.history.map(\.id) == [end.id] && partial.gaps.isEmpty)
    var repeated = start
    repeated.id = "again"
    repeated.seq = 40
    repeated.monoUs = 1_333_333
    repeated.receivedUs = 1_334_000
    repeated.frameRef = nil
    replay.advance(to: 1_500_000)
    check("reappear", replay.receive(repeated) && replay.activeText.map(\.id) == [repeated.id])
    replay.advance(to: scene.receivedUs)
    check("replace", replay.receive(scene) && replay.activeText.isEmpty)

    let delayed = zip(sample.events, sample.delayedReceiptUs).map { event, time in
        var event = event
        event.receivedUs = time
        return event
    }
    var stable = true
    for i in 0..<100 {
        var run = DiveReplay(scope: sample.scope)
        let input = i.isMultiple(of: 2) ? sample.events : delayed
        run.play(i.isMultiple(of: 3) ? input : Array((input + input).reversed()))
        if run.history.map(\.id) != expected.history || !run.gaps.isEmpty || !run.activeText.isEmpty ||
            run.evidence(start.id)?.latencyUs != input[0].latencyUs { stable = false }
    }
    check("permutations-100", stable && delayed[0].latencyUs == expected.lateByUs)
    var late = DiveReplay(scope: sample.scope)
    late.advance(to: end.receivedUs)
    check("orphan-buffered", late.receive(end) && late.gaps.isEmpty)
    late.advance(to: end.receivedUs + 100_000)
    check("orphan-timeout", late.gaps.map(\.id) == [end.id])
    var slow = start
    slow.receivedUs = late.nowUs + 1_000_000
    late.advance(to: slow.receivedUs)
    check("no-resurrection", late.receive(slow) && late.activeText.isEmpty &&
          late.evidence(start.id)?.text == start.text)
    check("clock", !late.advance(to: -1) && !late.advance(to: 1) && late.nowUs == slow.receivedUs)
    check("scope-gap", late.changeGeneration(to: 4) && late.gaps.isEmpty)

    var seek = DiveReplay(scope: sample.scope)
    seek.play([start])
    check("seek", seek.changeGeneration(to: 4) && !seek.changeGeneration(to: 3) &&
          seek.activeText.isEmpty && seek.evidence(start.id) == nil && seek.history.count == 1)
    seek.advance(to: scene.receivedUs)
    check("stale-reply", !seek.receive(end) && seek.history.count == 1)
    var fresh = repeated
    fresh.generation = 4
    check("current", seek.receive(fresh) && seek.activeText.map(\.id) == [fresh.id])
    check("new-intent", seek.changeEpoch(to: 2) && !seek.receive(fresh) && seek.history.isEmpty)
    seek.stop()
    fresh.epoch = 2
    check("stop", !seek.receive(fresh) && seek.history.isEmpty && seek.activeText.isEmpty)

    var invalid = DiveReplay(scope: sample.scope)
    invalid.advance(to: scene.receivedUs)
    let corruptions: [(inout DiveObservation) -> Void] = [
        { $0.session = "other" }, { $0.sourceId = "other" }, { $0.epoch += 1 }, { $0.generation -= 1 },
        { $0.monoUs = -1 }, { $0.receivedUs = 0 }, { $0.seq = 9_007_199_254_740_992 },
        { $0.confidence = .nan }, { $0.rect = [0.9, 0.3, 0.2, 0.1] }, { $0.rect = [0, 0] },
        { $0.id = "" }, { $0.v = 2 }, { $0.type = "proposal" }, { $0.text = nil }
    ]
    for mutate in corruptions {
        var bad = start
        mutate(&bad)
        _ = invalid.receive(bad)
    }
    check("untrusted", invalid.history.isEmpty && invalid.drops.values.reduce(0,+) == corruptions.count)
    var replacement = start
    replacement.text = "changed"
    check("id-collision", invalid.receive(start) && !invalid.receive(replacement) &&
          invalid.evidence(start.id)?.text == start.text)
    var memory = DiveReplay(scope: sample.scope)
    memory.play(sample.events)
    memory.advance(to: 30_000_000)
    check("summary", memory.summaries.map(\.evidence) == [expected.history] &&
          memory.evidence(start.id)?.frameRef == nil)
    memory.advance(to: scene.monoUs + 600_000_000)
    check("expiry", memory.history.isEmpty && memory.summaries.isEmpty && memory.evidence(start.id) == nil)
    memory = DiveReplay(scope: sample.scope)
    memory.advance(to: 5_000_000)
    for i in 0...2000 {
        var event = scene
        event.seq += i
        event.id = "event-\(i)"
        memory.receive(event)
    }
    check("capacity", memory.history.count == 2000 && memory.evidence("event-0") == nil)
    try cutReplay(fixtures, check: check)
    let observed = try visualReplay(fixtures, scope: sample.scope)
    check("pixel-history", observed.history.map(\.seq) == sample.events.map(\.seq) &&
          observed.history.map(\.kind) == sample.events.map(\.kind) && observed.history.first?.text == start.text &&
          observed.gaps.isEmpty && observed.activeText.isEmpty && observed.evidence("cut-6s") == nil)
    check("transitions", try DiveVisualSmoke.checkTransitions(fixtures: fixtures))
    return ["cases": cases, "iterations": 100, "drops": invalid.drops, "durationUs": end.monoUs - start.monoUs,
            "visualHistory": observed.history.map { ["frame": $0.seq, "kind": $0.kind.rawValue] as [String: Any] },
            "visibleAtEnd": observed.activeText.count]
}

private func cutReplay(_ fixtures: URL, check: (String, Bool) -> Void) throws {
    let data = try Data(contentsOf: fixtures.appendingPathComponent("cuts.json"))
    let sample = try JSONDecoder().decode(DiveCutFixture.self, from: data)
    let scope = DiveScope(session: "demo-cut", epoch: 4, source: .media, sourceId: sample.sourceId, generation: 2)
    var run = DiveReplay(scope: scope)
    var manifest = Set(sample.events.map(\.id))
    func decide() -> DiveCutDecision {
        run.cut(clips: [sample.clip], selectedID: sample.clip.id, afterFrame: 0,
                fingerprint: sample.fingerprint, expectedIDs: manifest)
    }
    // A batch arrives in worker order. Session microseconds are independent of source microseconds.
    let events = try sample.events.enumerated().map { index, row -> DiveObservation in
        guard let kind = DiveKind(rawValue: row.kind) else { throw CocoaError(.fileReadCorruptFile) }
        return DiveObservation(v: 1, type: "observation", session: scope.session, epoch: scope.epoch, id: row.id,
            seq: index, source: .media, sourceId: scope.sourceId, generation: scope.generation, monoUs: 1000 + index,
            receivedUs: 2000, kind: kind, origin: .analysis, sourceUs: row.sourceUs, endUs: row.endUs,
            fingerprint: sample.fingerprint)
    }
    run.play(events.filter { $0.kind != .speech })
    check("incomplete-scan", decide().result == .needsInput(reason: "missing_evidence"))
    run.play(events.filter { $0.kind == .speech })
    let normal = decide()
    check("cut-replay", normal == sample.decision() && sample.expected.evidence.allSatisfy { run.evidence($0) != nil })
    let lock = DiveObservation(v: 1, type: "observation", session: scope.session, epoch: scope.epoch,
        id: sample.lock.id, seq: events.count, source: .media, sourceId: scope.sourceId, generation: scope.generation,
        monoUs: run.nowUs, receivedUs: run.nowUs, kind: .lock, origin: .user,
        timelineFrames: sample.lock.frames, fingerprint: sample.fingerprint)
    run.play([lock])
    check("stale-manifest", decide().result == .needsInput(reason: "missing_evidence"))
    manifest.insert(lock.id)
    let locked = decide()
    check("lock-replay", locked == sample.decision(locked: true) && locked.rejections.allSatisfy {
        run.evidence($0.candidateId)?.kind == .shot && run.evidence($0.blockingId) != nil
    })
    run.advance(to: 600_001_000)
    check("expired-scan", decide().result == .needsInput(reason: "missing_evidence"))
}

private func visualReplay(_ fixtures: URL, scope: DiveScope) throws -> DiveReplay {
    let events = try DiveVisualSmoke.trace(fixtures: fixtures).map { frame, change -> DiveObservation in
        let us = (frame * 1_000_000 + 15) / 30
        var event = DiveObservation(v: 1, type: "observation", session: scope.session, epoch: scope.epoch,
            id: "scene-\(frame)", seq: frame, source: scope.source, sourceId: scope.sourceId,
            generation: scope.generation, monoUs: us, receivedUs: us, kind: .scene, origin: .delta)
        switch change {
        case let .appeared(id, rect, crop):
            event.id = "region-\(id)"
            event.kind = .appeared
            event.origin = .ocr
            event.rect = [rect.minX, rect.minY, rect.width, rect.height]
            event.text = try DiveVisualSmoke.mockText(crop)
            event.receivedUs += 170_000 // OCR finishes after the region has gone.
        case .disappeared(let id):
            event.id = "end-\(id)"
            event.kind = .disappeared
            event.appearedId = "region-\(id)"
        case .scene: break
        }
        return event
    }
    var run = DiveReplay(scope: scope)
    run.play(events)
    return run
}

@main
enum DiveSmoke {
    static func main() {
        let fixtures = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let vision = CommandLine.arguments.contains("--vision")
        func measure(_ run: () throws -> [String: Any]) rethrows -> [String: Any] {
            let start = DispatchTime.now().uptimeNanoseconds
            var result = try run()
            result["elapsedMs"] = Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6
            return result
        }
        do {
            let result = try [
                "cuts": measure { try DiveCutSmoke.run(fixtures: fixtures) },
                "memory": measure { try replayTests(fixtures) },
                "visual": measure { try DiveVisualSmoke.run(fixtures: fixtures, vision: vision) }
            ]
            FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: result))
        } catch {
            FileHandle.standardError.write(Data("Dive 合成输入或回放处理失败\n".utf8))
            exit(1)
        }
    }
}
