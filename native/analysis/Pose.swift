import Foundation
import AVFoundation
import Vision

// Local, display-oriented samples only. Do not retain images, facial
// landmarks, observation IDs, EXIF or process paths in the result.
private struct Point: Encodable {
    let x, y, confidence: Double
}
private struct Sample: Encodable {
    let atUs: Int
    let poses: [[String:Point]]
}

@main struct Pose {
    static func main() async {
        let args = CommandLine.arguments
        guard args.count == 4, let start = Int(args[2]), let end = Int(args[3]),
              start >= 0, end > start, end - start <= 12000000 else { exit(2) }
        let generator = AVAssetImageGenerator(asset: AVURLAsset(url: URL(fileURLWithPath: args[1])))
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 832, height: 832)
        generator.requestedTimeToleranceBefore = CMTime(value: 1, timescale: 20)
        generator.requestedTimeToleranceAfter = generator.requestedTimeToleranceBefore
        let times = stride(from: start, to: end, by: 125000).map { CMTime(value: Int64($0), timescale: 1000000) }
        var samples = [Sample]()
        let joints: [(String,VNHumanBodyPoseObservation.JointName)] = [
            ("ls",.leftShoulder),("rs",.rightShoulder),("lw",.leftWrist),("rw",.rightWrist),
            ("le",.leftElbow),("re",.rightElbow),("neck",.neck),("root",.root)
        ]
        do {
            for await output in generator.images(for: times) {
                guard case .success(_, let image, let actual) = output else { continue }
                let stamp = Int((actual.seconds * 1e6).rounded())
                let bodies = try autoreleasepool { () throws -> [[String: Point]] in
                    let request = VNDetectHumanBodyPoseRequest()
                    try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
                    return try (request.results ?? []).prefix(16).compactMap { obs in
                        let points = try obs.recognizedPoints(.all)
                        var body = [String:Point]()
                        for (key,joint) in joints {
                            guard let p = points[joint], p.confidence >= 0.35 else { continue }
                            body[key] = Point(x:p.location.x, y:1 - p.location.y, confidence:Double(p.confidence))
                        }
                        return body["neck"] == nil && (body["ls"] == nil || body["rs"] == nil) ? nil : body
                    }
                }
                samples.append(Sample(atUs:stamp,poses:bodies))
            }
            guard samples.count * 4 >= times.count * 3 else { exit(3) }
            FileHandle.standardOutput.write(try JSONEncoder().encode(samples.sorted { $0.atUs < $1.atUs }))
        } catch { exit(4) }
    }
}
