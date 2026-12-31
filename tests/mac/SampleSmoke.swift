import Foundation
import ImageIO
import UniformTypeIdentifiers

@main
struct SampleSmoke {
    static func main() async throws {
        let args = CommandLine.arguments
        let dir = URL(fileURLWithPath: args[1], isDirectory: true)
        let image = args.count > 2 ? URL(fileURLWithPath: args[2]) : dir.appendingPathComponent("still.png")
        let video = dir.appendingPathComponent("a.mp4")
        let audio = dir.appendingPathComponent("bed.wav")

        let still = try await MediaSample.prepare(url: image, kind: "image", start: 0, duration: 5, includeAudio: false)
        precondition(still.frames.count == 1 && still.audio == nil)
        let photo = CGImageSourceCreateWithData(still.frames[0].jpeg as CFData, nil)!
        let properties = CGImageSourceCopyPropertiesAtIndex(photo, 0, nil)! as NSDictionary
        precondition(CGImageSourceGetType(photo) == UTType.jpeg.identifier as CFString)
        precondition(properties[kCGImagePropertyPixelWidth] as? Int == 1024)
        precondition(properties[kCGImagePropertyPixelHeight] as? Int == 1024)
        precondition(properties[kCGImagePropertyGPSDictionary] == nil)
        print("JPEG 缩略图与尺寸通过")

        let bed = try await MediaSample.prepare(url: audio, kind: "audio", start: 0, duration: 45, includeAudio: true)
        checkWave(bed, start: 0, duration: 30)
        for limit in [1, 10, 20] {
            let window = try await MediaSample.prepare(url: audio, kind: "audio", start: 2.25, duration: 24,
                                                       includeAudio: true, audioLimit: limit)
            checkWave(window, start: 2.25, duration: Double(limit))
        }
        let slice = try await MediaSample.prepare(url: audio, kind: "audio", start: 29.25, duration: 4, includeAudio: true)
        checkWave(slice, start: 29.25, duration: 0.75)
        let signal = try await MediaSample.prepare(url: video, kind: "audio", start: 8, duration: 1, includeAudio: true)
        let silence = try await MediaSample.prepare(url: video, kind: "audio", start: 1, duration: 1, includeAudio: true)
        let active = peak(checkWave(signal, start: 8, duration: 1))
        let quiet = peak(checkWave(silence, start: 1, duration: 1))
        precondition(active > 1000 && quiet < 100)
        print("WAV 起点、长度、单声道 16 kHz PCM16 与视频独立取音通过")

        let sampled = try await MediaSample.prepare(url: video, kind: "video", start: 1, duration: 14, includeAudio: false)
        precondition(sampled.audio == nil && sampled.frames.count == 6)
        precondition(sampled.frames.allSatisfy { (1..<15).contains($0.time) })
        for count in [1, 3, 6, 12] {
            let short = try await MediaSample.prepare(url: video, kind: "video", start: 1, duration: 1,
                                                      includeAudio: false, frameLimit: count)
            precondition(short.audio == nil && short.frames.count == count)
            for (i, frame) in short.frames.enumerated() {
                let midpoint = 1 + (Double(i) + 0.5) / Double(count)
                precondition((1..<2).contains(frame.time) && abs(frame.time - midpoint) < 1.0/30 + 0.0001)
            }
        }
        let mixed = try await MediaSample.prepare(url: video, kind: "video", start: 1, duration: 14,
                                                  includeAudio: true, frameLimit: 12, audioLimit: 7)
        precondition(mixed.frames.count == 12 && mixed.audio != nil && mixed.audioDuration <= 7)
        precondition(mixed.audioDuration > 6.99 && mixed.frames.last!.time > 14)
        let one = try await MediaSample.prepare(url: video, kind: "video", start: 2, duration: 1.0/30, includeAudio: false)
        precondition(one.frames.count == 1 && one.frames[0].time == 2)
        print("1/3/6/12 帧、声音时长、单帧去重及独立采样上限通过")

        for (frames, seconds) in [(0, 1), (13, 30), (1, 0), (12, 31)] {
            do {
                _ = try await MediaSample.prepare(url: video, kind: "video", start: 0, duration: 4,
                                                  includeAudio: true, frameLimit: frames, audioLimit: seconds)
                preconditionFailure("无效采样上限必须拒绝")
            } catch {}
        }

        do {
            _ = try await MediaSample.prepare(url: video, kind: "video", start: 40, duration: 2, includeAudio: false)
            preconditionFailure("越界区间必须拒绝")
        } catch {}
        let cancelled = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await MediaSample.prepare(url: video, kind: "video", start: 0, duration: 1, includeAudio: true)
        }
        do {
            _ = try await cancelled.value
            preconditionFailure("取消后不应生成样本")
        } catch is CancellationError {}
    }

    private static func peak(_ data: Data) -> Int {
        let bytes = [UInt8](data)
        return stride(from: 0, to: bytes.count, by: 2).map { i in
            let raw = UInt16(bytes[i]) | (UInt16(bytes[i + 1]) << 8)
            return abs(Int(Int16(bitPattern: raw)))
        }.max() ?? 0
    }

    @discardableResult
    static func checkWave(_ sample: MediaSample, start: Double, duration: Double) -> Data {
        precondition(sample.frames.isEmpty && sample.audioStart == start)
        precondition(abs(sample.audioDuration - duration) < 0.005 && sample.audioDuration <= 30)
        let wave = sample.audio!
        precondition(wave.prefix(4) == Data("RIFF".utf8))
        precondition(wave[8..<16] == Data("WAVEfmt ".utf8))
        precondition(Array(wave[20..<24]) == [1, 0, 1, 0])
        precondition(Array(wave[24..<28]) == [128, 62, 0, 0])
        precondition(Array(wave[32..<36]) == [2, 0, 16, 0])
        precondition(wave[36..<40] == Data("data".utf8))
        precondition(wave.count == 44 + Int((sample.audioDuration * 32_000).rounded()))
        return wave.dropFirst(44)
    }
}
