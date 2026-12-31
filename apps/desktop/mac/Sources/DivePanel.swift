import SwiftUI

struct DivePanel: View {
    @ObservedObject var editor: Editor
    @ObservedObject var session: DiveSession
    @ObservedObject var playback: Playback
    @ObservedObject var capture: DiveCapture
    @ObservedObject var mic: DiveMic
    init(editor: Editor) {
        self.editor = editor
        playback = editor.playback
        session = editor.dive
        capture = editor.dive.capture
        mic = editor.dive.mic
    }
    var body: some View {
        VStack(alignment:.leading,spacing:session.playbackReport == nil ? 10 : 8) {
            HStack {
                Image(systemName:"viewfinder").foregroundStyle(Color.pale)
                Text("Dive").font(.headline)
                Spacer()
                if session.paused || capture.source == nil {
                    Button("继续") { session.begin(editor) }
                } else { Button("暂停") { session.pause() }.help("暂停并停止派发  ⇧⌘.") }
                Button("结束") { editor.toggleDive() }
            }.buttonStyle(ActionStyle(height:26))
            if session.paused {
                Text("已暂停 · 继续后只观察当前项目").foregroundStyle(.secondary)
                if !session.message.isEmpty { Text(session.message) }
                savedBranch
                Spacer()
            } else {
                HStack(spacing:6) {
                    Circle().fill(capture.source == nil ? Color.secondary : Color.mint).frame(width:6,height:6)
                    Text(capture.source == .window ? "单窗口 · 仅本机只读" : (capture.source == nil ? "未共享" : "本项目 · 本机预览"))
                    Spacer()
                    if capture.source == .window {
                        Button("回到项目") { session.begin(editor) }
                    } else {
                        Button("选择窗口…") { session.window() }
                    }
                }.font(.caption).buttonStyle(.plain)
                if capture.source == .player, playback.isPlaying {
                    VStack(alignment:.leading,spacing:5) {
                        Text(editor.trial == nil ? "正在观察播放 · 暂停或播完后显示回顾" : "正在观察试剪 · 暂停或播完后显示回顾")
                        ProgressView(value:playback.time,total:max(playback.duration,0.001)).tint(.mint)
                    }.font(.caption).foregroundStyle(.mint)
                } else if capture.source == .player, session.playbackReport == nil, let error = playback.errorMessage {
                    Text(error).font(.caption).foregroundStyle(.orange).lineLimit(2)
                } else if capture.source == .player && session.proposal == nil && session.playbackReport == nil {
                    Text("播放时间线，暂停或播完后在这里查看回顾。")
                        .font(.caption).foregroundStyle(.secondary)
                } else if capture.source != .player || session.proposal != nil {
                    Text(capture.status + " · \(capture.frames) 帧 · 丢弃 \(capture.dropped)")
                        .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                }
                Picker("模式",selection:Binding(get:{ session.mode },set:session.switchMode)) {
                    ForEach(DiveSession.Mode.allCases,id:\.self) { mode in
                        Text(mode.rawValue).tag(mode).disabled(mode == .edit && capture.source != .player)
                    }
                }.labelsHidden().pickerStyle(.segmented)
                if let proposal = session.proposal {
                    Text("在新副本第 \(proposal.frame) 帧分割，增加一段画面。原稿、原声和时长保持不变。")
                        .fixedSize(horizontal:false,vertical:true)
                    HStack {
                        Button("确认分割") { session.confirm(proposal.id,editor:editor) }
                            .buttonStyle(ActionStyle(prominent:true))
                        Button("取消") { session.invalidate(clearReview:false) }.buttonStyle(ActionStyle())
                    }
                }
                ScrollView {
                    VStack(alignment:.leading,spacing:10) {
                        if capture.source == .player, let report = session.playbackReport, session.proposal == nil {
                            recap(report)
                        }
                        if capture.source == .player && session.proposal == nil { project }
                        if session.busy { HStack { ProgressView().controlSize(.small); Text("正在本机核对…") } }
                        if !session.message.isEmpty { Text(session.message).fixedSize(horizontal:false,vertical:true) }
                        if !session.samples.isEmpty {
                            LazyVGrid(columns:Array(repeating:GridItem(.flexible()),count:3),spacing:8) {
                                ForEach(session.samples,id:\.facts.ref) { sample in
                                    Button {
                                        editor.showDirector = false
                                        editor.seek(Double(sample.frame)/30,audio:false)
                                    } label: {
                                        VStack(alignment:.leading) {
                                            if let image = NSImage(data:sample.image) {
                                                Image(nsImage:image).resizable().scaledToFit().frame(maxHeight:70)
                                            }
                                            Text("第 \(sample.frame) 帧").font(.caption)
                                            Text(String(format:"源 %.2f 秒",Double(sample.facts.ref)/1e6))
                                                .font(.caption2).foregroundStyle(.secondary)
                                        }
                                    }.buttonStyle(.plain)
                                }
                            }
                        }
                        if let hit = session.inspected, let image = NSImage(data:hit.picture.jpeg) {
                            Button {
                                editor.showDirector = false
                                editor.seek(Double(hit.frame)/30,audio:false)
                            } label: {
                                VStack(alignment:.leading) {
                                    Image(nsImage:image).resizable().scaledToFit().frame(maxHeight:160)
                                    Text("定位到第 \(hit.frame) 帧").foregroundStyle(Color.pale)
                                }
                            }.buttonStyle(.plain)
                        } else if let frame = session.markedFrame, session.review == nil {
                            Button("定位到第 \(frame) 帧") {
                                editor.showDirector = false
                                editor.seek(Double(frame)/30,audio:false)
                            }
                        }
                        if capture.source == .player, let review = session.review { evidence(review) }
                        savedBranch
                        if capture.source != nil { observation }
                    }.frame(maxWidth:.infinity,alignment:.leading)
                }.id(session.playbackReport != nil) // Always open a new recap at the top, even after scrolling OCR.
                if session.canPropose {
                    Button("预览副本分割") { session.prepare(editor) }.buttonStyle(ActionStyle())
                }
                Divider()
                if capture.source == .player {
                    HStack {
                        Button { session.toggleMic(editor) } label: {
                            Image(systemName:mic.active ? "mic.fill":"mic.slash")
                                .foregroundStyle(mic.active ? Color.mint : Color.secondary)
                        }.help("单独开启或关闭本机语音").accessibilityLabel("本机语音")
                        Text(mic.status).font(.caption).lineLimit(2)
                    }.buttonStyle(.plain)
                    if mic.active {
                        Text("请说「马上停止」。紧急暂停按 ⇧⌘.").font(.caption).foregroundStyle(.orange)
                        if !mic.partial.isEmpty { Text(mic.partial).font(.caption).lineLimit(2) }
                    }
                }
                HStack {
                    TextField("下一刀、上一刀、刚才的提示",text:$session.input)
                        .textFieldStyle(.roundedBorder).onSubmit { session.ask(editor) }
                    Button { session.ask(editor) } label: {
                        Image(systemName:"arrow.up.circle.fill").font(.title2).foregroundStyle(Color.pale)
                    }.buttonStyle(.plain).accessibilityLabel("提交问题")
                }
            }
        }
        .font(.callout).padding(14).frame(width:284).frame(maxHeight:.infinity,alignment:.topLeading)
        .background(Color.panel,in:RoundedRectangle(cornerRadius:13))
    }

    private func recap(_ report: DivePlaybackReport) -> some View {
        VStack(alignment:.leading,spacing:6) {
            HStack {
                Label(report.title,systemImage:report.warning ? "exclamationmark.triangle.fill" : "text.viewfinder")
                    .font(.headline).foregroundStyle(report.warning ? Color.orange : .mint)
                Spacer()
                Button("重播本段") {
                    editor.showDirector = false
                    editor.seek(report.start,audio:false)
                    playback.toggle()
                }.buttonStyle(.plain).font(.caption).foregroundStyle(Color.pale)
                    .disabled(playback.errorMessage != nil)
            }
            Text("\(timecode(report.start)) – \(timecode(report.end)) · \(report.frames) 帧" + report.coverage)
                .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                .lineLimit(1).minimumScaleFactor(0.85)
            Text(report.detail).fixedSize(horizontal:false,vertical:true)
            if let frame = report.jumpFrame {
                Button {
                    editor.showDirector = false
                    editor.seek(Double(frame)/30,audio:false)
                } label: {
                    Label("定位到 " + timecode(Double(frame)/30),systemImage:"scope")
                }.buttonStyle(ActionStyle(height:26))
            }
        }.padding(10).frame(maxWidth:.infinity,alignment:.leading)
            .background((report.warning ? Color.orange : .mint).opacity(0.09),in:RoundedRectangle(cornerRadius:9))
    }

    @ViewBuilder private var selectedSource: some View {
        if let clip = editor.selection, let item = editor.state?.source(clip) {
            Text(item.name).fontWeight(.medium).lineLimit(1).truncationMode(.middle)
        }
    }

    @ViewBuilder private var project: some View {
        if session.playbackReport == nil { selectedSource }
        HStack {
            Button(playback.duration > 0 && playback.time >= playback.duration ? "从片头找切点" : "找下一刀") {
                session.submit(.next,editor:editor)
            }
                .buttonStyle(ActionStyle(prominent:true,height:29))
            Menu {
                Button("查看当前帧") { session.submit(.inspect(nil),editor:editor) }
                Button("对比三帧") { session.submit(.compare,editor:editor) }
                Button("上一镜头") { session.submit(.previous,editor:editor) }
                Button("这里有对白吗") { session.submit(.speech,editor:editor) }
                Button("查看抬手动作") { session.submit(.motion,editor:editor) }
                Button("核对导出状态") { session.submit(.exportStatus,editor:editor) }
            } label: {
                Text("查证").foregroundStyle(Color.pale).padding(.horizontal,8)
            }.menuStyle(.borderlessButton).fixedSize()
        }.disabled(session.busy || editor.directing)
        if session.playbackReport != nil { selectedSource }
        Toggle("保护时间线区间",isOn:$session.lockEnabled).toggleStyle(.checkbox)
        if session.lockEnabled {
            HStack {
                TextField("起始帧",text:$session.lower)
                Text("至")
                TextField("结束帧",text:$session.upper)
                Text("不含末帧").font(.caption)
            }.textFieldStyle(.roundedBorder)
        }
        if session.recoveryReady, let id = session.pending.first {
            Button("核对未完成的副本 · \(session.pending.count)") { session.reconcile(id,editor:editor) }
        }
    }

    @ViewBuilder private var savedBranch: some View {
        if let url = session.branch {
            Button("查看已核验副本") { editor.open(RecentDraft(id:url,modified:Date())) }
                .buttonStyle(ActionStyle(prominent:true))
        }
    }

    @ViewBuilder private func evidence(_ review: DiveMedia.Review) -> some View {
        Divider()
        switch review.decision.result {
        case let .suggest(frame,_):
            Text("建议第 \(frame) 帧  ·  \(timecode(Double(frame)/30))").font(.headline).foregroundStyle(.mint)
            Text(review.muted ? "原声静音，按画面选取" : "未命中疑似语音 · 点击原片画面定位")
                .font(.caption).foregroundStyle(.secondary)
            HStack {
                ForEach(review.pictures.indices,id:\.self) { i in
                    let pic = review.pictures[i]
                    let target = review.decision.previewFrames[i]
                    Button {
                        editor.showDirector = false
                        editor.seek(Double(target)/30,audio:false)
                    } label: {
                        VStack(alignment:.leading,spacing:3) {
                            if let image = NSImage(data:pic.jpeg) {
                                Image(nsImage:image).resizable().scaledToFit().frame(maxWidth:.infinity,maxHeight:78)
                            }
                            Text("第 \(target) 帧")
                            Text("PTS \(pic.pts[0])/\(pic.pts[1])").font(.caption2).foregroundStyle(.secondary)
                        }
                    }.buttonStyle(.plain)
                }
            }
        case .noSafeCut: Text("没有合适的切点").fontWeight(.medium)
        case .needsInput: Text("语音覆盖或时间映射不足，暂不推荐")
        }
        ForEach(review.decision.rejections.prefix(8),id:\.candidateId) { item in
            if let cut = review.scan.events.first(where:{ $0.id == item.candidateId }) {
                let reason = item.reason == "speech" ? "疑似语音" : "保护区"
                Text(String(format:"原片 %.3f 秒",Double(cut.sourceUs)/1e6) + " · 排除 · " + reason)
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        if review.decision.rejections.count > 8 {
            Text("另有 \(review.decision.rejections.count - 8) 处排除").font(.caption)
        }
    }

    @ViewBuilder private var observation: some View {
        if !capture.text.isEmpty {
            Divider()
            HStack {
                Text(capture.visible ? "当前可见 · OCR" : "已消失 · OCR")
                if let time = capture.timeUs {
                    Text(String(format:"观察第 %.1f 秒",Double(time)/1e6))
                }
            }.font(.caption).foregroundStyle(.secondary)
            if let crop = capture.preview {
                Image(decorative:crop,scale:1).resizable().scaledToFit().frame(maxHeight:88)
            }
            Text(capture.text).lineLimit(4)
            if let frame = capture.lastFrame, capture.source == .player {
                Button("定位到第 \(frame) 帧") { editor.showDirector = false; editor.seek(Double(frame)/30) }
            } else if capture.source == .window && capture.visible && session.mode == .guide {
                Button("在共享窗口框选") { capture.highlight() }
            }
        }
    }
}

struct DiveVideoMark: View {
    @ObservedObject var session: DiveSession
    @ObservedObject var capture: DiveCapture
    var body: some View {
        if session.mode == .guide, capture.source == .player, let rect = capture.rect {
            GeometryReader { proxy in
                RoundedRectangle(cornerRadius:4).stroke(Color.orange,lineWidth:2)
                    .frame(width:rect.width*proxy.size.width,height:rect.height*proxy.size.height)
                    .offset(x:rect.minX*proxy.size.width,y:rect.minY*proxy.size.height)
            }.allowsHitTesting(false)
        }
    }
}

struct DiveTimelineMark: View {
    @ObservedObject var session: DiveSession
    let scale: CGFloat
    let duration: Double
    var body: some View {
        ZStack(alignment:.topLeading) {
            if !session.paused, let lock = session.locks?.first, Double(lock.upperBound) <= ceil(duration*30) {
                Rectangle().fill(Color.orange.opacity(0.23)).frame(width:Double(lock.count)*scale/30,height:52)
                    .offset(x:Double(lock.lowerBound)*scale/30,y:21)
            }
            if session.mode == .guide, let frame = session.markedFrame {
                Rectangle().fill(Color.mint).frame(width:2,height:100).offset(x:Double(frame)*scale/30,y:14)
            }
        }.allowsHitTesting(false)
    }
}
