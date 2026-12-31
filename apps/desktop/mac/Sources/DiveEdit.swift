import Foundation
import CryptoKit

struct DiveSplitProposal {
    fileprivate let record: DiveSplitRecord
    fileprivate let owner: ObjectIdentifier
    var id: UUID { record.id }
    var frame: Int { record.frame }
    var clipID: String { record.clipID }
}

// Persist only the operation's scope and evidence digests. Never serialize a gate or permission.
fileprivate struct DiveSplitRecord: Codable, Equatable {
    enum Outcome: String, Codable { case pending, verified, mismatch }
    let v: Int
    let id: UUID
    let parentID, clipID: String
    let revision, frame: Int
    let locks: [Range<Int>]
    let document: String
    let disk, media: [String: String]
    var outcome: Outcome = .pending
    var previews: [String] = []
    var branch: String?

    static let filename = "dive-split-v1.json"
    func save(in root: URL) throws {
        try JSONEncoder().encode(self).write(to: root.appendingPathComponent(Self.filename), options: .atomic)
    }
}

enum DiveEdit {
    enum Checkpoint { case willEdit, willSave, didSave }
    private typealias Record = DiveSplitRecord
    private typealias Object = [String: Any]
    private static let files = ["project.concat", "concat.json"]
    private static let fm = FileManager.default

    static func clip(in draft: Draft, id: String, fingerprint: String? = nil) async throws -> DiveCutClip {
        let revision = await draft.revision
        let document = try await draft.projectDocument()
        let state = try await draft.snapshot()
        guard let clip = state.visualClips.first(where: { $0.id == id }), let source = state.source(clip),
              await draft.revision == revision else { throw CutError("片段已变化，请重新检查。") }
        return try mapping(document, state, id, fingerprint ?? digest(source.url))
    }

    private static func mapping(_ project: Object, _ state: Snapshot, _ id: String,
                                _ fingerprint: String) throws -> DiveCutClip {
        guard let clip = state.visualClips.first(where: { $0.id == id && $0.kind == "video" }),
              let rows = project["items"] as? [String: Object], let row = rows[id],
              let start = row["start"] as? Int, let len = row["len"] as? Int,
              row["lane"] as? String == clip.track,
              let content = row["content"] as? Object, let media = content["media"] as? Object,
              media["media"] as? String == clip.media else { throw CutError("请选中一个视频片段。") }
        var offset = try tick(row, "offset")
        if let time = media["time"] {
            guard let dict = time as? Object, dict.count == 1,
                  let linear = dict["linear"] as? Object, Set(linear.keys).isSubset(of: ["src_in"]) else {
                throw CutError("暂不支持变速或复杂映射片段。")
            }
            offset += try tick(linear, "src_in")
        }
        let value = DiveCutClip(id: id, sourceId: clip.media, fingerprint: fingerprint, track: clip.kind,
            mapping: "original", timelineStartTick: start, sourceStartTick: offset, durationTick: len)
        guard value.valid, abs(Double(offset) / Double(DiveCutClip.ticksPerSecond) - clip.sourceStart) < 0.000001 else {
            throw CutError("片段时间与原片不一致。")
        }
        return value
    }

    private static func tick(_ row: Object, _ key: String) throws -> Int {
        guard let value = row[key] else { return 0 }
        guard let n = value as? Int, diveInteger(n) else { throw CutError("片段时间无效。") }
        return n
    }

    private static func validate(_ clip: DiveCutClip, _ frame: Int, _ locks: [Range<Int>]) throws {
        let unit = DiveCutClip.ticksPerFrame
        guard diveInteger(frame), frame <= 9_007_199_254_740_991 / unit,
              frame * unit > clip.timelineStartTick, frame * unit < clip.timelineStartTick + clip.durationTick,
              locks.allSatisfy({ !$0.isEmpty && diveInteger($0.lowerBound) && diveInteger($0.upperBound)
                  && !$0.contains(frame) }) else { throw CutError("切点必须在片段内部并避开保护区。") }
    }

    static func prepare(parent: Draft, clipID: String, frame: Int, locks: [Range<Int>], gate: DiveGate,
                        expectedFingerprint: String? = nil) async throws -> DiveSplitProposal {
        try await frozen(parent) {
            let state = try await parent.snapshot()
            let document = try await parent.projectDocument()
            let parentID = parent.root.lastPathComponent
            guard UUID(uuidString: parentID) != nil,
                  let selected = state.visualClips.first(where: { $0.id == clipID }) else {
                throw CutError("请在本机草稿中选择视频。")
            }
            let media = try mediaHashes(document, state, parent.root)
            guard let digest = media[selected.media], expectedFingerprint == nil || digest == expectedFingerprint else {
                throw CutError("素材已更换，请重新分析。")
            }
            try validate(mapping(document, state, clipID, digest), frame, locks)
            let record = try await Record(v: 1, id: UUID(), parentID: parentID, clipID: clipID,
                revision: parent.revision, frame: frame, locks: locks, document: hash(document),
                disk: diskHashes(parent.root), media: media)
            try gate.bind(record.id)
            return DiveSplitProposal(record: record, owner: ObjectIdentifier(parent))
        }
    }

    static func confirm(_ proposal: DiveSplitProposal, parent: Draft, executable: URL, locks: [Range<Int>],
                        gate: DiveGate, checkpoint: (@Sendable (Checkpoint) throws -> Void)? = nil) async throws -> URL {
        let record = proposal.record
        guard proposal.owner == ObjectIdentifier(parent), locks == record.locks else {
            throw CutError("草稿或保护区已变化，请重新检查。")
        }
        return try await frozen(parent) {
            let (stage, destination) = folders(parent, record.id)
            if fm.fileExists(atPath: destination.path) { return try published(destination, record) }
            try gate.check(record.id, start: true)
            guard await parent.revision == record.revision, !fm.fileExists(atPath: stage.path) else {
                throw CutError("草稿已更新或分割尚待核对，请勿重复提交。")
            }
            let project = try await verifyParent(parent, record)
            try gate.check(record.id)
            try fm.createDirectory(at: stage, withIntermediateDirectories: false,
                                   attributes: [.posixPermissions: 0o700])
            // Before the first write, only this invocation owns the staging directory.
            // A cancelled copy must not leave an incomplete journal blocking recovery.
            defer { if gate.dispatched == 0 { try? fm.removeItem(at: stage) } }
            let draftDir = stage.appendingPathComponent("draft")
            try fm.createDirectory(at: draftDir, withIntermediateDirectories: false)
            for name in files {
                try gate.check(record.id)
                try fm.copyItem(at: parent.root.appendingPathComponent("draft/" + name),
                                to: draftDir.appendingPathComponent(name))
            }
            guard try diskHashes(stage) == record.disk else { throw CutError("草稿复制不完整。") }
            let (copy, initial) = try await Draft.open(root: stage, executable: executable)
            do {
                let copyDocument = try await copy.projectDocument()
                guard let target = initial.visualClips.first(where: { $0.id == record.clipID }),
                      try hash(copyDocument) == record.document,
                      try mediaHashes(copyDocument, initial, stage) == record.media,
                      try diskHashes(parent.root) == record.disk else { throw CutError("分支基线与原稿不符。") }
                try gate.check(record.id)
                try record.save(in: stage)
                _ = try await copy.edit(.splitClip(target, Double(record.frame) / 30),
                    guardSplit: gate.permit(record.id, step: 0) { try checkpoint?(.willEdit) },
                    guardSave: gate.permit(record.id, step: 1) { try checkpoint?(.willSave) })
                try checkpoint?(.didSave)
                await copy.close()
            } catch {
                await copy.close()
                throw error
            }
            return try await verifyBranch(record, project, parent, executable)
        }
    }

    // Recovery is read-only with respect to the project. It never calls edit or save.
    static func pending(parent: Draft) async throws -> [UUID] {
        let prefix = ".dive-" + parent.root.lastPathComponent + "-"
        let names = try fm.contentsOfDirectory(atPath: parent.root.deletingLastPathComponent().path)
        return try names.sorted().compactMap { name in
            guard name.hasPrefix(prefix), let id = UUID(uuidString: String(name.dropFirst(prefix.count))) else { return nil }
            let stage = folders(parent,id).0
            // A crash before journaling cannot have dispatched an edit. An existing
            // but unreadable journal cannot be treated as evidence that nothing ran.
            guard fm.fileExists(atPath:stage.appendingPathComponent(Record.filename).path) else { return nil }
            let record = try read(stage)
            guard record.id == id, record.parentID == parent.root.lastPathComponent else {
                throw CutError("未完成副本的回执与原稿不一致。")
            }
            guard record.outcome == .pending || record.outcome == .verified else { return nil }
            return id
        }
    }

    static func reconcile(id: UUID, parent: Draft, executable: URL) async throws -> URL {
        try await frozen(parent) {
            let (stage, destination) = folders(parent, id)
            let existing = fm.fileExists(atPath: destination.path)
            let record = try read(existing ? destination : stage)
            guard record.id == id, record.parentID == parent.root.lastPathComponent,
                  record.outcome == .pending || record.outcome == .verified else {
                throw CutError("此副本无法自动核对。")
            }
            // A recovered receipt came from disk. Recheck its scope and protection
            // intervals even if this operation already has a published directory.
            let project = try await verifyParent(parent, record)
            if existing { return try published(destination, record) }
            return try await verifyBranch(record, project, parent, executable)
        }
    }

    private static func verifyParent(_ parent: Draft, _ record: Record) async throws -> Object {
        let project = try await parent.projectDocument()
        let state = try await parent.snapshot()
        guard parent.root.lastPathComponent == record.parentID, try hash(project) == record.document,
              try diskHashes(parent.root) == record.disk,
              try mediaHashes(project, state, parent.root) == record.media else {
            throw CutError("原稿或素材已变化，请人工复核。")
        }
        guard let selected = state.visualClips.first(where: { $0.id == record.clipID }),
              let fingerprint = record.media[selected.media] else { throw CutError("分割目标不存在。") }
        try validate(mapping(project, state, record.clipID, fingerprint), record.frame, record.locks)
        return project
    }

    private static func verifyBranch(_ record: Record, _ original: Object, _ parent: Draft,
                                     _ executable: URL) async throws -> URL {
        let (stage, destination) = folders(parent, record.id)
        let opening = try diskHashes(stage)
        guard opening["concat.json"] == record.disk["concat.json"] else {
            throw CutError("副本设置变化。")
        }
        let (reopened, _) = try await Draft.open(root: stage, executable: executable)
        var result = record
        do {
            let project = try await reopened.projectDocument()
            guard try splitMatches(original, project, record) else {
                result.outcome = .mismatch
                try result.save(in: stage)
                throw CutError("副本未完成预期分割，已保留供复核。不会重复分割。")
            }
            result.previews = []
            for frame in [record.frame - 1, record.frame] {
                let a = try await parent.compositePreview(frame: frame)
                let b = try await reopened.compositePreview(frame: frame)
                guard a == b else {
                    result.outcome = .mismatch
                    try result.save(in: stage)
                    throw CutError("切点附近画面不一致，请复核。")
                }
                result.previews.append(hex(SHA256.hash(data: a)))
            }
            await reopened.close()
        } catch {
            await reopened.close()
            throw error
        }
        _ = try await verifyParent(parent, record)
        let proof = try diskHashes(stage)
        guard proof == opening else { throw CutError("回读期间副本已变化，请人工复核。") }
        result.branch = proof["project.concat"]
        result.outcome = .verified
        try record.parentID.write(to: stage.appendingPathComponent("director-parent.txt"), atomically: true, encoding: .utf8)
        try "Dive · 第 \(record.frame) 帧分割".write(to: stage.appendingPathComponent("title.txt"),
                                                atomically: true, encoding: .utf8)
        try result.save(in: stage)
        try fm.moveItem(at: stage, to: destination)
        return destination
    }

    // Reconstruct the two expected item documents. Equality also covers every audio key,
    // independent track, source mapping, lane, setting and non-target clip.
    private static func splitMatches(_ original: Object, _ actual: Object, _ record: Record) throws -> Bool {
        guard var items = original["items"] as? [String: Object], let target = items[record.clipID],
              let after = actual["items"] as? [String: Object], after.count == items.count + 1,
              let newID = after.keys.first(where: { items[$0] == nil }),
              let start = target["start"] as? Int, let len = target["len"] as? Int else { return false }
        let at = record.frame * DiveCutClip.ticksPerFrame
        var left = target, right = target
        left["len"] = at - start
        right["start"] = at
        right["offset"] = try tick(target, "offset") + at - start
        right["len"] = start + len - at
        items[record.clipID] = left
        items[newID] = right
        var expected = original, received = actual
        expected["items"] = items
        expected["mint"] = nil
        received["mint"] = nil
        return try hash(expected) == hash(received)
    }

    private static func frozen<T>(_ parent: Draft, _ action: () async throws -> T) async throws -> T {
        try await parent.beginReview()
        do {
            let result = try await action()
            await parent.endReview()
            return result
        } catch {
            await parent.endReview()
            throw error
        }
    }

    private static func folders(_ parent: Draft, _ id: UUID) -> (URL, URL) {
        let base = parent.root.deletingLastPathComponent()
        let pending = ".dive-" + parent.root.lastPathComponent + "-" + id.uuidString
        return (base.appendingPathComponent(pending, isDirectory: true),
                base.appendingPathComponent(id.uuidString, isDirectory: true))
    }

    private static func read(_ root: URL) throws -> Record {
        let url = root.appendingPathComponent(Record.filename)
        try checkFile(url)
        guard let bytes = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize, bytes <= 1_048_576 else {
            throw CutError("副本回执超出限制。")
        }
        let result = try JSONDecoder().decode(Record.self, from: Data(contentsOf: url))
        guard result.v == 1 else { throw CutError("副本回执版本不支持。") }
        return result
    }

    private static func published(_ destination: URL, _ record: Record) throws -> URL {
        let saved = try read(destination)
        var plan = saved
        plan.outcome = record.outcome
        plan.previews = record.previews
        plan.branch = record.branch
        let actual = try diskHashes(destination)
        guard plan == record, saved.outcome == .verified, saved.previews.count == 2,
              actual["project.concat"] == saved.branch, actual["concat.json"] == saved.disk["concat.json"] else {
            throw CutError("副本已被修改，请从草稿列表检查。")
        }
        return destination
    }

    private static func mediaHashes(_ project: Object, _ state: Snapshot, _ root: URL) throws -> [String: String] {
        guard let media = project["media"] as? [String: Object], media.count == state.media.count else {
            throw CutError("素材清单不完整。")
        }
        var result = [String: String]()
        for source in state.media {
            guard let path = media[source.id]?["path"] as? String, path == source.path, path.hasPrefix("/"),
                  !path.hasPrefix(root.path + "/") else { throw CutError("本次分割暂不支持草稿内置或相对路径素材。") }
            result[source.id] = try digest(source.url)
        }
        return result
    }

    private static func diskHashes(_ root: URL) throws -> [String: String] {
        try Dictionary(uniqueKeysWithValues: files.map {
            ($0, try digest(root.appendingPathComponent("draft/" + $0)))
        })
    }

    private static func hash(_ value: Object) throws -> String {
        hex(SHA256.hash(data: try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])))
    }

    private static func hex(_ digest: SHA256.Digest) -> String {
        digest.map { String(format: "%02x", $0) }.joined()
    }

    private static func checkFile(_ url: URL) throws {
        let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        guard values.isRegularFile == true, values.isSymbolicLink == false,
              url.resolvingSymlinksInPath().path == url.standardizedFileURL.path else {
            throw CutError("无法验证副本依赖，已停止分割。")
        }
    }

    private static func digest(_ url: URL) throws -> String {
        try checkFile(url)
        let input = try FileHandle(forReadingFrom: url)
        defer { try? input.close() }
        var hash = SHA256()
        while let bytes = try input.read(upToCount: 1 << 20), !bytes.isEmpty {
            try Task.checkCancellation()
            hash.update(data: bytes)
        }
        return hex(hash.finalize())
    }
}
