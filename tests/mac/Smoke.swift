import Foundation

@main
struct Smoke {
    static func main() async {
        do {
            try await verify()
        } catch {
            FileHandle.standardError.write(Data("Mac 验收失败，\(error.localizedDescription)\n".utf8))
            exit(1)
        }
    }

    static func verify() async throws {
        let args = CommandLine.arguments
        let binary = URL(fileURLWithPath: args[1])
        let dir = URL(fileURLWithPath: args[2], isDirectory: true)
        let root = dir.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let a = dir.appendingPathComponent("a.mp4"), b = dir.appendingPathComponent("b.mp4")
        let (draft, empty) = try await Draft.open(root: root, executable: binary, create: .portrait)
        precondition(empty.clips.isEmpty)
        let imported = try await draft.add([a, b])
        precondition(imported.clips.count == 2 && imported.media.count == 2 && imported.duration == 32)
        let first = imported.clips[0], last = imported.clips[1]
        let reordered = try await draft.edit(.swap(first, last))
        precondition(reordered.clips.map(\.id) == [last.id, first.id])
        let back = try await draft.edit(.undo)
        precondition(back.clips == imported.clips)
        let cut = try await draft.edit(.shorten)
        precondition(cut.clips.map(\.duration) == [15, 15] && cut.duration == 30)
        let split = try await draft.edit(.split(8))
        precondition(split.clips.map(\.duration) == [8, 7, 15] && split.clips[1].sourceStart == 8)
        let muted = try await draft.edit(.mute(split.clips[1]))
        precondition(muted.clips[1].muted == true)
        let deleted = try await draft.edit(.remove(split.clips[1]))
        precondition(deleted.clips.map(\.start) == [0, 8] && deleted.duration == 23)
        let restored = try await draft.edit(.undo)
        precondition(restored.clips == muted.clips)
        let redone = try await draft.edit(.redo)
        precondition(redone.clips == deleted.clips)
        let appended = try await draft.add([a])
        precondition(appended.clips.count == 3 && appended.media.count == 2 && appended.duration == 39)
        var state = appended
        for _ in 0..<4 { state = try await draft.edit(.undo) }
        precondition(state.clips == cut.clips)
        await draft.close()
        precondition(RecentDraft.list(in: dir).contains { $0.id.lastPathComponent == root.lastPathComponent })
        let (reopened, saved) = try await Draft.open(root: root, executable: binary)
        precondition(saved.clips == cut.clips && saved.format == .portrait)
        print("Mac 导入、换序、30 秒粗剪、分割、静音、移除、撤销、重做、素材复用、重开通过")
        do {
            try await reopened.export(to: a) { _ in }
            throw CutError("允许覆盖原件")
        } catch let e as CutError where e.localizedDescription.contains("同名文件") {}
        if args.contains("--export") {
            let cancelled = dir.appendingPathComponent("cancelled.mp4")
            do {
                try await reopened.export(to: cancelled) { _ in
                    try? await reopened.cancelExport()
                }
                throw CutError("首次导出应已取消")
            } catch is CancellationError {}
            precondition(!FileManager.default.fileExists(atPath: cancelled.path))
            print("取消导出通过，原片和目标路径未被覆盖")
            try await reopened.export(to: dir.appendingPathComponent("draft.mp4")) { _ in }
        }
        await reopened.close()
        for format in [CanvasFormat.landscape, .square] {
            let folder = dir.appendingPathComponent(UUID().uuidString, isDirectory: true)
            let (other, initial) = try await Draft.open(root: folder, executable: binary, create: format)
            precondition(initial.format == format)
            _ = try await other.add([a, b])
            _ = try await other.edit(.split(3.5))
            let balanced = try await other.edit(.shorten)
            precondition(balanced.duration == 30 && balanced.clips.first?.duration == 3.5)
            await other.close()
        }
        print("横屏、方形与短片段保留通过")
        try await verifyMixed(binary, dir, export: args.contains("--export"))
    }

    private static func verifyMixed(_ binary: URL, _ dir: URL, export: Bool) async throws {
        let still = dir.appendingPathComponent("still.png"), audio = dir.appendingPathComponent("bed.wav")
        let video = dir.appendingPathComponent("a.mp4")
        let root = dir.appendingPathComponent(UUID().uuidString)
        let (draft, _) = try await Draft.open(root: root, executable: binary, create: .portrait)
        let mix = try await draft.add([still, audio, video])
        precondition(mix.duration == 30 && mix.visualClips.map(\.kind) == ["image", "video"])
        precondition(mix.visualClips.map(\.start) == [0, 5] && mix.audioClips.map(\.start) == [0])
        precondition(mix.audioClips.first?.track != mix.visualClips.first?.track)
        let undone = try await draft.edit(.undo)
        precondition(undone.clips.isEmpty)
        let redone = try await draft.edit(.redo)
        precondition(redone.clips == mix.clips)
        let aligned = try await draft.edit(.shorten)
        precondition(aligned.visualClips == mix.visualClips && aligned.audioClips[0].end == 21)
        _ = try await draft.edit(.undo)
        let divided = try await draft.edit(.splitClip(mix.audioClips[0], 10))
        precondition(divided.visualClips == mix.visualClips && divided.audioClips.map(\.duration) == [10, 20])
        let extended = try await draft.edit(.trimEnd(mix.visualClips[0], 8))
        precondition(extended.visualClips[1].start == 8 && extended.audioClips == divided.audioClips)
        let shortened = try await draft.edit(.trimEnd(divided.audioClips[0], 3))
        precondition(shortened.visualClips == extended.visualClips && shortened.audioClips[1].start == 3)
        let removed = try await draft.edit(.remove(shortened.visualClips[0]))
        precondition(removed.visualClips[0].start == 0 && removed.audioClips == shortened.audioClips)
        let swapped = try await draft.edit(.swap(removed.audioClips[0], removed.audioClips[1]))
        precondition(swapped.visualClips == removed.visualClips && swapped.audioClips[1].start == 20)
        var state = swapped
        for _ in 0..<5 { state = try await draft.edit(.undo) }
        precondition(state.clips == mix.clips)
        _ = try await draft.add([video, audio])
        let shortenedMix = try await draft.edit(.shorten)
        precondition(shortenedMix.duration == 30 && shortenedMix.visualClips.last?.end == 30)
        precondition(shortenedMix.audioClips.count == 1 && shortenedMix.audioClips[0].end == 30)
        _ = try await draft.edit(.undo)
        _ = try await draft.edit(.undo)
        let level = try await draft.edit(.volume(mix.audioClips[0], 0.5))
        precondition(level.audioClips[0].volume == 0.5)
        _ = try await draft.edit(.mute(mix.visualClips[1]))
        let final = try await draft.edit(.trimEnd(level.audioClips[0], 21))
        precondition(final.duration == 21 && final.visualClips[1].muted == true)
        await draft.close()
        let (restored, reopened) = try await Draft.open(root: root, executable: binary)
        precondition(reopened.clips == final.clips)
        if export {
            try await restored.export(to: dir.appendingPathComponent("mixed.mp4")) { _ in }
        }
        await restored.close()
        let (music, _) = try await Draft.open(root: dir.appendingPathComponent(UUID().uuidString),
                                               executable: binary, create: .portrait)
        let onlyAudio = try await music.add([audio])
        precondition(onlyAudio.visualClips.isEmpty && onlyAudio.audioClips.count == 1 && onlyAudio.duration == 30)
        let afterImage = try await music.add([still])
        let fractional = try await music.edit(.trimEnd(afterImage.visualClips[0], 31.0 / 30))
        let appended = try await music.add([still])
        precondition(appended.visualClips[1].start == fractional.visualClips[0].end)
        precondition(appended.audioClips == onlyAudio.audioClips)
        await music.close()
        print("图片、独立音频、混合导入、双轨编辑、音量保存、重开与小数帧边界通过")
    }
}
