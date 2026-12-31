import Foundation

// A session that can only consult the fake account below. All public catalog
// operations have a separate, explicitly injected refresh closure.
private final class DirectoryStub: URLProtocol {
    static var status = 200
    static var requests = 0

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!
        precondition(url.absoluteString == "https://api.openai.com/v1/models")
        precondition(request.httpMethod == "GET" && request.httpBody == nil && request.httpBodyStream == nil)
        let id: String
        switch request.value(forHTTPHeaderField: "Authorization") {
        case "Bearer test-alpha": id = "future-alpha"
        case "Bearer test-beta": id = "future-beta"
        default: preconditionFailure("意外的凭据")
        }
        Self.requests += 1
        let status = Self.status
        let body = status == 200
            ? #"{"data":[{"id":"\#(id)","created":12345}]}"#
            : #"{"error":{"message":"test-alpha"}}"#
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
        client!.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client!.urlProtocol(self, didLoad: Data(body.utf8))
        client!.urlProtocolDidFinishLoading(self)
    }
}

@main
struct ModelDirectorySmoke {
    static func main() async throws {
        let args = CommandLine.arguments
        let folder = URL(fileURLWithPath: args[1], isDirectory: true)
            .appendingPathComponent("目录协调-" + UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let data = try Data(contentsOf: URL(fileURLWithPath: args[2]))
        let baseline = try JSONDecoder().decode([ModelCard].self, from: data)
        let new = ModelCard(id: "future-alpha", inputs: ["image", "text"], outputs: ["text"],
                            endpoints: ["responses"], efforts: ["high"], inputPrice: 2, outputPrice: 8,
                            audioPrice: nil, featured: 0, snapshots: [])
        let a = "test-alpha", b = "test-beta"
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [DirectoryStub.self]
        func fresh() -> ModelDirectory { ModelDirectory(folder: folder, bundled: baseline) }
        func sync(_ directory: ModelDirectory, _ key: String, force: Bool = false,
                  refresh: ([ModelCard]) async throws -> [ModelCard] = { _ in
                      preconditionFailure("本次不得请求公开目录")
                  }) async throws -> ModelDirectory {
            try await directory.synchronized(key: key, force: force, configuration: config, refresh: refresh)
        }
        func setAge(_ url: URL, seconds: TimeInterval = 86401) throws {
            var json = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
            json["fetched"] = Date(timeIntervalSinceNow: -seconds).timeIntervalSinceReferenceDate
            try JSONSerialization.data(withJSONObject: json).write(to: url, options: .atomic)
        }

        let initial = fresh()
        precondition(initial.cards == baseline && initial.account == nil && initial.published == nil)
        let offline = try await sync(initial, a) { _ in throw URLError(.notConnectedToInternet) }
        precondition(offline.cards == baseline && offline.warning != nil && offline.published == nil)
        precondition(offline.matches(a) && !offline.matches(b) && DirectoryStub.requests == 1)
        let first = try await sync(offline, a) { previous in
            precondition(previous == baseline)
            return [new] + previous
        }
        precondition(first.cards.first == new && first.warning == nil && first.published != nil)
        precondition(first.account?.models.map(\.id) == [new.id] && DirectoryStub.requests == 1)
        let cached = try await sync(fresh(), a)
        precondition(cached.matches(a) && cached.cards == first.cards && cached.published == first.published)
        precondition(DirectoryStub.requests == 1)

        let publicFile = folder.appendingPathComponent("public.json")
        let accountFile = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
            .first { $0.lastPathComponent.hasPrefix("account-") }!
        try setAge(accountFile, seconds: 86340)
        try setAge(publicFile, seconds: 86340)
        let nearlyExpired = try await sync(fresh(), a)
        precondition(nearlyExpired.matches(a) && DirectoryStub.requests == 1)
        try setAge(accountFile)
        let renewed = try await sync(fresh(), a)
        precondition(renewed.matches(a) && DirectoryStub.requests == 2 && renewed.published == nearlyExpired.published)
        try setAge(publicFile)
        let expired = fresh()
        let updated = try await sync(expired, a) { previous in
            precondition(previous == cached.cards)
            return [new]
        }
        precondition(updated.cards == [new] && updated.published != expired.published && DirectoryStub.requests == 2)
        let manual = try await sync(updated, a, force: true) { previous in
            precondition(previous == [new])
            return first.cards
        }
        precondition(manual.cards == first.cards && DirectoryStub.requests == 3)
        print("新模型发现、两类缓存独立过期、24 小时复用和强刷通过")

        for invalid in [[], [new, new]] {
            let fallback = try await sync(manual, a, force: true) { _ in invalid }
            precondition(fallback.warning != nil && fallback.cards == manual.cards)
            precondition(fresh().published == manual.published)
        }
        let failed = try await sync(manual, a, force: true) { _ in throw URLError(.timedOut) }
        precondition(failed.warning != nil && failed.cards == manual.cards && failed.matches(a))
        var second = try await sync(failed, b)
        precondition(second.matches(b) && !second.matches(a) && second.warning == nil)
        precondition(second.account?.models.map(\.id) == ["future-beta"])
        second.disconnect()
        precondition(!second.accountIsCurrent && second.account == nil && second.cards == manual.cards)

        DirectoryStub.status = 429
        do {
            _ = try await sync(failed, a, force: true)
            preconditionFailure("限流时不得报告刷新成功")
        } catch let error as AccountModels.Failure { precondition(!error.accessDenied) }
        precondition(AccountModels.cached(key: a, directory: folder) != nil)
        for code in [401, 403] {
            let connected = try await sync(fresh(), a)
            precondition(connected.matches(a))
            DirectoryStub.status = code
            do {
                _ = try await sync(connected, a, force: true)
                preconditionFailure("失权后不得授权")
            } catch let error as AccountModels.Failure {
                precondition(error.accessDenied && !error.localizedDescription.contains(a))
            }
            precondition(AccountModels.cached(key: a, directory: folder) == nil)
            precondition(AccountModels.cached(key: b, directory: folder) != nil)
            let before = DirectoryStub.requests
            do {
                _ = try await sync(fresh(), a)
                preconditionFailure("失权后不得复用旧密钥缓存")
            } catch let error as AccountModels.Failure {
                precondition(error.accessDenied && !error.localizedDescription.contains(a))
            }
            precondition(DirectoryStub.requests == before + 1)
            DirectoryStub.status = 200
            let recovered = try await sync(fresh(), a)
            precondition(recovered.matches(a) && !recovered.matches(b))
        }
        print("文档异常回退、密钥切换、失权隔离与重新授权通过")

        let before = DirectoryStub.requests
        let cancelled = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await sync(fresh(), a, force: true)
        }
        do {
            _ = try await cancelled.value
            preconditionFailure("取消后不得请求账号目录")
        } catch is CancellationError {}
        precondition(DirectoryStub.requests == before)
        let duringRefresh = Task {
            try await sync(fresh(), a, force: true) { _ in
                withUnsafeCurrentTask { $0?.cancel() }
                return [new]
            }
        }
        do {
            _ = try await duringRefresh.value
            preconditionFailure("取消后不得发布新模型")
        } catch is CancellationError {}
        precondition(DirectoryStub.requests == before + 1)
        precondition(fresh().published == manual.published && fresh().cards == manual.cards)
        print("开始前和更新中取消均通过，旧公开目录保持完整")

        var imported = fresh()
        let file = folder.appendingPathComponent("models.json")
        try JSONEncoder().encode([new]).write(to: file)
        try imported.importCatalog(file)
        precondition(imported.cards == [new] && imported.imported && imported.account == nil)
        precondition(fresh().imported && fresh().cards == [new])
        for invalid in [Data(), Data("[]".utf8), try JSONEncoder().encode([new, new]),
                        Data(String(decoding: data, as: UTF8.self)
                            .replacingOccurrences(of: "responses", with: "https://example.com").utf8)] {
            try invalid.write(to: file)
            do {
                try imported.importCatalog(file)
                preconditionFailure("不应接受无效资料")
            } catch {}
            precondition(imported.cards == [new] && fresh().cards == [new])
        }
        try imported.importCatalog(URL(fileURLWithPath: args[2]))
        precondition(imported.cards == baseline && fresh().cards == baseline)
        print("离线资料导入、权限隔离与无效文件回退通过")
    }
}
