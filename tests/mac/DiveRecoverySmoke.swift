import CryptoKit
import Darwin
import Foundation

// Each child owns its two engine connections and exits without running any cleanup.
// Only the supervisor reopens the durable projects. It never resubmits a split.
@main
enum DiveRecoverySmoke {
    private static let fm = FileManager.default
    private static let receipt = "dive-split-v1.json"
    private static let locks = [179..<180]
    private enum Phase: String, CaseIterable {
        case beforeSave, afterSave
        var code: Int32 { self == .beforeSave ? 81 : 82 }
    }
    private struct Failure: Error { let check: String }
    private struct Identity: Equatable {
        let hash: SHA256.Digest
        let modified: Date
        let inode: UInt64
        init(_ root: URL, _ name: String = "project.concat") throws {
            let file = root.appendingPathComponent("draft/" + name)
            let attributes = try fm.attributesOfItem(atPath: file.path)
            guard let date = attributes[.modificationDate] as? Date, let number = attributes[.systemFileNumber] as? NSNumber else {
                throw Failure(check: "identity")
            }
            hash = SHA256.hash(data: try Data(contentsOf: file))
            modified = date
            inode = number.uint64Value
        }
    }

    private static func require(_ value: Bool, _ name: String) throws {
        if !value { throw Failure(check: name) }
    }

    private static func child(_ args: [String]) async throws {
        guard args.count == 5, let phase = Phase(rawValue: args[2]),
              let uuid = UUID(uuidString: args[4]),
              ProcessInfo.processInfo.environment["DIVE_TEST_PARENT"] == uuid.uuidString else {
            throw Failure(check: "child_arguments")
        }
        let engine = URL(fileURLWithPath: args[3])
        let root = URL(fileURLWithPath: fm.currentDirectoryPath).appendingPathComponent(uuid.uuidString)
        let (parent, state) = try await Draft.open(root: root, executable: engine)
        let gate = DiveGate()
        let proposal = try await DiveEdit.prepare(parent: parent, clipID: state.visualClips[0].id, frame: 180,
                                                   locks: locks, gate: gate)
        _ = try await DiveEdit.confirm(proposal, parent: parent, executable: engine, locks: locks, gate: gate) { point in
            if (phase == .beforeSave && point == .willSave) || (phase == .afterSave && point == .didSave) {
                // These exit codes also prove the number of writes admitted at interruption.
                guard gate.dispatched == (phase == .beforeSave ? 1 : 2) else { _exit(83) }
                _exit(phase.code)
            }
        }
        throw Failure(check: "missed_exit")
    }

    private static func interrupt(_ phase: Phase, _ engine: URL, _ work: URL, _ id: UUID) throws {
        let host = Process()
        host.executableURL = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
        host.arguments = ["--child", phase.rawValue, engine.path, id.uuidString]
        host.currentDirectoryURL = work
        host.environment = ["HOME": work.path, "TMPDIR": work.path, "DIVE_TEST_PARENT": id.uuidString]
        host.standardInput = FileHandle.nullDevice
        try host.run()
        host.waitUntilExit()
        try require(host.terminationReason == .exit && host.terminationStatus == phase.code, "child_exit")
    }

    private static func blocked(_ parent: Draft, _ engine: URL, _ id: UUID, _ root: URL) async throws -> Bool {
        let file = root.appendingPathComponent(receipt)
        let original = try Data(contentsOf: file)
        guard var object = try JSONSerialization.jsonObject(with: original) as? [String: Any] else {
            throw Failure(check: "receipt")
        }
        object["locks"] = [[180, 181]]
        try JSONSerialization.data(withJSONObject: object).write(to: file, options: .atomic)
        let result = try? await DiveEdit.reconcile(id: id, parent: parent, executable: engine)
        try original.write(to: file, options: .atomic)
        return result == nil
    }

    private static func run(_ phase: Phase, _ engine: URL, _ movie: URL, _ folder: URL) async throws -> [String: Any] {
        let work = folder.appendingPathComponent(phase.rawValue, isDirectory: true)
        try fm.createDirectory(at: work, withIntermediateDirectories: false)
        let uuid = UUID(), root = work.appendingPathComponent(uuid.uuidString, isDirectory: true)
        let (first, _) = try await Draft.open(root: root, executable: engine, create: .landscape)
        let original = try await first.add([movie])
        await first.close()
        let files = ["project.concat", "concat.json"]
        let baseline = try files.map { try Identity(root, $0) }
        try interrupt(phase, engine, work, uuid)
        // Pipe EOF tells the child-owned engine to release the project lock.
        var session: (Draft, Snapshot)?
        for _ in 0..<30 {
            session = try? await Draft.open(root: root, executable: engine)
            if session != nil { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        guard let (parent, reopened) = session else { throw Failure(check: "parent_reopen") }
        try require(reopened.clips == original.clips, "parent_state")
        let pending = try await DiveEdit.pending(parent: parent)
        guard pending.count == 1, let operation = pending.first else { throw Failure(check: "pending") }
        let stage = work.appendingPathComponent(".dive-" + uuid.uuidString + "-" + operation.uuidString)
        let durable = try Identity(stage)
        let saved = phase == .afterSave
        try require((durable.hash != baseline[0].hash) == saved, "checkpoint")
        try require(try await blocked(parent, engine, operation, stage), "pending_lock")
        let resolved = try? await DiveEdit.reconcile(id: operation, parent: parent, executable: engine)
        let repeated = try? await DiveEdit.reconcile(id: operation, parent: parent, executable: engine)
        try require((resolved != nil) == saved && repeated == resolved, "duplicate")
        let branch = resolved ?? stage
        let data = try Data(contentsOf: branch.appendingPathComponent(receipt))
        let row = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        try require(row?["outcome"] as? String == (saved ? "verified" : "mismatch"), "outcome")
        try require(try Identity(branch) == durable, "resubmitted")
        try require(try await DiveEdit.pending(parent: parent).isEmpty, "unfinished")
        if saved {
            try require(try await blocked(parent, engine, operation, branch), "published_lock")
        }
        await parent.close()
        try require(try files.map { try Identity(root, $0) } == baseline, "parent_changed")
        let (copy, state) = try await Draft.open(root: branch, executable: engine)
        let boundaries = state.visualClips.map { Int(($0.start * 30).rounded()) }
        try require(boundaries == (saved ? [0, 180] : [0]) && state.duration == 8, "duplicate_split")
        await copy.close()
        return ["id": phase.rawValue, "childExit": phase.code, "status": "passed",
                "timelineStarts": boundaries, "parentUnchanged": true, "recoveryChangedProject": false,
                "protectedReceiptRejected": true, "outcome": saved ? "verified" : "mismatch"]
    }

    static func main() async {
        let args = CommandLine.arguments
        do {
            if args.dropFirst().first == "--child" { try await child(args); return }
            guard args.count == 4 else { throw Failure(check: "arguments") }
            let folder = URL(fileURLWithPath: args[3], isDirectory: true)
            let engine = URL(fileURLWithPath: args[1]).standardizedFileURL
            let movie = folder.appendingPathComponent("fixture.mov")
            try fm.copyItem(at: URL(fileURLWithPath: args[2]), to: movie)
            var rows = [[String: Any]]()
            for phase in Phase.allCases { rows.append(try await run(phase, engine, movie, folder)) }
            let report: [String: Any] = ["v": 1, "suite": "T05-T07-host-exit", "status": "passed", "cases": rows]
            print(String(decoding: try JSONSerialization.data(withJSONObject: report, options: .sortedKeys), as: UTF8.self))
        } catch {
            let check = (error as? Failure)?.check ?? "runtime"
            print("{\"status\":\"failed\",\"check\":\"\(check)\"}")
            exit(1)
        }
    }
}
