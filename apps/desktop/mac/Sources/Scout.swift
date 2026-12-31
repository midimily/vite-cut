import AVFoundation
import CryptoKit
import Vision
import ImageIO

struct LocalRead: Codable {
    struct Still: Codable {
        let seconds: Double
        let jpeg: Data
        let brightness: Int
        let contrast: Int
        let faces: Int?
        var merit: Int { min(contrast, 55) - max(0, abs(brightness - 125) - 78) + min(2, faces ?? 0) * 7 }
    }
    let fingerprint: String
    var stills = [Still]()
    var cuts = [[Double]]()
    var speech = [[Double]]()
    var heard = false
    var bpm: Int?
    var transcript = ""
    var warnings = [String]()
    var best: Int { stills.indices.max { stills[$0].merit < stills[$1].merit } ?? 0 }
    func reusable(for source: Source, withWords: Bool) -> Bool {
        let limit = min(86400, max(0,source.duration ?? 5)) + 1
        guard warnings.isEmpty, (withWords || transcript.isEmpty), transcript.count <= 500,
              (source.kind == "audio" ? stills.isEmpty : (1...3).contains(stills.count)),
              bpm.map({ (20...320).contains($0) }) ?? true,
              [cuts,speech].allSatisfy({ ranges in ranges.allSatisfy {
                  $0.count == 2 && $0[0] >= 0 && $0[1] > $0[0] && $0[1] <= limit
              } }) else { return false }
        return stills.allSatisfy { still in
            guard (0...limit).contains(still.seconds), (0...255).contains(still.brightness),
                  (0...255).contains(still.contrast), (0...1024).contains(still.faces ?? 0),
                  still.jpeg.count < 512_000,
                  let image = CGImageSourceCreateWithData(still.jpeg as CFData,nil),
                  CGImageSourceGetType(image) as String? == "public.jpeg",
                  let info = CGImageSourceCopyPropertiesAtIndex(image,0,nil) as? [CFString:Any],
                  let w = info[kCGImagePropertyPixelWidth] as? Int, let h = info[kCGImagePropertyPixelHeight] as? Int
                  else { return false }
            return (1...384).contains(w) && (1...384).contains(h)
        }
    }
    var evidence: String {
        var facts = [String]()
        if !cuts.isEmpty { facts.append("约 \(cuts.count) 个镜头") }
        if let pic = stills.indices.contains(best) ? stills[best] : nil {
            if let faces = pic.faces, faces > 0 { facts.append("样本中有 \(faces) 张人脸") }
            facts.append(pic.brightness < 56 ? "样本偏暗" : pic.brightness > 203 ? "样本偏亮" : "亮度 \(pic.brightness)/255")
        }
        if heard { facts.append(speech.isEmpty ? "未检出语音" : "\(speech.count) 段疑似语音") }
        if let bpm { facts.append("约 \(bpm) BPM") }
        return facts.isEmpty ? "仅有基础信息" : facts.joined(separator: " · ")
    }
}

struct Scout {
    let worker: URL
    let weights: URL?
    init(resources: URL = Bundle.main.resourceURL!) {
        worker = resources.appendingPathComponent("analysis/bin/vite-cut-analysis")
        let base = resources.appendingPathComponent("ggml-base.bin")
        weights = FileManager.default.fileExists(atPath: base.path) ? base : nil
    }

    static func fingerprint(_ url: URL) async throws -> String {
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        var digest = SHA256()
        while let block = try file.read(upToCount: 2 << 20), !block.isEmpty {
            try Task.checkCancellation()
            digest.update(data: block)
        }
        return digest.finalize().map { String(format: "%02x", $0) }.joined()
    }

    // Stage exactly one file. No user-supplied process argument or inherited credential.
    private func run(_ action: String, _ ext: String, in temp: URL) async throws -> [String: Any] {
        try Task.checkCancellation()
        let task = Process()
        task.executableURL = worker
        task.arguments = [action, ext, "base"]
        task.currentDirectoryURL = temp
        task.environment = ["HOME": temp.path, "TMPDIR": temp.path, "LANG": "en_US.UTF-8"]
        task.standardError = FileHandle.nullDevice
        let log = temp.appendingPathComponent(action + ".log")
        try Data().write(to: log, options: .withoutOverwriting)
        let output = try FileHandle(forWritingTo: log)
        defer { try? output.close() }
        task.standardOutput = output
        try task.run()
        defer { if task.isRunning { task.terminate() } }
        let start = ContinuousClock.now
        while task.isRunning {
            try await Task.sleep(for: .milliseconds(100))
            guard ContinuousClock.now - start < .seconds(900),
                  (try log.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0) < 32 << 20 else {
                throw CutError("本机分析超出单项限制")
            }
        }
        try Task.checkCancellation()
        guard task.terminationStatus == 0, (try log.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0) < 32 << 20,
              let line = try Data(contentsOf: log).split(separator: 10).last,
              let packet = try JSONSerialization.jsonObject(with: Data(line)) as? [String: Any],
              let data = packet["data"] as? [String: Any], let result = data["result"] as? [String: Any],
              result["status"] as? String == "completed" else { throw CutError("分析结果不完整") }
        return result
    }

    static func frame(_ sample: MediaSample.Frame) throws -> LocalRead.Still {
        guard let input = CGImageSourceCreateWithData(sample.jpeg as CFData, nil),
              let raw = CGImageSourceCreateThumbnailAtIndex(input, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: 384
              ] as CFDictionary),
              let context = CGContext(data: nil, width: 32, height: 32, bitsPerComponent: 8, bytesPerRow: 32,
                                      space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0),
              let buffer = context.data else { throw CutError("画面样本无法解码") }
        context.draw(raw, in: CGRect(x: 0, y: 0, width: 32, height: 32))
        let pixels = UnsafeBufferPointer(start: buffer.assumingMemoryBound(to: UInt8.self), count: 1024)
        let mean = pixels.reduce(0.0) { $0 + Double($1) } / 1024
        let contrast = sqrt(pixels.reduce(0.0) { $0 + pow(Double($1) - mean, 2) } / 1024)
        let faces = VNDetectFaceRectanglesRequest()
        try? VNImageRequestHandler(cgImage: raw).perform([faces])
        let jpeg = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(jpeg, "public.jpeg" as CFString, 1, nil) else {
            throw CutError("无法缩小画面")
        }
        CGImageDestinationAddImage(dest, raw, [kCGImageDestinationLossyCompressionQuality: 0.76] as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { throw CutError("无法生成预览图") }
        return .init(seconds: sample.time, jpeg: jpeg as Data, brightness: Int(mean), contrast: Int(contrast),
                     faces: faces.results?.filter { $0.confidence >= 0.7 }.count)
    }

    func read(_ source: Source, folder: URL, transcribe: Bool, refresh: Bool = false) async throws -> LocalRead {
        let file = source.url
        let fm = FileManager.default
        let digest = try await Self.fingerprint(file)
        let words = transcribe && weights != nil && source.kind != "image"
        let cache = folder.appendingPathComponent("scout-v1-\(digest)-\(words ? 1 : 0).json")
        if !refresh, let size = try? cache.resourceValues(forKeys:[.fileSizeKey]).fileSize, size < 8_000_000,
           let data = try? Data(contentsOf: cache),
           let old = try? JSONDecoder().decode(LocalRead.self, from: data), old.fingerprint == digest,
           old.reusable(for:source,withWords:words) { return old }
        var value = LocalRead(fingerprint: digest)
        let ext = file.pathExtension.lowercased()
        guard MediaFormat.kind(file) == source.kind else { throw CutError("素材格式已变更") }
        let dir = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? fm.removeItem(at: dir) }
        let copy = dir.appendingPathComponent("input." + ext)
        try fm.copyItem(at: file, to: copy)
        guard (try? copy.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true,
              try await Self.fingerprint(copy) == digest else { throw CutError("分析时素材发生变化，请重新读取") }
        if source.kind != "audio" {
            let preview = try await MediaSample.prepare(url: copy, kind: source.kind, start: 0,
                duration: source.duration ?? 5, includeAudio: false, frameLimit: (source.duration ?? 0) > 0.5 ? 3 : 1)
            value.stills = try preview.frames.map(Self.frame)
        }
        let ranges: (Any?) -> [[Double]] = { raw in
            (raw as? [[Double]] ?? []).filter { $0.count == 2 && $0[0] >= 0 && $0[1] > $0[0] }
                .map { [$0[0] / 1e6, $0[1] / 1e6] }
        }
        if source.kind == "video" {
            do {
                let shots = try await run("shots", ext, in: dir)["shots"] as? [[String:Any]] ?? []
                value.cuts = ranges(shots.compactMap { $0["sourceUs"] as? [Double] })
                if value.cuts.isEmpty { value.warnings.append("镜头边界待核") }
            } catch { value.warnings.append("未获得镜头边界") }
        }
        if source.kind == "audio" || source.hasAudio == true {
            do {
                let vad = try await run("vad", ext, in: dir)
                value.speech = ranges(vad["speechUs"])
                value.heard = true
            } catch { value.warnings.append("语音检测不可用") }
            if source.kind == "audio" {
                do {
                    let beats = try await run("beats", ext, in: dir)
                    if let tempo = beats["tempo"] as? Double, (20...320).contains(tempo) { value.bpm = Int(tempo.rounded()) }
                } catch { value.warnings.append("节拍待核") }
            }
            if words, !value.speech.isEmpty, let weights {
                do {
                    let models = dir.appendingPathComponent("whisper-models")
                    try fm.createDirectory(at: models, withIntermediateDirectories: true)
                    try fm.copyItem(at: weights, to: models.appendingPathComponent("ggml-base.bin"))
                    let reply = try await run("whisper", ext, in: dir)
                    let tokens = reply["words"] as? [[String:Any]] ?? []
                    value.transcript = String(tokens.compactMap { $0["text"] as? String }.joined().prefix(500))
                } catch { value.warnings.append("未获得本地转写") }
            }
        }
        try Task.checkCancellation()
        do { try JSONEncoder().encode(value).write(to: cache, options: .atomic) }
        catch { value.warnings.append("未能缓存") }
        return value
    }
}
