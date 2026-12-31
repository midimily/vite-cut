import Darwin
import Foundation

/// Serialize edits and replies. Run the synchronous handshake off the main actor.
actor Engine {
    // Invoked around one nonblocking pipe write, never around a wait or a reply.
    typealias WriteGuard = @Sendable (_ send: () -> Int) throws -> Int
    private let session: EngineSession

    init(root: URL, executable: URL) throws {
        let session = try EngineSession(root: root, executable: executable)
        try session.connect()
        self.session = session
    }

    func call(_ tool: String, _ arguments: [String: Any], guardWrite: WriteGuard? = nil) throws -> [String: Any] {
        try Task.checkCancellation()
        return try session.call(tool, arguments, guardWrite: guardWrite)
    }

    func close() { session.close() }
}

private struct EngineError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

private final class EngineSession {
    typealias Object = [String: Any]
    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private let exited = DispatchSemaphore(value: 0)
    private let root: URL
    private var closed = false
    private var sequence = 0
    private var buffer = Data()

    // URL.standardizedFileURL can rewrite /private/tmp as /tmp on macOS.
    // Compare the same canonical POSIX paths reported by the Rust engine.
    private static func canonicalPath(_ url: URL) throws -> String {
        guard let path = realpath(url.path, nil) else { throw EngineError("无法访问工程工作目录。") }
        defer { free(path) }
        return String(cString: path)
    }

    init(root directory: URL, executable: URL) throws {
        let files = FileManager.default
        guard directory.isFileURL, executable.isFileURL, files.isExecutableFile(atPath: executable.path) else {
            throw EngineError("未找到可执行的 vite-cut 媒体引擎。")
        }
        try files.createDirectory(at: directory, withIntermediateDirectories: true)
        root = URL(fileURLWithPath: try Self.canonicalPath(directory), isDirectory: true)
        guard root.path != "/", !root.path.contains(":") else { throw EngineError("工程工作目录无效。") }
        let home = root.appendingPathComponent(".home")
        let tmp = home.appendingPathComponent("tmp")
        for dir in [home, tmp] {
            try files.createDirectory(at: dir, withIntermediateDirectories: true)
            guard try Self.canonicalPath(dir) == dir.path else {
                throw EngineError("工程临时目录不能是符号链接。")
            }
        }
        process.executableURL = executable
        process.currentDirectoryURL = root
        process.arguments = ["--mcp", "headless"]
        process.environment = ["HOME": home.path, "TMPDIR": tmp.path, "CONCAT_MCP_ROOTS": root.path]
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        process.terminationHandler = { [exited] _ in exited.signal() }
        // A crashed engine must never bring down the editor on the next write.
        let writer = input.fileHandleForWriting.fileDescriptor
        guard fcntl(writer, F_SETNOSIGPIPE, 1) != -1, fcntl(writer, F_SETFL, O_NONBLOCK) != -1 else {
            throw EngineError("无法初始化引擎通信管道。")
        }
        try process.run()
    }

    deinit { close() }

    func close() {
        guard !closed else { return }
        closed = true
        try? input.fileHandleForWriting.close()
        try? output.fileHandleForReading.close()
        if process.isRunning, exited.wait(timeout: .now() + 1) == .timedOut, process.isRunning {
            process.terminate()
            if exited.wait(timeout: .now() + 1) == .timedOut, process.isRunning {
                _ = kill(process.processIdentifier, SIGKILL)
            }
        }
    }

    func connect() throws {
        let protocolVersion = "2025-11-25"
        let hello = try request("initialize", [
            "protocolVersion": protocolVersion, "capabilities": [:] as Object,
            "clientInfo": ["name": "vite-cut", "version": Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev"]
        ])
        guard hello["protocolVersion"] as? String == protocolVersion else {
            throw EngineError("媒体引擎的 MCP 协议版本不兼容。")
        }
        try send(["jsonrpc": "2.0", "method": "notifications/initialized"], deadline: .now() + 5)
        let version = try call("concat_version", [:])
        guard version["concat"] as? String == "0.2.15", version["apiVersion"] as? String == "0.2",
              let capabilities = version["capabilities"] as? [String],
              capabilities.contains("vite-cut-engine"), capabilities.contains("export-worker") else {
            throw EngineError("媒体引擎版本或导出能力与当前应用不兼容。")
        }
        guard let mcp = version["mcp"] as? Object, mcp["mode"] as? String == "headless",
              mcp["writesUnder"] as? [String] == [root.path],
              let dirs = version["dirs"] as? Object,
              dirs["config"] as? String == root.path + "/.vite-cut/config",
              dirs["data"] as? String == root.path + "/.vite-cut/data" else {
            throw EngineError("媒体引擎的写入范围与工程工作目录不符。")
        }
    }

    func call(_ tool: String, _ arguments: Object, guardWrite: Engine.WriteGuard? = nil) throws -> Object {
        let result = try request("tools/call", ["name": tool, "arguments": arguments], guardWrite: guardWrite)
        let blocks = result["content"] as? [Object] ?? []
        if result["isError"] as? Bool == true {
            let detail = blocks.compactMap { $0["text"] as? String }.first ?? "引擎拒绝此操作"
            throw EngineError("\(tool) 操作失败，\(detail)")
        }
        guard var data = result["structuredContent"] as? Object else {
            throw EngineError("\(tool) 未返回有效结果。")
        }
        if tool == "preview_frame" {
            guard let image = blocks.first(where: { $0["mimeType"] as? String == "image/png" }),
                  let encoded = image["data"] as? String, let png = Data(base64Encoded: encoded),
                  png.starts(with: [137, 80, 78, 71, 13, 10, 26, 10]) else {
                throw EngineError("引擎未生成有效的预览帧。")
            }
            data["png"] = png
        }
        return data
    }

    private func request(_ method: String, _ params: Object, guardWrite: Engine.WriteGuard? = nil) throws -> Object {
        guard !closed, process.isRunning else { throw EngineError("媒体引擎已退出，请重新打开工程。") }
        sequence += 1
        let deadline = DispatchTime.now() + 30
        let reply: Object
        do {
            try send(["jsonrpc": "2.0", "method": method, "params": params, "id": sequence],
                     deadline: deadline, guardWrite: guardWrite)
            while true {
                let line = try readLine(deadline: deadline)
                guard let message = try JSONSerialization.jsonObject(with: line) as? Object,
                      message["jsonrpc"] as? String == "2.0" else { throw EngineError("引擎响应格式错误。") }
                if message["id"] == nil, message["method"] != nil { continue } // MCP progress notification
                guard message["id"] as? Int == sequence else { throw EngineError("引擎响应序号不一致。") }
                reply = message
                break
            }
        } catch {
            // A timed-out mutation may have succeeded. Never retry it or reuse its stream.
            close()
            throw error
        }
        if let error = reply["error"] as? Object {
            throw EngineError(error["message"] as? String ?? "引擎请求失败。")
        }
        guard let result = reply["result"] as? Object else { throw EngineError("引擎返回空响应。") }
        return result
    }

    private func wait(_ fd: Int32, for event: Int16, until deadline: DispatchTime) throws {
        var entry = pollfd(fd: fd, events: event, revents: 0)
        while true {
            let now = DispatchTime.now().uptimeNanoseconds
            guard now < deadline.uptimeNanoseconds else { throw EngineError("媒体引擎响应超时，请重新打开工程。") }
            let milliseconds = Int32((deadline.uptimeNanoseconds - now) / 1_000_000) + 1
            let ready = poll(&entry, 1, milliseconds)
            if ready == 0 || (ready < 0 && errno == EINTR) { continue }
            guard ready > 0, entry.revents & event != 0 else { throw EngineError("媒体引擎连接已中断。") }
            return
        }
    }

    private func send(_ message: Object, deadline: DispatchTime, guardWrite: Engine.WriteGuard? = nil) throws {
        guard JSONSerialization.isValidJSONObject(message) else { throw EngineError("引擎请求参数无效。") }
        var bytes = try JSONSerialization.data(withJSONObject: message)
        bytes.append(10)
        let fd = input.fileHandleForWriting.fileDescriptor
        if guardWrite != nil && bytes.count > fpathconf(fd, _PC_PIPE_BUF) {
            throw EngineError("受控写入超出单次原子派发限制。")
        }
        try bytes.withUnsafeBytes { raw in
            var sent = 0
            while sent < raw.count {
                try wait(fd, for: Int16(POLLOUT), until: deadline)
                let send = { write(fd, raw.baseAddress!.advanced(by: sent), raw.count - sent) }
                let count = try guardWrite?(send) ?? send()
                if count < 0 && (errno == EAGAIN || errno == EINTR) { continue }
                guard count > 0 else { throw EngineError("发送引擎请求失败。") }
                sent += count
            }
        }
    }

    private func readLine(deadline: DispatchTime) throws -> Data {
        let fd = output.fileHandleForReading.fileDescriptor
        var chunk = [UInt8](repeating: 0, count: 64 * 1024)
        var offset = buffer.startIndex
        while true {
            if let end = buffer[offset...].firstIndex(of: 10) {
                let line = buffer.prefix(upTo: end)
                buffer.removeSubrange(...end)
                return line
            }
            guard buffer.count < 64 * 1024 * 1024 else { throw EngineError("媒体引擎响应过大。") }
            offset = buffer.endIndex
            try wait(fd, for: Int16(POLLIN), until: deadline)
            let count = read(fd, &chunk, chunk.count)
            if count < 0 && errno == EINTR { continue }
            guard count > 0 else { throw EngineError("媒体引擎连接已中断。") }
            buffer.append(chunk, count: count)
        }
    }
}
