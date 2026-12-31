import Foundation
import ImageIO

// A still has no source interval. Use ImageIO's primary image, never a
// thumbnail's dimensions. The preview follows the desktop sampling path.
@main struct Photo {
    static func main() async throws {
        let args = CommandLine.arguments
        guard args.count == 3, ["jpg","jpeg","heic","png"].contains(args[1]),
              ["metadata","preview"].contains(args[2]) else { throw CocoaError(.fileReadInvalidFileName) }
        let url = URL(fileURLWithPath: "input." + args[1])
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        let primary = CGImageSourceGetPrimaryImageIndex(src)
        guard let props = CGImageSourceCopyPropertiesAtIndex(src, primary, nil) as? [CFString: Any],
              let w = props[kCGImagePropertyPixelWidth] as? Int,
              let h = props[kCGImagePropertyPixelHeight] as? Int,
              w > 0, h > 0 else { throw CocoaError(.fileReadCorruptFile) }
        let orientation = props[kCGImagePropertyOrientation] as? Int ?? 1
        let swap = (5...8).contains(orientation)
        let result: [String:Any] = [
            "pixelWidth": w, "pixelHeight": h, "orientation": orientation,
            "width": swap ? h : w, "height": swap ? w : h, "primary": primary,
            "type": CGImageSourceGetType(src) as String? ?? "unknown"
        ]
        if args[2] == "preview" {
            let sample = try await MediaSample.prepare(url: url, kind: "image", start: 0, duration: 0, includeAudio: false)
            guard let jpeg = sample.frames.first?.jpeg else { throw CocoaError(.fileReadCorruptFile) }
            try jpeg.write(to: URL(fileURLWithPath: "evidence.jpg"), options: .withoutOverwriting)
        }
        FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: result))
    }
}
