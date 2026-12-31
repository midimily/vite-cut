import Foundation
import CryptoKit

// Public documentation and private account availability have separate caches.
// Only the availability request receives a key. Neither request takes media.
struct ModelDirectory {
    static let root = URL.applicationSupportDirectory.appendingPathComponent("vite-cut/Models/v1")
    private static let lifetime: TimeInterval = 24 * 60 * 60

    private struct Catalog: Codable {
        let cards: [ModelCard]
        let fetched: Date
        let imported: Bool?
    }

    private let folder: URL
    private var credential: SHA256.Digest?
    private(set) var account: AccountModels?
    private(set) var cards: [ModelCard]
    private(set) var published: Date?
    private(set) var imported = false
    private(set) var warning: String?

    init(folder: URL = Self.root, bundled: [ModelCard]? = nil) {
        self.folder = folder
        if let data = try? Data(contentsOf: folder.appendingPathComponent("public.json")),
           let cache = try? JSONDecoder().decode(Catalog.self, from: data),
           !cache.cards.isEmpty, cache.fetched.timeIntervalSinceNow <= 60,
           Set(cache.cards.map(\.id)).count == cache.cards.count {
            cards = cache.cards
            published = cache.fetched
            imported = cache.imported == true
        } else {
            cards = bundled ?? (try? ModelCards.bundled()) ?? []
        }
    }

    mutating func disconnect() {
        credential = nil
        account = nil
        warning = nil
    }

    func matches(_ key: String) -> Bool {
        credential == SHA256.hash(data: Data(key.utf8)) && accountIsCurrent
    }

    var accountIsCurrent: Bool {
        guard let account else { return false }
        return Self.fresh(account.fetched)
    }

    private static func fresh(_ fetched: Date) -> Bool {
        (-lifetime...60).contains(fetched.timeIntervalSinceNow)
    }

    private mutating func install(_ updated: [ModelCard], imported: Bool) throws {
        guard !updated.isEmpty, Set(updated.map(\.id)).count == updated.count else {
            throw CocoaError(.coderReadCorrupt)
        }
        let cache = Catalog(cards: updated, fetched: Date(), imported: imported)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try JSONEncoder().encode(cache).write(to: folder.appendingPathComponent("public.json"), options: .atomic)
        cards = updated
        published = cache.fetched
        self.imported = imported
        warning = nil
    }

    mutating func importCatalog(_ file: URL) throws {
        try install(ModelCards.read(file), imported: true)
    }

    mutating func restoreBundled() throws {
        let original = try ModelCards.bundled()
        let cache = folder.appendingPathComponent("public.json")
        if FileManager.default.fileExists(atPath: cache.path) { try FileManager.default.removeItem(at: cache) }
        cards = original
        published = nil
        imported = false
        warning = nil
    }

    func synchronized(key: String, force: Bool,
                      configuration: URLSessionConfiguration = .ephemeral,
                      refresh: ([ModelCard]) async throws -> [ModelCard] = ModelCards.refresh(previous:)) async throws -> Self {
        var next = self
        next.disconnect()
        try Task.checkCancellation()
        if !force, let cached = AccountModels.cached(key: key, directory: folder), Self.fresh(cached.fetched) {
            next.account = cached
        } else {
            do {
                next.account = try await AccountModels.fetch(key: key, directory: folder, configuration: configuration)
            } catch let error as AccountModels.Failure where error.accessDenied {
                try AccountModels.forget(key: key, directory: folder)
                throw error
            }
        }
        next.credential = SHA256.hash(data: Data(key.utf8))
        try Task.checkCancellation()
        if force || published.map(Self.fresh) != true {
            do {
                let updated = try await refresh(cards)
                try Task.checkCancellation()
                try next.install(updated, imported: false)
            } catch {
                try Task.checkCancellation()
                next.warning = published == nil ? "官方资料未更新，沿用随附资料。" : "官方资料未更新，沿用本机缓存。"
            }
        }
        try Task.checkCancellation()
        return next
    }
}
