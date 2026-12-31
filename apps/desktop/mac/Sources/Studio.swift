import SwiftUI
import AVFoundation

extension Color {
    static let ink = Color(red: 0.050, green: 0.057, blue: 0.071)
    static let panel = Color(red: 0.088, green: 0.098, blue: 0.122)
    static let accent = Color(red: 0.02, green: 0.405, blue: 1)
    static let pale = Color(red: 0.43, green: 0.69, blue: 1)
    static let rule = Color.white.opacity(0.09)
}

struct Logo: View {
    var size: CGFloat
    static let original = Bundle.main.url(forResource: "Logo", withExtension: "png").flatMap(NSImage.init(contentsOf:))
    var body: some View {
        if let image = Self.original {
            Image(nsImage: image).resizable().scaledToFit().frame(width: size, height: size)
                .accessibilityHidden(true)
        }
    }
}

struct ActionStyle: ButtonStyle {
    var prominent = false
    var height: CGFloat = 32
    @Environment(\.isEnabled) private var available
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.font(.system(size: 13, weight: .medium))
            .padding(.horizontal, height * 0.45).frame(height: height)
            .foregroundStyle(.white)
            .background(prominent ? Color.accent : .white.opacity(0.085), in: RoundedRectangle(cornerRadius: height * 0.26))
            .opacity(available ? (configuration.isPressed ? 0.72 : 1) : 0.34)
            .contentShape(Rectangle())
    }
}

struct Tool: View {
    let symbol, help: String
    let action: () -> Void
    @State private var hovering = false
    init(_ symbol: String, _ help: String, action: @escaping () -> Void) {
        self.symbol = symbol
        self.help = help
        self.action = action
    }
    var body: some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 14, weight: .medium))
                .frame(width: 31, height: 30).contentShape(Rectangle())
                .background(.white.opacity(hovering ? 0.09 : 0), in: RoundedRectangle(cornerRadius: 7))
        }
        .buttonStyle(.plain).help(help).accessibilityLabel(help)
        .onHover { hovering = $0 }
    }
}

struct Studio: View {
    @ObservedObject var editor: Editor
    @State private var targeted = false
    var body: some View {
        ZStack {
            Color.ink.ignoresSafeArea()
            Group {
                if let state = editor.state {
                    if let story = editor.story, !editor.storyManual {
                        StoryDesk(editor:editor,story:story,account:editor.account).id(story.folder)
                    } else {
                        Workspace(editor: editor, playback: editor.playback, state: state)
                    }
                } else {
                    Welcome(editor: editor)
                }
            }
            .disabled(editor.isBusy || editor.analysis != nil)
            if targeted {
                RoundedRectangle(cornerRadius: 18).fill(Color.accent.opacity(0.14))
                    .stroke(Color.pale, lineWidth: 2).padding(10).allowsHitTesting(false)
            }
            if let label = editor.busy {
                Color.black.opacity(0.38).ignoresSafeArea()
                VStack(spacing: 16) {
                    if let p = editor.progress {
                        Text("\(label)  \(Int(p * 100))%").monospacedDigit()
                        ProgressView(value: p).frame(width: 210)
                        Button("取消导出") { editor.cancel() }.buttonStyle(ActionStyle())
                    } else {
                        ProgressView().controlSize(.small)
                        Text(label)
                        if editor.showDive && label.contains("Dive") {
                            Button("停止后续操作") { editor.dive.pause() }.buttonStyle(ActionStyle())
                        }
                    }
                }
                .padding(28).background(.regularMaterial, in: RoundedRectangle(cornerRadius: 18))
            }
        }
        .frame(minWidth: 910, minHeight: 610)
        .onDisappear { if editor.showDive { editor.toggleDive() } }
        .onReceive(NSWorkspace.shared.notificationCenter.publisher(for:NSWorkspace.sessionDidResignActiveNotification)) { _ in
            if editor.showDive { editor.dive.pause() }
        }
        .onReceive(NSWorkspace.shared.notificationCenter.publisher(for:NSWorkspace.screensDidSleepNotification)) { _ in
            if editor.showDive { editor.dive.pause() }
        }
        .onReceive(NSWorkspace.shared.notificationCenter.publisher(for:NSWorkspace.willSleepNotification)) { _ in
            if editor.showDive { editor.dive.pause() }
        }
        .onReceive(DistributedNotificationCenter.default().publisher(for:Notification.Name("com.apple.screenIsLocked"))) { _ in
            if editor.showDive { editor.dive.pause() }
        }
        .tint(.accent)
        .sheet(isPresented: $editor.settings) { ModelSettings(account: editor.account) }
        .sheet(item: $editor.analysis) { target in
            AnalysisSheet(target: target, account: editor.account) { seconds in
                if let clip = target.clip {
                    editor.seek(clip.start + max(0, seconds - clip.sourceStart), audio: clip.kind == "audio")
                }
            }.preferredColorScheme(.dark)
        }
        .dropDestination(for: URL.self, action: { urls, _ in
            guard !editor.isBusy, !urls.isEmpty else { return false }
            editor.add(urls)
            return true
        }, isTargeted: { targeted = $0 })
        .alert("未能完成操作", isPresented: Binding(get: { editor.problem != nil }, set: { if !$0 { editor.problem = nil } })) {
            Button("好") { editor.problem = nil }
        } message: { Text(editor.problem ?? "") }
    }
}

private struct Welcome: View {
    @ObservedObject var editor: Editor
    var body: some View {
        HStack(spacing: 0) {
            ZStack {
                RadialGradient(colors: [.accent.opacity(0.19), .ink.opacity(0)], center: UnitPoint(x: 0.5, y: 0.36),
                               startRadius: 0, endRadius: 440).ignoresSafeArea()
                Canvas { context, size in
                    let step = 24.0
                    for x in stride(from: 0.0, to: size.width, by: step) {
                        for y in stride(from: 0.0, to: size.height, by: step) {
                            let distance = hypot(x - size.width / 2, y - size.height * 0.40)
                            let fade = max(0, min(1, (distance - 165) / 100)) * max(0, 1 - distance / 680)
                            context.fill(Path(ellipseIn: CGRect(x: x, y: y, width: 1.4, height: 1.4)),
                                         with: .color(.white.opacity(0.18 * fade)))
                        }
                    }
                }.ignoresSafeArea().accessibilityHidden(true)
                VStack(spacing: 0) {
                    Logo(size: 118).shadow(color: .accent.opacity(0.30), radius: 30, y: 12)
                    Text("vite-cut").font(.system(size: 42, weight: .bold, design: .rounded)).tracking(-1.5)
                    Text(editor.storyEnabled ? "ALPHA  0.6.1    /    编剧与剪辑" : "ALPHA  0.5    /    导演台").font(.system(size: 11, weight:.semibold)).tracking(1.2)
                        .foregroundStyle(Color.pale).padding(.top, 9)
                    if editor.storyEnabled {
                        Text("选个故事，剩下的交给剪辑。").font(.title3).padding(.top,34)
                        Text("导入后自动在本机审片，再选故事方向。").foregroundStyle(.secondary).padding(.top,8)
                    } else {
                    HStack(spacing: 4) {
                        ForEach(CanvasFormat.allCases) { option in
                            let active = editor.format == option
                            Button {
                                editor.format = option
                            } label: {
                                HStack(spacing: 7) {
                                    RoundedRectangle(cornerRadius: 2).stroke(lineWidth: 1.4)
                                        .frame(width: option == .portrait ? 9 : 15, height: option == .landscape ? 9 : 15)
                                    Text(option.title)
                                    Text(option.rawValue).foregroundStyle(active ? Color.pale : .secondary)
                                }
                                .font(.system(size: 12, weight: .medium))
                                .frame(width: 111, height: 36)
                                .background(.white.opacity(active ? 0.105 : 0), in: RoundedRectangle(cornerRadius: 8))
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain).help("\(option.width) × \(option.height)  ·  30 fps")
                            .accessibilityAddTraits(active ? .isSelected : [])
                        }
                    }
                    .padding(4).background(.black.opacity(0.25), in: RoundedRectangle(cornerRadius: 12))
                    .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color.rule))
                    .padding(.top, 46)
                    }
                    Button(action: editor.chooseMedia) {
                        HStack(spacing: 9) {
                            Image(systemName: "plus")
                            Text(editor.storyEnabled ? "导入素材，开始编剧" : "导入素材").font(.system(size: 15, weight: .semibold))
                            Spacer()
                            Text("⌘ I").font(.system(size: 12, weight: .medium)).opacity(0.76)
                        }.frame(width: 306)
                    }
                    .buttonStyle(ActionStyle(prominent: true, height: 48)).padding(.top, 15)
                    Text("或将视频、图片和音频拖到窗口中")
                        .font(.system(size: 12)).foregroundStyle(.secondary).padding(.top, 17)
                    if editor.storyEnabled {
                        Button("打开旧版草稿副本…   ⌘ O") { editor.openDirectorDraft() }
                            .buttonStyle(.plain).foregroundStyle(Color.pale).padding(.top,16)
                    }
                    Button { editor.settings = true } label: {
                        Label("模型设置", systemImage:"slider.horizontal.3")
                    }.buttonStyle(.plain).foregroundStyle(Color.pale).padding(.top, 16)
                }.offset(y: -18)
                VStack {
                    Spacer()
                    Label("本机剪辑，使用 OpenAI 前由你确认发送内容", systemImage: "lock")
                        .font(.system(size: 11)).foregroundStyle(.secondary).padding(.bottom, 25)
                }
            }.frame(maxWidth: .infinity)
            if !editor.recent.isEmpty {
                VStack(alignment: .leading, spacing: 15) {
                    Text("最近草稿").font(.title3.weight(.semibold)).padding(.horizontal, 12)
                    ScrollView {
                        LazyVStack(spacing: 8) {
                            ForEach(editor.recent) { item in
                                Button { editor.open(item) } label: {
                                    HStack(spacing: 13) {
                                        Image(systemName: "film").font(.title3).foregroundStyle(Color.pale)
                                            .frame(width: 38, height: 40)
                                            .background(Color.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
                                        VStack(alignment: .leading, spacing: 5) {
                                            Text(item.title).lineLimit(1).fontWeight(.medium)
                                            Text(item.modified.formatted(date: .abbreviated, time: .shortened))
                                                .foregroundStyle(.secondary).font(.caption)
                                        }
                                        Spacer()
                                        Image(systemName: "chevron.right").foregroundStyle(.secondary)
                                    }
                                    .padding(12).background(Color.white.opacity(0.035), in: RoundedRectangle(cornerRadius: 12))
                                }.buttonStyle(.plain)
                                .contextMenu {
                                    Button("在访达中显示") { NSWorkspace.shared.activateFileViewerSelecting([item.id]) }
                                }
                            }
                        }
                    }
                }.padding(.horizontal, 24).padding(.vertical, 44).frame(width: 323)
                .background(Color.panel.ignoresSafeArea())
            }
        }
    }
}

private struct Workspace: View {
    @ObservedObject var editor: Editor
    @ObservedObject var playback: Playback
    let state: Snapshot
    private var simple: Bool { editor.storyTrial != nil && !editor.storyManual }
    @State private var renaming = false
    @State private var report = false
    @State private var name = ""
    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Button { editor.home() } label: {
                    HStack(spacing: 5) {
                        Logo(size: 31)
                        Text("vite-cut").font(.system(size: 18, weight: .bold, design: .rounded)).tracking(-0.6)
                    }
                }.buttonStyle(.plain).help("返回最近草稿")
                Divider().frame(height: 17).padding(.horizontal, 8)
                Button {
                    name = editor.title
                    renaming = true
                } label: {
                    HStack(spacing: 7) {
                        Text(editor.title).lineLimit(1).fontWeight(.semibold)
                        Image(systemName: "pencil").foregroundStyle(.secondary)
                    }
                }.buttonStyle(.plain).help("重命名草稿")
                Image(systemName: "checkmark.circle").foregroundStyle(.secondary).help("已保存到本机")
                Spacer()
                if editor.storyEnabled {
                    Picker("工作区",selection:Binding(get:{ false },set:{ if $0 { editor.storyWriting() } })) {
                        Text("①  编剧").tag(true)
                        Text("②  剪辑").tag(false)
                    }.labelsHidden().pickerStyle(.segmented).frame(width:210)
                    if editor.storyManual {
                        Button("退出精细剪辑") { editor.exitManualCut() }.buttonStyle(ActionStyle(height:30))
                    }
                } else {
                if editor.trial != nil {
                    Button { playback.pause(); report = true } label: {
                        Label("试剪记录",systemImage:"list.bullet.rectangle")
                    }.buttonStyle(.plain).foregroundStyle(Color.pale).fixedSize()
                } else if let parent = editor.parentDraft {
                    Button { editor.open(parent, director:true) } label: {
                        Label("回到原方案", systemImage:"arrow.uturn.left")
                    }.buttonStyle(.plain).foregroundStyle(Color.pale).fixedSize()
                }
                Picker("工作区", selection:Binding(get:{ editor.showDirector }, set:{ value in
                    playback.pause()
                    editor.showDirector = value
                })) {
                    Text("导演台").tag(true)
                    Text("时间线").tag(false)
                }.labelsHidden().pickerStyle(.segmented).frame(width:166)
                }
                Spacer()
                if !simple && editor.diveEnabled {
                    Button { editor.toggleDive() } label: {
                        Label(editor.storyEnabled ? "剪辑助手" : "Dive",systemImage:"viewfinder")
                    }.buttonStyle(ActionStyle(prominent:editor.showDive,height:29)).fixedSize()
                }
                if !simple { Tool("slider.horizontal.3", "模型设置  ⌘,") { editor.settings = true } }
                if !editor.showDirector {
                if let url = editor.output {
                    Tool("folder", "在访达中查看成片") { NSWorkspace.shared.activateFileViewerSelecting([url]) }
                }
                if !simple {
                Button {
                    if let clip = editor.selection, let item = state.source(clip) { editor.analyze(item, clip: clip) }
                } label: { Label("素材理解", systemImage: "sparkles") }
                    .buttonStyle(ActionStyle()).disabled(editor.selection == nil)
                    .help("使用 OpenAI 分析所选片段")
                Tool("arrow.uturn.backward", "撤销  ⌘Z") { editor.edit(.undo) }.disabled(!state.canUndo)
                Tool("arrow.uturn.forward", "重做  ⇧⌘Z") { editor.edit(.redo) }.disabled(!state.canRedo)
                }
                Button { editor.exportVideo() } label: {
                    Label("导出", systemImage: "square.and.arrow.up")
                }.buttonStyle(ActionStyle(prominent: true)).disabled(state.clips.isEmpty).padding(.leading, 7)
                } else {
                    Button(action:editor.chooseMedia) { Label("导入素材",systemImage:"plus") }.buttonStyle(ActionStyle())
                }
            }
            .padding(.horizontal, 20).frame(height: 55)
            .sheet(isPresented:$report) {
                if let record = editor.trial { TrialReport(editor:editor,record:record) }
            }
            .alert("重命名草稿", isPresented: $renaming) {
                TextField("草稿名称", text: $name)
                Button("取消", role: .cancel) {}
                Button("保存") { editor.rename(name) }
            }
            if simple, let trial = editor.storyTrial {
                HStack(spacing:12) {
                    StoryReview(editor:editor,session:editor.dive,playback:playback,trial:trial,state:state)
                        .id(editor.draft?.root)
                    viewer
                }.padding(.horizontal,12).padding(.bottom,12)
            } else if editor.showDirector, let board = editor.board {
                DirectorDesk(editor:editor, board:board, account:editor.account)
                    .id(board.folder).padding(.horizontal,12).padding(.bottom,12)
            } else {
            HStack(spacing: 10) {
                if editor.showDive { DivePanel(editor:editor) }
                else { Library(editor: editor, state: state).frame(width: 272) }
                viewer
            }.padding(.horizontal, 12)
            TimelineView(editor: editor, playback: playback, state: state).padding(.horizontal, 12).padding(.vertical, 10)
            }
        }
    }

    private var viewer: some View {
        VStack(spacing: 0) {
            HStack {
                Text("预览").fontWeight(.semibold)
                Spacer()
                Text(verbatim: "\(state.project.width) × \(state.project.height)   ·   30 fps")
                    .font(.caption).foregroundStyle(.secondary)
            }.padding(.horizontal, 17).frame(height: 41)
            ZStack {
                Color.black.opacity(0.43)
                if let error = playback.errorMessage {
                    Text(error).foregroundStyle(.secondary).multilineTextAlignment(.center).padding()
                } else if state.clips.isEmpty {
                    Text("点击素材旁的 ＋ 添加片段").foregroundStyle(.secondary)
                } else if state.visualClips.isEmpty || (playback.time >= (state.visualClips.last?.end ?? 0)
                            && state.duration > (state.visualClips.last?.end ?? 0)) {
                    VStack(spacing: 10) {
                        Image(systemName: "waveform").font(.system(size: 40, weight: .light)).foregroundStyle(Color.mint)
                        if let clip = editor.clip(at: playback.time, audio: true), let source = state.source(clip) {
                            Text(source.name).font(.headline).lineLimit(1).truncationMode(.middle)
                        }
                        Text("此处只有声音，导出时画面为黑色").font(.caption).foregroundStyle(.secondary)
                    }.padding().onTapGesture { playback.toggle() }
                } else {
                    PlayerSurface(player: playback.player)
                        .overlay {
                            if editor.showDive && !simple { DiveVideoMark(session:editor.dive,capture:editor.dive.capture) }
                        }
                        .aspectRatio(state.format.size, contentMode: .fit)
                        .onTapGesture { playback.toggle() }
                }
                if simple, !playback.isPlaying, playback.duration > 0, playback.time >= playback.duration,
                   playback.errorMessage == nil {
                    Color.black.opacity(0.63)
                    VStack(spacing:14) {
                        Image(systemName:"checkmark.circle").font(.system(size:32)).foregroundStyle(Color.mint)
                        Text("这一版播完了").font(.title2.bold())
                        Text("\(state.visualClips.count) 段画面  ·  " + storyTime(state.duration) + "  ·  " + state.format.title)
                            .foregroundStyle(.secondary)
                        HStack {
                            Button("再看一遍") { editor.seek(0,audio:false); playback.toggle() }.buttonStyle(ActionStyle())
                            Button("导出这一版") { editor.exportVideo() }.buttonStyle(ActionStyle(prominent:true))
                        }
                    }.padding(25).background(Color.panel,in:RoundedRectangle(cornerRadius:16))
                }
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
            if simple {
                Slider(value:Binding(get:{ min(playback.time,state.duration) },set:{ editor.seek($0,audio:false) }),
                       in:0...max(state.duration,0.01))
                    .padding(.horizontal,16).padding(.top,9).accessibilityLabel("播放位置")
            }
            HStack(spacing: 10) {
                Text(simple ? storyTime(playback.time) : timecode(playback.time)).foregroundStyle(Color.pale)
                Text("/  " + (simple ? storyTime(state.duration) : timecode(state.duration))).foregroundStyle(.secondary)
                Spacer()
                Text(state.format.rawValue).foregroundStyle(.secondary)
            }
            .font(.system(size: 12, design: .monospaced)).padding(.horizontal, 17).frame(height: 51)
            .overlay {
                HStack(spacing: 14) {
                    Tool("backward.end.fill", "上一段") {
                        editor.seek(editor.lane.last { $0.start < playback.time - 0.05 }?.start ?? 0)
                    }
                    Tool(playback.isPlaying ? "pause.fill" : "play.fill", "播放或暂停  空格") { playback.toggle() }
                        .keyboardShortcut(.space, modifiers: []).disabled(playback.errorMessage != nil)
                    Tool("forward.end.fill", "下一段") {
                        editor.seek(editor.lane.first { $0.start > playback.time + 0.001 }?.start ?? state.duration)
                    }
                }.disabled(state.clips.isEmpty)
            }
        }.background(Color.panel, in: RoundedRectangle(cornerRadius: 13))
    }
}
