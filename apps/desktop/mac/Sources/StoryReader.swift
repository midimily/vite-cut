import SwiftUI
import UniformTypeIdentifiers

/// A reading surface first. Pressing Edit opens text fields, never timeline controls.
struct StoryReader: View {
    @ObservedObject var story: StorySession
    let paper: StoryPaper
    let approved: Bool
    @Environment(\.dismiss) private var dismiss
    @State private var scenes: Bool
    @State private var editing = false
    @State private var text: StoryOption
    @State private var preview: StoryMoment?
    @State private var problem: String?
    @State private var exported = false
    @State private var discard = false

    init(story:StorySession,option:StoryOption,approved:Bool = false,scenes:Bool = false) {
        self.story = story
        self.approved = approved
        paper = story.paper(for:option,approved:approved)
        _text = State(initialValue:option)
        _scenes = State(initialValue:scenes)
    }

    var body: some View {
        VStack(alignment:.leading,spacing:0) {
            HStack(spacing:12) {
                VStack(alignment:.leading,spacing:5) {
                    Text(text.title).font(.title2.bold()).lineLimit(1)
                    Text(paper.credit + "  ·  " + paper.displayStatus).font(.caption).foregroundStyle(.secondary)
                }.frame(maxWidth:.infinity,alignment:.leading)
                Picker("剧本",selection:$scenes) {
                    Text("故事梗概").tag(false)
                    Text("分场视听稿").tag(true)
                }.pickerStyle(.segmented).labelsHidden().fixedSize()
            }.padding(.horizontal,22).frame(height:72)
            Divider()
            ScrollView {
                VStack(alignment:.leading,spacing:16) {
                    if scenes { breakdown }
                    else if text.draft != nil { synopsis }
                    else { Text(text.summary) }
                }.padding(22).frame(maxWidth:.infinity,alignment:.leading)
            }.id(scenes)
            Divider()
            HStack(spacing:12) {
                if editing {
                    Text("文字会保存到这个方向。改稿后需重新确认，已剪版本会保留。")
                        .font(.callout).foregroundStyle(.secondary)
                    Spacer()
                    Button("取消修改") {
                        if text == paper.option { editing = false } else { discard = true }
                    }.buttonStyle(ActionStyle())
                    Button("保存改稿") {
                        do {
                            try story.saveWriting(text,basedOn:paper.option)
                            dismiss()
                        } catch { problem = error.localizedDescription }
                    }.buttonStyle(ActionStyle(prominent:true)).disabled(text == paper.option)
                } else {
                    Button { export() } label: { Label("导出剧本",systemImage:"square.and.arrow.up") }
                        .buttonStyle(ActionStyle()).help("保存 Markdown 剧本到本机")
                    Text(exported ? "已保存到本机" : "含素材文件名和时间码，不含原片。").font(.caption).foregroundStyle(.secondary)
                    Spacer()
                    if !approved && text.draft != nil {
                        Button("改写剧本") { editing = true }.buttonStyle(ActionStyle())
                    }
                    Button(approved ? "返回剪辑" : "返回选故事") { dismiss() }
                        .buttonStyle(ActionStyle(prominent:true)).keyboardShortcut(.cancelAction)
                }
            }.padding(.horizontal,22).frame(height:62).background(Color.panel)
        }.frame(width:820,height:550).background(Color.ink)
        .interactiveDismissDisabled(editing)
        .alert("放弃刚才的文字修改？",isPresented:$discard) {
            Button("继续写",role:.cancel) {}
            Button("放弃修改",role:.destructive) { text = paper.option; editing = false }
        }
        .alert("没有保存",isPresented:Binding(get:{ problem != nil },set:{ if !$0 { problem = nil } })) {
            Button("好") { problem = nil }
        } message: { Text(problem ?? "") }
        .sheet(item:$preview) { m in
            if let source = story.source(m) {
                StoryPreview(source:source,moment:m,hash:story.fingerprints[m.sourceID])
            }
        }
    }

    private func draft(_ key:WritableKeyPath<StoryDraft,String>) -> Binding<String> {
        Binding(get:{ text.draft?[keyPath:key] ?? "" },set:{ text.draft?[keyPath:key] = $0 })
    }
    private func scene(_ i:Int,_ key:WritableKeyPath<StoryScene,String>) -> Binding<String> {
        Binding(get:{ text.beats[i].scene?[keyPath:key] ?? "" },set:{ text.beats[i].scene?[keyPath:key] = $0 })
    }

    private func field(_ label:String,_ value:Binding<String>,limit:Int = 180,
                       tint:Color = .pale) -> some View {
        VStack(alignment:.leading,spacing:6) {
            HStack {
                Text(label).foregroundStyle(tint).font(.callout.weight(.semibold))
                if editing {
                    let count = value.wrappedValue.count
                    Text("\(count) / \(limit)").font(.caption2)
                        .foregroundStyle(count > limit || count == 0 ? Color.orange : Color.secondary)
                }
            }
            if editing {
                TextField(label,text:value,axis:.vertical).textFieldStyle(.roundedBorder).lineLimit(1...8)
            } else {
                Text(verbatim:value.wrappedValue).lineSpacing(4).fixedSize(horizontal:false,vertical:true)
                    .textSelection(.enabled)
            }
        }.frame(maxWidth:.infinity,alignment:.leading)
    }

    @ViewBuilder private var synopsis: some View {
        if editing { field("片名",$text.title,limit:120) }
        field("一句话故事",$text.summary,limit:150,tint:.mint).font(.system(size:16,weight:.medium))
        HStack(alignment:.top,spacing:24) {
            field("主体与视角",draft(\.subject))
            field("观众想知道什么",draft(\.question))
        }
        Divider()
        field("故事梗概",draft(\.synopsis),limit:600).font(.system(size:14))
        HStack(alignment:.top,spacing:24) {
            field("最后一场",draft(\.ending))
            field("画面和声音怎么配合",draft(\.approach))
        }
        field("还要核实",draft(\.check),tint:.orange)
            .padding(12).background(.orange.opacity(0.06),in:RoundedRectangle(cornerRadius:8))
        if !editing {
            Button("逐场看画面和声音  →") { scenes = true }.buttonStyle(.plain).foregroundStyle(Color.pale)
        }
    }

    @ViewBuilder private var breakdown: some View {
        Text("点缩略图回看原片和原声。导出的剧本会列出精确到帧的取用范围。")
            .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal:false,vertical:true)
        ForEach(text.beats.indices,id:\.self) { i in
            let row = paper.rows[i]
            let beat = text.beats[i]
            VStack(alignment:.leading,spacing:12) {
                HStack(spacing:10) {
                    Text(row.number).font(.headline.monospacedDigit()).foregroundStyle(Color.mint)
                    if editing { TextField("场名",text:$text.beats[i].title).textFieldStyle(.roundedBorder) }
                    else { Text(beat.title).font(.headline).lineLimit(2).help(beat.title) }
                    Spacer()
                    Text(row.displayCut == "待定" ? "时长待定" : "预计成片  " + row.displayCut)
                        .font(.caption.monospacedDigit()).foregroundStyle(.secondary).fixedSize()
                }
                HStack(alignment:.top,spacing:16) {
                    if let m = story.moment(beat.id) {
                        Button { preview = m } label: {
                            StoryImage(moment:m).frame(width:122,height:80)
                                 .overlay(alignment:.bottomTrailing) { Image(systemName:m.kind == "image" ? "magnifyingglass" : "play.fill")
                                    .font(.caption).padding(6).background(.black.opacity(0.64),in:Circle()).padding(4) }
                                .clipShape(RoundedRectangle(cornerRadius:7))
                        }.buttonStyle(.plain).help("回看原片").accessibilityLabel("回看第 \(i+1) 场")
                    }
                    field("画面",scene(i,\.picture),limit:160)
                    field("声音建议",scene(i,\.sound),limit:160)
                }
                field("这一场的作用",$text.beats[i].purpose,limit:350,tint:.mint)
                Divider()
                HStack {
                    Text(row.displaySource).lineLimit(1).truncationMode(.middle).help(row.source)
                    Spacer()
                    Text(row.evidence).fixedSize()
                }.font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }.padding(15).background(Color.panel,in:RoundedRectangle(cornerRadius:12))
        }
        ForEach(paper.notes,id:\.self) { note in Text(note).font(.callout).foregroundStyle(.secondary) }
        Text("改写文字不会改变剪点或合成声音。换段、减段请回到故事页。").font(.callout).foregroundStyle(.secondary)
    }

    private func export() {
        let panel = NSSavePanel()
        panel.title = "导出剧本与分场视听稿"
        panel.allowedContentTypes = [UTType(filenameExtension:"md") ?? .plainText]
        panel.nameFieldStringValue = String(paper.option.title.prefix(36)).replacingOccurrences(of:"/",with:"-")
            .replacingOccurrences(of:":",with:"-") + " · 剧本.md"
        panel.message = "包含原片文件名及时间码。分享前请核对内容。"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            try paper.markdown.write(to:url,atomically:true,encoding:.utf8)
            exported = true
        } catch { problem = error.localizedDescription }
    }
}
