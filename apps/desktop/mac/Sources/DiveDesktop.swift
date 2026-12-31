import AppKit
import Carbon.HIToolbox

/// All image coordinates use a top-left origin. ScreenCaptureKit's screen rect is
/// in global points; the actual content can be inset inside the encoded surface.
struct DiveWindowGeometry: Equatable {
    let window, pixels: CGRect
    let scale, contentScale: CGFloat

    init?(window: CGRect, content: CGRect, scale: CGFloat, contentScale: CGFloat, surface: CGSize) {
        guard Self.finite(window), Self.finite(content), (1...4).contains(scale),
              contentScale.isFinite, contentScale > 0, surface.width > 0, surface.height > 0 else { return nil }
        let rect = content.applying(CGAffineTransform(scaleX: scale, y: scale))
        let bounds = CGRect(origin: .zero, size: surface)
        guard bounds.insetBy(dx: -1, dy: -1).contains(rect), !rect.isEmpty else { return nil }
        self.window = window
        self.scale = scale
        self.contentScale = contentScale
        pixels = rect.integral.intersection(bounds)
    }

    private static func finite(_ rect: CGRect) -> Bool {
        rect.origin.x.isFinite && rect.origin.y.isFinite && rect.width.isFinite && rect.height.isFinite &&
        rect.size.width > 0 && rect.size.height > 0
    }

    func highlight(_ rect: CGRect, current: CGRect, mainHeight: CGFloat) -> CGRect? {
        guard Self.finite(rect), CGRect(x: 0, y: 0, width: 1, height: 1).contains(rect),
              mainHeight.isFinite, mainHeight > 0, current == window else { return nil }
        return CGRect(x: window.minX + rect.minX * window.width,
                      y: mainHeight - window.minY - rect.maxY * window.height,
                      width: rect.width * window.width, height: rect.height * window.height)
    }
}

@MainActor
final class DiveDesktop {
    // T06–T08 and physical takeover have not been certified. No AX, event posting
    // or focus manipulation is made available to the capture path.
    static let writesEnabled = false

    struct Target {
        let id: CGWindowID
        let owner: NSRunningApplication
        let bundle: String
        let launch: Date

        var valid: Bool {
            !owner.isTerminated && owner.bundleIdentifier == bundle && owner.launchDate == launch
        }

        // Read only this selected window's current geometry. Never enumerate a desktop.
        func frame() -> CGRect? {
            guard valid, let info = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]],
                  let row = info.first, row[kCGWindowIsOnscreen as String] as? Bool == true,
                  row[kCGWindowOwnerPID as String] as? Int32 == owner.processIdentifier,
                  let bounds = row[kCGWindowBounds as String] as? [String: Any] else { return nil }
            return CGRect(dictionaryRepresentation: bounds as CFDictionary)
        }
    }

    nonisolated static func sensitive(_ value: String) -> Bool {
        let s = value.lowercased()
        return ["密码", "验证码", "安全代码", "密钥", "口令", "password", "passcode", "verification code",
                "one-time code", "api key", "private key"].contains(where: s.contains)
    }

    private var marker: NSPanel?
    private var guide: Task<Void, Never>?

    func clear() {
        guide?.cancel()
        guide = nil
        marker?.orderOut(nil)
        marker = nil
    }

    func show(_ rect: CGRect, on target: Target, geometry: DiveWindowGeometry) {
        clear()
        // Wait briefly for the user to bring the selected application forward.
        // Changing focus on the user's behalf is outside the observation grant.
        guide = Task { [weak self] in
            for _ in 0..<50 {
                guard !Task.isCancelled, target.valid, !IsSecureEventInputEnabled() else { return }
                if target.owner.isActive { break }
                try? await Task.sleep(for: .milliseconds(100))
            }
            guard !Task.isCancelled, target.owner.isActive, let frame = target.frame(),
                  let screen = NSScreen.screens.first,
                  let bounds = geometry.highlight(rect, current: frame, mainHeight: screen.frame.height) else { return }
            let panel = NSPanel(contentRect: bounds, styleMask: [.borderless, .nonactivatingPanel],
                                backing: .buffered, defer: false)
            panel.backgroundColor = .clear
            panel.isOpaque = false
            panel.hasShadow = false
            panel.ignoresMouseEvents = true
            panel.hidesOnDeactivate = false
            panel.contentView?.wantsLayer = true
            panel.contentView?.layer?.borderWidth = 3
            panel.contentView?.layer?.borderColor = NSColor.systemOrange.cgColor
            panel.contentView?.layer?.cornerRadius = 6
            self?.marker = panel
            panel.order(.above, relativeTo: Int(target.id))
            defer { panel.orderOut(nil) }
            for _ in 0..<20 {
                guard !Task.isCancelled, target.owner.isActive, target.frame() == frame,
                      !IsSecureEventInputEnabled() else { return }
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
    }
}
