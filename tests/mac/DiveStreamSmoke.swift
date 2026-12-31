import Foundation

/// Two independent schedules: live-paced synthetic input and the same serial 40 ms
/// consumer used by DiveMic. The model receives PCM bytes only, never the label.
@main
enum DiveStreamSmoke {
    struct Delivery {
        let end: UInt64
        let maxLateMs: Double
        let elapsedMs: Double
    }
    struct Result: Encodable {
        let index: Int
        var partialCalls = 0
        var finalCalls = 0
        var inferMs = [Double]()
        var stopSource: String?
        var signedLatencyMs: Double?
        var postStopWrites = 0
        var maxLateMs = 0.0
        var elapsedMs = 0.0
        var error: String?
    }
    static func now() -> UInt64 { DispatchTime.now().uptimeNanoseconds }
    static func ms(_ a: UInt64, _ b: UInt64) -> Double { Double(Int64(b) - Int64(a)) / 1e6 }

    // Independent reference marker: last 20 ms block above -46 dBFS, determined
    // on the generated source. DiveAudioWindow has its own threshold and hangover.
    static func referenceEnd(_ samples: [Float]) -> Int? {
        stride(from: samples.count - 320, through: 0, by: -320).first { i in
            samples[i..<(i+320)].reduce(Float.zero) { $0 + $1 * $1 } > 0.005 * 0.005 * 320
        }
    }

    static func run(model: DiveModel, index: Int, pcm: Data) async throws -> Result {
        guard !pcm.isEmpty, pcm.count % (320 * 4) == 0, pcm.count <= 12*16000*4 else {
            throw DiveWire.Failure.invalid
        }
        var buffer = [Float](repeating: 0, count: pcm.count/4)
        _ = buffer.withUnsafeMutableBytes { pcm.copyBytes(to: $0) }
        let samples = buffer
        let marker = referenceEnd(samples)
        let window = DiveAudioWindow(), gate = DiveGate(), id = UUID()
        try gate.bind(id)
        try gate.check(id, start: true)
        let permit = gate.permit(id, step: 0) {}
        var row = Result(index: index)
        let start = now()
        let producer = Task.detached(priority: .userInitiated) {
            var end: UInt64 = 0
            var maxLateMs = 0.0
            for i in stride(from: 0, to: samples.count, by: 320) {
                let due = start + UInt64(i/320 + 1) * 20_000_000
                let t = now()
                if t < due { try await Task.sleep(nanoseconds: due - t) }
                let arrival = now()
                if i == marker { end = arrival }
                maxLateMs = max(maxLateMs, ms(due, arrival))
                samples.withUnsafeBufferPointer { data in
                    window.append(UnsafeBufferPointer(rebasing: data[i..<(i+320)]))
                }
            }
            return Delivery(end: end, maxLateMs: maxLateMs, elapsedMs: ms(start,now()))
        }
        var closed: UInt64?
        let limit = start + UInt64(samples.count/320)*20_000_000 + 1_000_000_000
        do {
            while now() < limit {
                try await Task.sleep(for: .milliseconds(40))
                guard let chunk = try window.take() else { continue }
                if chunk.final { row.finalCalls += 1 } else { row.partialCalls += 1 }
                let sent = now()
                let answer = try await model.infer(epoch: index+1, refs:[0], inputs:[chunk.bytes], timeout: 2)
                row.inferMs.append(ms(sent,now()))
                let intent = DivePlanner.parse(answer.transcript ?? "", origin: .microphone, final: chunk.final)
                if intent == .stop {
                    gate.stop()
                    closed = now()
                    row.stopSource = chunk.final ? "final" : "partial"
                    // Probe the already issued send permit. No editor or OS action is dispatched.
                    _ = try? permit { 1 }
                    row.postStopWrites = gate.dispatched
                    break
                }
                if chunk.final { break }
            }
            if marker != nil && closed == nil && row.finalCalls == 0 { row.error = "endpoint_timeout" }
        } catch DiveWire.Failure.timeout { row.error = "model_timeout" }
        catch { row.error = "model_unavailable" }
        let delivery = try await producer.value
        guard marker == nil || delivery.end > 0 else { throw DiveWire.Failure.invalid }
        if let closed, delivery.end > 0 { row.signedLatencyMs = ms(delivery.end, closed) }
        row.elapsedMs = delivery.elapsedMs
        row.maxLateMs = delivery.maxLateMs
        return row
    }

    static func main() async throws {
        let args = CommandLine.arguments
        guard args.count == 4, let count = Int(args[3]), (1...1028).contains(count) else {
            throw DiveWire.Failure.invalid
        }
        let model = DiveModel(resources: URL(fileURLWithPath: args[1]), mode: .voice)
        let folder = URL(fileURLWithPath: args[2], isDirectory: true)
        let start = now()
        try await model.warm()
        let out = FileHandle.standardOutput
        try out.write(contentsOf: JSONEncoder().encode(["warmMs": ms(start,now())]) + Data([10]))
        for index in 0..<count {
            let bytes = try Data(contentsOf: folder.appendingPathComponent("\(index).pcm"))
            let result = try await run(model: model, index: index, pcm: bytes)
            try out.write(contentsOf: JSONEncoder().encode(result) + Data([10]))
        }
        await model.stop()
    }
}
