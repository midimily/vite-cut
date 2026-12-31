import SwiftUI

/// The original project owns story choices. A rendered child keeps its own
/// receipt, so changing the brief never rewrites a previous cut.
@MainActor final class StorySession: ObservableObject {
    struct Selection: Codable, Equatable {
        let option: StoryOption
        let author: String
    }
    private struct Generated: Codable {
        let options: [StoryOption]
        let author: String
        let selected: StoryOption?
    }
    private struct Archive: Codable {
        let project: String
        let generated: Generated?
        let combinations: [String:StoryOption]
        let format: String?
        let shorterIntro: Bool?
        let scope: Set<String>
        let fingerprints: [String:String]
        let transcribe: Bool
        let goal: String
        let seconds: Int
        let options: [StoryOption]
        let author: String
        let selected: StoryOption?
        let confirmed: Selection?
    }

    let folder: URL
    let sources: [Source]
    private let resources: URL
    private let scout: Scout
    private let archive: URL
    private var saved: Archive?
    @Published private var generated: Generated?
    private var combinations = [String:StoryOption]()
    @Published private(set) var previousWriting: StoryOption?
    var canReturnToModel: Bool { generated != nil && author == "本机整理" }
    private var started = false
    @Published private(set) var scope: Set<String>
    @Published private(set) var transcribe: Bool
    @Published private(set) var reads = [String:LocalRead]()
    @Published private(set) var moments = [StoryMoment]()
    @Published private(set) var options = [StoryOption]()
    @Published private(set) var author = "本机整理"
    @Published private(set) var selected: StoryOption?
    @Published private(set) var confirmed: Selection?
    @Published private(set) var task: Task<Void,Never>?
    @Published private(set) var stage = ""
    @Published private(set) var progress = 0.0
    @Published var message = ""
    @Published var goal: String
    @Published var seconds: Int
    @Published var shorterIntro = false
    @Published var format: CanvasFormat
    @Published var shareWords = false
    @Published var profile: AnalysisProfile = .economy
    @Published var packet: StoryPacket?
    var working: Bool { task != nil }
    var chosen: [Source] { sources.filter { scope.contains($0.id) } }
    var fingerprints: [String:String] { reads.mapValues(\.fingerprint) }
    var canTranscribe: Bool { scout.weights != nil }
    var custom: Bool { selected != nil && !options.contains(where: { $0 == selected }) }
    var original: StoryOption? { options.first { $0.id == selected?.id } }
    var ready: Bool { !working && !moments.isEmpty && chosen.count == reads.count }

    init(board: DirectorSession, resources: URL) {
        folder = board.folder
        sources = board.sources
        format = board.format
        self.resources = resources
        scout = Scout(resources:resources)
        archive = board.folder.appendingPathComponent("story-directions-v1.json")
        let all = Set(board.sources.map(\.id))
        var previous: Archive?
        if let size = try? archive.resourceValues(forKeys:[.fileSizeKey]).fileSize, size < 2_000_000,
           let data = try? Data(contentsOf:archive), let item = try? JSONDecoder().decode(Archive.self,from:data),
           item.project == board.folder.lastPathComponent, item.scope.isSubset(of:all), !item.scope.isEmpty, (5...300).contains(item.seconds) {
            previous = item
        }
        if let name = previous?.format, let savedFormat = CanvasFormat(rawValue:name) { format = savedFormat }
        saved = previous
        scope = previous?.scope ?? board.brief.scope
        transcribe = (previous?.transcribe ?? board.brief.transcribe) && scout.weights != nil
        goal = previous?.goal ?? board.brief.goal
        seconds = previous?.seconds ?? board.brief.seconds
        if scope.isEmpty { scope = all }
        if scope != all { message = "仅审看已选素材。可在「素材范围」中添加其他内容。" }
    }

    func start() { if !started { scan(scope,transcribe:transcribe) } }
    func stop() { task?.cancel() }
    func moment(_ id: String) -> StoryMoment? { moments.first { $0.id == id } }
    func source(_ m: StoryMoment) -> Source? { sources.first { $0.id == m.sourceID } }

    private func persist() throws {
        let record = Archive(project:folder.lastPathComponent,generated:generated,combinations:combinations,
            format:format.rawValue,shorterIntro:shorterIntro,scope:scope,fingerprints:fingerprints,transcribe:transcribe,
            goal:goal,seconds:seconds,options:options,author:author,selected:selected,confirmed:confirmed)
        let data = try JSONEncoder().encode(record)
        guard data.count < 2_000_000 else { throw CutError("剧本太长，无法保存到本地。") }
        try data.write(to:archive,options:.atomic)
        saved = record
    }

    func save() {
        guard ready else { return }
        do { try persist() } catch { message = "故事未能保存，请检查草稿目录和磁盘空间。" }
    }

    func scan(_ ids: Set<String>, transcribe: Bool) {
        guard !working, !ids.isEmpty, ids.isSubset(of:Set(sources.map(\.id))) else { return }
        started = true
        packet = nil
        let newRange = ids != scope || self.transcribe != transcribe
        if newRange { saved = nil; shareWords = false }
        scope = ids
        self.transcribe = transcribe
        reads = [:]; moments = []; options = []
        selected = nil; confirmed = nil; shorterIntro = false
        author = "本机整理"
        generated = nil; combinations = [:]; previousWriting = nil
        message = ""; stage = "正在准备素材"; progress = 0
        if newRange {
            do { try persist() }
            catch { message = "未能保存新范围，请检查草稿目录。重开仍会沿用上次的选择。"; return }
        }
        let inputs = chosen
        task = Task { [self] in
            defer { task = nil; stage = "" }
            do {
                for (i,source) in inputs.enumerated() {
                    try Task.checkCancellation()
                    stage = "本机审片  \(i+1) / \(inputs.count)  ·  " + source.name
                    reads[source.id] = try await scout.read(source,folder:folder,transcribe:transcribe)
                    progress = Double(i+1) / Double(inputs.count) * 0.65
                }
                try Task.checkCancellation()
                stage = "正在找适合讲故事的片段"
                let result = try await StoryIndex.build(sources:inputs,reads:reads,resources:resources) { [weak self] n,total in
                    self?.progress = 0.65 + 0.35 * Double(n) / Double(max(1,total))
                }
                try Task.checkCancellation()
                guard !result.isEmpty else { throw CutError("还缺少可用的画面。请选入视频或照片，声音可留作配音。") }
                moments = result
                let local = StoryPlan.local(moments:result)
                guard !local.isEmpty else { throw CutError("未能整理出可用方向，请检查素材范围。") }
                options = local
                selected = local.first
                if let prior = saved, !prior.options.isEmpty {
                    let same = prior.fingerprints == fingerprints && prior.scope == scope && prior.transcribe == transcribe
                    func valid(_ option: StoryOption) -> Bool {
                        (try? StoryPlan.validate(option,moments:result)) != nil
                    }
                    if same, (1...3).contains(prior.options.count),
                       Set(prior.options.map(\.id)).count == prior.options.count,
                       prior.options.allSatisfy(valid), let pick = prior.selected, valid(pick),
                       prior.options.contains(where: { $0.id == pick.id }) {
                        // Keep old choices and their exact moment IDs. Only fill the missing writing.
                        func upgraded(_ old: StoryOption) -> StoryOption {
                            guard old.draft == nil else { return old }
                            let rows = old.beats.compactMap { beat in result.first { $0.id == beat.id } }
                            guard !rows.isEmpty, rows.count == old.beats.count else { return old }
                            var next = StoryWriting.compose(id:"legacy",rows:rows)
                            next.id = old.id
                            next.title = old.title
                            next.summary = String(old.summary.prefix(150))
                            next.revision = .legacy
                            for i in next.beats.indices {
                                next.beats[i].title = old.beats[i].title
                                next.beats[i].purpose = old.beats[i].purpose
                            }
                            return valid(next) ? next : old
                        }
                        author = prior.author; options = prior.options.map(upgraded); selected = upgraded(pick)
                        if let group = prior.generated, (1...3).contains(group.options.count),
                           Set(group.options.map(\.id)).count == group.options.count,
                           group.options.allSatisfy(valid), let choice = group.selected, valid(choice),
                           group.options.contains(where: { $0.id == choice.id }) {
                            generated = Generated(options:group.options.map(upgraded),author:group.author,selected:upgraded(choice))
                        }
                        let allowed = Set((local + options + (generated?.options ?? [])).map(\.id))
                        combinations = prior.combinations.filter { key,value in
                            allowed.contains(key) && value.id == key && valid(value)
                        }.mapValues(upgraded)
                        if let approval = prior.confirmed, valid(approval.option) {
                            confirmed = Selection(option:upgraded(approval.option),author:approval.author)
                            shorterIntro = prior.shorterIntro == true
                        }
                    } else {
                        message = "素材或分段已变化，请重新确认故事。之前的试剪仍在最近草稿里。"
                    }
                }
                if scope.count < sources.count && message.isEmpty {
                    message = "本次仅审看所选的 \(scope.count) 项。可在「素材范围」中调整。"
                }
                try persist()
            } catch {
                message = Task.isCancelled ? "已停止审片。继续时会复用完成的本机分析。" : error.localizedDescription
            }
        }
    }

    func select(_ option: StoryOption) {
        guard ready, options.contains(option) else { return }
        previousWriting = nil
        selected = combinations[option.id] ?? option
        message = ""
        save()
    }

    func restoreOriginal() {
        guard let original else { return }
        combinations.removeValue(forKey:original.id)
        select(original)
    }

    func omit(_ index: Int) {
        guard ready, var next = selected, next.beats.count > 1, next.beats.indices.contains(index) else { return }
        next.beats.remove(at:index)
        customize(next)
    }

    func saveWriting(_ text: StoryOption, basedOn original: StoryOption) throws {
        guard ready, selected == original, text.id == original.id, text.beats.map(\.id) == original.beats.map(\.id),
              text.draft != nil else { throw CutError("故事或选材已经变化，请重新打开剧本。") }
        var edited = text
        edited.revision = .manual
        try install(edited,previous:original)
    }

    private func install(_ value: StoryOption, previous: StoryOption?) throws {
        try StoryPlan.validate(value,moments:moments)
        let old = selected, previousValue = combinations[value.id]
        selected = value
        combinations[value.id] = original == value ? nil : value
        do { try persist() }
        catch {
            combinations[value.id] = previousValue
            selected = old
            throw error
        }
        previousWriting = previous
        message = ""
    }

    func undoWriting() {
        guard ready, let previousWriting, previousWriting.id == selected?.id else { return }
        do { try install(previousWriting,previous:nil) }
        catch { message = error.localizedDescription }
    }

    private func customize(_ next: StoryOption) {
        // Editing the cut invalidates a whole-story ending and inter-scene references.
        // Keep the old text for undo. Never silently re-send the user's words.
        let rows = next.beats.compactMap { moment($0.id) }
        guard !rows.isEmpty, rows.count == next.beats.count else { return }
        var choice = StoryWriting.compose(id:"custom",rows:rows)
        choice.id = next.id
        choice.revision = .recomposed
        do {
            try install(choice,previous:selected)
            message = "已按当前画面重新整理剧本。可以撤销本次调整。"
        } catch { message = error.localizedDescription }
    }

    func alternatives(for index: Int) -> [StoryMoment] {
        guard let selected, selected.beats.indices.contains(index),
              moment(selected.beats[index].momentID)?.speech.isEmpty == true else { return [] }
        let used = Set(selected.beats.map(\.momentID))
        let before = selected.beats.prefix(index).compactMap { moment($0.id) }
        let after = selected.beats.dropFirst(index+1).compactMap { moment($0.id) }
        return moments.filter { option in
            !used.contains(option.id) &&
            !before.contains { $0.sourceID == option.sourceID && $0.end > option.start } &&
            !after.contains { $0.sourceID == option.sourceID && $0.start < option.end }
        }
    }

    func replace(_ index: Int, with m: StoryMoment) {
        guard ready, let selected, alternatives(for:index).contains(m) else { return }
        let name = source(m)?.name ?? "自选片段"
        do {
            let beat = StoryBeat(momentID:m.id,title:String(name.prefix(36)),purpose:"你选择的片段")
            let next = try StoryPlan.replacing(selected,at:index,with:beat,moments:moments)
            customize(next)
        } catch { message = error.localizedDescription }
    }

    func confirm() throws {
        guard ready, let selected else { throw CutError("请先完成审片并选择一个方向。") }
        try StoryPlan.validate(selected,moments:moments)
        let old = confirmed, priorIntro = shorterIntro
        shorterIntro = false
        confirmed = Selection(option:selected,author:author)
        do { try persist() } catch { confirmed = old; shorterIntro = priorIntro; throw error }
        message = ""
    }

    func plan(shorter: Bool? = nil) throws -> StoryPlan {
        guard ready, let confirmed else { throw CutError("先在编剧中确认故事方向。") }
        return try StoryPlan.compile(option:confirmed.option,moments:moments,sources:chosen,reads:reads,
                                     seconds:seconds,shorterIntro:shorter ?? shorterIntro)
    }

    func useLocal() {
        guard ready else { return }
        if author != "本机整理" { generated = Generated(options:options,author:author,selected:selected) }
        previousWriting = nil
        options = StoryPlan.local(moments:moments)
        selected = options.first.flatMap { combinations[$0.id] ?? $0 }
        author = "本机整理"
        message = ""
        save()
    }

    func returnToModel() {
        guard ready, let generated else { return }
        previousWriting = nil
        options = generated.options
        selected = generated.selected
        author = generated.author
        message = ""
        save()
    }

    func preview(account: ModelAccount) {
        guard ready, account.ready else { return }
        do {
            let models = ModelRouter(cards:account.directory.cards,account:account.directory.account?.models).options(for:.vision)
            packet = try StoryPacket(moments:moments,sources:chosen,reads:reads,goal:goal,
                seconds:seconds,format:format.rawValue,shareWords:shareWords,profile:profile,options:models)
            save()
        } catch { message = error.localizedDescription }
    }

    func send(_ request: StoryPacket, account: ModelAccount) {
        guard ready, packet?.id == request.id else { return }
        packet = nil
        let inputs = chosen, hashes = fingerprints
        func current() -> Bool {
            hashes == fingerprints && request.matches(goal:goal,seconds:seconds,format:format.rawValue,
                                                      shareWords:shareWords,profile:profile)
        }
        message = ""; stage = "正在核对原片与发送范围"; progress = 0
        task = Task { [self] in
            defer { task = nil; stage = "" }
            do {
                try await DirectorSession.verify(inputs,digests:hashes)
                try Task.checkCancellation()
                guard current() else { throw CutError("发送范围或要求已变，请重新预览。") }
                stage = "正在生成不同的故事方向"
                let result = try await request.send(key:account.verifiedToken())
                try Task.checkCancellation()
                try await DirectorSession.verify(inputs,digests:hashes)
                try Task.checkCancellation()
                guard current(), !result.isEmpty else {
                    throw CutError("创作要求已变，本次结果未应用。")
                }
                let ids = Set(StoryPlan.local(moments:moments).map(\.id))
                combinations = combinations.filter { ids.contains($0.key) }
                generated = nil
                previousWriting = nil
                options = result
                selected = result.first
                author = request.model
                try persist()
            } catch {
                message = Task.isCancelled ? "已停止生成。已发出的请求可能计费，未自动重试。" : error.localizedDescription
            }
        }
    }
}
