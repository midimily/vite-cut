import Foundation
import CryptoKit

struct AccountModel: Codable, Equatable, Sendable {
    let id: String
    let created: Int
    let shutdown: String?

    enum CodingKeys: String, CodingKey {
        case id, created
        case shutdown = "shutdown_date"
    }

    // The public catalogue cannot describe the capabilities of a private fine-tune.
    fileprivate var isPublicID: Bool {
        let lower = id.lowercased()
        return !lower.hasPrefix("ft-") && !lower.hasPrefix("sk-") && created >= 0
            && (1...200).contains(id.utf8.count)
            && id.utf8.allSatisfy { b in
                (48...57).contains(b) || (65...90).contains(b) || (97...122).contains(b)
                    || b == 45 || b == 46 || b == 95
            }
            && (id.first?.isLetter == true || id.first?.isNumber == true)
    }
}

private final class AccountNoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct AccountModels: Codable, Sendable {
    let fetched: Date
    let models: [AccountModel]

    struct Failure: LocalizedError {
        let errorDescription: String?
        let accessDenied: Bool
        init(_ message: String, accessDenied: Bool = false) {
            errorDescription = message
            self.accessDenied = accessDenied
        }
    }

    private struct Page: Decodable {
        let object: String?
        let data: [AccountModel]
        let has_more: Bool?
        let last_id: String?
    }

    private static func cacheURL(key: String, directory: URL) -> URL {
        let digest = SHA256.hash(data: Data(("vite-cut.models.v1\u{0}" + key).utf8))
        let name = digest.map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent("account-" + name + ".json")
    }

    static func cached(key: String, directory: URL) -> AccountModels? {
        guard !key.isEmpty, directory.isFileURL else { return nil }
        let url = cacheURL(key: key, directory: directory)
        guard let bytes = try? Data(contentsOf: url),
              let value = try? JSONDecoder().decode(Self.self, from: bytes),
              value.fetched.timeIntervalSinceNow <= 60,
              value.models.allSatisfy(\.isPublicID) else { return nil }
        return value
    }

    static func forget(key: String, directory: URL) throws {
        guard !key.isEmpty, directory.isFileURL else { return }
        let file = cacheURL(key: key, directory: directory)
        do {
            try FileManager.default.removeItem(at: file)
        } catch CocoaError.fileNoSuchFile {
            return
        } catch {
            throw Failure("无法清除本机模型列表缓存。")
        }
    }

    static func fetch(key: String, directory: URL,
                      configuration: URLSessionConfiguration = .ephemeral) async throws -> AccountModels {
        guard !key.isEmpty, key.utf8.allSatisfy({ (33...126).contains($0) }) else {
            throw Failure("请输入有效的 OpenAI API 密钥。")
        }
        guard directory.isFileURL else { throw Failure("请选择本机缓存目录。") }
        configuration.urlCache = nil
        configuration.urlCredentialStorage = nil
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.timeoutIntervalForRequest = 10
        configuration.timeoutIntervalForResource = 16
        let session = URLSession(configuration: configuration, delegate: AccountNoRedirect(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }

        var models = [AccountModel]()
        var positions = [String: Int]()
        var cursors = Set<String>()
        var after: String?
        repeat {
            try Task.checkCancellation()
            let page = try await readPage(after: after, key: key, session: session)
            for row in page.data where row.isPublicID {
                if let i = positions[row.id] {
                    // Permission and lifecycle changes may happen between pages.
                    if row.shutdown != nil { models[i] = row }
                } else {
                    positions[row.id] = models.count
                    models.append(row)
                }
            }
            guard page.has_more == true else { break }
            guard cursors.count < 16, let cursor = page.last_id, !cursor.isEmpty,
                  cursor.utf8.count <= 1024, cursor == page.data.last?.id,
                  cursors.insert(cursor).inserted else {
                throw Failure("OpenAI 模型列表分页异常，本次更新已停止。")
            }
            after = cursor
        } while true

        // Publish only a complete result. A failed or cancelled page never replaces a valid cache.
        try Task.checkCancellation()
        let value = AccountModels(fetched: Date(), models: models)
        do {
            let bytes = try JSONEncoder().encode(value)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
            try Task.checkCancellation()
            try bytes.write(to: cacheURL(key: key, directory: directory), options: .atomic)
        } catch is CancellationError { throw CancellationError() }
        catch { throw Failure("无法保存账号模型列表，请检查缓存目录权限和可用空间。") }
        return value
    }

    private static func readPage(after: String?, key: String, session: URLSession) async throws -> Page {
        var parts = URLComponents(string: "https://api.openai.com/v1/models")!
        if let after { parts.queryItems = [URLQueryItem(name: "after", value: after)] }
        var request = URLRequest(url: parts.url!, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        request.httpMethod = "GET"
        request.setValue("Bearer " + key, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let body: Data
        let response: URLResponse
        do {
            (body, response) = try await session.data(for: request)
        } catch {
            if Task.isCancelled || (error as? URLError)?.code == .cancelled { throw CancellationError() }
            if (error as? URLError)?.code == .timedOut { throw Failure("获取模型列表超时，请稍后刷新。") }
            throw Failure("无法连接 OpenAI 获取模型列表，请检查网络。")
        }
        try Task.checkCancellation()
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200: break
        case 401: throw Failure("OpenAI 拒绝了密钥，请检查或更换密钥。", accessDenied: true)
        case 403: throw Failure("此密钥没有读取模型列表的权限，请检查项目权限。", accessDenied: true)
        case 429: throw Failure("获取模型列表达到请求限制，请稍后刷新。")
        default: throw Failure("OpenAI 模型列表请求失败，请稍后刷新。")
        }
        guard body.count <= 10_000_000, let page = try? JSONDecoder().decode(Page.self, from: body),
              page.object == nil || page.object == "list",
              page.data.allSatisfy({ model in
                  guard let date = model.shutdown else { return true }
                  return date.utf8.count == 10 && date.range(of: #"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"#,
                                                            options: .regularExpression) != nil
              }) else {
            throw Failure("无法识别 OpenAI 返回的模型列表。")
        }
        return page
    }
}
