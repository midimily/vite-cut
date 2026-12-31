import AVFoundation

/// A no-window test with the same synthetic fixtures as tests/mac/Smoke.swift.
@main
struct PlaybackSmoke {
    @MainActor
    static func main() async throws {
        let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let player = Playback()
        player.player.isMuted = true
        let canvas = CGSize(width: 360, height: 640)
        let a = PlaybackSegment(url: root.appendingPathComponent("a.mp4"), start: 0, sourceStart: 2,
                                duration: 1, muted: false, volume: 0.75)
        let photo = PlaybackSegment(url: root.appendingPathComponent("still.png"), start: 1, sourceStart: 4,
                                    duration: 1, muted: false, kind: "image")
        let b = PlaybackSegment(url: root.appendingPathComponent("b.mp4"), start: 2, sourceStart: 2,
                                duration: 1, muted: true)
        let audio = PlaybackSegment(url: root.appendingPathComponent("bed.wav"), start: 0, sourceStart: 6,
                                    duration: 4, muted: false, kind: "audio", volume: 0.35)
        await player.load([a, photo, b, audio], size: canvas, at: 0.5)
        guard let item = player.player.currentItem else { fatalError(player.errorMessage ?? "未载入混合预览") }
        let tracks = try await item.asset.loadTracks(withMediaType: .audio)
        precondition(player.duration == 4 && player.time == 0.5 && tracks.count == 2)
        for (index, track) in tracks.enumerated() {
            let range = try await track.load(.timeRange)
            let id = track.trackID
            guard let mix = item.audioMix?.inputParameters.first(where: { $0.trackID == id }) else {
                fatalError("音轨缺少混音信息")
            }
            var level: Float = 0
            let hasLevel = mix.getVolumeRamp(for: .zero, startVolume: &level, endVolume: nil, timeRange: nil)
            precondition(hasLevel && abs(level - [0.75, 0.35][index]) < 0.001)
            precondition(range.duration.seconds == [1.0, 4.0][index])
        }
        let generator = AVAssetImageGenerator(asset: item.asset)
        generator.videoComposition = item.videoComposition
        generator.requestedTimeToleranceBefore = .zero
        generator.requestedTimeToleranceAfter = .zero
        for frame in [29, 30, 59, 60, 89, 90, 119] {
            let (image, _) = try await generator.image(at: CMTime(value: Int64(frame), timescale: 30))
            let corner = pixel(image, x: 5, y: 5)
            let middle = pixel(image, x: image.width / 2, y: image.height / 2)
            switch frame {
            case ..<30: precondition(Int(corner.2) > Int(corner.0) + 50)
            case ..<60:
                // The blue bottom wing of Logo.png would appear at the top if the
                // bitmap context were vertically flipped during proxy creation.
                let wing = pixel(image, x: 157, y: 205)
                precondition(corner.2 < 15 && middle.2 > 150 && middle.0 < 40 && wing.2 > 150)
            case ..<90: precondition(Int(corner.0) > Int(corner.2) + 50)
            default: precondition(middle.0 < 15 && middle.1 < 15 && middle.2 < 15)
            }
        }
        player.seek(3.8)
        try await checkEnd(player, at: 4)
        for segment in [photo, audio] {
            let alone = PlaybackSegment(url: segment.url, start: 0, sourceStart: 0, duration: 1,
                                        muted: false, kind: segment.kind)
            await player.load([alone], size: canvas, at: 0.75)
            try await checkEnd(player, at: 1)
        }
        await player.load([], size: canvas, at: 0)
        precondition(player.duration == 0 && player.player.currentItem == nil)
        print("Mac 混合预览通过，含图片切点、独立音轨、增益、静音、音频延伸、单素材播放与停止")
    }

    @MainActor
    private static func checkEnd(_ player: Playback, at seconds: Double) async throws {
        player.toggle()
        for _ in 0..<100 {
            if !player.isPlaying { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        precondition(player.errorMessage == nil && !player.isPlaying && player.time == seconds)
    }

    private static func pixel(_ image: CGImage, x: Int, y: Int) -> (UInt8, UInt8, UInt8) {
        let context = CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
                                space: CGColorSpaceCreateDeviceRGB(),
                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.draw(image, in: CGRect(x: -x, y: -y, width: image.width, height: image.height))
        let p = context.data!.assumingMemoryBound(to: UInt8.self)
        return (p[0], p[1], p[2])
    }
}
