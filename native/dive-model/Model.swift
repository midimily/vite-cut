import Vision
import CryptoKit
import Foundation
import ImageIO

@main
struct Model {
    static func receive(_ count: Int) throws -> Data {
        var data = Data()
        while data.count < count {
            guard let block = try FileHandle.standardInput.read(upToCount: count-data.count), !block.isEmpty else {
                throw DiveWire.Failure.invalid
            }
            data.append(block)
        }
        return data
    }
    static func send<T: Encodable>(_ message: T) throws {
        try FileHandle.standardOutput.write(contentsOf: DiveWire.frame(JSONEncoder().encode(message)))
    }

    // Reuse the wrist/shoulder landmarks from native/analysis/Pose.swift. Do not
    // transfer coordinates, identities, or a conclusion about what was held.
    static func posture(_ poses: [VNHumanBodyPoseObservation]) -> DiveWire.Posture {
        guard poses.count == 1, let points = try? poses[0].recognizedPoints(.all) else { return .uncertain }
        let pairs: [(VNHumanBodyPoseObservation.JointName,VNHumanBodyPoseObservation.JointName)] =
            [(.leftShoulder,.leftWrist),(.rightShoulder,.rightWrist)]
        let heights = pairs.compactMap { shoulder, wrist -> CGFloat? in
            guard let s = points[shoulder], let w = points[wrist], min(s.confidence,w.confidence) >= 0.55 else {
                return nil
            }
            return w.location.y - s.location.y
        }
        if heights.contains(where:{ $0 > 0.04 }) { return .raised }
        if heights.count == 2 && heights.allSatisfy({ $0 < -0.04 }) { return .lowered }
        return .uncertain
    }

    static func vision(_ request: DiveWire.Request) throws -> [DiveWire.Feature] {
        var previous: VNFeaturePrintObservation?
        var features = [DiveWire.Feature]()
        for (ref, length) in zip(request.refs, request.lengths) {
            try autoreleasepool {
                let data = try receive(length)
                guard let src = CGImageSourceCreateWithData(data as CFData, nil),
                      CGImageSourceGetType(src) as String? == "public.jpeg", CGImageSourceGetCount(src) == 1,
                      let info = CGImageSourceCopyPropertiesAtIndex(src,0,nil) as? [CFString: Any],
                      let w = info[kCGImagePropertyPixelWidth] as? Int, let h = info[kCGImagePropertyPixelHeight] as? Int,
                      (1...2048).contains(w), (1...2048).contains(h),
                      let image = CGImageSourceCreateImageAtIndex(src,0,nil) else { throw DiveWire.Failure.invalid }
                let printRequest = VNGenerateImageFeaturePrintRequest()
                let classify = VNClassifyImageRequest()
                let faces = VNDetectFaceRectanglesRequest()
                let body = VNDetectHumanBodyPoseRequest()
                try VNImageRequestHandler(cgImage:image,options:[:]).perform([printRequest, classify, faces, body])
                guard let current = printRequest.results?.first as? VNFeaturePrintObservation else {
                    throw DiveWire.Failure.unavailable
                }
                var distance: Float?
                if let previous {
                    var value: Float = 0
                    try current.computeDistance(&value, to: previous)
                    distance = value
                }
                let labels = (classify.results ?? []).filter { $0.confidence >= 0.45 }.prefix(3).map(\.identifier)
                features.append(.init(ref: ref, faces: faces.results?.count ?? 0, labels: labels, distance: distance,
                                      posture:posture(body.results ?? [])))
                previous = current
            }
        }
        return features
    }

    static func main() {
        if CommandLine.arguments.dropFirst() == ["--version"] { print(DiveWire.version); return }
        guard CommandLine.arguments.count == 2, let mode = DiveWire.Mode(rawValue:CommandLine.arguments[1]) else { exit(2) }
        do {
            var weights = "system-vision"
            #if DIVE_WHISPER
            var context: OpaquePointer?
            if mode == .voice {
                let path = Bundle.main.executableURL!.deletingLastPathComponent().deletingLastPathComponent()
                    .appendingPathComponent("ggml-base.bin")
                let bytes = try Data(contentsOf: path, options: .mappedIfSafe)
                weights = SHA256.hash(data:bytes).map { String(format:"%02x",$0) }.joined()
                guard weights == "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe" else { exit(2) }
                var cfg = whisper_context_default_params()
                cfg.use_gpu = false
                context = path.path.withCString { whisper_init_from_file_with_params($0,cfg) }
                guard context != nil else { exit(2) }
            }
            defer { if let context { whisper_free(context) } }
            #else
            guard mode == .vision else { exit(2) }
            #endif
            try send(["version":DiveWire.version, "mode":mode.rawValue, "weights":weights])
            while true {
                let size = try receive(4).reduce(0) { ($0 << 8) | Int($1) }
                guard (1...DiveWire.maxHeader).contains(size) else { exit(2) }
                let data = try receive(size)
                guard let dict = try JSONSerialization.jsonObject(with: data) as? [String:Any],
                      Set(dict.keys) == ["epoch","requestId","mode","refs","lengths"] else { exit(2) }
                let request = try JSONDecoder().decode(DiveWire.Request.self, from:data)
                guard request.mode == mode, request.valid else { exit(2) }
                var text: String?
                var features = [DiveWire.Feature]()
                if mode == .vision { features = try vision(request) }
                #if DIVE_WHISPER
                if let context {
                    let raw = try receive(request.lengths[0])
                    var samples = [Float](repeating:0, count:raw.count/4)
                    _ = samples.withUnsafeMutableBytes { raw.copyBytes(to:$0) }
                    guard samples.allSatisfy({ $0.isFinite && abs($0) <= 2 }) else { exit(2) }
                    var options = whisper_full_default_params(WHISPER_SAMPLING_GREEDY)
                    options.n_threads = 4
                    options.print_progress = false
                    options.print_timestamps = false
                    options.no_context = true
                    options.no_timestamps = true
                    options.single_segment = true
                    options.temperature_inc = 0
                    // Short live windows do not need the default 30 s encoder context.
                    let short = samples.count <= 2 * 16_000
                    if short { options.audio_ctx = 256 }
                    options.max_tokens = short ? 16 : 96
                    let result = "zh".withCString { language in
                        options.language = language
                        return whisper_full(context, options, samples, Int32(samples.count))
                    }
                    guard result == 0 else { exit(2) }
                    text = (0..<whisper_full_n_segments(context)).map {
                        String(cString:whisper_full_get_segment_text(context,$0))
                    }.joined().trimmingCharacters(in:.whitespacesAndNewlines)
                }
                #endif
                try send(DiveWire.Answer(requestId:request.requestId, epoch:request.epoch, features:features, transcript:text))
            }
        } catch { exit(1) }
    }
}
