import Foundation

@main
enum DiveEditSmoke {
    static func main() async throws {
        let args = CommandLine.arguments
        let engine = URL(fileURLWithPath: args[1])
        let movie = URL(fileURLWithPath: args[2])
        let library = URL(fileURLWithPath: args[3], isDirectory: true)
        let root = library.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let (parent, _) = try await Draft.open(root: root, executable: engine, create: .landscape)
        var cases = [[String: String]]()
        func check(_ name: String, _ ok: Bool) {
            cases.append(ok ? ["id": name, "status": "passed"] :
                    ["id": name, "status": "failed", "reason": "assertion"])
        }
        let fresh = try await parent.add([movie])
        let clip = fresh.visualClips[0]
        let locks = [165..<195]
        let plan = try await DiveEdit.clip(in: parent, id: clip.id, fingerprint: "fixture")
        check("T05.mapping", plan.durationTick == 8 * DiveCutClip.ticksPerSecond &&
              plan.timelineStartTick == 0 && plan.sourceStartTick == 0)
        func prepare(_ gate: DiveGate, _ protected: [Range<Int>] = []) async throws -> DiveSplitProposal {
            try await DiveEdit.prepare(parent: parent, clipID: clip.id, frame: 180, locks: protected, gate: gate)
        }
        func confirm(_ p: DiveSplitProposal, _ gate: DiveGate, _ protected: [Range<Int>] = [],
                     checkpoint: (@Sendable (DiveEdit.Checkpoint) throws -> Void)? = nil) async throws -> URL {
            try await DiveEdit.confirm(p, parent: parent, executable: engine, locks: protected, gate: gate,
                                       checkpoint: checkpoint)
        }
        let locked = try? await prepare(DiveGate(), locks)
        check("T05.lock", locked == nil)
        let changed = DiveGate(), stale = try await prepare(changed)
        let revised = try? await confirm(stale, changed, locks)
        check("T05.lock-change", revised == nil)
        let expired = try? await DiveEdit.prepare(parent: parent, clipID: clip.id, frame: 180,
                                                  locks: [], gate: DiveGate(), expectedFingerprint: "replaced")
        check("T07.source", expired == nil)
        let untrusted = try? await confirm(stale, DiveGate())
        check("T07.wrong-gate", untrusted == nil)
        let moved = DiveGate(), before = try await prepare(moved)
        _ = try await parent.edit(.mute(clip))
        _ = try await parent.edit(.undo)
        let outdated = try? await confirm(before, moved)
        check("T05.revision", outdated == nil)

        let gate = DiveGate()
        let proposal = try await prepare(gate)
        let branch = try await confirm(proposal, gate)
        let duplicate = try await confirm(proposal, gate)
        let (copy, after) = try await Draft.open(root: branch, executable: engine)
        check("T05.split", after.visualClips.map(\.start) == [0, 6] && after.visualClips.map(\.end) == [6, 8]
              && after.visualClips.map(\.sourceStart) == [0, 6] && after.duration == 8)
        await copy.close()
        check("T05.duplicate", branch == duplicate && RecentDraft.list(in: library).count == 2)
        check("T05.parent", try await parent.snapshot().clips == fresh.clips)

        let stopped = DiveGate(), withdrawn = try await prepare(stopped)
        let cancelled = try? await confirm(withdrawn, stopped) { if $0 == .willEdit { stopped.stop() } }
        let pendingAfterStop = try await DiveEdit.pending(parent: parent)
        check("T04.stop", cancelled == nil && stopped.dispatched == 0 && pendingAfterStop.isEmpty)
        for phase in [DiveEdit.Checkpoint.willSave, .didSave] {
            let interrupted = DiveGate(), plan = try await prepare(interrupted)
            let result = try? await confirm(plan, interrupted) { if $0 == phase { throw CancellationError() } }
            let pending = try await DiveEdit.pending(parent: parent)
            let recovered = try? await DiveEdit.reconcile(id: plan.id, parent: parent, executable: engine)
            let replay = try? await confirm(plan, interrupted)
            check(phase == .willSave ? "T05.before-save" : "T05.after-save",
                  result == nil && pending.contains(plan.id) && (recovered != nil) == (phase == .didSave)
                  && replay == recovered && interrupted.dispatched == (phase == .willSave ? 1 : 2))
        }
        let bed = movie.deletingLastPathComponent().appendingPathComponent("clock.wav")
        var mixed = try await parent.add(FileManager.default.fileExists(atPath: bed.path) ? [movie, bed] : [movie])
        _ = try await parent.edit(.volume(mixed.visualClips[0], 0.64))
        mixed = try await parent.edit(.mute(mixed.visualClips[0]))
        let preserve = DiveGate(), changes = try await prepare(preserve, [179..<180])
        let more = try await confirm(changes, preserve, [179..<180])
        let (final, review) = try await Draft.open(root: more, executable: engine)
        check("T05.mix", review.audioClips == mixed.audioClips && review.visualClips.last == mixed.visualClips.last &&
              review.visualClips.prefix(2).allSatisfy { $0.volume == 0.64 && $0.muted == true })
        await final.close()
        await parent.close()

        // Author a keyed test document only after closing its owner. Verify a second cut
        // of an existing right-hand piece and recovery from a fresh parent process.
        let setup = try Engine(root: root, executable: engine)
        let path = root.appendingPathComponent("draft").path
        _ = try await setup.call("project_open", ["path": path])
        for (at, value) in [(0.0, 0.2), (0.2, 0.7), (0.9, 0.6)] {
            let command: [String: Any] = ["op": "setClipKey", "clipId": clip.id,
                                          "property": "volume", "at": at, "value": value]
            _ = try await setup.call("edit_apply", ["path": path, "command": command])
        }
        _ = try await setup.call("project_save", ["path": path])
        await setup.close()
        let (keyed, _) = try await Draft.open(root: root, executable: engine)
        let existing = try await keyed.edit(.split(2))
        let right = existing.visualClips[1]
        let another = DiveGate()
        let keyedPlan = try await DiveEdit.prepare(parent: keyed, clipID: right.id, frame: 180,
                                                   locks: [10..<15], gate: another)
        let interrupted = try? await DiveEdit.confirm(keyedPlan, parent: keyed, executable: engine,
                                                      locks: [10..<15], gate: another) { phase in
            if phase == .didSave { throw CancellationError() }
        }
        await keyed.close()
        let (restarted, durable) = try await Draft.open(root: root, executable: engine)
        let recovered = try await DiveEdit.reconcile(id: keyedPlan.id, parent: restarted, executable: engine)
        let (verified, saved) = try await Draft.open(root: recovered, executable: engine)
        check("T05.restart", interrupted == nil && durable.clips == existing.clips &&
              saved.visualClips.map(\.sourceStart) == [0, 2, 6, 0])
        let curves = saved.visualClips.prefix(3).compactMap { item in
            item.gainKeys?.map { key in
                [Int(((item.sourceStart + key.seconds) * 30).rounded()), Int((key.value * 100).rounded())]
            }
        }
        check("T05.keyframes", curves.count == 3 && curves.allSatisfy { $0 == [[0,20],[48,70],[216,60]] })
        await verified.close()
        await restarted.close()

        // Measure the gate alone. A real microphone / UI event is outside this test.
        var samples = [UInt64](), forbidden = 0
        for _ in 0..<100 {
            let gate = DiveGate(), id = UUID()
            try gate.bind(id)
            try gate.check(id, start: true)
            let write = gate.permit(id, step: 0) {}
            let start = DispatchTime.now().uptimeNanoseconds
            gate.stop()
            samples.append(DispatchTime.now().uptimeNanoseconds - start)
            _ = try? write { forbidden += 1; return 1 }
        }
        samples.sort()
        check("T04.manual-gate", forbidden == 0 && samples[94] <= 100_000_000)
        let summary: [String: Any] = ["cases": cases, "previewFrames": [179, 180],
            "gateOnly": ["samples": samples.count, "p95Us": Double(samples[94]) / 1000,
                         "maxUs": Double(samples.last!) / 1000, "postStopWrites": forbidden]]
        print(String(decoding: try JSONSerialization.data(withJSONObject: summary), as: UTF8.self))
        if cases.contains(where: { $0["status"] != "passed" }) { exit(1) }
    }
}
