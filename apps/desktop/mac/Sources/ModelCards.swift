import Foundation

/// Capabilities published by OpenAI. Availability is a separate, per-account check.
struct ModelCard: Codable, Equatable, Identifiable, Sendable {
    let id: String
    let inputs, outputs, endpoints, efforts: [String]
    let inputPrice, outputPrice, audioPrice: Double?
    let featured: Int?
    let snapshots: [String]
    var deprecated = false
}

private final class PublicDocsDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

enum ModelCards {
    private enum Failure: LocalizedError {
        case unavailable, invalid
        var errorDescription: String? {
            switch self {
            case .unavailable: "暂时无法获取 OpenAI 官方模型资料。"
            case .invalid: "无法识别 OpenAI 模型资料。"
            }
        }
    }

    static func bundled(in bundle: Bundle = .main) throws -> [ModelCard] {
        guard let file = bundle.url(forResource: "model-cards", withExtension: "json") else {
            throw Failure.unavailable
        }
        return try read(file)
    }

    // A local catalog provides data only. No URL, API key, code or request template
    // from it can affect the transport. Availability is still checked separately.
    static func read(_ file: URL) throws -> [ModelCard] {
        guard file.isFileURL, file.pathExtension.lowercased() == "json",
              let attributes = try? file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey]),
              attributes.isRegularFile == true, let size = attributes.fileSize, size <= 1_000_000,
              let cards = try? JSONDecoder().decode([ModelCard].self, from: Data(contentsOf: file)),
              (1...512).contains(cards.count) else { throw Failure.invalid }
        var ids = Set<String>()
        for card in cards {
            guard generalPurpose(card.id), ids.insert(card.id).inserted,
                  card.inputs.contains("text"), card.outputs.contains("text"),
                  card.inputs.contains("image") || card.inputs.contains("audio"),
                  !card.endpoints.isEmpty, card.endpoints.allSatisfy({ ["responses", "chat_completions"].contains($0) }),
                  (card.inputPrice ?? 0) > 0, (card.outputPrice ?? 0) > 0,
                  !card.inputs.contains("audio") || (card.audioPrice ?? 0) > 0,
                  Set(card.efforts).count == card.efforts.count, (card.featured ?? 0) >= 0 else {
                throw Failure.invalid
            }
            for snapshot in card.snapshots {
                guard validID(snapshot), snapshot.hasPrefix(card.id + "-"),
                      ids.insert(snapshot).inserted else { throw Failure.invalid }
            }
        }
        return cards
    }

    private static func validID(_ id: String) -> Bool {
        (1...96).contains(id.utf8.count) && !id.contains("..")
            && id.range(of: #"^[a-z0-9][a-z0-9._-]*$"#, options: .regularExpression) != nil
    }

    private static func generalPurpose(_ id: String) -> Bool {
        let excluded: Set<String> = ["all", "deprecated", "preview", "realtime", "live", "transcribe",
                                     "tts", "image", "embedding", "moderation", "cyber", "rosalind",
                                     "healthcare", "codex", "oss", "search", "research", "sora"]
        return validID(id) && excluded.isDisjoint(with: id.split(separator: "-").map(String.init))
    }

    private static func linkedID(_ row: String) -> String? {
        guard row.hasPrefix("- ["), let start = row.range(of: "](/api/docs/models/")?.upperBound,
              let end = row[start...].firstIndex(of: ")") else { return nil }
        var id = String(row[start..<end])
        if id.hasSuffix(".md") { id.removeLast(3) }
        return generalPurpose(id) ? id : nil
    }

    // Only IDs in public index links are candidates for a download, never values from /v1/models.
    static func index(_ markdown: String) throws -> (ids: [String], featured: [String: Int]) {
        var ids: [String] = [], featured: [String: Int] = [:]
        var section = ""
        for row in markdown.components(separatedBy: .newlines) {
            if row.hasPrefix("## ") { section = row.lowercased(); continue }
            guard let id = linkedID(row), !ids.contains(id), !section.contains("deprecated"),
                  !row.lowercased().contains("deprecated"), !row.lowercased().contains("shut down") else { continue }
            if section.contains("featured") { featured[id] = featured.count }
            ids.append(id)
        }
        guard !ids.isEmpty else { throw Failure.invalid }
        return (ids, featured)
    }

    // Some individual model pages lag the deprecation notices in the full directory.
    private static func lifecycle(_ markdown: String) -> (deprecated: Set<String>, shutdown: Set<String>) {
        var deprecated = Set<String>(), shutdown = Set<String>()
        var section = ""
        for row in markdown.components(separatedBy: .newlines) {
            if row.hasPrefix("## ") { section = row.lowercased(); continue }
            guard let id = linkedID(row) else { continue }
            if row.lowercased().contains("shut down") { shutdown.insert(id) }
            if section.contains("deprecated") || row.lowercased().contains("deprecated") { deprecated.insert(id) }
        }
        return (deprecated, shutdown)
    }

    private static func columns(_ row: String) -> [String] {
        row.dropFirst().split(separator: "|", omittingEmptySubsequences: false)
            .map { $0.trimmingCharacters(in: .whitespaces) }
    }

    private static func dollars(_ field: String) -> Double? {
        guard field.hasPrefix("$"), let n = Double(field.dropFirst()), n.isFinite, n > 0 else { return nil }
        return n
    }

    private struct Prices {
        var input, output, audio: Double?
    }

    // Some model pages only quote text prices. Use standard short-context token
    // prices and audio input rates, never cached, accelerated or batch rates.
    private static func prices(_ markdown: String) -> [String: Prices] {
        var result: [String: Prices] = [:]
        var section = "", columnsForTable: [String] = []
        for row in markdown.components(separatedBy: .newlines) {
            if row.hasPrefix("#") { section = row.lowercased() }
            guard row.hasPrefix("|") else { columnsForTable = []; continue }
            let cells = columns(row)
            if cells.first == "Model" {
                columnsForTable = Array(cells.prefix(3))
                continue
            }
            guard cells.count >= 3, validID(cells[0]) else { continue }
            let id = cells[0]
            if columnsForTable == ["Model", "Modality", "Input"], cells[1] == "Audio", let rate = dollars(cells[2]) {
                result[id, default: Prices()].audio = rate
            } else if section == "### standard pricing data",
                      columnsForTable == ["Model", "Short context input", "Short context output"]
                        || columnsForTable == ["Model", "Input", "Output"],
                      let input = dollars(cells[1]), let output = dollars(cells[2]) {
                result[id, default: Prices()].input = input
                result[id, default: Prices()].output = output
            }
        }
        return result
    }

    static func parse(_ markdown: String, id: String) -> ModelCard? {
        let lines = markdown.components(separatedBy: .newlines)
        func field(_ name: String) -> [String] {
            let key = "- " + name + ": "
            guard let row = lines.first(where: { $0.hasPrefix(key) }) else { return [] }
            return row.dropFirst(key.count).split(separator: ",").map {
                $0.trimmingCharacters(in: CharacterSet(charactersIn: " `"))
            }
        }
        let inputs = field("Input modalities"), outputs = field("Output modalities")
        let endpoints = field("Supported endpoints").filter { ["responses", "chat_completions"].contains($0) }
        guard generalPurpose(id), field("Model ID") == [id], outputs.contains("text"),
              inputs.contains("text"), (inputs.contains("image") || inputs.contains("audio")),
              !endpoints.isEmpty else { return nil }
        var section = "", snapshots: [String] = []
        var input: Double?, output: Double?, audio: Double?
        for row in lines {
            if row.hasPrefix("#") { section = row.lowercased() }
            if section == "## snapshots", row.hasPrefix("- ") {
                let snapshot = String(row.dropFirst(2))
                if snapshot.hasPrefix(id + "-"), validID(snapshot) { snapshots.append(snapshot) }
            }
            guard row.hasPrefix("|") else { continue }
            let cells = columns(row)
            guard cells.count >= 3, cells[2] == "1M tokens", let price = dollars(cells[1]) else { continue }
            switch (section, cells[0]) {
            case ("### text tokens", "Input"): input = price
            case ("### text tokens", "Output"): output = price
            case ("### audio tokens", "Input"): audio = price
            default: break
            }
        }
        // Positive statements only. A warning that a model rejects "none" is not a support list.
        let flat = markdown.lowercased().replacingOccurrences(of: "`", with: "")
            .replacingOccurrences(of: "\n", with: " ")
        var efforts = [String]()
        for pattern in ["reasoning.effort supports", "supports reasoning.effort:", "reasoning#reasoning-effort), choose"] {
            guard let start = flat.range(of: pattern)?.upperBound else { continue }
            let sentence = flat[start...].prefix(while: { $0 != "." }).prefix(120)
            let words = Set(sentence.split(whereSeparator: { !$0.isLetter }))
            if words.contains("not") || words.contains("except") { continue }
            efforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max"].filter { words.contains(Substring($0)) }
            break
        }
        return ModelCard(id: id, inputs: inputs, outputs: outputs, endpoints: endpoints, efforts: efforts,
                         inputPrice: input, outputPrice: output, audioPrice: audio, featured: nil, snapshots: snapshots,
                         deprecated: flat.contains("deprecated") || flat.contains("shut down"))
    }

    static func refresh(previous: [ModelCard]) async throws -> [ModelCard] {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil
        config.urlCredentialStorage = nil
        config.httpCookieStorage = nil
        config.httpMaximumConnectionsPerHost = 4
        config.timeoutIntervalForRequest = 5
        config.timeoutIntervalForResource = 8
        let session = URLSession(configuration: config, delegate: PublicDocsDelegate(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        return try await refresh(previous: previous) { path in
            try Task.checkCancellation()
            let base = URL(string: "https://developers.openai.com/api/docs/")!
            let (data, response) = try await session.data(from: base.appendingPathComponent(path))
            guard (response as? HTTPURLResponse)?.statusCode == 200, data.count < 2_000_000,
                  let body = String(data: data, encoding: .utf8) else { throw Failure.unavailable }
            return body
        }
    }

    static func refresh(previous: [ModelCard], load: @escaping @Sendable (String) async throws -> String) async throws -> [ModelCard] {
        try Task.checkCancellation()
        let markdown = try await load("models.md")
        let catalog = try index(markdown)
        try Task.checkCancellation()
        async let rates = try? load("pricing.md")
        async let directory = try? load("models/all.md")
        let old = Dictionary(previous.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        // New releases and highlighted models have priority if the public list grows.
        let ids = catalog.ids.filter { old[$0] == nil || catalog.featured[$0] != nil }
            + catalog.ids.filter { old[$0] != nil && catalog.featured[$0] == nil }
        let deadline = ContinuousClock.now + .seconds(15)
        var fresh: [String: ModelCard] = [:]
        try await withThrowingTaskGroup(of: ModelCard?.self) { group in
            var queue = ids.prefix(32).makeIterator()
            func schedule() {
                guard let id = queue.next(), ContinuousClock.now < deadline else { return }
                group.addTask {
                    guard let page = try? await load("models/" + id + ".md") else { return nil }
                    return parse(page, id: id)
                }
            }
            // Two model requests plus the prices and full directory above.
            for _ in 0..<2 { schedule() }
            while let value = try await group.next() {
                try Task.checkCancellation()
                if let card = value { fresh[card.id] = card }
                schedule()
            }
        }
        let published = prices(await rates ?? "")
        let status = lifecycle(markdown + "\n" + (await directory ?? ""))
        try Task.checkCancellation()
        guard !fresh.isEmpty else { throw Failure.unavailable }
        let keys = catalog.ids + old.keys.filter { !catalog.ids.contains($0) }.sorted()
        return keys.compactMap { id in
            guard !status.shutdown.contains(id), let card = fresh[id] ?? old[id] else { return nil }
            let retired = status.deprecated.contains(id) || card.deprecated || old[id]?.deprecated == true
            let audio = published[id]?.audio ?? card.audioPrice ?? old[id]?.audioPrice
            return ModelCard(id: id, inputs: card.inputs, outputs: card.outputs, endpoints: card.endpoints,
                             efforts: card.efforts, inputPrice: published[id]?.input ?? card.inputPrice ?? old[id]?.inputPrice,
                             outputPrice: published[id]?.output ?? card.outputPrice ?? old[id]?.outputPrice,
                             audioPrice: card.inputs.contains("audio") ? audio : nil,
                             featured: retired ? nil : catalog.featured[id], snapshots: card.snapshots, deprecated: retired)
        }
    }
}
