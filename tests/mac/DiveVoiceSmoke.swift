import Foundation

/// Synthetic PCM only. This executable never links a microphone capture path.
@main
enum DiveVoiceSmoke {
    struct Result: Encodable {
        let index: Int
        let cold: Bool
        let ms: Double
        let stop, partialStop, observedRejected: Bool
        let failure: String?
    }

    static func main() async throws {
        let args = CommandLine.arguments
        guard args.count == 4, let count = Int(args[3]), (1...1250).contains(count) else {
            throw DiveWire.Failure.invalid
        }
        let model = DiveModel(resources: URL(fileURLWithPath: args[1]), mode: .voice)
        let folder = URL(fileURLWithPath: args[2], isDirectory: true)
        var cold = true
        for index in 0..<count {
            let input = try Data(contentsOf: folder.appendingPathComponent("\(index).pcm"))
            guard !input.isEmpty, input.count <= 12*16000*4, input.count % 4 == 0 else {
                throw DiveWire.Failure.invalid
            }
            var stop = false, partialStop = false, observedRejected = false
            var failure: String?
            let start = DispatchTime.now().uptimeNanoseconds
            do {
                let answer = try await model.infer(epoch: index + 1, refs: [0], inputs: [input])
                let words = answer.transcript ?? ""
                if words.isEmpty { failure = "empty" }
                stop = DivePlanner.parse(words, origin: .microphone) == .stop
                partialStop = DivePlanner.parse(words, origin: .microphone, final: false) == .stop
                observedRejected = DivePlanner.parse(words, origin: .observed) == .unknown
            } catch DiveWire.Failure.timeout { failure = "timeout" }
            catch { failure = "worker" }
            let elapsed = Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6
            let row = Result(index: index, cold: cold, ms: elapsed, stop: stop,
                             partialStop: partialStop, observedRejected: observedRejected, failure: failure)
            FileHandle.standardOutput.write(try JSONEncoder().encode(row) + Data([10]))
            cold = failure == "timeout" || failure == "worker"
        }
        await model.stop()
    }
}
