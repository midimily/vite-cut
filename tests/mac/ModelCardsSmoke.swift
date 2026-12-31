import Foundation

@main
struct ModelCardsSmoke {
    static func main() async throws {
        let file = URL(fileURLWithPath: CommandLine.arguments[1])
        let baseline = try JSONDecoder().decode([ModelCard].self, from: Data(contentsOf: file))
        precondition(!baseline.isEmpty && Set(baseline.map(\.id)).count == baseline.count)
        precondition(baseline.contains { $0.featured == 0 && $0.inputs.contains("image") })
        precondition(baseline.contains { $0.inputs.contains("audio") && $0.audioPrice != nil })
        precondition(baseline.allSatisfy { ($0.inputPrice ?? 0) > 0 && ($0.outputPrice ?? 0) > 0 })

        let index = """
        ## Featured models
        - [Nova](/api/docs/models/nova-42.md)
        - [Nova alias](/api/docs/models/nova-42)
        - [Other](https://example.com/api/docs/models/other.md)
        - [Traversal](/api/docs/models/../other.md)
        - [Path](/api/docs/models/a/b.md)
        - [Query](/api/docs/models/other?x=1)
        - [Specialized](/api/docs/models/nova-transcribe.md)
        ## More models
        - [Missing](/api/docs/models/missing.md)
        """
        let entries = try ModelCards.index(index)
        precondition(entries.ids == ["nova-42", "missing"] && entries.featured == ["nova-42": 0])
        let page = """
        - Model ID: nova-42
        `reasoning.effort` supports `low`, `high`, and `max`.
        ## Snapshots
        - nova-42-2031-01-01
        - unrelated-model
        ## Current snapshot details
        - Input modalities: text, image, audio
        - Output modalities: text
        - Supported endpoints: responses, chat_completions, batch
        ### Text tokens
        | Input | $0.7 | 1M tokens |
        | Cached input | $0.04 | 1M tokens |
        | Output | $1.4 | 1M tokens |
        """
        precondition(ModelCards.parse(page, id: "wrong") == nil)
        precondition(ModelCards.parse(page.replacingOccurrences(of: "text, image, audio", with: "text"), id: "nova-42") == nil)
        let warning = page.replacingOccurrences(of: "supports", with: "does not support")
        precondition(ModelCards.parse(warning, id: "nova-42")?.efforts == [])
        let result = try await ModelCards.refresh(previous: baseline) { path in
            switch path {
            case "models.md": return index
            case "models/nova-42.md": return page
            case "models/missing.md", "models/all.md": throw URLError(.timedOut)
            case "pricing.md":
                return """
                | Model | Modality | Input | Cached input |
                | nova-42 | Audio | $6 | $0.02 |
                | nova-42 | Text | $1 | $0.01 |
                """
            default: preconditionFailure("Unexpected public document \(path)")
            }
        }
        precondition(result.count == baseline.count + 1 && result.dropFirst().allSatisfy { $0.featured == nil })
        let new = result[0]
        precondition(new.id == "nova-42" && new.featured == 0 && new.snapshots == ["nova-42-2031-01-01"])
        precondition(new.endpoints == ["responses", "chat_completions"] && new.efforts == ["low", "high", "max"])
        precondition(new.inputPrice == 0.7 && new.outputPrice == 1.4 && new.audioPrice == 6)
        let partial = try await ModelCards.refresh(previous: [new]) { path in
            switch path {
            case "models.md": return index
            case "models/nova-42.md": return page.components(separatedBy: "### Text tokens")[0]
            default: throw URLError(.timedOut)
            }
        }
        precondition(partial == [new])
        let repriced = try await ModelCards.refresh(previous: [new]) { path in
            switch path {
            case "models.md": return index
            case "models/nova-42.md": return page
            case "pricing.md":
                return """
                ### Standard pricing data
                | Model | Short context input | Short context output | Short context cached input |
                | nova-42 | $0.60 | $1.20 | $0.02 |
                ### Fast pricing data
                | Model | Input | Output |
                | nova-42 | $1.20 | $2.40 |
                """
            default: throw URLError(.timedOut)
            }
        }
        precondition(repriced[0].inputPrice == 0.6 && repriced[0].outputPrice == 1.2 && repriced[0].audioPrice == 6)
        let lifecycle = try await ModelCards.refresh(previous: [new]) { path in
            switch path {
            case "models.md": return index
            case "models/nova-42.md": return page
            case "models/missing.md": return page.replacingOccurrences(of: "nova-42", with: "missing")
            case "models/all.md":
                return """
                ## Deprecated models
                - [Old](/api/docs/models/nova-42.md): Deprecated.
                - [Gone](/api/docs/models/missing.md): Shut down.
                """
            default: throw URLError(.timedOut)
            }
        }
        precondition(lifecycle.count == 1 && lifecycle[0].id == new.id)
        precondition(lifecycle[0].deprecated && lifecycle[0].featured == nil)
        let cancelled = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await ModelCards.refresh(previous: baseline) { _ in
                preconditionFailure("Cancelled refresh must not request documents")
            }
        }
        do {
            _ = try await cancelled.value
            preconditionFailure("Cancelled refresh must not succeed")
        } catch is CancellationError {}
        for invalid in ["<html>error</html>", index] {
            do {
                _ = try await ModelCards.refresh(previous: baseline) { _ in invalid }
                preconditionFailure("Invalid refresh must not be cached as successful")
            } catch {}
        }
        print("公开模型资料离线测试通过，含 \(baseline.count) 个内置模型、新模型发现、价格回退、弃用、停用与取消")
    }
}
