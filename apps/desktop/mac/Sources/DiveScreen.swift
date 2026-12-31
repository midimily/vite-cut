import AppKit
import Carbon.HIToolbox
import ScreenCaptureKit

/// One picker grant owns one window and one stream. There is deliberately no
/// fallback to a display, a cached ID, or SCShareableContent enumeration.
@MainActor
final class DiveScreen: NSObject, SCContentSharingPickerObserver, SCStreamOutput, SCStreamDelegate {
    private weak var owner: DiveCapture?
    private(set) var target: DiveDesktop.Target?
    private var stream: SCStream?
    private var saved: SCContentSharingPickerConfiguration?
    private var subscriptions: [NSObjectProtocol] = []
    private let picker = SCContentSharingPicker.shared

    init(owner: DiveCapture) { self.owner = owner }

    var isUnsafe: Bool {
        guard let target else { return false }
        return !target.valid || IsSecureEventInputEnabled()
    }

    func present() {
        guard !picker.isActive else { owner?.terminate("系统正在共享，请先结束其他共享"); return }
        let center = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.screensDidSleepNotification,
                     NSWorkspace.willSleepNotification] {
            subscriptions.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.owner?.terminate("会话已暂停，需重新选择窗口") }
            })
        }
        DistributedNotificationCenter.default().addObserver(self, selector: #selector(locked),
            name: Notification.Name("com.apple.screenIsLocked"), object: nil)
        var configuration = SCContentSharingPickerConfiguration()
        configuration.allowedPickerModes = [.singleWindow]
        configuration.allowsChangingSelectedContent = false
        if let id = Bundle.main.bundleIdentifier { configuration.excludedBundleIDs = [id] }
        saved = picker.defaultConfiguration
        picker.defaultConfiguration = configuration
        picker.add(self)
        picker.isActive = true
        picker.present(using: .window)
    }

    @objc private nonisolated func locked() {
        Task { @MainActor [weak self] in self?.owner?.terminate("屏幕已锁定，已结束共享") }
    }

    func stop() {
        owner = nil
        target = nil
        if let stream {
            try? stream.removeStreamOutput(self, type: .screen)
            stream.stopCapture { _ in }
            self.stream = nil
        }
        if let saved {
            picker.remove(self)
            picker.isActive = false
            picker.defaultConfiguration = saved
            self.saved = nil
        }
        for token in subscriptions { NSWorkspace.shared.notificationCenter.removeObserver(token) }
        subscriptions.removeAll()
        DistributedNotificationCenter.default().removeObserver(self)
    }

    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
        Task { @MainActor [weak self] in self?.owner?.terminate("已取消窗口共享") }
    }

    nonisolated func contentSharingPickerStartDidFailWithError(_ error: Error) {
        Task { @MainActor [weak self] in self?.owner?.terminate("无法打开系统窗口选择器") }
    }

    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter,
                                          for stream: SCStream?) {
        Task { @MainActor [weak self] in
            guard let self, let owner = self.owner else { return }
            guard stream == nil, self.stream == nil, filter.style == .window,
                  filter.includedWindows.count == 1, let window = filter.includedWindows.first,
                  let app = window.owningApplication, app.processID != getpid(), window.windowID != 0,
                  let process = NSRunningApplication(processIdentifier: app.processID),
                  let launch = process.launchDate, !app.bundleIdentifier.isEmpty,
                  process.bundleIdentifier == app.bundleIdentifier, !IsSecureEventInputEnabled() else {
                owner.terminate("请选择一个可见的非敏感窗口")
                return
            }
            self.target = DiveDesktop.Target(id: window.windowID, owner: process, bundle: app.bundleIdentifier, launch: launch)
            let size = filter.contentRect.size
            let scale = min(CGFloat(filter.pointPixelScale), 1920 / max(size.width, size.height))
            guard size.width > 0, size.height > 0, scale.isFinite, scale > 0 else {
                owner.terminate("窗口尺寸不可用")
                return
            }
            let config = SCStreamConfiguration()
            config.width = max(2, Int((size.width * scale).rounded()))
            config.height = max(2, Int((size.height * scale).rounded()))
            config.pixelFormat = kCVPixelFormatType_32BGRA
            config.minimumFrameInterval = CMTime(value: 1, timescale: 30)
            config.queueDepth = 3
            config.capturesAudio = false
            config.captureMicrophone = false
            config.showsCursor = false
            config.ignoreShadowsSingleWindow = true
            config.includeChildWindows = false
            let capture = SCStream(filter: filter, configuration: config, delegate: self)
            self.stream = capture
            do {
                try capture.addStreamOutput(self, type: .screen, sampleHandlerQueue: .main)
                try await capture.startCapture()
                if self.stream !== capture { try? await capture.stopCapture() }
            } catch { self.owner?.terminate("窗口不可见或共享未获允许") }
        }
    }

    nonisolated func stream(_ stream: SCStream, didStopWithError error: Error) {
        Task { @MainActor [weak self] in self?.owner?.terminate("系统已结束窗口共享") }
    }
    nonisolated func streamDidBecomeInactive(_ stream: SCStream) {
        Task { @MainActor [weak self] in self?.owner?.terminate("所选窗口已关闭") }
    }

    private static func rectangle(_ value: Any?) -> CGRect? {
        if let rect = value as? CGRect { return rect }
        guard let map = value as? [String: Any] else { return nil }
        return CGRect(dictionaryRepresentation: map as CFDictionary)
    }

    nonisolated func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer,
                            of type: SCStreamOutputType) {
        guard type == .screen else { return }
        // The stream output is explicitly registered on .main. Only metadata
        // checks and the bounded handoff run here, never pixel work or Vision.
        MainActor.assumeIsolated {
            guard stream === self.stream, let owner else { return }
            guard !isUnsafe, sample.isValid,
                  let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                              as? [[SCStreamFrameInfo: Any]])?.first,
                  let raw = info[.status] as? Int, let status = SCFrameStatus(rawValue: raw) else {
                owner.terminate("当前窗口不可见，已结束共享")
                return
            }
            if status == .idle || status == .started { return }
            guard status == .complete, let pixels = sample.imageBuffer,
                  let display = info[.displayTime] as? UInt64,
                  let scale = info[.scaleFactor] as? CGFloat, let contentScale = info[.contentScale] as? CGFloat,
                  let content = Self.rectangle(info[.contentRect]), let frame = Self.rectangle(info[.screenRect]),
                  let geometry = DiveWindowGeometry(window: frame, content: content, scale: scale,
                      contentScale: contentScale, surface: CGSize(width: CVPixelBufferGetWidth(pixels),
                                                                height: CVPixelBufferGetHeight(pixels))) else {
                owner.terminate("窗口画面或位置不可用，已结束共享")
                return
            }
            let instant = CMClockMakeHostTimeFromSystemUnits(display).convertScale(1_000_000, method: .roundTowardZero)
            owner.accept(pixels, capturedUs: Int(instant.value), window: geometry)
        }
    }
}
