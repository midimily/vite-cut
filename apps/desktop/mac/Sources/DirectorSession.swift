import SwiftUI

@MainActor final class DirectorSession: ObservableObject {
    struct Record: Codable {
        let ids: [String]
        let direction: Direction
        let fingerprints: [String:String]
        let group: ReviewedGroup?
        let changes: Adjustment
        var layout: [String: CutPosition]?
        var isComplete: Bool {
            !direction.scope.isEmpty && direction.scope == Set(fingerprints.keys) &&
            layout.map { Set($0.keys) == direction.scope } == true &&
            (5...300).contains(direction.seconds)
        }
    }
    let folder: URL
    let sources: [Source]
    let format: CanvasFormat
    let scout: Scout
    @Published var brief: Direction {
        didSet {
            guard brief != oldValue, !switching else { return }
            if group != nil || changes.modified || (comparison == nil && oldValue.scope != brief.scope) {
                remember(record(for:oldValue))
            }
            packet = nil
            if brief.scope != oldValue.scope { shareWords = false }
            if brief.transcribe != oldValue.transcribe { reads.removeAll(); errors.removeAll(); shareWords = false }
            group = nil
            message = ""
            changes = Adjustment()
            restored = nil
            save()
        }
    }
    @Published private(set) var changes = Adjustment()
    @Published private(set) var reads = [String:LocalRead]()
    @Published private(set) var errors = [String:String]()
    @Published private(set) var group: ReviewedGroup?
    @Published private(set) var task: Task<Void,Never>?
    @Published var stage = ""
    @Published var message = ""
    @Published var focused: String?
    @Published var profile = AnalysisProfile.economy
    @Published var shareWords = false
    @Published var packet: GroupPacket?
    @Published private(set) var comparison: Record?
    private var switching = false
    private var restored: Record?
    private var archive: URL { folder.appendingPathComponent("director-board-v1.json") }
    private var reference: URL { folder.appendingPathComponent("director-compare-v1.json") }

    init(folder: URL, snapshot: Snapshot, scout: Scout = Scout()) {
        self.folder = folder
        self.scout = scout
        self.format = snapshot.format
        // Retain source order by first use, including items removed from the timeline.
        var seen = Set<String>()
        let list = ((snapshot.visualClips + snapshot.audioClips).compactMap { snapshot.source($0) } + snapshot.media).filter { seen.insert($0.id).inserted }
        let file = folder.appendingPathComponent("director-board-v1.json")
        if let data = try? Data(contentsOf:file), let old = try? JSONDecoder().decode(Record.self, from:data),
           Set(old.ids).count == old.ids.count,
           old.direction.scope.isSubset(of: Set(old.ids)), (5...300).contains(old.direction.seconds) {
            let used = Set(old.ids)
            let current = Set(list.map(\.id))
            let additions = list.filter { !used.contains($0.id) }
            let ordered = old.ids.compactMap { id in list.first { $0.id == id } } + additions
            self.sources = ordered.filter { $0.kind != "audio" } + ordered.filter { $0.kind == "audio" }
            var next = old.direction
            next.scope = next.scope.intersection(current).union(current.subtracting(used))
            next.notes = next.notes.filter { current.contains($0.key) }
            self.brief = next
            if old.ids == sources.map(\.id) { self.restored = old }
            else if old.isComplete { remember(old) }
        } else {
            self.sources = list.filter { $0.kind != "audio" } + list.filter { $0.kind == "audio" }
            self.brief = Direction(scope:Set(list.map(\.id)))
        }
        if comparison == nil, let data = try? Data(contentsOf:reference),
           let saved = try? JSONDecoder().decode(Record.self,from:data), saved.isComplete {
            comparison = saved
        }
        self.focused = sources.first { brief.scope.contains($0.id) }?.id
    }

    var working: Bool { task != nil }
    var chosen: [Source] { sources.filter { brief.scope.contains($0.id) } }
    var done: Int { chosen.filter { reads[$0.id] != nil }.count }
    var complete: Bool { !chosen.isEmpty && chosen.count == done }
    var assembly: Assembly {
        Assembly(sources: chosen, reads: reads, seconds: brief.seconds, group: group, changes: changes)
    }
    var focus: Source? { sources.first { $0.id == focused } ?? chosen.first }
    var canResume: Bool { restored?.fingerprints.isEmpty == false }
    var fingerprintMap: [String:String] {
        Dictionary(uniqueKeysWithValues: chosen.compactMap { s in reads[s.id].map { (s.id, $0.fingerprint) } })
    }
    private func record(for direction: Direction) -> Record {
        let selected = sources.filter { direction.scope.contains($0.id) }
        let keys = Dictionary(uniqueKeysWithValues: selected.compactMap { s in reads[s.id].map { (s.id, $0.fingerprint) } })
        let layout = selected.count == keys.count
            ? Assembly(sources:selected, reads:reads, seconds:direction.seconds, group:group, changes:changes).layout : nil
        return Record(ids:sources.map(\.id), direction:direction, fingerprints:keys, group:group, changes:changes, layout:layout)
    }
    func save() {
        let record = record(for:brief)
        do { try JSONEncoder().encode(record).write(to:archive, options:.atomic) }
        catch { message = "本地记录未保存，请检查草稿目录。" }
    }
    // Preserve only one prior proposal, including its original scope and anonymous ID mapping.
    private func remember(_ record:Record) {
        guard record.isComplete else { return }
        comparison = record
        do { try JSONEncoder().encode(record).write(to:reference,options:.atomic) }
        catch { message = "对照方案仅在本次打开时可用。" }
    }
    func pin() { remember(record(for:brief)) }
    var canRestore: Bool {
        guard let comparison else { return false }
        let scope = comparison.direction.scope
        return comparison.ids.filter { scope.contains($0) } == sources.map(\.id).filter { scope.contains($0) }
            && scope.isSubset(of:Set(sources.map(\.id)))
    }
    func restoreReference() {
        guard !working, packet == nil, canRestore, let old = comparison else { return }
        if complete { pin() }
        switching = true
        brief = old.direction
        switching = false
        focused = chosen.first?.id
        shareWords = false
        reads.removeAll()
        errors.removeAll()
        restored = old
        scan()
    }
    func choose(_ ids: Set<String>) {
        brief.scope = ids
        if !ids.contains(focused ?? "") { focused = chosen.first?.id }
    }
    func mark(_ item: PaperCut, _ value: Bool?) {
        if comparison == nil { pin() }
        changes.included[item.id] = value
        save()
    }
    func move(_ id: String, _ step: Int) {
        let rows = assembly.rows
        guard let i = rows.firstIndex(where: { $0.id == id }), rows.indices.contains(i+step),
              rows[i].audio == rows[i+step].audio else { return }
        if comparison == nil { pin() }
        var order = rows.map(\.id)
        order.swapAt(i,i+step)
        changes.order = order
        save()
    }
    func reset() { changes = Adjustment(); save() }
    func localOnly() { pin(); group = nil; reset() }

    func scan(refresh: Bool = false) {
        guard !working, !chosen.isEmpty else { return }
        let previous = restored
        restored = nil
        message = ""
        let targets = chosen
        let baseline = previous?.fingerprints ?? fingerprintMap
        let earlier = previous?.group ?? group
        let user = previous?.changes ?? changes
        group = nil
        changes = Adjustment()
        for s in targets { reads[s.id] = nil; errors[s.id] = nil }
        task = Task {
            defer { task = nil; stage = "" }
            for (offset, source) in targets.enumerated() {
                if Task.isCancelled { break }
                stage = "本机读取  \(offset+1) / \(targets.count)  ·  " + source.name
                do {
                    let value = try await scout.read(source, folder:folder, transcribe:brief.transcribe, refresh:refresh)
                    try Task.checkCancellation()
                    reads[source.id] = value
                } catch is CancellationError { break }
                catch { errors[source.id] = error.localizedDescription }
            }
            if Task.isCancelled { message = "已停止。已完成的素材可在下一次读取时复用。" }
            if complete && baseline == fingerprintMap {
                if let earlier, (try? earlier.decision.validate(count:targets.count)) != nil { group = earlier }
                changes = user
            } else if complete && earlier != nil {
                message = "原素材已改变，已停用旧的全组判断。"
            }
            if complete { save() }
        }
    }

    func preview(account: ModelAccount) {
        guard complete, account.ready, !working else { return }
        message = ""
        do {
            let options = ModelRouter(cards:account.directory.cards, account:account.directory.account?.models).options(for:.vision)
            packet = try GroupPacket(sources:chosen, reads:reads, goal:brief.goal, seconds:brief.seconds,
                format:format.rawValue, shareWords:shareWords, profile:profile, options:options, notes:brief.notes)
        } catch { message = error.localizedDescription }
    }

    static func verify(_ inputs: [Source], digests: [String:String]) async throws {
        for source in inputs {
            guard try await Scout.fingerprint(source.url) == digests[source.id] else {
                throw CutError("原素材已更改，请重新在本机读取。")
            }
        }
    }
    func integrate(_ result: ReviewedGroup) throws {
        try result.decision.validate(count: chosen.count)
        guard complete, !chosen.contains(where: { $0.kind != "audio" }) ||
                result.decision.items.contains(where: { $0.use && chosen[$0.id-1].kind != "audio" })
        else { throw CutError("模型没有给出可用画面，已保留之前的方案。") }
        if group != nil || comparison == nil { pin() }
        group = result
        changes.order = []
        save()
    }

    func send(_ request: GroupPacket, account: ModelAccount) {
        guard packet?.id == request.id, !working, complete else { return }
        packet = nil
        message = ""
        stage = "核对原素材与发送预览"
        task = Task {
            defer { task = nil; stage = "" }
            do {
                try await Self.verify(chosen, digests:fingerprintMap)
                try Task.checkCancellation()
                stage = "OpenAI 正在对照 \(chosen.count) 项素材"
                let result = try await request.send(key: account.verifiedToken())
                try Task.checkCancellation()
                try integrate(result)
            } catch is CancellationError { message = "已停止，已发出的请求可能计费。未自动重试。" }
            catch { message = error.localizedDescription }
        }
    }
}
