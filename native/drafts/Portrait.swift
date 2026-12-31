import Foundation
import AVFoundation
import ImageIO

// Used by the trusted Mac host only. Positions are measured in display space,
// after the QuickTime orientation matrix has been applied.
struct Portrait {
    enum Problem: Error { case invalid, conversion }
    struct Key: Decodable { let atUs: Int; let x: Double }
    static let canvas = CGSize(width: 1080, height: 1920)

    static func exif(_ input: URL) throws {
        guard let data = CGImageSourceCreateWithURL(input as CFURL, nil),
              let info = CGImageSourceCopyPropertiesAtIndex(data, CGImageSourceGetPrimaryImageIndex(data), nil) as? [String: Any]
        else { throw Problem.invalid }
        let fields = info[kCGImagePropertyExifDictionary as String] as? [String: Any] ?? [:]
        let names = ["DateTimeOriginal", "OffsetTimeOriginal"]
        let selected = fields.compactMapValues { $0 as? String }.filter { names.contains($0.key) }
        FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: selected))
    }

    static func prepare(_ input: URL, to output: URL, keys: [Key]) async throws {
        guard let first = keys.first, first.atUs == 0,
              zip(keys, keys.dropFirst()).allSatisfy({ $0.atUs < $1.atUs }),
              keys.allSatisfy({ (0...1).contains($0.x) }),
              !FileManager.default.fileExists(atPath: output.path) else { throw Problem.invalid }
        if output.pathExtension == "png" {
            guard let src = CGImageSourceCreateWithURL(input as CFURL, nil),
                  let picture = CGImageSourceCreateThumbnailAtIndex(src, CGImageSourceGetPrimaryImageIndex(src), [
                    kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceCreateThumbnailWithTransform: true,
                    kCGImageSourceThumbnailMaxPixelSize: 4096
                  ] as CFDictionary),
                  let context = CGContext(data: nil, width: 1080, height: 1920, bitsPerComponent: 8, bytesPerRow: 0,
                    space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
            else { throw Problem.invalid }
            let rect = CGRect(x: 0, y: 0, width: picture.width, height: picture.height)
            context.interpolationQuality = .high
            context.draw(picture, in: rect.applying(fit(rect, first.x)))
            guard let frame = context.makeImage(),
                  let dest = CGImageDestinationCreateWithURL(output as CFURL, "public.png" as CFString, 1, nil)
            else { throw Problem.conversion }
            CGImageDestinationAddImage(dest, frame, nil)
            guard CGImageDestinationFinalize(dest) else { throw Problem.conversion }
            return
        }
        let asset = AVURLAsset(url: input)
        guard let track = try await asset.loadTracks(withMediaType: .video).first,
              let session = AVAssetExportSession(asset: asset, presetName: AVAssetExportPresetHighestQuality)
        else { throw Problem.invalid }
        let (size, rotation) = try await track.load(.naturalSize, .preferredTransform)
        let bounds = CGRect(origin: .zero, size: size).applying(rotation)
        func transform(_ key: Key) -> CGAffineTransform { rotation.concatenating(fit(bounds, key.x)) }
        let layer = AVMutableVideoCompositionLayerInstruction(assetTrack: track)
        layer.setTransform(transform(first), at: .zero)
        for (a, b) in zip(keys, keys.dropFirst()) {
            let range = CMTimeRange(start: CMTime(value: Int64(a.atUs), timescale: 1000000),
                                    end: CMTime(value: Int64(b.atUs), timescale: 1000000))
            layer.setTransformRamp(fromStart: transform(a), toEnd: transform(b), timeRange: range)
        }
        let instruction = AVMutableVideoCompositionInstruction()
        instruction.timeRange = CMTimeRange(start: .zero, duration: try await asset.load(.duration))
        instruction.layerInstructions = [layer]
        let composition = AVMutableVideoComposition()
        composition.instructions = [instruction]
        composition.renderSize = canvas
        composition.frameDuration = CMTime(value: 1, timescale: 30)
        composition.colorPrimaries = AVVideoColorPrimaries_ITU_R_709_2
        composition.colorTransferFunction = AVVideoTransferFunction_ITU_R_709_2
        composition.colorYCbCrMatrix = AVVideoYCbCrMatrix_ITU_R_709_2
        session.videoComposition = composition
        session.metadata = []
        try await session.export(to: output, as: .mp4)
    }

    static func fit(_ rect: CGRect, _ x: Double) -> CGAffineTransform {
        let scale = max(canvas.width / rect.width, canvas.height / rect.height)
        let width = rect.width * scale
        let shift = max(canvas.width - width, min(0, canvas.width / 2 - x * width))
        return CGAffineTransform(a: scale, b: 0, c: 0, d: scale,
            tx: shift - rect.minX * scale, ty: canvas.height / 2 - rect.midY * scale)
    }
}
