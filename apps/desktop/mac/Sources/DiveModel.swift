import Foundation
import CryptoKit

// The worker can report per-frame observations or one transcript. It cannot propose
// a write, name an app, or send a string to the command dispatcher.
enum DiveWire {
    static let version = "vite-dive-model 1"
    static let maxHeader = 64 * 1024
    static let maxBody = 8 * 1024 * 1024
    enum Failure: Error { case unavailable, invalid, timeout }
    enum Mode: String, Codable { case vision, voice }
    struct Request: Codable {
        let requestId: UUID
        let epoch: Int
        let mode: Mode
        let refs: [Int]
        let lengths: [Int]

        var valid: Bool {
            guard epoch >= 0, epoch <= 9_007_199_254_740_991, (1...6).contains(refs.count),
                  refs.count == lengths.count, lengths.allSatisfy({ (1...maxBody).contains($0) }),
                  lengths.reduce(0,+) <= maxBody, refs.allSatisfy({ (0...9_007_199_254_740_991).contains($0) }),
                  zip(refs, refs.dropFirst()).allSatisfy(<) else { return false }
            return mode == .vision || (refs.count == 1 && lengths[0] <= 12 * 16000 * 4 && lengths[0] % 4 == 0)
        }
    }

    enum Posture: String, Codable { case raised, lowered, uncertain }
    struct Feature: Codable {
        let ref: Int
        let faces: Int
        let labels: [String]
        let distance: Float?
        var posture: Posture? = nil
    }
    struct Answer: Codable {
        let requestId: UUID
        let epoch: Int
        let features: [Feature]
        let transcript: String?

        static func read(_ bytes: Data, for request: Request) throws -> Self {
            guard bytes.count <= maxHeader,
                  let dict = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
                  Set(dict.keys).isSubset(of: ["requestId","epoch","features","transcript"]),
                  let rows = dict["features"] as? [[String: Any]],
                  rows.allSatisfy({ Set($0.keys).isSubset(of: ["ref","faces","labels","distance","posture"]) }) else {
                throw Failure.invalid
            }
            let value = try JSONDecoder().decode(Self.self, from: bytes)
            guard value.requestId == request.requestId, value.epoch == request.epoch else { throw Failure.invalid }
            switch request.mode {
            case .voice:
                guard value.features.isEmpty, let text = value.transcript, text.utf8.count <= 4096 else { throw Failure.invalid }
            case .vision:
                guard value.transcript == nil, value.features.map(\.ref) == request.refs else { throw Failure.invalid }
                for (index, feature) in value.features.enumerated() {
                    guard (0...1024).contains(feature.faces), feature.labels.count <= 3,
                          feature.labels.allSatisfy({ !$0.isEmpty && $0.utf8.count <= 120 }),
                          (feature.distance == nil) == (index == 0),
                          (feature.distance ?? 0).isFinite, (feature.distance ?? 0) >= 0 else { throw Failure.invalid }
                }
            }
            return value
        }
    }
    static func frame(_ bytes: Data) throws -> Data {
        guard (1...maxHeader).contains(bytes.count) else { throw Failure.invalid }
        return withUnsafeBytes(of: UInt32(bytes.count).bigEndian) { Data($0) } + bytes
    }
}

#if !DIVE_WORKER
actor DiveModel {
    private let resources: URL
    private let mode: DiveWire.Mode
    private var connection: Connection?

    init(resources: URL, mode: DiveWire.Mode) {
        self.resources = resources
        self.mode = mode
    }

    func stop() { connection = nil }

    func warm() throws {
        try Task.checkCancellation()
        if connection == nil { connection = try Connection(resources,mode:mode,deadline:.now()+10) }
        try Task.checkCancellation()
    }

    func infer(epoch: Int, refs: [Int], inputs: [Data], timeout: Double? = nil) throws -> DiveWire.Answer {
        // The first Vision request can compile system models on this host. Bound
        // that phase separately while keeping cancellation and explicit deadlines.
        let limit = timeout ?? (mode == .vision && connection == nil ? 30 : 10)
        let request = DiveWire.Request(requestId: UUID(), epoch: epoch, mode: mode, refs: refs,
                                       lengths: inputs.map(\.count))
        guard request.valid, (0.001...30).contains(limit) else { throw DiveWire.Failure.invalid }
        try Task.checkCancellation()
        let deadline = DispatchTime.now() + limit
        do {
            let channel = try connection ?? Connection(resources, mode: mode, deadline: deadline)
            connection = channel
            try channel.send(DiveWire.frame(JSONEncoder().encode(request)), deadline)
            for bytes in inputs { try channel.send(bytes, deadline) }
            let answer = try DiveWire.Answer.read(channel.readFrame(deadline), for: request)
            try Task.checkCancellation()
            return answer
        } catch {
            // Discard the entire per-session process on cancellation or an ambiguous reply.
            connection = nil
            throw error
        }
    }

    private final class Connection {
        private let process = Process()
        private let input = Pipe(), output = Pipe()
        private let work = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        private struct Manifest: Decodable {
            let version, binarySha256: String
            let whisperSha256: String?
        }
        init(_ resources: URL, mode: DiveWire.Mode, deadline: DispatchTime) throws {
            let binary = resources.appendingPathComponent("dive-model/vite-dive-model")
            let manifest = try JSONDecoder().decode(Manifest.self,
                from: Data(contentsOf: resources.appendingPathComponent("dive-model/manifest.json")))
            guard manifest.version == DiveWire.version,
                  SHA256.hash(data: try Data(contentsOf: binary)).map({ String(format:"%02x", $0) }).joined() == manifest.binarySha256,
                  mode != .voice || manifest.whisperSha256 != nil else { throw DiveWire.Failure.unavailable }
            try FileManager.default.createDirectory(at: work, withIntermediateDirectories: false)
            process.executableURL = binary
            process.arguments = [mode.rawValue]
            process.currentDirectoryURL = work
            process.environment = ["HOME":work.path, "TMPDIR":work.path, "LANG":"en_US.UTF-8"]
            process.standardInput = input
            process.standardOutput = output
            process.standardError = FileHandle.nullDevice
            let fd = input.fileHandleForWriting.fileDescriptor
            guard fcntl(fd, F_SETNOSIGPIPE, 1) != -1, fcntl(fd, F_SETFL, O_NONBLOCK) != -1 else {
                throw DiveWire.Failure.unavailable
            }
            try process.run()
            let hello = try readFrame(deadline)
            guard let fields = try JSONSerialization.jsonObject(with: hello) as? [String:String],
                  fields == ["version":DiveWire.version, "mode":mode.rawValue,
                             "weights": mode == .voice ? manifest.whisperSha256! : "system-vision"] else {
                throw DiveWire.Failure.invalid
            }
        }
        deinit {
            try? input.fileHandleForWriting.close()
            try? output.fileHandleForReading.close()
            if process.isRunning { process.terminate() }
            try? FileManager.default.removeItem(at: work)
        }

        private func ready(_ fd: Int32, _ flag: Int32, _ deadline: DispatchTime) throws {
            var p = pollfd(fd: fd, events: Int16(flag), revents: 0)
            while true {
                try Task.checkCancellation()
                guard DispatchTime.now() < deadline else { throw DiveWire.Failure.timeout }
                let n = poll(&p, 1, 15)
                if n == 0 || (n < 0 && errno == EINTR) { continue }
                guard n > 0, p.revents & p.events != 0 else { throw DiveWire.Failure.unavailable }
                return
            }
        }
        func send(_ data: Data, _ deadline: DispatchTime) throws {
            let fd = input.fileHandleForWriting.fileDescriptor
            try data.withUnsafeBytes { raw in
                var i = 0
                while i < raw.count {
                    try ready(fd, POLLOUT, deadline)
                    let n = Darwin.write(fd, raw.baseAddress!.advanced(by: i), raw.count - i)
                    if n < 0 && (errno == EAGAIN || errno == EINTR) { continue }
                    guard n > 0 else { throw DiveWire.Failure.unavailable }
                    i += n
                }
            }
        }
        func readFrame(_ deadline: DispatchTime) throws -> Data {
            let fd = output.fileHandleForReading.fileDescriptor
            func bytes(_ count: Int) throws -> Data {
                var data = Data(count: count)
                try data.withUnsafeMutableBytes { raw in
                    var i = 0
                    while i < count {
                        try ready(fd, POLLIN, deadline)
                        let n = Darwin.read(fd, raw.baseAddress!.advanced(by:i), count-i)
                        if n < 0 && errno == EINTR { continue }
                        guard n > 0 else { throw DiveWire.Failure.unavailable }
                        i += n
                    }
                }
                return data
            }
            let count = try bytes(4).reduce(0) { ($0 << 8) | Int($1) }
            guard (1...DiveWire.maxHeader).contains(count) else { throw DiveWire.Failure.invalid }
            return try bytes(count)
        }
    }
}
#endif
