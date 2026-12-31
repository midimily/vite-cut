import Foundation

// Compile with apps/desktop/mac/Sources/ModelCards.swift.
// PackModelCards [pages.json] > model-cards.json
// Offline input maps models.md, models/all.md, pricing.md and models/<id>.md to Markdown.
@main
struct PackModelCards {
    static func offline(_ file: URL) async throws -> [ModelCard] {
        let pages = try JSONDecoder().decode([String: String].self, from: Data(contentsOf: file)).filter { path, body in
            !path.hasPrefix("models/") || path == "models/all.md" || !body.lowercased().contains("shut down")
        }
        guard let directory = pages["models/all.md"], directory.contains("](/api/docs/models/") else {
            throw CocoaError(.fileReadCorruptFile)
        }
        // The main index omits deprecated aliases. Retain documented ones for manual
        // selection only. The shared refresh step removes shutdowns and marks deprecations.
        let documented = pages.compactMap { path, body -> ModelCard? in
            guard path.hasPrefix("models/"), path.hasSuffix(".md"),
                  directory.contains("](/api/docs/\(path))") else { return nil }
            return ModelCards.parse(body, id: String(path.dropFirst(7).dropLast(3)))
        }
        return try await ModelCards.refresh(previous: documented) { path in
            guard let page = pages[path] else { throw CocoaError(.fileReadNoSuchFile) }
            return page
        }
    }

    static func main() async {
        do {
            let args = CommandLine.arguments.dropFirst()
            guard args.count <= 1 else {
                FileHandle.standardError.write(Data("Usage: PackModelCards [pages.json]\n".utf8))
                exit(2)
            }
            let cards: [ModelCard]
            if let path = args.first {
                cards = try await offline(URL(fileURLWithPath: path))
            } else {
                cards = try await ModelCards.refresh(previous: [])
            }
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
            let rows = try cards.filter {
                ($0.inputPrice ?? 0) > 0 && ($0.outputPrice ?? 0) > 0
                    && (!$0.inputs.contains("audio") || ($0.audioPrice ?? 0) > 0)
            }.map { String(decoding: try encoder.encode($0), as: UTF8.self) }
            let json = Data(("[\n  " + rows.joined(separator: ",\n  ") + "\n]\n").utf8)
            // Reject empty or inconsistent catalogs with exactly the app's import checks.
            let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".json")
            try json.write(to: file, options: .withoutOverwriting)
            defer { try? FileManager.default.removeItem(at: file) }
            _ = try ModelCards.read(file)
            try FileHandle.standardOutput.write(contentsOf: json)
        } catch {
            FileHandle.standardError.write(Data("PackModelCards: \(error.localizedDescription)\n".utf8))
            exit(1)
        }
    }
}
