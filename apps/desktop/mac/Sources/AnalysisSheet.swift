import AVFoundation
import SwiftUI
import UniformTypeIdentifiers

struct AnalysisTarget: Identifiable {
    let id = UUID()
    let source: Source
    let clip: Clip?
    let folder: URL
    var start: Double { clip?.sourceStart ?? 0 }
    var length: Double { clip?.duration ?? source.duration ?? 5 }
    var modes: [AnalysisMode] {
        if source.kind == "audio" { return [.sound] }
        return source.hasAudio == true ? [.vision, .sound] : [.vision]
    }
}

private struct SampleSelection: Equatable {
    let mode: AnalysisMode
    let profile: AnalysisProfile
    let frames: Int
    let seconds: Int
    let offset: Int
}

struct AnalysisSheet: View {
    let target: AnalysisTarget
    let locate: (Double) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var mode: AnalysisMode
    @State private var audioPosition = 0
    @State private var loaded: SampleSelection?
    @State private var sample: MediaSample?
    @State private var player: AVAudioPlayer?
    @ObservedObject var account: ModelAccount
    @State private var showSettings = false
    private var directory: ModelDirectory { account.directory }
    private var sync: Task<Void, Never>? { account.operation }
    @State private var question = ""
    @State private var result: Insight?
    @State private var error: String?
    @State private var operation: Task<Void, Never>?
    @AppStorage("analysis.profile") private var profile = AnalysisProfile.economy
    @AppStorage("analysis.vision") private var visionModel = ""
    @AppStorage("analysis.sound") private var soundModel = ""
    @AppStorage("analysis.frames") private var frames = 6
    @AppStorage("analysis.seconds") private var seconds = 30
    @AppStorage("analysis.detail") private var detail = "high"
    @AppStorage("analysis.visionEffort") private var visionEffort = ""
    @AppStorage("analysis.soundEffort") private var soundEffort = ""
    @AppStorage("analysis.output") private var output = 1800
    @AppStorage("analysis.cents") private var cents = 50

    init(target: AnalysisTarget, account: ModelAccount, locate: @escaping (Double) -> Void) {
        self.target = target
        self.locate = locate
        self.account = account
        _mode = State(initialValue: target.modes[0])
    }

    private var settings: AnalysisSettings {
        AnalysisSettings(profile: profile, customFrames: frames, customSeconds: seconds,
                         customEffort: mode == .vision ? visionEffort : soundEffort,
                         customDetail: detail, customOutput: output, customCents: cents)
    }
    private var selection: SampleSelection {
        SampleSelection(mode: mode, profile: profile, frames: settings.frames, seconds: settings.seconds,
                        offset: mode == .sound ? page.wrappedValue * settings.seconds : 0)
    }
    private var pages: Int { max(1, Int(ceil(target.length / Double(settings.seconds)))) }
    private var page: Binding<Int> {
        Binding(get: { min(pages - 1, audioPosition / settings.seconds) },
                set: { audioPosition = $0 * settings.seconds })
    }
    private var active: MediaSample? { selection == loaded ? sample : nil }
    private var sending: Bool { operation != nil }
    private var pin: String { mode == .vision ? visionModel : soundModel }
    private var choices: [ModelOption] {
        ModelRouter(cards: directory.cards, account: directory.account?.models).options(for: mode)
    }
    private var chosen: ModelOption? {
        let frameCount = active?.frames.count ?? (target.source.kind == "image" ? 1 : settings.frames)
        return ModelRouter.choose(choices, settings: settings, selected: pin, frames: frameCount,
                                  seconds: active?.audioDuration ?? min(target.length, Double(settings.seconds)),
                                  questionBytes: question.utf8.count)
    }
    private var estimate: Double? {
        guard let active else { return nil }
        return chosen?.estimate(settings, sample: active, question: question)
    }
    private var inBudget: Bool { (estimate ?? .infinity) <= Double(settings.cents) / 100 }
    private var ready: Bool { sync == nil && directory.accountIsCurrent && inBudget && question.utf8.count <= 1800 }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "sparkles").font(.title2).foregroundStyle(Color.pale)
                Text("素材理解").font(.title2.weight(.semibold))
                Text("OpenAI").foregroundStyle(.secondary)
                Spacer()
                Picker("分析模式", selection: $profile) {
                    ForEach(AnalysisProfile.allCases, id: \.self) { Text($0.title).tag($0) }
                }.labelsHidden().pickerStyle(.segmented).frame(width: 265).disabled(sending)
                Spacer()
                Button("完成") { dismiss() }.keyboardShortcut(.cancelAction).disabled(sending)
            }.padding(18)
            Divider()
            HStack(alignment: .top, spacing: 0) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        Text(target.source.name).font(.headline).lineLimit(1).truncationMode(.middle)
                        if target.modes.count > 1 {
                            Picker("分析内容", selection: $mode) {
                                ForEach(target.modes, id: \.self) { Text($0.title).tag($0) }
                            }.labelsHidden().pickerStyle(.segmented)
                        }
                        samplePreview
                        TextField("想关注什么？（可选）", text: $question, axis: .vertical)
                            .lineLimit(1...3).textFieldStyle(.roundedBorder)
                            .onChange(of: question) { _, new in
                                if new.count > 400 { question = String(new.prefix(400)) }
                            }
                        Divider()
                        credentials
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(16)
                }.frame(width: 354)
                Divider()
                ScrollView {
                    VStack(alignment: .leading, spacing: 15) {
                        modelPanel
                        Divider()
                        resultsPanel
                    }.frame(maxWidth: .infinity, alignment: .leading).padding(18)
                }.background(Color.ink.opacity(0.6))
            }.disabled(sending)
            Divider()
            if let error {
                Text(verbatim: error).foregroundStyle(.orange).font(.callout)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 18).padding(.top, 9)
            }
            footer
        }
        .frame(width: 792, height: 578)
        .background(Color.panel)
        .interactiveDismissDisabled(sending)
        .task(id: selection) { await prepare(selection) }
        .onAppear { account.autoConnect() }
        .onDisappear { operation?.cancel(); player?.stop() }
        .sheet(isPresented: $showSettings) { ModelSettings(account: account) }
    }

    private var credentials: some View {
        HStack {
            Label(account.status, systemImage: account.ready ? "checkmark.circle" : "person.crop.circle")
                .foregroundStyle(.secondary)
            Spacer()
            Button("模型设置") { showSettings = true }
        }
    }

    private var modelPanel: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(profile == .custom ? "模型与参数" : "自动匹配").font(.headline)
                Spacer()
                if directory.accountIsCurrent {
                    Label("\(choices.count) 个兼容型号", systemImage: "checkmark.circle")
                        .font(.caption).foregroundStyle(Color.pale)
                } else {
                    Text("预览 · 待同步账号").font(.caption).foregroundStyle(.secondary)
                }
                catalogMenu
            }
            if let warning = directory.warning {
                Label(warning, systemImage: "exclamationmark.triangle").font(.caption).foregroundStyle(.orange)
            } else if directory.imported {
                Text("使用本地导入的模型资料").font(.caption).foregroundStyle(.secondary)
            }
            if profile == .custom {
                customPanel
            }
            if let model = chosen {
                VStack(alignment: .leading, spacing: 7) {
                    HStack {
                        Text(verbatim: model.id).font(.system(.body, design: .monospaced).weight(.semibold))
                            .lineLimit(1).truncationMode(.middle).help(model.id)
                        Spacer()
                        if let effort = settings.effort(for: model) {
                            Text("推理 · \(effortLabel(effort))").font(.caption).foregroundStyle(Color.pale)
                        }
                    }
                    Text(rationale(model)).font(.callout).foregroundStyle(.secondary)
                    if let cost = estimate {
                        let money = String(format: "预估 $%.4f  /  预算 $%.2f", cost, Double(settings.cents) / 100)
                        Text(money).font(.callout.monospacedDigit()).foregroundStyle(inBudget ? Color.pale : .orange)
                    }
                    if estimate != nil && !inBudget {
                        Text("已超预算。请更换模型、减少采样或调整自定义预算。").foregroundStyle(.orange).font(.caption)
                    }
                    if model.card.deprecated {
                        Text("官方已标为弃用，建议改选其他型号。").font(.caption).foregroundStyle(.orange)
                    }
                }
                .padding(13).background(Color.pale.opacity(0.09), in: RoundedRectangle(cornerRadius: 10))
            } else {
                Text(profile == .custom && !pin.isEmpty ? "指定型号不可用，请重新选择或跟随推荐。" :
                     "未匹配到兼容且有定价的模型。请刷新模型或检查账号权限。")
                    .foregroundStyle(.orange).font(.callout)
            }
        }
    }

    private var catalogMenu: some View {
        Menu {
            if let updated = directory.published {
                Text("\(directory.imported ? "本机导入" : "最近更新") · \(updated.formatted(date: .abbreviated, time: .shortened))")
            } else {
                Text("随附资料 · \(directory.cards.count) 个型号")
            }
            Divider()
            Button("导入模型资料…") {
                let panel = NSOpenPanel()
                panel.allowedContentTypes = [.json]
                panel.message = "请选择可信来源的 vite-cut 模型资料。导入后会替换本机的能力与价格资料，账号权限仍由 OpenAI 核对。"
                panel.prompt = "导入"
                guard panel.runModal() == .OK, let file = panel.url else { return }
                do { try account.directory.importCatalog(file); error = nil }
                catch { self.error = "模型资料无效或无法写入，已保留原目录。" }
            }
            Button("恢复随附资料") {
                do { try account.directory.restoreBundled(); error = nil }
                catch { self.error = "无法恢复随附模型资料。" }
            }.disabled(directory.published == nil)
        } label: { Image(systemName: "ellipsis.circle").accessibilityLabel("模型资料") }
        .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize().disabled(sync != nil)
        .help("模型资料与离线更新")
    }

    private func effortLabel(_ effort: String) -> String {
        ["none": "关闭", "minimal": "极低", "low": "低", "medium": "中",
         "high": "高", "xhigh": "超高", "max": "最高"][effort] ?? effort
    }

    private func rationale(_ option: ModelOption) -> String {
        let policy: String
        switch profile {
        case .economy: policy = "优先低费用"
        case .professional: policy = option.card.featured == nil ? "优先推理能力" : "优先官方推荐"
        case .custom: policy = pin.isEmpty ? "跟随推荐" : "指定型号"
        }
        let detail = settings.detail == "low" ? "低细节" : "高细节"
        let range = mode == .sound ? "每段最多 \(settings.seconds) 秒" :
            (target.source.kind == "image" ? "单图" : "最多 \(settings.frames) 帧") + " · " + detail
        return "\(policy) · \(range) · 输出上限 \(settings.output) tokens"
    }

    private var customPanel: some View {
        VStack(alignment: .leading, spacing: 8) {
            Picker("模型", selection: mode == .vision ? $visionModel : $soundModel) {
                Text("跟随推荐").tag("")
                if !pin.isEmpty && !choices.contains(where: { $0.id == pin }) {
                    Text("\(pin)（不可用）").tag(pin)
                }
                ForEach(choices) { model in
                    Text(model.id + (model.card.deprecated ? "（弃用）" : "")).tag(model.id)
                }
            }
            if let option = chosen, !option.efforts.isEmpty {
                let effort = mode == .vision ? $visionEffort : $soundEffort
                let supported = option.efforts
                Picker("推理强度", selection: Binding(get: {
                    supported.contains(effort.wrappedValue) ? effort.wrappedValue : ""
                }, set: { effort.wrappedValue = $0 })) {
                    Text("模型默认").tag("")
                    ForEach(supported, id: \.self) { Text(effortLabel($0)).tag($0) }
                }
            }
            HStack {
                if mode == .sound {
                    Stepper("每段 \(seconds) 秒", value: $seconds, in: 1...30)
                } else {
                    if target.source.kind == "video" {
                        Stepper("最多 \(frames) 帧", value: $frames, in: 1...12)
                    }
                    Picker("画面细节", selection: $detail) {
                        Text("低").tag("low")
                        Text("高").tag("high")
                    }.pickerStyle(.segmented).frame(maxWidth: 175)
                }
            }
            HStack {
                Stepper("输出 \(output)", value: $output, in: 256...8192, step: 100)
                Spacer()
                Stepper(String(format: "预算 $%.2f", Double(cents) / 100), value: $cents, in: 1...500, step: 1)
            }.monospacedDigit()
        }.font(.callout)
    }

    @ViewBuilder private var resultsPanel: some View {
        HStack {
            Text("分析结果").font(.headline)
            Spacer()
            if let result {
                if result.profile == .economy {
                    Button("专业复核") { profile = .professional }
                        .help("切换模式并准备新样本，确认后才会发送")
                }
                Button("清除记录") { clearResult() }.buttonStyle(.plain).foregroundStyle(.secondary)
            }
        }
        if let result {
            let label = result.profile?.title ?? "旧版"
            Text("\(label) · \(result.model) · \(result.created.formatted(date: .abbreviated, time: .shortened))")
                .font(.caption).foregroundStyle(.secondary)
            Text(verbatim: result.text).textSelection(.enabled).lineSpacing(5)
            if let tokens = result.tokens {
                Text("本次用量 \(tokens) tokens").font(.caption).foregroundStyle(.secondary)
            }
        } else {
            VStack(spacing: 10) {
                Image(systemName: mode == .vision ? "viewfinder" : "waveform")
                    .font(.system(size: 30, weight: .light)).foregroundStyle(Color.pale)
                Text(mode == .vision ? "画面内容 · 构图 · 剪辑建议" : "对白主题 · 声音变化 · 剪辑建议")
                Text("结果按模式保存在此草稿，可以随时清除。")
                    .font(.caption).foregroundStyle(.secondary)
            }.frame(maxWidth: .infinity, minHeight: profile == .custom ? 90 : 160)
        }
    }

    private var footer: some View {
        HStack(spacing: 14) {
            if sending {
                ProgressView().controlSize(.small)
                Text("正在请求 OpenAI，取消后已发出的请求仍可能计费。")
                Spacer()
                Button("取消请求") { operation?.cancel() }.buttonStyle(ActionStyle())
            } else {
                VStack(alignment: .leading, spacing: 4) {
                    Text("确认后仅发送左侧样本、分析指令和你的问题给 OpenAI。")
                    Text("每次确认仅请求一次。预估费用仅供参考，实际按 API 用量计费。")
                        .foregroundStyle(.secondary)
                }.font(.system(size: 12))
                Spacer()
                Button(action: submit) {
                    Label(result == nil ? "发送并分析" : "重新发送并分析", systemImage: "arrow.up.circle")
                }.buttonStyle(ActionStyle(prominent: true, height: 36)).disabled(!ready)
            }
        }.padding(18)
    }

    @ViewBuilder private var samplePreview: some View {
        if mode == .sound && pages > 1 {
            HStack {
                Text("声音区间 \(page.wrappedValue + 1) / \(pages)").font(.callout)
                Spacer()
                Stepper("区间", value: page, in: 0...(pages - 1)).labelsHidden()
            }
        }
        if let active {
            if mode == .sound, let data = active.audio {
                HStack {
                    Button("试听") {
                        do {
                            player?.stop()
                            player = try AVAudioPlayer(data: data)
                            player?.play()
                        } catch { self.error = "无法播放声音样本。" }
                    }
                    Button("停止") { player?.stop() }
                    Spacer()
                    Text(String(format: "%.2f – %.2f 秒", active.audioStart, active.audioStart + active.audioDuration))
                        .font(.callout.monospacedDigit())
                }
                Text("原片音轨 · 单声道 WAV · \(data.count / 1024) KB，包含静音前的声音。")
                    .font(.caption).foregroundStyle(.secondary)
            } else {
                let single = active.frames.count == 1
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: single ? 1 : 3), spacing: 6) {
                    ForEach(Array(active.frames.enumerated()), id: \.offset) { index, image in
                        if let picture = NSImage(data: image.jpeg) {
                            Button {
                                if target.clip != nil && target.source.kind == "video" {
                                    dismiss()
                                    locate(image.time)
                                }
                            } label: {
                                ZStack(alignment: .bottomLeading) {
                                    Color.black.opacity(0.6)
                                    Image(nsImage: picture).resizable().scaledToFit().frame(maxWidth: .infinity, maxHeight: .infinity)
                                    if !single {
                                        Text(String(format: "%d · %.2fs", index + 1, image.time))
                                            .font(.system(size: 10).monospacedDigit()).padding(3)
                                            .background(.black.opacity(0.76), in: RoundedRectangle(cornerRadius: 3))
                                    }
                                }.frame(height: single ? 108 : (active.frames.count > 9 ? 45 : 58))
                                    .clipShape(RoundedRectangle(cornerRadius: 5))
                            }.buttonStyle(.plain)
                        }
                    }
                }
                let kb = active.frames.reduce(0) { $0 + $1.jpeg.count } / 1024
                Text("\(active.frames.count) 张 JPEG · \(kb) KB" +
                     (target.clip != nil && target.source.kind == "video" ? " · 点击样本定位到时间线" : ""))
                    .font(.caption).foregroundStyle(.secondary)
            }
        } else if error == nil {
            ProgressView("正在本机准备样本").controlSize(.small).frame(maxWidth: .infinity, minHeight: 70)
        } else {
            Button("重新准备样本") { Task { await prepare(selection) } }
        }
    }

    private func file(for sample: MediaSample, legacy: Bool = false) -> URL {
        let base = Insight.location(folder: target.folder, sourceID: target.source.id, sample: sample, mode: mode)
        return legacy ? base : base.deletingPathExtension().appendingPathExtension(profile.rawValue + ".json")
    }

    private func prepare(_ chosen: SampleSelection) async {
        player?.stop()
        sample = nil
        result = nil
        error = nil
        let sound = chosen.mode == .sound
        let offset = Double(chosen.offset)
        do {
            let prepared = try await MediaSample.prepare(url: target.source.url,
                kind: sound ? "audio" : target.source.kind, start: target.start + offset,
                duration: sound ? min(Double(chosen.seconds), target.length - offset) : target.length,
                includeAudio: sound, frameLimit: chosen.frames, audioLimit: chosen.seconds)
            guard selection == chosen, !Task.isCancelled else { return }
            let record = file(for: prepared)
            var data = try? Data(contentsOf: record)
            if data == nil && profile == .custom {
                data = try? Data(contentsOf: file(for: prepared, legacy: true))
            }
            if let data { result = try? JSONDecoder().decode(Insight.self, from: data) }
            sample = prepared
            loaded = chosen
        } catch {
            if selection == chosen && !Task.isCancelled { self.error = error.localizedDescription }
        }
    }

    private func clearResult() {
        guard let active else { return }
        do {
            let url = file(for: active, legacy: result?.profile == nil)
            if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
            result = nil
        } catch { self.error = "无法移除此草稿的分析记录。" }
    }

    private func submit() {
        guard let active, let chosen, ready, !sending else { return }
        error = nil
        player?.stop()
        let analysis = OpenAIAnalysis(option: chosen, settings: settings, sample: active, question: question)
        let destination = file(for: active)
        operation = Task {
            defer { operation = nil }
            do {
                let token = try account.verifiedToken()
                let insight = try await analysis.send(key: token)
                try Task.checkCancellation()
                result = insight
                do { try JSONEncoder().encode(insight).write(to: destination, options: .atomic) }
                catch { self.error = "分析已完成，但本机写入失败。请复制结果。" }
            } catch is CancellationError { self.error = "已取消，不会重试。已提交的请求可能产生费用。" }
            catch { self.error = error.localizedDescription }
        }
    }
}
