import AVFoundation
import Combine

// Mono 16 kHz. Retain an utterance and a small pre-roll, never an audio file.
// One outstanding inference per mic. Partial windows cannot trigger an edit.
final class DiveAudioWindow: @unchecked Sendable {
    private let lock = NSLock()
    private var pending = [Float](), speech = [Float](), prefix = [Float]()
    private var lastSent = 0, quiet = 0
    private var final: Data?
    private var overflow = false

    func append(_ samples: UnsafeBufferPointer<Float>) {
        lock.lock()
        defer { lock.unlock() }
        pending.append(contentsOf:samples)
        var i = 0
        while pending.count - i >= 320 {
            let frame = pending[i..<(i+320)]
            i += 320
            let voiced = frame.reduce(Float.zero) { $0 + $1 * $1 } > 0.012 * 0.012 * 320
            if speech.isEmpty && !voiced {
                prefix.append(contentsOf:frame)
                if prefix.count > 3200 { prefix.removeFirst(320) }
                continue
            }
            if speech.isEmpty { speech = prefix; prefix.removeAll() }
            quiet = voiced ? 0 : quiet + 1
            speech.append(contentsOf:frame)
            if quiet >= 20 || speech.count >= 12*16000 {
                if final != nil || (quiet < 20 && speech.count >= 12*16000) { overflow = true }
                else if speech.count >= 8000 { final = speech.withUnsafeBytes { Data($0) } }
                lastSent = 0
                quiet = 0
                speech.removeAll()
            }
        }
        pending.removeFirst(i)
    }

    func take() throws -> (bytes:Data, final:Bool)? {
        lock.lock()
        defer { lock.unlock() }
        if overflow { throw DiveWire.Failure.invalid }
        if let final { self.final = nil; return (final, true) }
        guard speech.count >= 9600, speech.count - lastSent >= 6400 else { return nil }
        lastSent = speech.count
        return (speech.suffix(32000).withUnsafeBytes { Data($0) }, false)
    }
}

@MainActor
final class DiveMic: ObservableObject {
    @Published private(set) var active = false
    @Published private(set) var status = "麦克风已关闭"
    @Published private(set) var partial = ""
    private var task: Task<Void, Never>?
    private var engine: AVAudioEngine?
    private(set) var generation = 0

    func deliver(_ words: String, final: Bool, token: Int, heard: @MainActor (String,Bool) -> Void) {
        guard token == generation, active, !words.isEmpty else { return }
        partial = words
        heard(words,final)
    }

    func stop(_ reason: String = "麦克风已关闭") {
        generation += 1
        task?.cancel()
        task = nil
        engine?.inputNode.removeTap(onBus:0)
        engine?.stop()
        engine = nil
        active = false
        partial = ""
        status = reason
    }

    func start(resources: URL, heard: @escaping @MainActor (String, Bool) -> Void) {
        guard !active else { return }
        guard FileManager.default.fileExists(atPath:resources.appendingPathComponent("ggml-base.bin").path) else {
            status = "未安装本地语音权重，请用文字"
            return
        }
        active = true
        status = "正在检查麦克风"
        let token = generation
        task = Task { [weak self] in
            guard await AVCaptureDevice.requestAccess(for:.audio) else {
                if self?.generation == token { self?.stop("麦克风未授权，请用文字") }
                return
            }
            guard self?.generation == token else { return }
            self?.status = "正在加载本机语音"
            let worker = DiveModel(resources:resources,mode:.voice)
            do { try await worker.warm() }
            catch {
                if self?.generation == token { self?.stop("本机语音不可用，请用文字") }
                return
            }
            guard self?.generation == token else { return }
            let input = AVAudioEngine()
            let hardware = input.inputNode.outputFormat(forBus:0)
            guard hardware.sampleRate > 0, hardware.channelCount > 0,
                  let mono = AVAudioFormat(standardFormatWithSampleRate:16000, channels:1),
                  let converter = AVAudioConverter(from:hardware, to:mono) else {
                self?.stop("没有可用的麦克风")
                return
            }
            let window = DiveAudioWindow()
            input.inputNode.installTap(onBus:0, bufferSize:1024, format:hardware) { buffer, _ in
                let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength)*16000/hardware.sampleRate)) + 64
                guard let out = AVAudioPCMBuffer(pcmFormat:mono, frameCapacity:capacity) else { return }
                var supplied = false
                var error: NSError?
                _ = converter.convert(to:out, error:&error) { _, flag in
                    if supplied { flag.pointee = .noDataNow; return nil }
                    supplied = true
                    flag.pointee = .haveData
                    return buffer
                }
                if error == nil, let ch = out.floatChannelData?.pointee {
                    window.append(UnsafeBufferPointer(start:ch, count:Int(out.frameLength)))
                }
            }
            self?.engine = input
            do {
                try input.start()
                self?.status = "正在听 · 本地 Whisper"
                while self?.generation == token {
                    try await Task.sleep(for:.milliseconds(40))
                    guard input.isRunning, AVCaptureDevice.authorizationStatus(for:.audio) == .authorized else {
                        throw DiveWire.Failure.unavailable
                    }
                    guard let chunk = try window.take() else { continue }
                    let result = try await worker.infer(epoch:token,refs:[0],inputs:[chunk.bytes])
                    if let text = result.transcript {
                        self?.deliver(text,final:chunk.final,token:token,heard:heard)
                    }
                }
            } catch {
                if self?.generation == token { self?.stop("语音中断或超时，请用文字") }
            }
            await worker.stop()
        }
    }
}
