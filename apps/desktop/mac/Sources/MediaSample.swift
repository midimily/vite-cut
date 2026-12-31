import AVFoundation
import ImageIO
import UniformTypeIdentifiers

/// The in-memory preview is also the exact payload. Never pass a source URL to a network client.
struct MediaSample: Sendable {
    struct Frame: Sendable {
        let jpeg: Data
        let time: Double
    }

    let frames: [Frame]
    let audio: Data?
    let audioStart: Double
    let audioDuration: Double

    private static let maxBytes = 6 * 1024 * 1024
    private static let maxSide = 1024
    private static let sampleRate = 16_000

    private struct Failure: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    static func prepare(url: URL, kind: String, start: Double, duration: Double,
                        includeAudio: Bool, frameLimit: Int = 6, audioLimit: Int = 30) async throws -> MediaSample {
        try Task.checkCancellation()
        guard (1...12).contains(frameLimit), (1...30).contains(audioLimit) else {
            throw Failure("视频采样需为 1 至 12 帧，声音采样需为 1 至 30 秒。")
        }
        guard url.isFileURL, url.host == nil || url.host == "" || url.host == "localhost",
              (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else {
            throw Failure("无法读取本机素材，请检查原片位置。")
        }
        do {
            if kind == "image" {
                let jpeg = try photo(url)
                try Task.checkCancellation()
                guard jpeg.count <= maxBytes else { throw Failure("图片样本过大。") }
                return Self(frames: [Frame(jpeg: jpeg, time: 0)], audio: nil, audioStart: 0, audioDuration: 0)
            }
            guard kind == "audio" || kind == "video", start.isFinite, start >= 0, duration > 0,
                  (start + duration).isFinite else { throw Failure("请选择有效的素材区间。") }
            let asset = AVURLAsset(url: url, options: [
                AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue
            ])
            let end = min(try await asset.load(.duration).seconds, start + duration)
            guard end.isFinite, end > start else { throw Failure("所选区间超出素材时长。") }

            let frames = kind == "video" ? try await frames(asset, start: start, end: end, count: frameLimit) : []
            var wav: Data?
            var offset = 0.0
            if kind == "audio" || includeAudio {
                (wav, offset) = try await sound(asset, start: start, end: min(start + Double(audioLimit), end))
            }
            try Task.checkCancellation()
            guard frames.reduce(wav?.count ?? 0, { $0 + $1.jpeg.count }) <= maxBytes else {
                throw Failure("样本超过 6 MiB，请减少抽帧数或缩短声音样本。")
            }
            let seconds = wav.map { Double($0.count - 44) / Double(sampleRate * 2) } ?? 0
            return Self(frames: frames, audio: wav, audioStart: offset, audioDuration: seconds)
        } catch let error as Failure {
            throw error
        } catch {
            if Task.isCancelled || error is CancellationError { throw CancellationError() }
            throw Failure("无法解码所选素材，请检查格式或重新选择区间。")
        }
    }

    private static func photo(_ url: URL) throws -> Data {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxSide
        ]
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, CGImageSourceGetPrimaryImageIndex(source),
                                                              options as CFDictionary) else {
            throw Failure("无法生成图片预览，请检查图片格式。")
        }
        return try encode(image)
    }

    // Rasterize onto a fresh sRGB background. This discards source metadata and hidden transparent pixels.
    private static func encode(_ image: CGImage) throws -> Data {
        let data = NSMutableData()
        guard image.width <= maxSide, image.height <= maxSide,
              let sRGB = CGColorSpace(name: CGColorSpace.sRGB),
              let context = CGContext(data: nil, width: image.width, height: image.height,
                                      bitsPerComponent: 8, bytesPerRow: 0, space: sRGB,
                                      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue),
              let target = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil)
        else { throw Failure("无法创建预览画面。") }
        let bounds = CGRect(x: 0, y: 0, width: CGFloat(image.width), height: CGFloat(image.height))
        context.setFillColor(CGColor(gray: 0, alpha: 1))
        context.fill(bounds)
        context.draw(image, in: bounds)
        guard let bitmap = context.makeImage() else { throw Failure("无法读取画面。") }
        let options = [kCGImageDestinationLossyCompressionQuality: 0.8] as CFDictionary
        CGImageDestinationAddImage(target, bitmap, options)
        guard CGImageDestinationFinalize(target) else { throw Failure("无法生成 JPEG 预览。") }
        return data as Data
    }

    private static func frames(_ asset: AVURLAsset, start from: Double, end to: Double, count: Int) async throws -> [Frame] {
        guard let track = try await asset.loadTracks(withMediaType: .video).first else {
            throw Failure("素材没有可用画面。")
        }
        let range = try await track.load(.timeRange)
        let start = max(from, range.start.seconds)
        let end = min(to, range.end.seconds)
        guard end > start else { throw Failure("所选区间内没有画面。") }
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: CGFloat(maxSide), height: CGFloat(maxSide))
        generator.requestedTimeToleranceBefore = .zero
        generator.requestedTimeToleranceAfter = .zero

        // Sample each interval at its midpoint. A short clip can still have enough
        // distinct source frames, so deduplicate by presentation time, not seconds.
        var results = [Frame]()
        for index in 0..<count {
            try Task.checkCancellation()
            let t = start + (end - start) * (Double(index) + 0.5) / Double(count)
            let point = CMTime(seconds: t, preferredTimescale: 600_000)
            let (image, actual) = try await generator.image(at: point)
            // Reject keyframes outside the consented range, even for very short selections.
            guard (start..<end).contains(actual.seconds),
                  actual.seconds > (results.last?.time ?? -1) else { continue }
            results.append(Frame(jpeg: try encode(image), time: actual.seconds))
        }
        guard !results.isEmpty else { throw Failure("所选范围内没有可读取的画面，请扩大区间。") }
        return results
    }

    private static func sound(_ asset: AVURLAsset, start: Double, end: Double) async throws -> (Data, Double) {
        guard let track = try await asset.loadTracks(withMediaType: .audio).first else {
            throw Failure("素材没有可用音轨。")
        }
        let range = try await track.load(.timeRange)
        let lower = max(start, range.start.seconds)
        let upper = min(end, range.end.seconds)
        guard upper > lower else { throw Failure("所选区间内没有音频。") }
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM, AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsBigEndianKey: false, AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsNonInterleaved: false, AVNumberOfChannelsKey: 1, AVSampleRateKey: sampleRate
        ])
        guard reader.canAdd(output) else { throw Failure("无法读取音轨。") }
        reader.timeRange = CMTimeRange(start: CMTime(seconds: lower, preferredTimescale: 600_000),
                                       end: CMTime(seconds: upper, preferredTimescale: 600_000))
        let provider = reader.outputProvider(for: output)
        try reader.start()
        defer { if reader.status == .reading { reader.cancelReading() } }

        let rate = Double(sampleRate)
        let capacity = Int((min(30, upper - lower) * rate).rounded(.down))
        var pcm = Data(count: capacity * 2)
        var used = 0
        while let next = try await provider.next() {
            try Task.checkCancellation()
            guard let sample = CMReadySampleBuffer<CMReadOnlyDataBlockBuffer>(next),
                  let format = sample.formatDescription.audioStreamBasicDescription,
                  format.mSampleRate == rate, format.mChannelsPerFrame == 1, format.mBytesPerFrame == 2 else {
                throw Failure("音频无法转换为单声道样本。")
            }
            // Account for AAC priming, gaps and partial buffers at the two clip boundaries.
            let pts = sample.presentationTimeStamp.seconds
            guard pts.isFinite, pts < upper, pts + Double(sample.sampleCount) / rate > lower else { continue }
            let offset = Int(((pts - lower) * rate).rounded())
            let skip = max(0, -offset), position = max(0, offset)
            let count = min(sample.sampleCount - skip, capacity - position)
            guard count > 0 else { continue }
            try pcm.withUnsafeMutableBytes { bytes in
                let buffer = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(count * 2),
                                         mData: bytes.baseAddress?.advanced(by: position * 2))
                var list = AudioBufferList(mNumberBuffers: 1, mBuffers: buffer)
                try sample.copyPCMData(fromRange: skip..<(skip + count), into: &list)
            }
            used = max(used, position + count)
            if used >= capacity { break }
        }
        guard used > 0 else { throw Failure("音频样本为空，请扩大所选区间。") }
        return (wave(pcm.prefix(used * 2)), lower)
    }

    private static func wave(_ pcm: Data) -> Data {
        var result = Data()
        func little<T: FixedWidthInteger>(_ value: T) {
            withUnsafeBytes(of: value.littleEndian) { result.append(contentsOf: $0) }
        }
        result.append(contentsOf: "RIFF".utf8)
        little(UInt32(36 + pcm.count))
        result.append(contentsOf: "WAVEfmt ".utf8)
        little(UInt32(16))
        little(UInt16(1))
        little(UInt16(1))
        little(UInt32(sampleRate))
        little(UInt32(sampleRate * 2))
        little(UInt16(2))
        little(UInt16(16))
        result.append(contentsOf: "data".utf8)
        little(UInt32(pcm.count))
        result.append(pcm)
        return result
    }
}
