import SwiftUI
import AVFoundation

private let storyMint = Color(red:0.42,green:0.86,blue:0.75)

func storyTime(_ seconds: Double) -> String {
    let t = Int(max(0,seconds) * 10)
    let h = t / 36000
    let base = (h > 0 ? String(format:"%d:",h) : "") + String(format:"%02d:%02d",t/600%60,t/10%60)
    return t % 10 == 0 ? base : base + "." + String(t % 10)
}

private func secondsLabel(_ frames: Int) -> String {
    frames % 30 == 0 ? "\(frames/30) 秒" : String(format:"%.1f 秒",Double(frames)/30)
}

private func stageLabel(_ index: Int, count: Int) -> String {
    if count == 1 { return "主画面" }
    if index == 0 { return "开场" }
    if index == count-1 { return "收尾" }
    if index == count-2 { return "重点" }
    return "展开"
}

struct StoryDesk: View {
    @ObservedObject var editor: Editor
    @ObservedObject var story: StorySession
    @ObservedObject var account: ModelAccount
    @State private var scope = false
    @State private var replacing = false
    @State private var omit = false
    @State private var focus = 0
    @State private var preview: StoryMoment?
    @State private var prompt = false
    @State private var script = false

    var body: some View {
        VStack(spacing:0) {
            bar
            Divider()
            if story.working {
                processing
            } else if editor.showDirector {
                if story.ready, let selected = story.selected { writing(selected) }
                else { empty }
            } else if let selection = story.confirmed {
                StorySetup(editor:editor,story:story,selection:selection)
            } else {
                VStack(spacing:14) {
                    Image(systemName:"text.book.closed").font(.system(size:33)).foregroundStyle(Color.pale)
                    Text("先选一个故事方向").font(.title2.bold())
                    Text("确认后，这里会按故事安排画面和声音。").foregroundStyle(.secondary)
                    Button("去编剧选故事") { editor.showDirector = true }.buttonStyle(ActionStyle(prominent:true))
                    Button("直接手动剪辑") { editor.showManualCut() }.buttonStyle(.plain).foregroundStyle(Color.pale)
                }.frame(maxHeight:.infinity)
            }
        }
        .task(id:editor.isBusy) { if !editor.isBusy { story.start() } }
        .alert("从这个故事中去掉这一段？",isPresented:$omit) {
            Button("取消",role:.cancel) {}
            Button("去掉这一段") {
                story.omit(focus)
                focus = max(0,min(focus,(story.selected?.beats.count ?? 1)-1))
            }
        } message: {
            Text("本机会按剩余画面重新写稿，替换当前改稿。可撤销这次调整，已生成的版本不受影响。")
        }
        .sheet(isPresented:$script) {
            if let option = story.selected { StoryReader(story:story,option:option) }
        }
        .sheet(isPresented:$scope) { StoryScope(story:story) }
        .sheet(isPresented:$replacing) { StorySwap(story:story,index:focus) }
        .sheet(item:$preview) { m in
            if let source = story.source(m) { StoryPreview(source:source,moment:m,hash:story.fingerprints[m.sourceID]) }
        }
        .sheet(item:$story.packet) { packet in
            StoryPacketPreview(packet:packet) { story.send(packet,account:account) }
        }
        .onChange(of:story.options) { _,_ in focus = 0 }
        .onChange(of:story.author) { _,_ in if story.author != "本机整理" { prompt = false } }
    }

    private var bar: some View {
        HStack(spacing:12) {
            Button { editor.home() } label: {
                HStack(spacing:6) { Logo(size:30); Text("vite-cut").font(.system(size:18,weight:.bold,design:.rounded)) }
            }.buttonStyle(.plain).help("返回最近草稿")
            Divider().frame(height:17)
            Text(editor.title).fontWeight(.medium).lineLimit(1).truncationMode(.middle).frame(maxWidth:165,alignment:.leading)
            Spacer()
            if editor.showDirector {
                Button { scope = true } label: {
                    Label("素材范围 · \(story.scope.count)",systemImage:"square.stack")
                }.buttonStyle(.plain)
                Button { editor.chooseMedia() } label: { Label("添加素材",systemImage:"plus") }
                    .buttonStyle(ActionStyle(height:30))
            }
            Menu {
                Button("精细剪辑原稿") { editor.showManualCut() }
                Button("模型设置…") { editor.settings = true }
            } label: { Image(systemName:"ellipsis.circle").font(.title3) }
                .menuStyle(.borderlessButton).fixedSize().help("更多工具")
        }
        .padding(.horizontal,20).frame(height:58)
        .overlay {
            Picker("工作区",selection:$editor.showDirector) {
                Text("①  编剧").tag(true)
                Text("②  剪辑").tag(false)
            }.labelsHidden().pickerStyle(.segmented).frame(width:210)
        }.disabled(story.working)
    }

    private var processing: some View {
        VStack(spacing:16) {
            Image(systemName:"rectangle.stack.badge.play.fill").font(.system(size:36)).foregroundStyle(Color.pale)
            Text(story.stage).font(.title3.weight(.medium)).lineLimit(1).truncationMode(.middle)
            if story.progress > 0 { ProgressView(value:story.progress).tint(storyMint) }
            else { ProgressView().controlSize(.small) }
            Text(story.moments.isEmpty ? "先找画面变化和原声，完成后就能选故事。" : "完成后可比较不同的讲法，原稿保持不变。")
                .foregroundStyle(.secondary)
            Button("停止") { story.stop() }.buttonStyle(ActionStyle())
        }.frame(width:420).frame(maxHeight:.infinity)
    }

    private var empty: some View {
        VStack(spacing:16) {
            Image(systemName:"film.stack").font(.largeTitle).foregroundStyle(Color.pale)
            Text("准备故事素材").font(.title2.bold())
            if !story.message.isEmpty { Text(story.message).multilineTextAlignment(.center).foregroundStyle(.secondary) }
            HStack {
                Button("调整素材范围") { scope = true }
                Button("继续审片") { story.scan(story.scope,transcribe:story.transcribe) }
                    .buttonStyle(ActionStyle(prominent:true))
            }.buttonStyle(ActionStyle())
        }.frame(width:470).frame(maxHeight:.infinity)
    }

    private func writing(_ choice: StoryOption) -> some View {
        VStack(spacing:0) {
            ScrollView {
                VStack(alignment:.leading,spacing:18) {
                    HStack(alignment:.center) {
                        VStack(alignment:.leading,spacing:5) {
                            Text("想怎么讲这个故事？").font(.system(size:25,weight:.bold))
                            Text("已审看 \(story.reads.count) 项素材  ·  找到 \(story.moments.count) 个画面片段  ·  " + choice.byline(story.author))
                                .font(.callout).foregroundStyle(.secondary)
                        }
                        Spacer()
                        if story.author != "本机整理" {
                            Button("看本机方案") { story.useLocal(); focus = 0 }.buttonStyle(.plain).foregroundStyle(Color.pale)
                        } else if story.canReturnToModel {
                            Button("回到 AI 方案") { story.returnToModel(); focus = 0 }.buttonStyle(.plain).foregroundStyle(Color.pale)
                        }
                        Button { withAnimation(.easeInOut(duration:0.15)) { prompt.toggle() } } label: {
                            Label(prompt ? "收起创作要求" : "让 AI 构思故事",systemImage:"sparkles")
                        }.buttonStyle(ActionStyle(height:32))
                    }
                    if prompt { creativeBrief }
                    if !story.message.isEmpty {
                        Label(story.message,systemImage:"info.circle").foregroundStyle(.orange).fixedSize(horizontal:false,vertical:true)
                    }
                    HStack(alignment:.top,spacing:12) {
                        ForEach(Array(story.options.enumerated()),id:\.element.id) { i,option in
                            optionCard(option,i,active:choice.id == option.id)
                        }
                    }
                    if let draft = choice.draft {
                        HStack(spacing:16) {
                            VStack(alignment:.leading,spacing:5) {
                                Text(draft.question).font(.headline).lineLimit(2).help(draft.question)
                                Text(draft.synopsis).foregroundStyle(.secondary).lineLimit(2).lineSpacing(2).help(draft.synopsis)
                            }.frame(maxWidth:.infinity,alignment:.leading)
                        }.padding(14).background(Color.panel,in:RoundedRectangle(cornerRadius:12))
                    }
                    HStack {
                        Text(story.custom ? "我的改稿" : "故事顺序").font(.headline)
                        if story.previousWriting != nil {
                            Button("撤销这次调整") { story.undoWriting(); focus = 0 }.buttonStyle(.plain).foregroundStyle(Color.pale)
                        }
                        if story.custom {
                            Button("恢复原方案") { story.restoreOriginal(); focus = 0 }.buttonStyle(.plain).foregroundStyle(Color.pale)
                        }
                        Spacer()
                        Text("点选画面，回看或替换这一场").font(.caption).foregroundStyle(.secondary)
                    }
                    HStack(spacing:10) {
                        ForEach(Array(choice.beats.enumerated()),id:\.element.id) { i,beat in
                            if let m = story.moment(beat.id) {
                                Button { focus = i } label: {
                                    VStack(alignment:.leading,spacing:7) {
                                        StoryImage(moment:m).frame(height:96)
                                            .overlay(alignment:.topLeading) {
                                                Text(stageLabel(i,count:choice.beats.count)).font(.caption.weight(.medium))
                                                    .padding(.horizontal,7).padding(.vertical,3)
                                                    .background(Color.black.opacity(0.7),in:Capsule()).padding(7)
                                            }
                                            .overlay(alignment:.bottomTrailing) {
                                                if !m.speech.isEmpty {
                                                    Image(systemName:"waveform").foregroundStyle(storyMint).padding(5)
                                                        .background(Color.black.opacity(0.75),in:Circle()).padding(6)
                                                }
                                            }
                                            .clipShape(RoundedRectangle(cornerRadius:10))
                                            .overlay(RoundedRectangle(cornerRadius:10).stroke(i == focus ? Color.pale : Color.rule,lineWidth:i == focus ? 2:1))
                                        Text(beat.title).font(.callout.weight(.medium)).lineLimit(1)
                                            .foregroundStyle(i == focus ? Color.pale : .primary)
                                    }.frame(maxWidth:.infinity,alignment:.leading).contentShape(Rectangle())
                                }.buttonStyle(.plain).help(beat.title)
                            }
                        }
                    }
                    if choice.beats.indices.contains(focus), let m = story.moment(choice.beats[focus].id) {
                        detail(m,beat:choice.beats[focus])
                    }
                }.padding(.horizontal,26).padding(.vertical,17)
            }
            Divider()
            HStack {
                VStack(alignment:.leading,spacing:4) {
                    Text(choice.title).font(.headline).lineLimit(1)
                    Text("\(choice.beats.count) 个段落  ·  确认后可选时长和画幅，随时能回来改").foregroundStyle(.secondary).font(.callout)
                }
                Spacer()
                Button { script = true } label: {
                    Label("查看完整剧本",systemImage:"book")
                }.buttonStyle(ActionStyle(height:39)).fixedSize()
                Button("确认故事，进入剪辑  →") {
                    do { try story.confirm(); editor.showDirector = false }
                    catch { editor.problem = error.localizedDescription }
                }.buttonStyle(ActionStyle(prominent:true,height:39))
            }.padding(.horizontal,26).padding(.vertical,15).background(Color.panel)
        }
    }

    private func optionCard(_ option:StoryOption, _ i:Int, active:Bool) -> some View {
        Button {
            if !active { story.select(option); focus = 0 }
        } label: {
            VStack(alignment:.leading,spacing:8) {
                HStack {
                    Text(String(format:"方向  %02d",i+1) + "  ·  \(active ? story.selected?.beats.count ?? option.beats.count : option.beats.count) 场").font(.caption.weight(.medium))
                    Spacer()
                    if active { Label("已选",systemImage:"checkmark.circle.fill").font(.caption) }
                }.foregroundStyle(active ? Color.pale : .secondary)
                Text(active && story.custom ? (story.selected?.title ?? option.title) : option.title).font(.system(size:17,weight:.semibold)).lineLimit(1)
                Text(active && story.custom ? (story.selected?.summary ?? option.summary) : option.summary).font(.callout).lineSpacing(2).lineLimit(3)
                    .foregroundStyle(.secondary).frame(maxWidth:.infinity,alignment:.leading)
                Spacer(minLength:0)
            }.padding(15).frame(maxWidth:.infinity,minHeight:134,maxHeight:134,alignment:.topLeading)
                .background(active ? Color.accent.opacity(0.16):Color.panel,in:RoundedRectangle(cornerRadius:13))
                .overlay(RoundedRectangle(cornerRadius:13).stroke(active ? Color.pale : Color.rule,lineWidth:active ? 1.5:1))
                .contentShape(Rectangle())
        }.buttonStyle(.plain).help(option.title+"  "+option.summary)
    }

    private var creativeBrief: some View {
        VStack(alignment:.leading,spacing:11) {
            HStack {
                TextField("你想让谁看？希望他们记住什么？可以留空",text:$story.goal)
                    .textFieldStyle(.roundedBorder).onSubmit { story.save() }.onDisappear { story.save() }
                if account.ready {
                    Button("预览发送内容") { story.preview(account:account) }.buttonStyle(ActionStyle(prominent:true))
                } else {
                    Button(account.status) { editor.settings = true }.buttonStyle(ActionStyle())
                }
            }
            HStack(spacing:14) {
                Picker("方案",selection:$story.profile) {
                    Text("经济").tag(AnalysisProfile.economy)
                    Text("专业").tag(AnalysisProfile.professional)
                }.labelsHidden().pickerStyle(.segmented).frame(width:112)
                if story.reads.values.contains(where:{ !$0.transcript.isEmpty }) {
                    Toggle("附上转写节选",isOn:$story.shareWords).toggleStyle(.checkbox)
                }
                Text("确认后才发送给 OpenAI。创作要求只用于 AI 构思。")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }.padding(14).background(Color.panel,in:RoundedRectangle(cornerRadius:11))
    }

    private func detail(_ m:StoryMoment,beat:StoryBeat) -> some View {
        HStack(spacing:14) {
            VStack(alignment:.leading,spacing:5) {
                Text(beat.purpose).fontWeight(.medium).lineLimit(2).help(beat.purpose)
                if let s = story.source(m) {
                    Text(s.name+"  ·  "+m.sourceLabel+(m.speech.isEmpty ? "" : "  ·  疑似语音，保留原声"))
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                }
            }
            Spacer()
            Button(m.kind == "image" ? "查看照片":"回看原片") { preview = m }.buttonStyle(ActionStyle())
            Button("换这一段") { replacing = true }.buttonStyle(ActionStyle())
                .disabled(story.alternatives(for:focus).isEmpty)
                .help(!m.speech.isEmpty ? "这段含疑似语音，先回听再决定去留。" : "没有其他顺序合适的片段时，可添加新素材。")
            if (story.selected?.beats.count ?? 0) > 1 {
                Button("去掉这段") { omit = true }.buttonStyle(.plain).foregroundStyle(.secondary)
            }
        }.padding(14).background(Color.panel,in:RoundedRectangle(cornerRadius:12))
    }
}

private extension StoryMoment {
    var sourceLabel: String {
        kind == "image" ? "照片" : "原片 " + storyTime(Double(start)/30) + " – " + storyTime(Double(end)/30)
    }
}

struct StoryImage: View {
    let moment: StoryMoment
    var body: some View {
        Color.black.opacity(0.45).overlay {
            if let jpeg = moment.still?.jpeg, let image = NSImage(data:jpeg) {
                Image(nsImage:image).resizable().scaledToFit()
            } else { Image(systemName:"film").foregroundStyle(.secondary) }
        }.clipped()
    }
}

private struct StoryScope: View {
    @ObservedObject var story: StorySession
    @Environment(\.dismiss) private var dismiss
    @State private var ids: Set<String>
    @State private var words: Bool

    init(story: StorySession) {
        self.story = story
        _ids = State(initialValue:story.scope)
        _words = State(initialValue:story.transcribe)
    }

    var body: some View {
        VStack(alignment:.leading,spacing:15) {
            HStack {
                Text("用哪些素材讲故事？").font(.title2.bold())
                Spacer()
                Button(ids.count == story.sources.count ? "取消全选" : "全选") {
                    ids = ids.count == story.sources.count ? [] : Set(story.sources.map(\.id))
                }.buttonStyle(.plain).foregroundStyle(Color.pale)
            }
            ScrollView {
                LazyVStack(alignment:.leading,spacing:8) {
                    ForEach(story.sources) { s in
                        Toggle(isOn:Binding(get:{ ids.contains(s.id) },set:{ value in
                            if value { ids.insert(s.id) } else { ids.remove(s.id) }
                        })) {
                            HStack(spacing:12) {
                                Thumbnail(source:s,fit:true).frame(width:85,height:52).clipShape(RoundedRectangle(cornerRadius:6))
                                VStack(alignment:.leading,spacing:4) {
                                    Text(s.name).fontWeight(.medium).lineLimit(1).truncationMode(.middle)
                                    if let info = story.reads[s.id] {
                                        Text(info.evidence).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                                        if !info.transcript.isEmpty { Text(info.transcript).font(.caption).textSelection(.enabled) }
                                        if !info.warnings.isEmpty { Text(info.warnings.joined(separator:" ")).font(.caption).foregroundStyle(.orange) }
                                    } else { Text("本次未审看").font(.caption).foregroundStyle(.secondary) }
                                }
                                Spacer()
                            }.contentShape(Rectangle())
                        }.toggleStyle(.checkbox)
                        Divider()
                    }
                }
            }
            Toggle(story.canTranscribe ? "在本机转写语音" : "未找到本机转写模型",isOn:$words)
                .toggleStyle(.checkbox).disabled(!story.canTranscribe)
            Text("修改范围或转写设置后，需要重新选故事。已经生成的试剪会保留。").font(.callout).foregroundStyle(.secondary)
            HStack {
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
                Spacer()
                Button("审看 \(ids.count) 项素材") {
                    dismiss()
                    story.scan(ids,transcribe:words)
                }.buttonStyle(ActionStyle(prominent:true)).disabled(ids.isEmpty)
            }
        }.padding(22).frame(width:570,height:504)
    }
}

private struct StorySwap: View {
    @ObservedObject var story: StorySession
    let index: Int
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        VStack(alignment:.leading,spacing:16) {
            Text("换第 \(index+1) 段").font(.title2.bold())
            Text("只列出顺序合适的备选。换段后会按新画面重新写稿，可撤销这次调整。").foregroundStyle(.secondary)
            ScrollView {
                LazyVStack(spacing:8) {
                    ForEach(story.alternatives(for:index)) { m in
                        Button {
                            story.replace(index,with:m)
                            dismiss()
                        } label: {
                            HStack(spacing:12) {
                                StoryImage(moment:m).frame(width:124,height:72).clipShape(RoundedRectangle(cornerRadius:7))
                                VStack(alignment:.leading,spacing:6) {
                                    Text(story.source(m)?.name ?? "片段").fontWeight(.medium).lineLimit(1).truncationMode(.middle)
                                    Text(m.sourceLabel).font(.caption).foregroundStyle(.secondary)
                                    if !m.speech.isEmpty { Text("疑似语音，替换后请回听").font(.caption).foregroundStyle(storyMint) }
                                }
                                Spacer()
                                Text("用这段").foregroundStyle(Color.pale)
                            }.padding(8).background(Color.panel,in:RoundedRectangle(cornerRadius:9)).contentShape(Rectangle())
                        }.buttonStyle(.plain)
                    }
                }
            }
            Button("取消") { dismiss() }.keyboardShortcut(.cancelAction)
        }.padding(22).frame(width:548,height:455)
    }
}

struct StoryPreview: View {
    let source: Source
    let moment: StoryMoment
    let hash: String?
    @StateObject private var playback = Playback()
    @Environment(\.dismiss) private var dismiss
    @State private var verified = false
    @State private var problem: String?
    var body: some View {
        VStack(alignment:.leading,spacing:14) {
            HStack {
                Text(source.name).font(.headline).lineLimit(1).truncationMode(.middle)
                Spacer()
                Text(moment.sourceLabel).font(.caption).foregroundStyle(.secondary)
            }
            Color.black.overlay {
                if let error = problem ?? playback.errorMessage { Text(error).padding() }
                else if !verified { ProgressView() }
                else if source.kind == "image" { Thumbnail(source:source,fit:true) }
                else { PlayerSurface(player:playback.player).onTapGesture { playback.toggle() } }
            }.frame(width:640,height:360)
            HStack {
                if verified && source.kind == "video" && playback.errorMessage == nil {
                    Button(playback.isPlaying ? "暂停" : "播放") { playback.toggle() }.keyboardShortcut(.space,modifiers:[])
                    Text(storyTime(Double(moment.start)/30 + playback.time)).monospacedDigit()
                }
                Spacer()
                Button("返回故事") { playback.pause(); dismiss() }.keyboardShortcut(.cancelAction)
            }
        }.padding(18)
        .task {
            do {
                guard try await Scout.fingerprint(source.url) == hash else { throw CutError("原片已变化，请重新审片。") }
                if source.kind == "video" {
                    let part = PlaybackSegment(url:source.url,start:0,sourceStart:Double(moment.start)/30,
                                               duration:Double(moment.capacity)/30,muted:false)
                    await playback.load([part],size:CGSize(width:640,height:360),at:0)
                }
                try Task.checkCancellation()
                verified = true
                if source.kind == "video" { playback.toggle() }
            } catch { problem = error.localizedDescription }
        }.onDisappear { playback.pause() }
    }
}

private struct StorySetup: View {
    @ObservedObject var editor: Editor
    @ObservedObject var story: StorySession
    let selection: StorySession.Selection
    @State private var script = false

    var body: some View {
        let result = Result { try story.plan() }
        VStack(spacing:0) {
            ScrollView {
                HStack(alignment:.top,spacing:32) {
                    VStack(alignment:.leading,spacing:18) {
                        Text("想剪成什么样？").font(.system(size:24,weight:.bold))
                        Text("大约多长").font(.headline)
                        HStack(spacing:6) {
                            ForEach([15,30,60],id:\.self) { value in
                                Button("\(value) 秒") { story.seconds = value }
                                    .buttonStyle(ActionStyle(prominent:story.seconds == value))
                            }
                            Spacer()
                            Stepper("\(story.seconds) 秒",value:$story.seconds,in:5...300).fixedSize()
                        }
                        Slider(value:Binding(get:{ Double(story.seconds) },set:{ story.seconds = Int($0) }),
                               in:5...300,step:1).accessibilityLabel("目标秒数")
                        Text("画面形状").font(.headline)
                        Picker("画幅",selection:$story.format) {
                            ForEach(CanvasFormat.allCases) { f in Text(f.title + " " + f.rawValue).tag(f) }
                        }.labelsHidden().pickerStyle(.segmented)
                        Divider()
                        if story.shorterIntro || (try? story.plan(shorter:true)) != nil {
                            Toggle("开头短 2 秒，把时间留给后面",isOn:$story.shorterIntro)
                        }
                        Text("自动安排每段长短，保留视频原声。需要调整素材时可以回到编剧。")
                            .foregroundStyle(.secondary).fixedSize(horizontal:false,vertical:true)
                        Button("←  回编剧改故事") { editor.showDirector = true }.buttonStyle(.plain).foregroundStyle(Color.pale)
                    }.frame(width:341,alignment:.leading)
                    VStack(alignment:.leading,spacing:12) {
                        HStack {
                            Text("已确认的故事").font(.callout).foregroundStyle(storyMint)
                            Spacer()
                            Button("查看确认稿") { script = true }.buttonStyle(.plain).foregroundStyle(Color.pale)
                        }
                        Text(selection.option.title).font(.title2.bold())
                        if story.selected != selection.option {
                            Text("编剧里有新的选择。这里仍按上次确认的故事剪。").foregroundStyle(.orange)
                        }
                        switch result {
                        case .success(let plan): rows(plan)
                        case .failure(let error):
                            Text(error.localizedDescription).foregroundStyle(.orange).fixedSize(horizontal:false,vertical:true)
                        }
                    }.padding(20).frame(maxWidth:.infinity,alignment:.leading).background(Color.panel,in:RoundedRectangle(cornerRadius:14))
                }.padding(28)
            }
            Divider()
            HStack {
                VStack(alignment:.leading,spacing:4) {
                    if let plan = try? result.get() {
                        Text("预计成片  " + secondsLabel(plan.duration) + "  ·  " + story.format.title).font(.headline)
                    } else { Text("调整后再试剪").font(.headline) }
                    Text("按原素材新建副本，保留原稿和之前的版本。").foregroundStyle(.secondary).font(.callout)
                }
                Spacer()
                Button("生成副本并试播  →") { editor.makeStoryTrial() }
                    .buttonStyle(ActionStyle(prominent:true,height:39)).disabled((try? result.get()) == nil)
            }.padding(.horizontal,26).padding(.vertical,15).background(Color.panel)
        }
        .sheet(isPresented:$script) {
            StoryReader(story:story,option:selection.option,approved:true,scenes:true)
        }
        .onChange(of:story.seconds) { _,_ in story.save() }
        .onChange(of:story.shorterIntro) { _,_ in story.save() }
        .onChange(of:story.format) { _,_ in story.save() }
    }

    @ViewBuilder private func rows(_ plan: StoryPlan) -> some View {
        ForEach(Array(plan.segments.enumerated()),id:\.offset) { index,part in
            HStack(spacing:10) {
                if part.isAudio {
                    Image(systemName:"waveform").foregroundStyle(storyMint).frame(width:80,height:32)
                    Text("叠加声音 · " + (story.sources.first { $0.id == part.sourceID }?.name ?? "音频")).lineLimit(1)
                } else if let m = story.moment(part.momentID), selection.option.beats.indices.contains(index) {
                    StoryImage(moment:m).frame(width:80,height:46).clipShape(RoundedRectangle(cornerRadius:5))
                    VStack(alignment:.leading,spacing:4) {
                        Text(stageLabel(index,count:selection.option.beats.count)).font(.caption).foregroundStyle(.secondary)
                        Text(selection.option.beats[index].title).fontWeight(.medium).lineLimit(1)
                    }
                }
                Spacer()
                Text(secondsLabel(part.length)).monospacedDigit().fixedSize().foregroundStyle(Color.pale)
            }
        }
        ForEach(plan.warnings,id:\.self) { note in
            Text(note).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal:false,vertical:true)
        }
    }
}

struct StoryReview: View {
    @ObservedObject var editor: Editor
    @ObservedObject var session: DiveSession
    @ObservedObject var playback: Playback
    let trial: StoryTrial
    let state: Snapshot
    @State private var versions = [RecentDraft]()
    @State private var lastReport: DivePlaybackReport?

    var body: some View {
        let matches = trial.matches(state)
        VStack(alignment:.leading,spacing:14) {
            HStack {
                Text(trial.compact ? "紧凑开场" : "试剪副本").foregroundStyle(storyMint)
                Spacer()
                if !versions.isEmpty {
                    Menu("其他版本") {
                        ForEach(versions) { item in Button(item.title) { editor.open(item) } }
                    }.fixedSize()
                }
            }
            Text(trial.selection.option.title).font(.title2.bold()).lineLimit(2)
            feedback
            if editor.output != nil { Text(session.exportStatus).foregroundStyle(storyMint).font(.callout) }
            ScrollView {
                VStack(alignment:.leading,spacing:10) {
                    if matches {
                        ForEach(Array(trial.selection.option.beats.enumerated()),id:\.offset) { i,beat in
                            if state.visualClips.indices.contains(i) {
                                let clip = state.visualClips[i]
                                let active = playback.time >= clip.start && playback.time < clip.end
                                Button { editor.seek(clip.start,audio:false) } label: {
                                    HStack(spacing:10) {
                                        Image(systemName:active ? "play.circle.fill" : "circle")
                                        Text(stageLabel(i,count:state.visualClips.count)).font(.caption)
                                        Text(beat.title).lineLimit(1)
                                        Spacer()
                                        Text(secondsLabel(Int((clip.duration*30).rounded()))).font(.caption.monospacedDigit())
                                    }.foregroundStyle(active ? Color.pale : Color.primary).padding(.vertical,5).contentShape(Rectangle())
                                }.buttonStyle(.plain).help(beat.purpose)
                            }
                        }
                        ForEach(trial.plan.warnings,id:\.self) { note in
                            Text(note).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal:false,vertical:true)
                        }
                    } else {
                        Text("这一版已经手动调整过。已保留你的修改，重新按故事试剪请回编剧。").foregroundStyle(.secondary)
                    }
                }.frame(maxWidth:.infinity,alignment:.leading)
            }
            Divider()
            if matches && trial.faster != nil {
                Button("开头短 2 秒 · 另存新版") { editor.makeStoryTrial() }.buttonStyle(ActionStyle())
                    .help("总时长不变，后面的画面多留 2 秒。")
            }
            if let previous = versions.first(where:{ $0.id.lastPathComponent == trial.previous?.uuidString }) {
                Button("回看上一版") { editor.open(previous) }.buttonStyle(ActionStyle())
            }
            HStack {
                Button("← 回编剧改故事") { editor.storyWriting() }.foregroundStyle(Color.pale)
                Spacer()
                Button("精细剪辑") { editor.showManualCut() }.foregroundStyle(.secondary)
            }.buttonStyle(.plain)
        }
        .padding(18).frame(width:340).background(Color.panel,in:RoundedRectangle(cornerRadius:13))
        .task(id:editor.draft?.root) {
            versions = editor.recent.filter { item in
                item.id.path != editor.draft?.root.path && StoryTrial.read(item.id)?.original == trial.original
            }
        }
        .onReceive(session.$playbackReport) { report in
            if let report { lastReport = report }
        }
    }

    private var feedback: some View {
        VStack(alignment:.leading,spacing:8) {
            HStack {
                if session.paused { Text("已暂停检查").fontWeight(.medium) }
                else if playback.isPlaying { Label("正在检查画面衔接",systemImage:"play.fill").foregroundStyle(storyMint) }
                else { Text(lastReport?.title ?? "准备试播").fontWeight(.semibold) }
                Spacer()
                Button(session.paused ? "继续检查" : "暂停检查") {
                    if session.paused { session.begin(editor) } else { session.pause() }
                }.buttonStyle(.plain).foregroundStyle(Color.pale).font(.caption)
            }
            if session.paused { Text("可继续播放，恢复检查后再看衔接。").font(.callout).foregroundStyle(.secondary) }
            else if playback.isPlaying || lastReport == nil {
                Text(playback.isPlaying ? "播完或暂停后，这里会提示值得回看的位置。" : "按空格播放，自动检查这版画面的衔接。")
                    .font(.callout).foregroundStyle(.secondary)
            } else if let result = lastReport {
                Text(result.detail).font(.callout).foregroundStyle(result.warning ? Color.orange : .primary)
                    .fixedSize(horizontal:false,vertical:true)
                Text("看过 \(result.clipCount) 段画面" + result.coverage.replacingOccurrences(of:"识别不全",with:"部分画面未完成识别")).font(.caption).foregroundStyle(.secondary)
                if let frame = result.jumpFrame {
                    Button("回看衔接  " + storyTime(Double(frame)/30)) {
                        editor.seek(max(0,Double(frame)/30 - 1),audio:false)
                        playback.toggle()
                    }.buttonStyle(ActionStyle(prominent:true,height:30))
                } else {
                    Button("从头重播") { editor.seek(0,audio:false); playback.toggle() }.buttonStyle(ActionStyle(height:30))
                }
            }
        }.padding(13).frame(maxWidth:.infinity,alignment:.leading).background(Color.ink,in:RoundedRectangle(cornerRadius:10))
    }
}
