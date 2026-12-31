import Foundation

// Every URL is handled locally, including unexpected requests.
private final class ModelsStub: URLProtocol {
    enum Scenario { case paged, legacy, empty, badPage, loop, malformed, status(Int) }
    static var scenario = Scenario.paged
    static var requests = 0

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!
        precondition(url.scheme == "https" && url.host == "api.openai.com" && url.path == "/v1/models")
        precondition(request.httpMethod == "GET" && request.httpBody == nil && request.httpBodyStream == nil)
        precondition(["Bearer sk-fake-alpha", "Bearer sk-fake-beta"].contains(request.value(forHTTPHeaderField: "Authorization")))
        precondition(request.value(forHTTPHeaderField: "Cookie") == nil && !url.absoluteString.contains("sk-fake"))
        let cursor = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        if let cursor { precondition(cursor == [URLQueryItem(name: "after", value: "ft:private:ignored")]) }
        Self.requests += 1
        var status = 200
        let body: String
        let first = #"{"object":"list","data":[{"id":"future-302.1","created":10},{"id":"other-variant","created":9},{"id":"ft:private:ignored","created":8}],"has_more":true,"last_id":"ft:private:ignored"}"#
        switch Self.scenario {
        case .paged:
            body = cursor == nil ? first :
                #"{"object":"list","data":[{"id":"other-variant","created":9,"shutdown_date":"2028-06-30"},{"id":"../bad","created":7},{"id":"new_core","created":6,"shutdown_date":null},{"id":"ft-private","created":5},{"id":"bad id","created":4}],"has_more":false}"#
        case .empty: body = #"{"object":"list","data":[],"has_more":false,"last_id":null}"#
        case .legacy: body = #"{"object":"list","data":[{"id":"legacy","created":0}]}"#
        case .loop: body = first
        case .badPage:
            body = cursor == nil ? first : #"{"data":[],"has_more":true}"#
        case .malformed: body = #"{"object":"list","data":"wrong type"}"#
        case .status(let code):
            status = code
            body = #"{"error":{"message":"sk-fake-alpha"}}"#
        }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
        client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client!.urlProtocol(self, didLoad: Data(body.utf8))
        client!.urlProtocolDidFinishLoading(self)
    }
}

@main
struct AccountModelsSmoke {
    static func main() async throws {
        let dir = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
            .appendingPathComponent("账号 目录-" + UUID().uuidString, isDirectory: true)
        let a = "sk-fake-alpha", b = "sk-fake-beta"
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ModelsStub.self]
        func fetch(_ key: String) async throws -> AccountModels {
            try await AccountModels.fetch(key: key, directory: dir, configuration: config)
        }
        func cached(_ key: String) -> AccountModels? { AccountModels.cached(key: key, directory: dir) }
        precondition(cached(a) == nil)
        let alpha = try await fetch(a)
        precondition(ModelsStub.requests == 2)
        precondition(alpha.models.map(\.id) == ["future-302.1", "other-variant", "new_core"])
        precondition(alpha.models[1].shutdown == "2028-06-30" && alpha.models[0].created == 10)
        precondition(cached(a)?.models == alpha.models && cached(b) == nil)
        ModelsStub.scenario = .legacy
        let beta = try await fetch(b)
        precondition(beta.models == [AccountModel(id: "legacy", created: 0, shutdown: nil)])
        precondition(cached(a)?.models == alpha.models && cached(b)?.models == beta.models)
        let files = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
        precondition(files.count == 2)
        for file in files {
            let json = try String(contentsOf: file, encoding: .utf8)
            precondition(!file.lastPathComponent.contains("sk-fake") && !json.contains("sk-fake") && !json.contains("private"))
        }
        for scenario: ModelsStub.Scenario in [.status(401), .status(403), .status(429), .status(503),
                                               .status(302), .badPage, .loop, .malformed] {
            ModelsStub.scenario = scenario
            do {
                _ = try await fetch(a)
                preconditionFailure("应拒绝异常响应")
            } catch { precondition(!error.localizedDescription.contains(a)) }
            precondition(cached(a)?.models == alpha.models && cached(a)?.fetched == alpha.fetched)
        }
        let sent = ModelsStub.requests
        for key in ["", "key\nline"] {
            do { _ = try await fetch(key); preconditionFailure("应拒绝无效密钥") } catch {}
        }
        let cancelled = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await fetch(a)
        }
        do { _ = try await cancelled.value; preconditionFailure("已取消的请求不应继续") }
        catch is CancellationError {}
        precondition(ModelsStub.requests == sent && cached(a)?.models == alpha.models)
        ModelsStub.scenario = .empty
        let empty = try await fetch(a)
        precondition(empty.models.isEmpty && cached(a)?.models == [])
        try AccountModels.forget(key: a, directory: dir)
        try AccountModels.forget(key: a, directory: dir)
        precondition(cached(a) == nil && cached(b)?.models == beta.models)
        try AccountModels.forget(key: b, directory: dir)
        print("账号模型离线测试通过，含分页、停用、权限变化、缓存隔离、取消和异常保留")
    }
}
