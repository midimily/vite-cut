import Foundation

enum AnalysisProfile: String, Codable, CaseIterable {
    case economy, professional, custom
    var title: String {
        switch self {
        case .economy: "经济"
        case .professional: "专业"
        case .custom: "自定义"
        }
    }
}

enum AnalysisEndpoint: String, Codable {
    case responses
    case chat = "chat_completions"
    var path: String { self == .responses ? "responses" : "chat/completions" }
}

struct AnalysisSettings: Equatable {
    var profile: AnalysisProfile
    var customFrames = 6
    var customSeconds = 30
    var customEffort = ""
    var customDetail = "high"
    var customOutput = 1800
    var customCents = 50
    var groupOutput: Int? = nil

    var frames: Int {
        switch profile {
        case .economy: 3
        case .professional: 9
        case .custom: min(12, max(1, customFrames))
        }
    }
    var seconds: Int {
        switch profile {
        case .economy: 15
        case .professional: 30
        case .custom: min(30, max(1, customSeconds))
        }
    }
    var detail: String {
        switch profile {
        case .economy: "low"
        case .professional: "high"
        case .custom: customDetail == "low" ? "low" : "high"
        }
    }
    var output: Int {
        if let groupOutput { return min(16_384, max(256, groupOutput)) }
        return switch profile {
        case .economy: 1000
        case .professional: 3200
        case .custom: min(8192, max(256, customOutput))
        }
    }
    var cents: Int {
        switch profile {
        case .economy: 5
        case .professional: 60
        case .custom: min(500, max(1, customCents))
        }
    }

    func effort(for model: ModelOption) -> String? {
        guard model.endpoint == .responses else { return nil }
        let preferences: [String]
        switch profile {
        case .economy: preferences = ["none", "minimal", "low"]
        case .professional: preferences = ["high", "medium", "low"]
        case .custom: preferences = [customEffort]
        }
        return preferences.first { !$0.isEmpty && model.efforts.contains($0) }
    }
}

struct ModelOption: Identifiable, Equatable {
    let id: String
    let card: ModelCard
    let created: Int
    let mode: AnalysisMode
    let endpoint: AnalysisEndpoint

    var efforts: [String] {
        guard endpoint == .responses else { return [] }
        return card.efforts.filter { ["none", "minimal", "low", "medium", "high", "xhigh", "max"].contains($0) }
    }
    var availablePrice: Bool {
        let prices = [card.inputPrice, card.outputPrice] + (mode == .sound ? [card.audioPrice] : [])
        return prices.allSatisfy { guard let p = $0 else { return false }; return p.isFinite && p > 0 }
    }

    // Local estimate only. Avoid transmitting user data to a separate token-counting service.
    // Reserve prompt overhead, extra visual patches and the entire completion allowance.
    func estimate(settings: AnalysisSettings, frames: Int, seconds: Double, questionBytes: Int) -> Double? {
        guard availablePrice, let input = card.inputPrice, let output = card.outputPrice,
              seconds.isFinite, seconds >= 0 else { return nil }
        let prompt = 1600.0 + Double(questionBytes)
        let visual = mode == .vision ? Double(frames) * (settings.detail == "low" ? 1024.0 : 4096.0) : 0
        let sound = mode == .sound ? (card.audioPrice ?? 0) * ceil(seconds * 25 + 64) : 0
        let usd = ((prompt + visual) * input + sound + Double(settings.output) * output) / 1_000_000
        return (usd * 10000).rounded(.up) / 10000
    }

    func estimate(_ settings: AnalysisSettings, sample: MediaSample, question: String) -> Double? {
        estimate(settings: settings, frames: sample.frames.count, seconds: sample.audioDuration, questionBytes: question.utf8.count)
    }
}

struct ModelRouter {
    let cards: [ModelCard]
    // nil = preview the public catalogue. An empty verified account must remain empty.
    let account: [AccountModel]?

    func options(for mode: AnalysisMode) -> [ModelOption] {
        var choices = [String: ModelOption]()
        let catalog = Dictionary(cards.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        let variants = Dictionary(cards.flatMap { card in card.snapshots.map { ($0, card) } },
                                  uniquingKeysWith: { a, _ in a })
        let inventory = account ?? cards.map { AccountModel(id: $0.id, created: 0, shutdown: nil) }
        for record in inventory {
            // Withdraw models once a shutdown is announced. Do not guess capabilities from a prefix.
            guard record.shutdown == nil,
                  let card = catalog[record.id] ?? variants[record.id],
                  card.inputs.contains("text"), card.outputs.contains("text"),
                  card.inputs.contains(mode == .vision ? "image" : "audio") else { continue }
            let endpoint: AnalysisEndpoint
            if card.endpoints.contains("responses") {
                endpoint = .responses
            } else if mode == .sound && card.endpoints.contains("chat_completions") {
                endpoint = .chat
            } else { continue }
            let candidate = ModelOption(id: record.id, card: card, created: record.created, mode: mode, endpoint: endpoint)
            guard candidate.availablePrice else { continue }
            choices[record.id] = candidate
        }
        return choices.values.sorted { $0.id.localizedStandardCompare($1.id) == .orderedAscending }
    }

    // Both strategies consider the same account-authorized, priced and compatible candidates.
    // Official featured order is an editorial signal, not a benchmark score.
    static func choose(_ options: [ModelOption], settings: AnalysisSettings, selected: String,
                       frames: Int, seconds: Double, questionBytes: Int) -> ModelOption? {
        if settings.profile == .custom, !selected.isEmpty {
            return options.first { $0.id == selected }
        }
        let candidates = options.compactMap { model -> (ModelOption, Double)? in
            guard !model.card.deprecated,
                  let cost = model.estimate(settings: settings, frames: frames, seconds: seconds,
                                            questionBytes: questionBytes) else { return nil }
            return (model, cost)
        }
        return candidates.sorted { a, b in
            let left = a.0, right = b.0
            let limit = Double(settings.cents) / 100
            if (a.1 <= limit) != (b.1 <= limit) { return a.1 <= limit }
            if settings.profile == .economy, a.1 != b.1 { return a.1 < b.1 }
            let l = left.card.featured ?? Int.max, r = right.card.featured ?? Int.max
            if l != r { return l < r }
            if left.efforts.contains("high") != right.efforts.contains("high") { return left.efforts.contains("high") }
            let alias = left.id == left.card.id, otherAlias = right.id == right.card.id
            if alias != otherAlias { return alias }
            if left.created != right.created { return left.created > right.created }
            return left.id.localizedStandardCompare(right.id) == .orderedDescending
        }.first?.0
    }
}
