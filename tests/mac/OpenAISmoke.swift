import Foundation

// Capture every request inside URLSession. No account, network or Keychain access.
private final class Stub: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!
        precondition(url.host == "api.openai.com" && url.scheme == "https" && request.httpMethod == "POST")
        precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer only-for-stub")
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!
        let answer: String
        if url.path == "/v1/responses" {
            answer = #"{"model":"served-snapshot","status":"completed","output":[{"type":"reasoning"},{"type":"message","content":[{"type":"output_text","text":"观察素材"}]}],"usage":{"total_tokens":87}}"#
        } else {
            precondition(url.path == "/v1/chat/completions")
            answer = #"{"choices":[{"finish_reason":"stop","message":{"content":"分析声音"}}],"usage":{"total_tokens":152}}"#
        }
        client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client!.urlProtocol(self, didLoad: Data(answer.utf8))
        client!.urlProtocolDidFinishLoading(self)
    }
}

@main
struct OpenAISmoke {
    private static func rejected(_ operation: () throws -> Void) {
        do {
            try operation()
            preconditionFailure("应在本地拒绝")
        } catch {
            precondition(!error.localizedDescription.contains("only-for-stub"))
        }
    }

    private static func choose(_ options: [ModelOption], _ settings: AnalysisSettings,
                               _ selected: String = "", frames: Int? = nil) -> ModelOption? {
        ModelRouter.choose(options, settings: settings, selected: selected, frames: frames ?? settings.frames,
                           seconds: Double(settings.seconds), questionBytes: 32)
    }

    private static let economy = AnalysisSettings(profile: .economy)
    private static let professional = AnalysisSettings(profile: .professional)
    private static let custom = AnalysisSettings(profile: .custom, customFrames: 2, customSeconds: 7,
                                                 customEffort: "xhigh", customOutput: 1234, customCents: 20)

    // The same app and account must start using a newly documented model after a refresh.
    private static func newRelease(_ cards: [ModelCard], sample: MediaSample) async throws {
        let account = [AccountModel(id: "next-generation", created: 100, shutdown: nil)]
        precondition(ModelRouter(cards: cards, account: account).options(for: .vision).isEmpty)
        let next = try await ModelCards.refresh(previous: cards) { path in
            switch path {
            case "models.md": return "## Featured models\n- [Next](/api/docs/models/next-generation.md)"
            case "models/next-generation.md":
                return """
                - Model ID: next-generation
                - Input modalities: text, image
                - Output modalities: text
                - Supported endpoints: responses
                ### Text tokens
                | Input | $1 | 1M tokens |
                | Output | $4 | 1M tokens |
                """
            default: throw URLError(.resourceUnavailable)
            }
        }
        let router = ModelRouter(cards: next, account: account)
        precondition(router.options(for: .sound).isEmpty)
        for settings in [economy, professional, custom] {
            let choice = choose(router.options(for: .vision), settings)!
            let analysis = OpenAIAnalysis(option: choice, settings: settings, sample: sample, question: "")
            let body = try analysis.request(key: "only-for-stub").httpBody!
            let json = try JSONSerialization.jsonObject(with: body) as! [String: Any]
            precondition(json["model"] as? String == account[0].id && json["reasoning"] == nil)
        }
        print("新型号从无资料到自动入选并生成请求通过")
    }

    // Synthetic releases exercise discovery without depending on today's featured models.
    private static func routing() -> [(ModelOption, AnalysisSettings, String?)] {
        func card(_ id: String, _ price: Double, rank: Int? = nil, inputs: [String] = ["text", "image"],
                  endpoints: [String] = ["responses"], audio: Double? = nil, snapshots: [String] = [],
                  deprecated: Bool = false) -> ModelCard {
            ModelCard(id: id, inputs: inputs, outputs: ["text"], endpoints: endpoints,
                      efforts: ["low", "none", "high", "xhigh"], inputPrice: price, outputPrice: price * 3,
                      audioPrice: audio, featured: rank, snapshots: snapshots, deprecated: deprecated)
        }
        let snapshot = "future-2035-07-01"
        let cards = [
            card("future", 2, rank: 1, inputs: ["text", "image", "audio"],
                 endpoints: ["chat_completions", "responses"], audio: 9, snapshots: [snapshot]),
            card("premium", 16, rank: 0), card("fast", 0.1),
            card("listen", 0.2, inputs: ["text", "audio"], endpoints: ["chat_completions"], audio: 1),
            card("legacy", 0.01, deprecated: true), card("retiring", 0.01),
            card("unavailable", 0.01), card("unpriced", 0), card("text", 1, inputs: ["text"]),
            card("no-audio-rate", 1, inputs: ["text", "audio"]), card("no-api", 1, endpoints: ["batch"])
        ]
        let ids = cards.map(\.id).filter { $0 != "unavailable" } + [snapshot, "future-unknown"]
        let account = ids.enumerated().map { index, id in
            AccountModel(id: id, created: index, shutdown: id == "retiring" ? "2037-01-01" : nil)
        }
        let router = ModelRouter(cards: cards, account: account)
        let visual = router.options(for: .vision), sound = router.options(for: .sound)
        precondition(Set(visual.map(\.id)) == ["future", "premium", "fast", "legacy", snapshot])
        precondition(Set(sound.map(\.id)) == ["future", "listen", snapshot])
        precondition(ModelRouter(cards: cards, account: []).options(for: .vision).isEmpty)
        precondition(choose(visual, custom, "unavailable") == nil)
        precondition(choose(visual, custom, "legacy")?.id == "legacy")

        let fast = choose(visual, economy, "premium")!
        let featured = choose(visual, professional, "fast")!
        let pinned = choose(visual, custom, snapshot)!
        precondition(fast.id == "fast" && featured.id == "future")
        precondition(pinned.id == snapshot && pinned.card.id == "future")
        // Top featured model fits one image but exceeds the budget with nine frames.
        precondition(choose(visual, professional, frames: 1)?.id == "premium")
        let chat = choose(sound, economy)!, responses = choose(sound, professional)!
        precondition(chat.id == "listen" && chat.endpoint == .chat)
        precondition(responses.id == "future" && responses.endpoint == .responses)
        var unsupported = custom
        unsupported.customEffort = "max"
        precondition(unsupported.effort(for: pinned) == nil)
        return [(fast, economy, "none"), (featured, professional, "high"), (pinned, custom, "xhigh"),
                (chat, economy, nil), (responses, professional, "high")]
    }

    static func main() async throws {
        let jpeg = Data([255, 216, 255, 1, 2, 3])
        let wav = Data("RIFF1234WAVE".utf8)
        let sample = MediaSample(frames: [.init(jpeg: jpeg, time: 4.125)], audio: wav, audioStart: 8, audioDuration: 1)
        let root = URL(fileURLWithPath: CommandLine.arguments[1])
        let catalog = URL(fileURLWithPath: CommandLine.arguments[2])
        let cards = try JSONDecoder().decode([ModelCard].self, from: Data(contentsOf: catalog))
        try await newRelease(cards, sample: sample)
        for mode in AnalysisMode.allCases {
            let options = ModelRouter(cards: cards, account: nil).options(for: mode)
            for settings in [economy, professional] {
                let model = choose(options, settings)!
                let cost = model.estimate(settings: settings, frames: settings.frames,
                                          seconds: Double(settings.seconds), questionBytes: 32)!
                precondition(!model.card.deprecated && cost <= Double(settings.cents) / 100)
            }
        }

        let old = Data(#"{"model":"original","mode":"vision","text":"保留旧结果","created":1234}"#.utf8)
        let previous = try JSONDecoder().decode(Insight.self, from: old)
        precondition(previous.profile == nil && previous.requestedModel == nil && previous.effort == nil)
        var paths = Set<URL>()
        for (option, settings, effort) in routing() {
            let mode = option.mode, responses = option.endpoint == .responses
            let task = OpenAIAnalysis(option: option, settings: settings, sample: sample, question: "适合开场吗")
            let request = try task.request(key: "only-for-stub")
            precondition(request.url?.path == (responses ? "/v1/responses" : "/v1/chat/completions"))
            let body = request.httpBody!
            precondition(!String(decoding: body, as: UTF8.self).contains("only-for-stub"))
            let json = try JSONSerialization.jsonObject(with: body) as! [String: Any]
            precondition(json["store"] as? Bool == false && json["model"] as? String == option.id)
            precondition((json["reasoning"] as? [String: String])?["effort"] == effort)
            precondition(json[responses ? "max_output_tokens" : "max_completion_tokens"] as? Int == settings.output)
            precondition(json[responses ? "messages" : "input"] == nil)
            let messages = json[responses ? "input" : "messages"] as! [[String: Any]]
            let content = messages.last!["content"] as! [[String: Any]]
            precondition((content[0]["text"] as! String).contains("适合开场吗"))
            if mode == .vision {
                precondition(content.count == 3 && content[1]["text"] as? String == "图 1，原片 4.125 秒")
                precondition(content[2]["image_url"] as? String == "data:image/jpeg;base64," + jpeg.base64EncodedString())
                precondition(content[2]["detail"] as? String == (settings.profile == .economy ? "low" : "high"))
            } else {
                precondition(content.count == 2 && content[1]["type"] as? String == "input_audio")
                if responses {
                    precondition(content[1]["audio_url"] as? String == "data:audio/wav;base64," + wav.base64EncodedString())
                } else {
                    let audio = content[1]["input_audio"] as! [String: String]
                    precondition(audio["data"] == wav.base64EncodedString() && audio["format"] == "wav")
                    precondition(json["modalities"] as? [String] == ["text"])
                }
            }

            let config = URLSessionConfiguration.ephemeral
            config.protocolClasses = [Stub.self]
            let result = try await task.send(key: "only-for-stub", configuration: config)
            precondition(result.text == (responses ? "观察素材" : "分析声音"))
            precondition(result.tokens == (responses ? 87 : 152))
            precondition(result.mode == mode && result.profile == settings.profile && result.effort == effort)
            precondition(result.requestedModel == option.id && result.model == (responses ? "served-snapshot" : option.id))
            let location = Insight.location(folder: root, sourceID: "m6", sample: sample, mode: mode)
            paths.insert(location)
            let saved = try JSONEncoder().encode(result)
            precondition(!String(decoding: saved, as: UTF8.self).contains("only-for-stub"))
            try saved.write(to: location, options: .atomic)
            let read = try JSONDecoder().decode(Insight.self, from: Data(contentsOf: location))
            precondition(read.text == result.text && read.profile == result.profile && read.requestedModel == result.requestedModel)
            for code in [200, 302, 400, 401, 403, 404, 429, 500] {
                rejected { _ = try task.parse(Data(#"{"error":{"message":"only-for-stub"}}"#.utf8), status: code) }
            }
            let truncated = responses
                ? #"{"status":"incomplete","output":[{"type":"message","content":[{"type":"output_text","text":"不完整"}]}]}"#
                : #"{"choices":[{"finish_reason":"length","message":{"content":"不完整"}}]}"#
            rejected { _ = try task.parse(Data(truncated.utf8), status: 200) }
            for key in ["", "line\nbreak"] {
                rejected { _ = try task.request(key: key) }
            }
            let unknown = ModelOption(id: "unknown", card: option.card, created: 0, mode: mode, endpoint: option.endpoint)
            func block(_ model: ModelOption, _ profile: AnalysisSettings, _ media: MediaSample, _ question: String = "") {
                let analysis = OpenAIAnalysis(option: model, settings: profile, sample: media, question: question)
                rejected { _ = try analysis.request(key: "only-for-stub") }
            }
            block(unknown, settings, sample)
            block(option, settings, sample, String(repeating: "字", count: 601))
            block(option, settings, MediaSample(frames: Array(repeating: sample.frames[0], count: settings.frames + 1),
                                                audio: wav, audioStart: 0, audioDuration: Double(settings.seconds + 1)))
            if settings.profile == .custom {
                var strict = settings
                strict.customCents = 1
                block(option, strict, sample)
            }
            let cancelled = Task {
                withUnsafeCurrentTask { $0?.cancel() }
                return try await task.send(key: "only-for-stub", configuration: config)
            }
            do { _ = try await cancelled.value; preconditionFailure("取消后不应发送") }
            catch is CancellationError {}
        }
        precondition(paths.count == 2)
        print("OpenAI 离线模拟通过，含三种模式、账号权限、预算、图像、两种音频接口、错误脱敏、取消与新旧记录")
    }
}
