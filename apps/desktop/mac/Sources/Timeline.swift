import AVFoundation
import SwiftUI

func timecode(_ t: Double) -> String {
    let f = Int((max(0, t) * 30).rounded())
    let mm = f / 1800
    return (mm >= 60 ? String(format: "%02d:", mm / 60) : "")
        + String(format: "%02d:%02d:%02d", mm % 60, f / 30 % 60, f % 30)
}

extension Source {
    var label: String { kind == "image" ? "图片" : kind == "audio" ? "音频" : "视频" }
    var audible: Bool { kind == "audio" || hasAudio == true }
}

struct Thumbnail: View {
    let source: Source
    var at: Double = 0
    var fit = false
    @State private var frame: CGImage?
    var body: some View {
        Color.black.opacity(0.55)
            .overlay {
                if source.kind == "audio" {
                    Color.mint.opacity(0.14)
                    Image(systemName: "waveform").font(.title2).foregroundStyle(Color.mint)
                } else if let frame {
                    Image(decorative: frame, scale: 1).resizable().aspectRatio(contentMode:fit ? .fit : .fill)
                } else {
                    Image(systemName: source.kind == "image" ? "photo" : "film").foregroundStyle(.secondary)
                }
            }
            .clipped()
            .task(id: "\(source.path)-\(at)") {
                frame = nil
                if source.kind == "audio" { return }
                if source.kind == "image" {
                    frame = await Self.still(source.url)
                    return
                }
                let generator = AVAssetImageGenerator(asset: AVURLAsset(url: source.url))
                generator.appliesPreferredTrackTransform = true
                generator.maximumSize = CGSize(width: fit ? 800 : 240, height: fit ? 640 : 180)
                generator.requestedTimeToleranceBefore = .zero
                let result = try? await generator.image(at: CMTime(seconds: at, preferredTimescale: 30000))
                if !Task.isCancelled { frame = result?.image }
            }
    }

    nonisolated private static func still(_ url: URL) async -> CGImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                        kCGImageSourceCreateThumbnailWithTransform: true,
                                        kCGImageSourceThumbnailMaxPixelSize: 240]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }
}

struct Library: View {
    @ObservedObject var editor: Editor
    let state: Snapshot
    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("素材").fontWeight(.semibold)
                Text("\(state.media.count)").foregroundStyle(.secondary)
                Spacer()
                Tool("plus", "导入素材  ⌘I") { editor.chooseMedia() }
            }.padding(.horizontal, 15).frame(height: 42)
            ScrollView {
                LazyVStack(spacing: 4) {
                    ForEach(state.media) { item in
                        HStack(spacing: 5) {
                            let clip = state.clips.first { $0.media == item.id }
                            Button {
                                if let clip { editor.seek(clip.start, audio: item.kind == "audio") }
                                else { editor.edit(.append(item.id)) }
                            } label: {
                                HStack(spacing: 9) {
                                    Thumbnail(source: item).frame(width: 57, height: 44)
                                        .clipShape(RoundedRectangle(cornerRadius: 5))
                                    VStack(alignment: .leading, spacing: 5) {
                                        Text(item.name).fontWeight(.medium).lineLimit(1).truncationMode(.middle)
                                        let detail = item.kind == "image" ? "\(item.width ?? 0)×\(item.height ?? 0)" : timecode(item.duration ?? 0)
                                        Text(verbatim: item.label + "  " + detail)
                                            .font(.system(size: 11).monospacedDigit()).foregroundStyle(.secondary).lineLimit(1)
                                    }
                                    Spacer(minLength: 0)
                                }.contentShape(Rectangle())
                            }.buttonStyle(.plain).help(clip == nil ? "添加到时间线" : "定位到首个片段")
                            Tool("sparkles", "分析原始素材") { editor.analyze(item) }.foregroundStyle(Color.pale)
                            Tool("plus.circle", "追加到时间线") { editor.edit(.append(item.id)) }
                        }
                        .padding(6)
                        .background(Color.accent.opacity(editor.selection?.media == item.id ? 0.17 : 0),
                                    in: RoundedRectangle(cornerRadius: 9))
                        .contextMenu {
                            Button("追加到时间线") { editor.edit(.append(item.id)) }
                            Button("使用 OpenAI 分析原始素材") { editor.analyze(item) }
                            Button("在访达中显示") { NSWorkspace.shared.activateFileViewerSelecting([item.originalURL]) }
                        }
                    }
                }.padding(.horizontal, 8)
            }
            if let clip = editor.selection, let source = state.source(clip) {
                Divider()
                Inspector(editor: editor, clip: clip, source: source)
                    .id("\(clip.id)-\(clip.volume ?? 1)-\(clip.duration)").padding(14)
            }
        }.background(Color.panel, in: RoundedRectangle(cornerRadius: 13))
    }
}

private struct Inspector: View {
    @ObservedObject var editor: Editor
    let clip: Clip
    let source: Source
    @State private var volume = 1.0
    @State private var trim = false
    @State private var length = 0.0

    private var limit: Double { clip.kind == "image" ? max(300, clip.duration) : clip.duration }
    private var pictureEnd: Double { editor.state?.visualClips.last?.end ?? 0 }
    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack {
                Text("所选" + source.label).foregroundStyle(.secondary)
                Spacer()
                Button {
                    length = clip.duration
                    trim = true
                } label: {
                    Label(String(format: "%.2f 秒", clip.duration), systemImage: "timer")
                }.buttonStyle(.plain).foregroundStyle(Color.pale).help("调整片段时长")
                .popover(isPresented: $trim) {
                    VStack(alignment: .leading, spacing: 14) {
                        Text(clip.kind == "image" ? "图片停留时间" : "缩短片段尾部").font(.headline)
                        HStack {
                            TextField("时长", value: $length, format: .number.precision(.fractionLength(0...3)))
                                .frame(width: 85).textFieldStyle(.roundedBorder)
                            Text("秒")
                            Stepper("调整时长", value: $length, in: min(1.0 / 30, limit)...limit, step: 0.5).labelsHidden()
                        }
                        if clip.kind == "audio", pictureEnd > clip.start, pictureEnd < clip.end {
                            Button("对齐画面结尾") { length = pictureEnd - clip.start }
                        }
                        HStack {
                            Button("取消") { trim = false }
                            Button("应用") {
                                trim = false
                                editor.edit(.trimEnd(clip, length))
                            }.keyboardShortcut(.defaultAction)
                                .disabled(!length.isFinite || length < 1.0 / 30 || length > limit || length == clip.duration)
                        }
                    }.padding(18)
                }
            }.font(.callout)
            Text(source.name).lineLimit(1).truncationMode(.middle).fontWeight(.medium)
            if clip.kind != "image" {
                Text("原片  \(timecode(clip.sourceStart)) – \(timecode(clip.sourceStart + clip.duration))")
                    .font(.system(size: 11).monospacedDigit()).foregroundStyle(.secondary)
            } else {
                Text(verbatim: "\(source.width ?? 0) × \(source.height ?? 0)   ·   点击时长调整停留时间")
                    .font(.caption).foregroundStyle(.secondary)
            }
            if source.audible {
                HStack(spacing: 9) {
                    Button { editor.edit(.mute(clip)) } label: {
                        Image(systemName: clip.muted == true ? "speaker.slash.fill" : "speaker.wave.2.fill").frame(width: 18)
                    }.buttonStyle(.plain).help(clip.muted == true ? "恢复声音" : "静音")
                    Slider(value: $volume, in: 0...1, step: 0.01) { Text("音量") } onEditingChanged: { active in
                        if !active && abs(volume - (clip.volume ?? 1)) > 0.001 { editor.edit(.volume(clip, volume)) }
                    }.labelsHidden().disabled(clip.muted == true)
                    Text("\(Int((volume * 100).rounded()))%").font(.caption.monospacedDigit()).frame(width: 34)
                }
            }
        }.onAppear { volume = clip.volume ?? 1 }
    }
}

struct TimelineView: View {
    @ObservedObject var editor: Editor
    @ObservedObject var playback: Playback
    let state: Snapshot
    @State private var confirm = false
    private var pictureEnd: Double { state.visualClips.last?.end ?? 0 }
    private var alignSound: Bool { pictureEnd > 0 && pictureEnd <= 30 && state.duration > pictureEnd }
    private var canSplit: Bool {
        let t = (playback.time * 30).rounded() / 30
        guard let clip = editor.selection else { return false }
        return t >= clip.start + 1.0 / 60 && t <= clip.end - 1.0 / 60
    }
    var body: some View {
        VStack(spacing: 8) {
            HStack(spacing: 6) {
                Text("时间线").fontWeight(.semibold)
                Text("\(state.clips.count) 段").font(.caption).foregroundStyle(.secondary)
                Divider().frame(height: 16).padding(.horizontal, 9)
                Tool("scissors", "在所选轨道分割  ⌘B") {
                    if let clip = editor.selection { editor.edit(.splitClip(clip, playback.time)) }
                }.disabled(!canSplit).keyboardShortcut("b")
                Tool("arrow.left", "片段前移") { editor.move(-1) }.disabled((editor.index ?? 0) <= 0)
                Tool("arrow.right", "片段后移") { editor.move(1) }
                    .disabled((editor.index ?? editor.lane.count) >= editor.lane.count - 1)
                Tool(editor.selection?.muted == true ? "speaker.slash" : "speaker.wave.2",
                     editor.selection?.muted == true ? "恢复声音" : "片段静音") {
                    if let clip = editor.selection { editor.edit(.mute(clip)) }
                }.disabled(editor.selection.flatMap { state.source($0)?.audible } != true)
                Tool("trash", "从时间线移除") {
                    if let clip = editor.selection { editor.edit(.remove(clip)) }
                }.disabled(editor.selection == nil).keyboardShortcut(.delete, modifiers: [])
                Spacer()
                Button { confirm = true } label: {
                    Label(alignSound ? "音轨对齐画面" : "剪到 30 秒", systemImage: "timer")
                }.buttonStyle(ActionStyle(height: 29)).disabled(!alignSound && pictureEnd <= 30)
                    .help(alignSound ? "裁掉画面结束后的声音" : "将超过 30 秒的画面按片段均分时长")
            }.frame(height: 32)
            HStack(spacing: 12) {
                VStack(spacing: 6) {
                    Color.clear.frame(height: 15)
                    Image(systemName: "film").foregroundStyle(Color.pale).frame(height: 52).help("画面轨")
                    Image(systemName: "waveform").foregroundStyle(.mint).frame(height: 39).help("独立音轨")
                }.frame(width: 22)
                track.frame(height: 118)
            }
        }
        .padding(.horizontal, 17).padding(.top, 10).padding(.bottom, 15)
        .background(Color.panel, in: RoundedRectangle(cornerRadius: 13))
        .alert(alignSound ? "将音轨裁至画面结尾？" : "将草稿缩短到 30 秒？", isPresented: $confirm) {
            Button("取消", role: .cancel) {}
            Button(alignSound ? "对齐结尾" : "剪到 30 秒") { editor.edit(.shorten) }
        } message: {
            Text(alignSound ? "保留所有画面，移除画面结束后的声音。可一次撤销。" :
                 "保留每个画面片段的开头，平均分配时长。独立音轨只保留前 30 秒。可一次撤销。")
        }
    }

    private var track: some View {
        GeometryReader { area in
            let scale = area.size.width / max(state.duration, 0.001)
            let count = max(1, Int(area.size.width / 86))
            let step = max(1, Int(ceil(state.duration / Double(count))))
            ZStack(alignment: .topLeading) {
                Color.clear
                ForEach(0...count, id: \.self) { tick in
                    let seconds = Double(tick * step)
                    if seconds * scale + 48 < area.size.width {
                        Text(String(format: "%02d:%02d", Int(seconds) / 60, Int(seconds) % 60))
                            .font(.system(size: 10, design: .monospaced)).foregroundStyle(.secondary)
                            .offset(x: seconds * scale + 3, y: 2)
                    }
                }
                lane(state.visualClips, audio: false, scale: scale).offset(y: 21)
                lane(state.audioClips, audio: true, scale: scale).offset(y: 79)
                if editor.showDive { DiveTimelineMark(session:editor.dive,scale:scale,duration:state.duration) }
                let x = playback.time * scale
                Rectangle().fill(.white).frame(width: 1.5, height: area.size.height).offset(x: x - 0.75)
                RoundedRectangle(cornerRadius: 2).fill(.white).frame(width: 9, height: 8).offset(x: x - 4.5)
            }
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).onChanged { point in
                let audio = point.location.y > 76
                if point.location.y >= 20 && (audio ? state.audioClips : state.visualClips).isEmpty { return }
                editor.seek(point.location.x / scale, audio: point.location.y < 20 ? nil : audio)
            })
            .accessibilityElement(children: .contain)
            .accessibilityLabel("播放头")
            .accessibilityValue(timecode(playback.time))
            .accessibilityAdjustableAction { direction in
                switch direction {
                case .increment: editor.seek(playback.time + 1.0 / 30)
                case .decrement: editor.seek(playback.time - 1.0 / 30)
                @unknown default: break
                }
            }
        }
    }

    private func lane(_ clips: [Clip], audio: Bool, scale: CGFloat) -> some View {
        let height = audio ? 39.0 : 52.0
        return ZStack(alignment: .leading) {
            RoundedRectangle(cornerRadius: 7).fill(.black.opacity(0.21)).frame(height: height)
            if clips.isEmpty {
                Text(audio ? "导入音频后在此叠加" : "在素材库添加视频或图片")
                    .foregroundStyle(.secondary).font(.caption).padding(.leading, 14)
            }
            ForEach(clips) { clip in
                if let source = state.source(clip) {
                    let width = max(1, clip.duration * scale - 2)
                    ClipBlock(clip: clip, source: source, active: editor.selected == clip.id, width: width)
                        .frame(width: width, height: height)
                        .offset(x: clip.start * scale + 1)
                }
            }
        }
    }
}

private struct ClipBlock: View {
    let clip: Clip
    let source: Source
    let active: Bool
    let width: CGFloat
    private var sound: Bool { clip.kind == "audio" }
    var body: some View {
        HStack(spacing: 8) {
            if width > 52 {
                if sound {
                    Image(systemName: "waveform").foregroundStyle(Color.mint).padding(.leading, 10)
                } else {
                    Thumbnail(source: source, at: clip.sourceStart).frame(width: 43)
                }
            }
            if width > 99 {
                Text(source.name).fontWeight(.medium).lineLimit(1)
            }
            Spacer(minLength: 0)
            if width > 210 {
                Text(timecode(clip.duration)).font(.system(size: 10, design: .monospaced)).opacity(0.75)
            }
            if width > 80 && clip.muted == true {
                Image(systemName: "speaker.slash.fill").font(.caption)
            }
        }
        .padding(.trailing, width > 70 ? 9 : 0)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background((sound ? Color.mint : .accent).opacity(active ? 0.41 : 0.22))
        .clipShape(RoundedRectangle(cornerRadius: 7))
        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(
            active ? (sound ? Color.mint : .pale) : .rule, lineWidth: 1.5))
        .accessibilityLabel(source.name)
    }
}
