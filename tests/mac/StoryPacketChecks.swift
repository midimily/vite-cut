import Foundation

/// No socket, model account, saved credentials or uploaded fixture is needed.
private final class StoryFixtureProtocol: URLProtocol {
    static let lock = NSLock()
    private static var count = 0
    static var requests: Int { lock.withLock { count } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        Self.lock.withLock { Self.count += 1 }
        precondition(request.url?.absoluteString == "https://api.openai.com/v1/responses")
        precondition(request.httpMethod == "POST")
        let key = request.value(forHTTPHeaderField: "Authorization")
        func story(_ name: String, _ refs: [String]) -> [String:Any] {
            let draft = [
                "subject":"从\(name)观察蓝底中的白色方块。",
                "question":"从\(name)看，视线最先停在哪里？",
                "synopsis":"先注意到\(name)中的蓝色，再辨认白块的位置。最后，白块和周围的留白一起进入视线。",
                "approach":"保持竖幅构图，让明暗差异引导视线。",
                "endingRef":refs.last!, "ending":"停在白块和周围的蓝色上。",
                "check":"回看原片，确认方块在整段中是否可见。"
            ]
            let beats = refs.enumerated().map { i,ref in
                ["ref":ref, "title":i == 0 ? "一片蓝" : "留白",
                 "picture":"蓝底中有一块白色方块。", "sound":"回听原片后决定是否保留原声。",
                 "purpose":i == 0 ? "让观众寻找画面中唯一的亮点。" : "通过前后位置的差异，再看亮点周围的空间。"]
            }
            return ["title":name, "summary":"从\(name)看白色方块与蓝底之间的留白。", "draft":draft, "beats":beats]
        }
        let a = story("远景", ["K1","K2"]), b = story("细节", ["K2"])
        func edit(_ base: [String:Any], draft: [String:String] = [:], scene: [String:String] = [:]) -> [String:Any] {
            var result = base
            let fields = base["draft"] as! [String:String]
            result["draft"] = fields.merging(draft) { _,new in new }
            var beats = base["beats"] as! [[String:String]]
            beats[0].merge(scene) { _,new in new }
            result["beats"] = beats
            return result
        }
        var stories: [[String:Any]]
        switch key {
        case "Bearer ok", "Bearer incomplete", "Bearer quota": stories = [a,b]
        case "Bearer single": stories = [story("现场", ["K1"])]
        case "Bearer silent": stories = [edit(story("照片", ["K1"]),scene:["sound":"无原声"])]
        case "Bearer duplicate": stories = [story("远景", ["K1","K1"])]
        case "Bearer outside": stories = [a,story("细节", ["K999"])]
        case "Bearer same": stories = [a,story("细节", ["K1","K2"])]
        case "Bearer title": stories = [a,story(" 远景！", ["K2"])]
        case "Bearer extra": stories = [a.merging(["offset": -1]) { _,new in new }]
        case "Bearer invalid": stories = [a.merging(["summary": " "]) { _,new in new }]
        case "Bearer legacy": stories = [a.filter { $0.key != "draft" }]
        case "Bearer noEnding": stories = [edit(a,draft:["ending":""])]
        case "Bearer wrongEnding": stories = [edit(a,draft:["endingRef":"K1"])]
        case "Bearer strayRef": stories = [edit(a,draft:["ending":"最后落在 K999 的图上。"])]
        case "Bearer emptyPicture": stories = [edit(a,scene:["picture":"…"])]
        case "Bearer noSound": stories = [edit(a,scene:["sound":" "])]
        case "Bearer lineBreak": stories = [edit(a,scene:["purpose":"开场\n结尾"])]
        case "Bearer bigSynopsis": stories = [edit(a,draft:["synopsis":String(repeating:"字",count:601)])]
        case "Bearer sameQuestion": stories = [a, edit(b,draft:["question":" 从远景看，视线最先停在哪里！"])]
        case "Bearer sameSynopsis": stories = [a, edit(b,draft:["synopsis":(a["draft"] as! [String:String])["synopsis"]!])]
        case "Bearer shortSynopsis": stories = [edit(a,draft:["synopsis":a["summary"] as! String])]
        case "Bearer repeatPicture": stories = [edit(a,scene:["purpose":"蓝底中有一块白色方块。"])]
        case "Bearer extraDraft": stories = [edit(a,draft:["command":"apply"])]
        case "Bearer extraScene": stories = [edit(a,scene:["offset":"-1"])]
        case "Bearer many": stories = [a,b,a,b]
        default: preconditionFailure("Unexpected test request")
        }
        let bytes = try! JSONSerialization.data(withJSONObject: ["stories":stories])
        let body: [String:Any] = [
            "status":key == "Bearer incomplete" ? "incomplete" : "completed",
            "model":"fixture", "output":[["type":"message", "content":[
                ["type":"output_text", "text":String(decoding: bytes, as: UTF8.self)]
            ]]]
        ]
        let response = HTTPURLResponse(url: request.url!, statusCode: key == "Bearer quota" ? 429 : 200,
                                       httpVersion: nil, headerFields: nil)!
        client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client!.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: body))
        client!.urlProtocolDidFinishLoading(self)
    }
}

enum StoryPacketChecks {
    @MainActor static func run(moments: [StoryMoment], sources: [Source], reads: [String:LocalRead],
                               options: [ModelOption]) async throws {
        let pair = Array(moments.prefix(2))
        precondition(pair.count == 2)
        var local = reads
        for source in sources {
            local[source.id]?.transcript = "PRIVATE-WORDS-" + String(repeating: "字", count: 180) + "-TAIL"
            local[source.id]?.warnings = ["PRIVATE-WARNING"]
        }
        func make(_ items: [StoryMoment], models: [ModelOption]? = nil) throws -> StoryPacket {
            try StoryPacket(moments: items, sources: sources, reads: local, goal: "观察环境",
                seconds: 12, format: "9:16", profile: .economy, options: models ?? options)
        }
        func configuration() -> URLSessionConfiguration {
            let config = URLSessionConfiguration.ephemeral
            config.protocolClasses = [StoryFixtureProtocol.self]
            return config
        }

        let packet = try make(pair), initial = StoryFixtureProtocol.requests
        precondition(packet.matches(goal: "观察环境", seconds: 12, format: "9:16", shareWords: false, profile: .economy))
        precondition(!packet.matches(goal: "观察环境", seconds: 13, format: "9:16", shareWords: false, profile: .economy))
        precondition(packet.entries.count == 2 && packet.excerptCount == 0)
        precondition(packet.estimate > 0 && packet.estimate <= packet.limit)
        let post = try packet.request(key: "offline")
        let body = try JSONSerialization.jsonObject(with: post.httpBody!) as! [String:Any]
        precondition(body["store"] as? Bool == false && body["model"] as? String == packet.model && body["tools"] == nil)
        let instructions = body["instructions"] as! String
        precondition(["subject","question","synopsis","approach","ending","endingRef","check","picture","sound","purpose"]
            .allSatisfy { instructions.contains("\"\($0)\"") })
        precondition((body["max_output_tokens"] as! Int) > 3000)
        let input = body["input"] as! [[String:Any]]
        let parts = input[0]["content"] as! [[String:String]]
        precondition(input.count == 1 && parts.count == 5 && parts[0]["text"] == packet.instruction)
        for (i, entry) in packet.entries.enumerated() {
            precondition(parts[i*2+1]["text"] == entry.facts)
            precondition(parts[i*2+2]["image_url"] == "data:image/jpeg;base64," + entry.jpeg.base64EncodedString())
        }
        let text = parts.compactMap { $0["text"] }.joined()
        precondition(!text.contains("PRIVATE-"))
        for item in pair {
            let source = sources.first { $0.id == item.sourceID }!
            precondition(!text.contains(source.path) && !text.contains(source.name))
            precondition(!text.contains(item.id) && !text.contains(item.fingerprint))
        }
        let optIn = try StoryPacket(moments: pair, sources: sources, reads: local, goal: "观察环境",
            seconds: 12, format: "9:16", shareWords: true, profile: .economy, options: options)
        let shared = optIn.entries.map(\.facts).joined()
        let videoCount = Set(pair.filter { $0.kind == "video" }.map(\.sourceID)).count
        precondition(optIn.excerptCount == videoCount && shared.components(separatedBy: "PRIVATE-WORDS").count == 1 + videoCount)
        precondition(!shared.contains("TAIL") && !shared.contains("PRIVATE-WARNING"))
        precondition((try? make([])) == nil && (try? make(pair, models: [])) == nil)
        precondition((try? make([pair[0],pair[0]])) == nil)
        var stale = pair
        stale[0].fingerprint += "stale"
        precondition((try? make(stale)) == nil)

        let card = ModelCard(id: "expensive", inputs: ["text","image"], outputs: ["text"], endpoints: ["responses"],
            efforts: [], inputPrice: 1000, outputPrice: 1000, audioPrice: nil, featured: 0, snapshots: [])
        let costly = try make(pair, models: ModelRouter(cards: [card], account: nil).options(for: .vision))
        precondition(costly.estimate > costly.limit && (try? costly.request(key: "offline")) == nil)
        precondition(StoryFixtureProtocol.requests == initial)

        let approvedCopy = packet
        let stories = try await packet.send(key: "ok", configuration: configuration())
        precondition(stories.count == 2 && stories[0].id != stories[1].id)
        precondition(Set(stories[0].beats.map(\.momentID)) == Set(pair.map(\.id)))
        precondition(stories[0].draft?.question == "从远景看，视线最先停在哪里？")
        precondition(stories[0].draft?.ending == "停在白块和周围的蓝色上。")
        precondition(stories[0].beats.last?.scene?.picture == "蓝底中有一块白色方块。")
        for story in stories {
            try StoryPlan.validate(story, moments: pair)
            let reopened = try JSONDecoder().decode(StoryOption.self, from: JSONEncoder().encode(story))
            precondition(reopened == story && story.draft != nil && story.beats.allSatisfy { $0.scene != nil })
        }
        do {
            _ = try await approvedCopy.send(key: "ok", configuration: configuration())
            preconditionFailure("A copied approval was reused")
        } catch is CutError {}
        precondition(StoryFixtureProtocol.requests == initial + 1)
        let one = try await make([pair[0]]).send(key: "single", configuration: configuration())
        precondition(one.count == 1 && one[0].beats.map(\.momentID) == [pair[0].id])
        if let still = moments.first(where: { $0.kind == "image" }) {
            let silent = try make([still])
            precondition(silent.entries[0].facts.contains("无原声"))
            let photo = try await silent.send(key:"silent",configuration:configuration())
            precondition(photo.first?.beats.first?.scene?.sound == "无原声")
            do {
                _ = try await make([still]).send(key:"single",configuration:configuration())
                preconditionFailure("Accepted an original soundtrack for a photo")
            } catch is CutError {}
        }
        for test in ["duplicate","outside","same","title","extra","invalid","many","incomplete","quota",
                     "legacy","noEnding","wrongEnding","strayRef","emptyPicture","noSound","lineBreak",
                     "bigSynopsis","sameQuestion","sameSynopsis","shortSynopsis","repeatPicture","extraDraft","extraScene"] {
            let before = StoryFixtureProtocol.requests
            do {
                _ = try await make(pair).send(key: test, configuration: configuration())
                preconditionFailure("Accepted invalid story response \(test)")
            } catch is CutError {}
            precondition(StoryFixtureProtocol.requests == before + 1)
        }
    }
}
