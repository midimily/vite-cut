import Foundation
import AVFoundation

// Development companion built from the same Draft and Playback as the Mac app.
// Input paths are supplied by the trusted host, never a plan or a model.
@main struct Review {
    @MainActor static func main() async {
        do {
            let args = CommandLine.arguments
            guard args.count == 4 else { throw CutError("缺少草稿参数。") }
            let root = URL(fileURLWithPath: args[2]).resolvingSymlinksInPath()
            let input = URL(fileURLWithPath: args[3]).resolvingSymlinksInPath()
            if args[1] == "exif" {
                try Portrait.exif(input)
                return
            }
            if args[1] == "portrait" {
                let keys = try JSONDecoder().decode([Portrait.Key].self, from: FileHandle.standardInput.readDataToEndOfFile())
                let ext = MediaFormat.kind(input) == "image" ? "png" : "mp4"
                let output = root.appendingPathComponent(UUID().uuidString + "." + ext)
                try await Portrait.prepare(input, to: output, keys: keys)
                print(output.path)
                return
            }
            if args[1] == "prepare" {
                guard MediaFormat.kind(input) == "image" else { throw CutError("请选择图片。") }
                let url = try MediaFormat.prepare(input, in: root)
                print(url.path)
                return
            }
            let file = root.appendingPathComponent("draft/project.concat")
            let library = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: library) }
            let (draft, state) = try await Draft.openCopy(file: file, library: library, executable: input)
            do {
                let result = try await inspect(state)
                await draft.close()
                FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: result))
            } catch {
                await draft.close()
                throw error
            }
        } catch {
            FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
            exit(1)
        }
    }

    @MainActor static func inspect(_ state: Snapshot) async throws -> [String: Any] {
        let playback = Playback()
        let segments = try state.clips.map { clip in
            guard let media = state.source(clip) else { throw CutError("找不到原片。") }
            return PlaybackSegment(url: media.url, start: clip.start, sourceStart: clip.sourceStart,
                duration: clip.duration, muted: clip.muted == true, kind: clip.kind,
                volume: clip.volume ?? 1, gainKeys: clip.gainKeys ?? [])
        }
        await playback.load(segments, size: state.format.size, at: 0)
        guard let item = playback.player.currentItem else { throw CutError(playback.errorMessage ?? "无法预览。") }
        let frames = AVAssetImageGenerator(asset: item.asset)
        frames.videoComposition = item.videoComposition
        frames.requestedTimeToleranceBefore = .zero
        frames.requestedTimeToleranceAfter = .zero
        var sampled = [Int]()
        for clip in state.visualClips {
            let frame = Int(((clip.start + clip.duration / 2) * 30).rounded(.down))
            let (image, time) = try await frames.image(at: CMTime(value: Int64(frame), timescale: 30))
            guard image.width == state.format.width, image.height == state.format.height,
                  Int((time.seconds * 30).rounded()) == frame else { throw CutError("预览帧与计划不符。") }
            sampled.append(frame)
        }
        guard let bed = state.audioClips.first, let mix = item.audioMix?.inputParameters.last,
              let keys = bed.gainKeys, !keys.isEmpty else { throw CutError("未读取到配乐曲线。") }
        var gains = [Double]()
        for (i, key) in keys.enumerated() {
            // Probe inside a ramp. At its exact end AVFoundation may have
            // no active ramp, in which case the previous level is held.
            let delta = i == keys.count - 1 && i > 0 ? -1.0 / 30000 : 1.0 / 30000
            let t = CMTime(seconds: bed.start + key.seconds + delta, preferredTimescale: 30000)
            var a = Float(0), b = Float(0), range = CMTimeRange.invalid
            guard mix.getVolumeRamp(for: t, startVolume: &a, endVolume: &b, timeRange: &range) else {
                throw CutError("预览缺少第 \(i+1) 个音量关键帧。")
            }
            let k = range.duration.isNumeric && range.duration.seconds > 0
                ? min(1, max(0, (t - range.start).seconds / range.duration.seconds)) : 0
            let value = Double(a) + Double(b - a) * k
            guard abs(value - key.value) < 0.001 else { throw CutError("预览音量与工程不符。") }
            gains.append(value)
        }
        return ["samples": sampled, "gains": gains, "duration": playback.duration,
                "tracks": try await item.asset.loadTracks(withMediaType: .audio).count]
    }
}
