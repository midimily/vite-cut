import SwiftUI

private let sea = Color(red:0.38,green:0.86,blue:0.75)
private let orchid = Color(red:0.77,green:0.68,blue:1)
private func durationLabel(_ seconds:Double) -> String {
    String(format:"%.1f 秒",seconds)
}

private struct FrameTile: View {
    let still: LocalRead.Still
    var body: some View {
        Color.black.opacity(0.55).overlay {
            if let image = NSImage(data:still.jpeg) {
                Image(nsImage:image).resizable().scaledToFit()
            }
        }.clipShape(RoundedRectangle(cornerRadius:6))
    }
}

struct DirectorDesk: View {
    @ObservedObject var editor: Editor
    @ObservedObject var board: DirectorSession
    @ObservedObject var account: ModelAccount
    @State private var confirm = false
    @State private var search = ""
    @State private var filter = "all"
    @State private var tab = 0

    private var visible: [Source] {
        board.sources.filter { item in
            (search.isEmpty || item.name.localizedCaseInsensitiveContains(search)) &&
            (filter == "all" || item.kind == filter || (filter == "failed" && board.errors[item.id] != nil))
        }
    }
    private var chosen: [Source] { board.chosen }
    private var complete: Bool { board.complete }

    var body: some View {
        let plan = board.assembly
        GeometryReader { geo in
            HStack(spacing:10) {
                scope.frame(width:min(272, max(211,geo.size.width * 0.222)))
                VStack(spacing:10) {
                    brief
                    if complete {
                        storyboard(plan)
                    } else {
                        preview
                    }
                    actions(plan)
                }.frame(maxWidth:.infinity)
                if editor.showDive {
                    DivePanel(editor:editor)
                } else {
                    ReportRail(editor:editor,board:board,plan:plan,tab:$tab)
                        .frame(width:min(337,max(255,geo.size.width * 0.266)))
                }
            }.frame(width:geo.size.width,height:geo.size.height)
        }
        .task {
            if !editor.diveEnabled { account.autoConnect() }
            if board.canResume { board.scan() }
        }
        .onChange(of:board.group?.date) { _, date in if date != nil { tab = 0 } }
        .onChange(of:board.focused) { _, _ in editor.focusDiveSource() }
        .onChange(of:board.working) { _, working in
            if working && editor.showDive { editor.dive.invalidate(); editor.dive.mic.stop() }
        }
        .sheet(item:$board.packet) { request in
            PacketReview(request:request) { board.send(request,account:account) }
                .preferredColorScheme(.dark)
        }
        .alert("新建试剪副本？",isPresented:$confirm) {
            Button("取消",role:.cancel) {}
            if editor.canPreviewWithDive {
                Button("生成并用 Dive 试播") { editor.tryCut(previewWithDive:true) }
            }
            Button("生成副本") { editor.tryCut() }
        } message: {
            Text("使用 \(plan.pictures.count) 段画面、\(plan.sound.count) 段独立声音，约 \(durationLabel(Double(plan.duration)/30))。从原素材重新组接，视频保留原声，独立声音音量为 35%。不会沿用时间线的分割、静音或音量。原草稿不变。" +
                 (editor.canPreviewWithDive ? "\n用 Dive 试播会在副本中开启只看，播完显示回顾。麦克风保持关闭。" : ""))
        }
    }

    private var scope: some View {
        VStack(spacing:0) {
            VStack(alignment:.leading, spacing:12) {
                HStack {
                    Text("素材范围").font(.headline)
                    Spacer()
                    Text("\(chosen.count) / \(board.sources.count)").font(.callout.monospacedDigit()).foregroundStyle(Color.pale)
                }
                HStack(spacing:6) {
                    Image(systemName:"magnifyingglass").foregroundStyle(.secondary)
                    TextField("搜索素材",text:$search).textFieldStyle(.plain)
                    if !search.isEmpty {
                        Button { search = "" } label: { Image(systemName:"xmark.circle.fill") }.buttonStyle(.plain)
                    }
                }.padding(8).background(Color.black.opacity(0.24), in:RoundedRectangle(cornerRadius:8))
                HStack(spacing:9) {
                    Picker("类别",selection:$filter) {
                        Text("全部").tag("all")
                        Text("视频").tag("video")
                        Text("图片").tag("image")
                        Text("音频").tag("audio")
                        Text("失败").tag("failed")
                    }.labelsHidden().frame(maxWidth:95)
                    Spacer(minLength:0)
                    Button("全选") { board.choose(Set(board.sources.map(\.id))) }.disabled(chosen.count == board.sources.count)
                    Button("清空") { board.choose([]) }.disabled(chosen.isEmpty)
                }.buttonStyle(.plain).font(.callout)
                if filter != "all" || !search.isEmpty {
                    Button("只选筛选结果 · \(visible.count)") { board.choose(Set(visible.map(\.id))) }
                        .buttonStyle(.plain).foregroundStyle(Color.pale).disabled(visible.isEmpty)
                }
            }.padding(14)
            Divider()
            ScrollView {
                LazyVStack(spacing:3) {
                    ForEach(visible) { item in sourceRow(item) }
                    if visible.isEmpty { Text("没有匹配的素材").foregroundStyle(.secondary).padding(.top,32) }
                }.padding(7)
            }
            Divider()
            Text("按原素材分析。同一文件在时间线多次出现时只读一次。")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal:false,vertical:true)
                .frame(maxWidth:.infinity,alignment:.leading).padding(14)
        }.background(Color.panel,in:RoundedRectangle(cornerRadius:14)).disabled(board.working)
    }
    private func sourceRow(_ item:Source) -> some View {
        let checked = board.brief.scope.contains(item.id)
        let focused = board.focused == item.id
        return HStack(spacing:8) {
            Button {
                var ids = board.brief.scope
                if checked { ids.remove(item.id) } else { ids.insert(item.id) }
                board.choose(ids)
                if !checked { board.focused = item.id }
            } label: {
                Image(systemName:checked ? "checkmark.square.fill" : "square").font(.system(size:16))
                    .foregroundStyle(checked ? Color.pale : .secondary)
            }.accessibilityLabel((checked ? "取消选择" : "选择") + item.name)
            Button {
                board.focused = item.id
                tab = 1
            } label: {
                HStack(spacing:8) {
                    Thumbnail(source:item).frame(width:45,height:39).clipShape(RoundedRectangle(cornerRadius:5))
                    VStack(alignment:.leading,spacing:4) {
                        Text(verbatim:item.name).lineLimit(1).truncationMode(.middle).fontWeight(.medium)
                        HStack(spacing:4) {
                            Text(item.label).foregroundStyle(.secondary)
                            if let time = item.duration { Text(durationLabel(time)).foregroundStyle(.secondary) }
                            if board.errors[item.id] != nil { Image(systemName:"exclamationmark.triangle.fill").foregroundStyle(.orange) }
                            else if board.reads[item.id] != nil { Image(systemName:"checkmark.circle.fill").foregroundStyle(sea) }
                        }.font(.caption)
                    }
                    Spacer(minLength:0)
                }.contentShape(Rectangle())
            }
        }.padding(8).buttonStyle(.plain).background(focused ? Color.accent.opacity(0.19) : .clear,in:RoundedRectangle(cornerRadius:8))
    }

    private var brief: some View {
        VStack(alignment:.leading,spacing:12) {
            HStack {
                Label("创作要求",systemImage:"text.alignleft").font(.headline)
                Spacer()
                Text(board.format.rawValue).foregroundStyle(.secondary)
                Menu {
                    ForEach([10,15,30,45,60,90,120,180,300],id:\.self) { value in
                        Button("\(value) 秒") { board.brief.seconds = value }
                    }
                } label: { Text("目标 \(board.brief.seconds) 秒") }.fixedSize()
            }
            TextField("想讲什么故事？例如先交代环境，保留关键对白，最后回到人物。",text:$board.brief.goal,axis:.vertical)
                .lineLimit(2...3).textFieldStyle(.plain).font(.system(size:14))
                .padding(11).background(Color.black.opacity(0.23),in:RoundedRectangle(cornerRadius:8))
                .onChange(of:board.brief.goal) { _, next in
                    if next.count > 400 { board.brief.goal = String(next.prefix(400)) }
                }
            HStack(spacing:8) {
                if board.scout.weights != nil {
                    Toggle("本机中文转写",isOn:$board.brief.transcribe)
                        .help("仅对检测到语音的素材运行 Whisper Base。默认不向 OpenAI 发送转写。")
                }
                Spacer()
                Text("更改要求或范围将重置方案").foregroundStyle(.secondary)
            }.font(.caption)
        }.padding(16).background(Color.panel,in:RoundedRectangle(cornerRadius:14)).disabled(board.working)
    }

    private var preview: some View {
        VStack(alignment:.leading,spacing:12) {
            HStack {
                Text("素材预览").font(.headline)
                Spacer()
                if let item = board.focus {
                    Text(verbatim:item.name).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
                }
            }
            ZStack {
                if let source = board.focus {
                    Thumbnail(source:source,fit:true)
                    if source.kind == "audio" { Text("独立声音").foregroundStyle(.secondary).offset(y:34) }
                } else {
                    Color.black.opacity(0.24)
                    Text("选择素材查看").foregroundStyle(.secondary)
                }
            }.frame(maxWidth:.infinity,maxHeight:.infinity).clipShape(RoundedRectangle(cornerRadius:10))
            if let item = board.focus {
                HStack {
                    Text(item.label + (item.duration.map { " · " + durationLabel($0) } ?? "")).foregroundStyle(.secondary)
                    Spacer()
                    if let clip = editor.clips.first(where: { $0.media == item.id }) {
                        Button("时间线定位") { editor.showDirector = false; editor.seek(clip.start,audio:item.kind=="audio") }
                            .buttonStyle(.link)
                    }
                    Button("单条理解") { editor.analyze(item) }.disabled(board.working)
                }.font(.callout)
            }
        }.padding(16).background(Color.panel,in:RoundedRectangle(cornerRadius:14))
    }

    private func storyboard(_ plan:Assembly) -> some View {
        VStack(spacing:0) {
            HStack {
                Text("试剪方案").font(.headline)
                Text("\(plan.pictures.count) 镜 · \(durationLabel(Double(plan.duration)/30))").foregroundStyle(.secondary)
                    .font(.callout.monospacedDigit())
                Spacer(minLength:4)
                if board.changes.modified { Button("撤销手调") { board.reset() }.buttonStyle(.link) }
                Menu {
                    Button("重新读取本机素材") { board.scan(refresh:true) }
                    Button("将当前方案设为对照") { board.pin(); tab = 2 }
                    if board.group != nil { Button("恢复本地顺序与取舍") { board.localOnly() } }
                } label: { Image(systemName:"ellipsis.circle") }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            }.padding(14)
            Divider()
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(spacing:4) {
                        ForEach(Array(plan.rows.enumerated()),id:\.element.id) { i, item in
                            if item.audio && (i == 0 || !plan.rows[i-1].audio) {
                                Label("独立声音 · 音量 35%",systemImage:"waveform").foregroundStyle(sea)
                                    .font(.caption).frame(maxWidth:.infinity,alignment:.leading).padding(8)
                            }
                            planRow(item,i,plan).id(item.id)
                        }
                    }.padding(7)
                }
                .onChange(of:board.focused) { _,id in if let id { proxy.scrollTo(id) } }
            }
        }.background(Color.panel,in:RoundedRectangle(cornerRadius:14)).disabled(board.working)
    }

    private func planRow(_ item:PaperCut,_ i:Int,_ plan:Assembly) -> some View {
        HStack(spacing:9) {
            Button {
                board.focused = item.id
                tab = 1
            } label: {
                HStack(spacing:9) {
                    VStack(spacing:4) {
                        if item.local.stills.isEmpty {
                            Image(systemName:"waveform").foregroundStyle(sea).frame(width:58,height:34)
                        } else {
                            FrameTile(still:item.local.stills[item.local.best]).frame(width:58,height:34)
                        }
                        Text(item.use ? String(format:"%.2fs", Double(item.start)/30) : "未采用")
                            .font(.system(size:10,design:.monospaced)).foregroundStyle(.secondary)
                    }
                    VStack(alignment:.leading,spacing:4) {
                        HStack(spacing:5) {
                            Text(String(format:"M%02d",item.index)).font(.caption.monospacedDigit()).foregroundStyle(Color.pale)
                            Text(verbatim:item.source.name).fontWeight(.medium).lineLimit(1).truncationMode(.middle)
                        }
                        Text(verbatim:item.explanation)
                            .font(.caption).lineLimit(1).foregroundStyle(.secondary)
                        if item.use {
                            HStack(spacing:5) {
                                Text(durationLabel(Double(item.length)/30)).monospacedDigit().foregroundStyle(Color.pale)
                                if !item.warning.isEmpty || item.vote?.check.isEmpty == false || !item.local.warnings.isEmpty {
                                    Label("待核",systemImage:"exclamationmark.circle").foregroundStyle(.orange)
                                }
                                if item.manual { Text("已手调").foregroundStyle(sea) }
                            }.font(.caption)
                        }
                    }
                    Spacer(minLength:0)
                }.contentShape(Rectangle()).opacity(item.use ? 1:0.55)
            }.buttonStyle(.plain)
            Menu {
                Button("向前移动") { board.move(item.id,-1) }.disabled(i==0 || plan.rows[i-1].audio != item.audio)
                Button("向后移动") { board.move(item.id,1) }.disabled(i+1==plan.rows.count || plan.rows[i+1].audio != item.audio)
                Button("跟随建议") { board.mark(item,nil) }.disabled(!item.manual)
            } label: { Image(systemName:"arrow.up.arrow.down") }.menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            Button { board.mark(item,!item.use) } label: {
                Image(systemName:item.use ? "checkmark.circle.fill":"plus.circle")
                    .font(.system(size:17)).foregroundStyle(item.use ? sea : Color.secondary)
            }.buttonStyle(.plain).help(item.use ? "不采用这一项" : "加入方案")
                .disabled(item.blocked || item.capacity == 0)
        }.padding(9).background(board.focused == item.id ? Color.accent.opacity(0.15) : .white.opacity(0.032),
                                in:RoundedRectangle(cornerRadius:9))
    }

    private func actions(_ plan:Assembly) -> some View {
        VStack(alignment:.leading,spacing:10) {
            if !board.message.isEmpty {
                Text(verbatim:board.message).foregroundStyle(.orange).font(.callout)
                    .fixedSize(horizontal:false,vertical:true).textSelection(.enabled)
            }
            if board.working {
                HStack {
                    ProgressView().controlSize(.small)
                    Text(verbatim:board.stage).lineLimit(1).truncationMode(.middle)
                    Spacer()
                    Button("取消") { board.task?.cancel() }
                }
            } else if !complete {
                HStack {
                    Label("不联网",systemImage:"lock").foregroundStyle(.secondary).font(.callout)
                    Spacer()
                    Button { board.scan(); tab = 0 } label: {
                        Text("在本机分析 \(chosen.count) 项")
                    }.buttonStyle(ActionStyle(prominent:true,height:36)).disabled(chosen.isEmpty)
                }
            } else {
                HStack(spacing:7) {
                    Button {
                        if account.ready { board.preview(account:account) }
                        else { editor.settings = true }
                    } label: {
                        Label(account.ready ? (board.group == nil ? "全组判断" : "重新判断") : "设置 OpenAI",systemImage:"sparkles")
                    }.buttonStyle(ActionStyle(height:36))
                    Spacer(minLength:0)
                    Button("生成试剪副本") { confirm = true }
                        .buttonStyle(ActionStyle(prominent:true,height:36)).disabled(!plan.canCreate)
                }
            }
        }.padding(13).frame(maxWidth:.infinity).background(Color.panel,in:RoundedRectangle(cornerRadius:14))
    }
}

private struct RailStep<Content:View>: View {
    let icon:String
    let title:String
    let tint:Color
    let last:Bool
    @ViewBuilder let content: () -> Content
    init(_ icon:String,_ title:String,_ tint:Color,last:Bool = false,@ViewBuilder content:@escaping () -> Content) {
        self.icon = icon
        self.title = title
        self.tint = tint
        self.last = last
        self.content = content
    }
    var body:some View {
        HStack(alignment:.top,spacing:11) {
            VStack(spacing:5) {
                Image(systemName:icon).font(.system(size:13,weight:.medium))
                    .frame(width:29,height:29).foregroundStyle(tint).background(tint.opacity(0.13), in:Circle())
                if !last { Rectangle().fill(Color.white.opacity(0.14)).frame(width:1).padding(.bottom,5) }
            }
            VStack(alignment:.leading,spacing:9) {
                Text(title).font(.system(size:13,weight:.semibold)).foregroundStyle(tint)
                content()
            }.font(.callout).foregroundStyle(Color.white.opacity(0.79)).lineSpacing(3)
                .padding(.top,6).padding(.bottom,20).frame(maxWidth:.infinity,alignment:.leading)
        }.fixedSize(horizontal:false,vertical:true)
    }
}

private struct ReportRail:View {
    @ObservedObject var editor: Editor
    @ObservedObject var board: DirectorSession
    let plan: Assembly
    @Binding var tab:Int
    var body:some View {
        VStack(spacing:0) {
            HStack {
                Text("判断依据").font(.headline)
                Spacer()
                Picker("查看范围",selection:$tab) {
                    Text("全组").tag(0)
                    Text("单条").tag(1)
                    Text("对照").tag(2)
                }.pickerStyle(.segmented).labelsHidden().frame(width:157)
            }.padding(14)
            Divider()
            ScrollView {
                VStack(alignment:.leading,spacing:0) {
                    if tab == 0 { overview }
                    else if tab == 2 {
                        CompareProposal(board:board,plan:plan) { source in board.focused = source.id; tab = 1 }
                    } else if let source = board.focus { detail(source) }
                    else { Text("点选左侧素材查看依据。").foregroundStyle(.secondary) }
                }.padding(14).textSelection(.enabled)
            }.id(tab == 1 ? board.focused ?? "none" : "tab-\(tab)")
        }.background(Color.panel,in:RoundedRectangle(cornerRadius:14))
    }

    @ViewBuilder private var overview:some View {
        let sources = board.chosen
        let failed = sources.filter { board.errors[$0.id] != nil }
        let active = sources.compactMap { board.reads[$0.id] }
        let reviewed = board.group
        RailStep("macwindow","本机观察",sea) {
            Text("\(sources.filter { $0.kind=="video" }.count) 视频  ·  \(sources.filter { $0.kind=="image" }.count) 图片  ·  \(sources.filter { $0.kind=="audio" }.count) 音频")
            if board.working || board.done > 0 {
                ProgressView(value:Double(board.done),total:Double(max(1,sources.count))).tint(sea)
                Text("已读取 \(board.done) / \(sources.count) 项，约 \(active.flatMap(\.cuts).count) 个视频镜头，\(active.flatMap(\.speech).count) 段疑似语音。")
            } else {
                Text("先在本机检查镜头、画面和声音。可选中文转写，素材留在这台 Mac 上。")
            }
            if !failed.isEmpty {
                Text("\(failed.count) 项未读到，点选查看原因，或取消勾选。").foregroundStyle(.orange)
            }
            if active.contains(where:{ !$0.warnings.isEmpty }) {
                Text("部分检测缺失，请查看单条依据。").foregroundStyle(.orange)
            }
        }
        RailStep("sparkles","OpenAI 全组判断",orchid) {
            if let group = reviewed {
                Text(verbatim:group.decision.summary)
                Text("\(group.model) · \(group.decision.items.count) 项 · \(group.count) 张样本").font(.caption)
                    .foregroundStyle(.secondary)
                if let tokens = group.tokens { Text("\(tokens) tokens · \(group.date.formatted(date:.abbreviated,time:.shortened))").font(.caption) }
                Text(group.sharedWords ? "含可用的转写节选" : "未发送转写或声音").font(.caption)
            } else {
                Text("尚未请求。确认样本后，模型将结合创作要求，对照所选素材并给出逐条取舍。")
            }
            if board.complete {
                Picker("全组模式",selection:$board.profile) {
                    Text("经济").tag(AnalysisProfile.economy)
                    Text("专业").tag(AnalysisProfile.professional)
                }.pickerStyle(.segmented).labelsHidden()
                Text(board.profile == .professional ? "每个视频最多 3 帧" : "每项画面 1 张缩略图").font(.caption).foregroundStyle(.secondary)
                if active.contains(where:{ !$0.transcript.isEmpty }) {
                    Toggle("随附转写节选",isOn:$board.shareWords).font(.caption)
                }
            }
        }.disabled(board.working)
        RailStep("point.3.connected.trianglepath.dotted","剪辑取舍",Color.pale) {
            if board.complete {
                Text("保留 \(plan.pictures.count) 段画面、\(plan.sound.count) 段独立声音，略过 \(plan.rows.filter { !$0.use }.count) 项。")
                Text(board.changes.modified ? "你的手调优先，按当前列表组接。" :
                    reviewed == nil ? "按素材顺序分配时长，优先绕开语音切点。文字要求需交给 OpenAI 判断。" :
                        "采用模型建议的顺序和取舍，再按原片长度与语音边界确定入点。")
                if !plan.sound.isEmpty { Text("视频保留原声，独立声音轨以 35% 音量叠加。") }
            } else {
                Text("分析完成后可以直接试剪。点选镜头查看入点、取舍原因，再调整顺序与去留。")
            }
        }
        RailStep("flag","待你确认",.orange,last:true) {
            if !board.complete {
                Text("生成副本后可播放、修改和导出，原草稿会保留。")
            } else {
                if !plan.canCreate { Text("需要至少一段画面，且每段能分到一帧。") }
                else if plan.duration < plan.target { Text("画面不足目标时长，实际为 \(durationLabel(Double(plan.duration)/30))。") }
                if plan.rows.contains(where:{ !$0.warning.isEmpty }) { Text("有切点可能打断对白，请复听。") }
                if plan.rows.contains(where:{ $0.vote?.check.isEmpty == false }) { Text("模型标出了待核项，点开镜头查看。") }
                Text("抽样无法覆盖全部动作，请核对顺序、声音和画幅。")
            }
        }
    }

    @ViewBuilder private func detail(_ source:Source) -> some View {
        let read = board.reads[source.id]
        let item = plan.rows.first { $0.id == source.id }
        Text(verbatim:source.name).font(.headline).lineLimit(2).truncationMode(.middle).padding(.bottom,12)
        RailStep("viewfinder","本地证据",sea) {
            if let read {
                Text(read.evidence)
                if !read.stills.isEmpty {
                    HStack(spacing:4) {
                        ForEach(Array(read.stills.enumerated()),id:\.offset) { index,frame in
                            VStack(spacing:3) {
                                FrameTile(still:frame).frame(height:57)
                                Text(String(format:"%.2fs",frame.seconds)).font(.caption2.monospacedDigit())
                                if item?.vote != nil {
                                    let sent = board.group?.rich == true || index == read.best
                                    Text(sent ? "已发模型" : "仅本机").font(.caption2)
                                        .foregroundStyle(sent ? orchid : sea)
                                }
                            }
                        }
                    }
                }
                if let speech = read.speech.first {
                    Text(String(format:"首段疑似语音 %.2f – %.2f 秒",speech[0],speech[1]))
                }
                if !read.transcript.isEmpty { Text("本机转写节选 · " + read.transcript).font(.caption) }
                if !read.warnings.isEmpty { Text(read.warnings.joined(separator:"、")).foregroundStyle(.orange) }
            } else {
                Text(board.errors[source.id] ?? "尚未读取。")
            }
            Button("单条深入理解…") { editor.analyze(source) }.disabled(board.working)
        }
        RailStep("sparkles","模型观察",orchid) {
            if let vote = item?.vote {
                Text(verbatim:vote.observation)
                Text(verbatim:(vote.use ? "建议保留 · " : "建议略过 · ") + vote.reason)
                if !vote.check.isEmpty { Text(verbatim:"待核 · " + vote.check).foregroundStyle(.orange) }
            } else { Text("暂无全组判断。") }
        }
        RailStep("scissors","实际取舍",Color.pale,last:true) {
            if board.brief.scope.contains(source.id) {
                if let item, board.complete {
                    Text(item.decision)
                    if item.use {
                        Text(item.timingEvidence).foregroundStyle(.secondary)
                        Text(String(format:"原片 %.2f – %.2f 秒\n方案 %.2f – %.2f 秒",
                            Double(item.offset)/30,Double(item.offset+item.length)/30,Double(item.start)/30,Double(item.start+item.length)/30))
                            .font(.caption.monospacedDigit())
                        if !item.warning.isEmpty { Text(item.warning).foregroundStyle(.orange) }
                    }
                    Button(item.use ? "从方案略过" : "加入方案") { board.mark(item,!item.use) }
                        .disabled(item.blocked || item.capacity == 0)
                }
                TextField("补充或纠正素材信息…",text:Binding(get:{ board.brief.notes[source.id] ?? "" },
                    set:{ board.brief.notes[source.id] = String($0.prefix(160)) }),axis:.vertical)
                    .textFieldStyle(.roundedBorder).lineLimit(1...4)
                Text("修改备注会重置当前方案。确认全组判断后，所选素材备注会一并发送。").font(.caption).foregroundStyle(.secondary)
            } else { Text("未勾选，不参与本轮判断。") }
        }.disabled(board.working)
    }
}

private struct CompareProposal:View {
    @ObservedObject var board:DirectorSession
    let plan:Assembly
    let locate:(Source)->Void
    @State private var restoring = false

    var body:some View {
        VStack(alignment:.leading,spacing:13) {
            if let past = board.comparison {
                Text("对照方案 · \(past.direction.seconds) 秒").font(.headline)
                Text(verbatim:past.direction.goal.isEmpty ? "未填写文字要求" : past.direction.goal)
                Text("\(past.group?.model ?? "本机组接") · \(past.direction.scope.count) 项")
                    .foregroundStyle(.secondary)
                if let summary = past.group?.decision.summary { Text(verbatim:summary) }
                Button("恢复此方案…") { restoring = true }.disabled(!board.canRestore)
                if !board.canRestore { Text("原素材不全或编号顺序已改变，无法恢复。").foregroundStyle(.orange) }
                Divider()
                if board.complete {
                    let now = plan.layout
                    let before = past.layout ?? [:]
                    let changed = board.sources.filter { CutPosition.difference(before[$0.id],now[$0.id]) != nil }
                    Text(changed.isEmpty ? "当前取舍和切点一致" : "当前有 \(changed.count) 项变化").font(.headline)
                    ForEach(changed) { source in
                        let former = before[source.id], latest = now[source.id]
                        VStack(alignment:.leading,spacing:6) {
                            Button { locate(source) } label: {
                                Text(verbatim:source.name).lineLimit(1).truncationMode(.middle)
                            }.buttonStyle(.link)
                            Text(CutPosition.difference(former,latest) ?? "").foregroundStyle(sea)
                            Text("原 · \(former?.label ?? "未选")").foregroundStyle(.secondary)
                            if let former { Text(verbatim:former.reason).foregroundStyle(.secondary) }
                            Text("现 · \(latest?.label ?? "未选")")
                            if let latest { Text(verbatim:latest.reason) }
                            if let former, let latest, former.place != nil, latest.place != nil, former.offset != latest.offset {
                                Text(String(format:"原片入点 %.2f → %.2f 秒",Double(former.offset)/30,Double(latest.offset)/30))
                            }
                        }
                        Divider()
                    }
                } else { Text("完成本机分析后，逐项对照顺序、去留和切点。") }
            } else {
                Text("在改动之前留下对照").font(.headline)
                Text("首次手调或全组判断时自动记录。也可先记下当前方案，再换要求或素材。")
            }
            Button("将当前方案设为对照") { board.pin() }.disabled(!board.complete)
            Text("只保留一份对照。已生成的试剪副本可从最近草稿单独打开。").foregroundStyle(.secondary)
        }.frame(maxWidth:.infinity,alignment:.leading).font(.callout)
        .disabled(board.working)
        .alert("恢复对照方案？",isPresented:$restoring) {
            Button("取消",role:.cancel) {}
            Button("恢复") { board.restoreReference() }
        } message: {
            Text("恢复当时的范围、创作要求和备注，重新核对本机文件。只有文件一致才会还原判断和手调。不会发送请求或更改时间线。")
        }
    }
}

private struct PacketReview:View {
    let request:GroupPacket
    let approve:() -> Void
    @Environment(\.dismiss) private var dismiss
    var body:some View {
        VStack(alignment:.leading,spacing:14) {
            HStack {
                Label("核对发送范围",systemImage:"lock").font(.title2.bold())
                Spacer()
                Text("OpenAI · 1 次请求").foregroundStyle(orchid)
            }
            ScrollView { Text(verbatim:request.instruction).frame(maxWidth:.infinity,alignment:.leading).textSelection(.enabled) }
                .frame(height:request.instruction.count > 44 ? 66:24)
            HStack {
                Text("\(request.entries.count) 项素材 · \(request.count) 张缩略图")
                Spacer()
                Text(verbatim:request.analysis.model).font(.callout.monospaced()).lineLimit(1)
            }.foregroundStyle(Color.pale)
            ScrollView {
                LazyVStack(alignment:.leading,spacing:12) {
                    ForEach(request.entries,id:\.number) { row in
                        HStack(alignment:.top,spacing:10) {
                            Text(row.label).font(.system(.callout,design:.monospaced)).foregroundStyle(sea)
                            VStack(alignment:.leading,spacing:6) {
                                Text(verbatim:row.facts).font(.callout).textSelection(.enabled)
                                HStack(spacing:7) {
                                    ForEach(row.frames,id:\.seconds) { frame in
                                        VStack {
                                            FrameTile(still:frame).frame(width:132,height:82)
                                            Text(String(format:"%.3f 秒",frame.seconds)).font(.caption.monospacedDigit())
                                        }
                                    }
                                }
                            }
                        }
                        Divider()
                    }
                }.padding(14)
            }.background(Color.ink,in:RoundedRectangle(cornerRadius:10))
            Text("仅发送以上编号、要求、备注、证据与样本，以及剪辑指令。不发送文件名、路径、原视频或音频。新判断会替换旧建议和手调顺序，保留手动取舍。")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal:false,vertical:true)
            HStack {
                VStack(alignment:.leading,spacing:4) {
                    Text(String(format:"预估 $%.4f  /  预算 $%.2f",request.estimate,request.limit))
                        .foregroundStyle(request.estimate > request.limit ? Color.orange : sea)
                    Text(request.estimate > request.limit ? "超出预算，请减少样本或改用经济模式。" : "按 API 实际用量计费。")
                        .font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Button("取消") { dismiss() }.keyboardShortcut(.cancelAction).buttonStyle(ActionStyle())
                Button("确认发送并判断",action:approve).buttonStyle(ActionStyle(prominent:true))
                    .disabled(request.estimate > request.limit)
            }
        }.padding(22).frame(width:666,height:569).background(Color.panel)
    }
}
