import SwiftUI

@MainActor final class ModelAccount: ObservableObject {
    @Published var directory: ModelDirectory
    @Published var saved: Bool
    @Published var error: String?
    @Published var operation: Task<Void, Never>?
    private var sessionKey = ""

    init(directory: ModelDirectory = ModelDirectory(), saved: Bool = OpenAIKey.saved) {
        self.directory = directory
        self.saved = saved
    }
    var ready: Bool { operation == nil && directory.accountIsCurrent }
    var status: String {
        if operation != nil { return "正在同步" }
        if ready { return "已连接 OpenAI" }
        return saved ? "待同步账号" : "设置 OpenAI"
    }

    func verifiedToken() throws -> String {
        let key = try saved ? OpenAIKey.read() : sessionKey
        guard ready && !key.isEmpty && directory.matches(key) else {
            directory.disconnect()
            throw CutError("密钥已更改或目录已过期，请到模型设置重新同步。")
        }
        return key
    }

    func sync(_ input: String = "", remember: Bool = false, force: Bool = true) {
        guard operation == nil else { return }
        error = nil
        operation = Task {
            defer { operation = nil }
            do {
                let typed = input.trimmingCharacters(in: .whitespacesAndNewlines)
                let token = try saved ? OpenAIKey.read() : (typed.isEmpty ? sessionKey : typed)
                guard !token.isEmpty else { throw CutError("请填写自己的 API Key。") }
                let next = try await directory.synchronized(key: token, force: force)
                try Task.checkCancellation()
                if remember && !saved {
                    try OpenAIKey.store(token)
                    saved = true
                }
                sessionKey = saved ? "" : token
                directory = next
            } catch is CancellationError { self.error = "已取消同步" }
            catch { directory.disconnect(); self.error = error.localizedDescription }
        }
    }

    func autoConnect() {
        if saved && !ready && UserDefaults.standard.bool(forKey: "analysis.autoSync") { sync(force: false) }
    }

    func disconnect() {
        do {
            let token = try saved ? OpenAIKey.read() : sessionKey
            if saved { try OpenAIKey.remove() }
            saved = false
            sessionKey = ""
            directory.disconnect()
            error = nil
            UserDefaults.standard.set(false, forKey: "analysis.autoSync")
            if !token.isEmpty { try AccountModels.forget(key: token, directory: ModelDirectory.root) }
        } catch { self.error = error.localizedDescription }
    }
}

struct ModelSettings: View {
    @ObservedObject var account: ModelAccount
    @Environment(\.dismiss) private var dismiss
    @State private var key = ""
    @State private var remember = false
    @State private var remove = false
    @AppStorage("analysis.autoSync") private var autoSync = false

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack {
                Label("模型设置", systemImage: "slider.horizontal.3").font(.title2.bold())
                Spacer()
                Button("完成") { dismiss() }.keyboardShortcut(.cancelAction)
            }
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Text("OpenAI").font(.title3.bold())
                    Spacer()
                    if account.ready {
                        Label("已同步", systemImage: "checkmark.circle.fill").foregroundStyle(Color.mint)
                    }
                }
                if account.saved || account.ready {
                    HStack {
                        Label(account.saved ? "已保存在本机钥匙串" : "仅本次启动有效", systemImage: "key")
                        Spacer()
                        Button(account.saved ? "移除密钥" : "断开") { remove = true }
                    }
                    if account.saved { Toggle("使用前自动检查模型目录，每 24 小时更新", isOn: $autoSync) }
                } else {
                    SecureField("OpenAI API Key", text: $key).textFieldStyle(.roundedBorder)
                    Toggle("连接成功后保存在本机钥匙串", isOn: $remember)
                }
                if let list = account.directory.account {
                    Text("\(list.models.count) 个账号型号 · \(list.fetched.formatted(date: .abbreviated, time: .shortened))")
                        .font(.callout).foregroundStyle(.secondary)
                }
                Text("同步仅核对账号权限和模型资料。只有在分析页确认后才会发送所列样本，按 OpenAI API 用量计费。")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }.padding(18).background(Color.white.opacity(0.05), in: RoundedRectangle(cornerRadius: 13))
                .disabled(account.operation != nil)
            if let hint = account.error ?? account.directory.warning {
                Text(verbatim: hint).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Spacer()
                if let task = account.operation {
                    ProgressView().controlSize(.small)
                    Button("取消同步") { task.cancel() }
                } else {
                    Button(account.ready ? "刷新模型" : "连接并同步模型") {
                        account.sync(key, remember: remember)
                    }.buttonStyle(ActionStyle(prominent: true))
                    .disabled(!account.saved && !account.ready && key.isEmpty)
                }
            }
        }.padding(24).frame(width: 464).background(Color.panel).preferredColorScheme(.dark)
        .alert("移除本机凭据并断开连接？", isPresented: $remove) {
            Button("取消", role: .cancel) {}
            Button("断开", role: .destructive) { key = ""; account.disconnect() }
        }
    }
}
