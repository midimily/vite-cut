import AVFoundation
import Foundation
import Vision
import ImageIO

// Return framing measurements only. Never write source pixels, landmarks,
// face descriptors or persistent person IDs to disk.
private struct Subject: Encodable {
    let x, y, width, height: Double
    let heading: Int
}
private struct Sample: Encodable {
    let atUs: Int
    let subjects: [Subject]
}
private func analyse(_ image: CGImage, _ stamp: Int) throws -> Sample {
    try autoreleasepool {
        let request = VNDetectFaceLandmarksRequest()
        try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
        let subjects = (request.results ?? []).compactMap { face -> Subject? in
            let b = face.boundingBox
            guard face.confidence >= 0.65, b.height >= 0.047,
                  b.width * Double(image.width) >= 28 else { return nil }
            var side = 0
            // Project nose relative to both eyes along the interocular axis.
            // This is approximate head orientation, not eye gaze.
            func centre(_ region: VNFaceLandmarkRegion2D?) -> CGPoint? {
                guard let pts = region?.normalizedPoints, !pts.isEmpty else { return nil }
                let n = Double(pts.count)
                return CGPoint(x:pts.reduce(0){ $0 + $1.x } / n * b.width * Double(image.width),
                               y:pts.reduce(0){ $0 + $1.y } / n * b.height * Double(image.height))
            }
            if let l = centre(face.landmarks?.leftEye), let r = centre(face.landmarks?.rightEye),
               let tip = centre(face.landmarks?.nose) {
                let dx = abs(r.x-l.x), dy = (r.y-l.y) * (r.x>l.x ? 1.0 : -1.0)
                let along = (tip.x-(l.x+r.x)/2)*dx + (tip.y-(l.y+r.y)/2)*dy
                let offset = along / max(1,dx*dx+dy*dy)
                if dx >= 13 && abs(dy)<dx*0.43 && abs(offset)>0.17 && abs(offset)<0.8 {
                    side = offset>0 ? 1 : -1
                }
            }
            return Subject(x:b.midX,y:1-b.midY,width:b.width,height:b.height,heading:side)
        }
        return Sample(atUs:stamp,subjects:Array(subjects.sorted { $0.height > $1.height }.prefix(12)))
    }
}

@main struct Framing {
    static func main() async {
        let args = CommandLine.arguments
        guard args.count == 4, let start = Int(args[2]), let end = Int(args[3]),
              start >= 0, end >= start, end-start <= 12000000 else { exit(2) }
        let url = URL(fileURLWithPath:args[1])
        do {
            var rows = [Sample]()
            if end == 0 {
                let options = [kCGImageSourceCreateThumbnailFromImageAlways:true,
                               kCGImageSourceCreateThumbnailWithTransform:true,
                               kCGImageSourceThumbnailMaxPixelSize:960] as CFDictionary
                guard let src = CGImageSourceCreateWithURL(url as CFURL,nil),
                      let image = CGImageSourceCreateThumbnailAtIndex(src,0,options) else { exit(3) }
                rows.append(try analyse(image,0))
            } else {
                let g = AVAssetImageGenerator(asset:AVURLAsset(url:url))
                g.appliesPreferredTrackTransform = true
                g.maximumSize = CGSize(width:960,height:960)
                g.requestedTimeToleranceBefore = CMTime(value:1,timescale:20)
                g.requestedTimeToleranceAfter = g.requestedTimeToleranceBefore
                let times = stride(from:start,to:end,by:250000).map { CMTime(value:Int64($0),timescale:1000000) }
                for await result in g.images(for:times) {
                    guard case .success(_,let image,let actual) = result else {continue}
                    rows.append(try analyse(image,Int((actual.seconds*1e6).rounded())))
                }
                guard rows.count*4 >= times.count*3 else {exit(3)}
            }
            FileHandle.standardOutput.write(try JSONEncoder().encode(rows.sorted{$0.atUs<$1.atUs}))
        } catch {exit(4)}
    }
}
