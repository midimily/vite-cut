import AppKit

// Hidden, process-owned AppKit windows. All mutations are confined to this test
// executable. No event injection, clipboard, foreground switching or AX calls.
@main @MainActor
enum DiveDesktopSmoke {
    private typealias D = DiveDesktop
    private enum Failure: Error { case setup, readback }

    @MainActor
    private final class Fixture: NSObject {
        let window: NSWindow
        let identity: D.Window
        let preview = NSButton(title: "预览", target: nil, action: nil)
        let submit = NSButton(title: "提交", target: nil, action: nil)
        let field = NSTextField(string: "")
        let secret = NSSecureTextField()
        let scroll = NSScrollView()
        let slider = NSSlider(value: 0, minValue: 0, maxValue: 1, target: nil, action: nil)
        let mark = NSView()
        private(set) var previews = 0, submissions = 0
        private var ids = [ObjectIdentifier: UUID]()
        var generation = 0

        init(_ x: CGFloat, launch: Date) throws {
            window = NSWindow(contentRect: CGRect(x: x, y: 120, width: 420, height: 350),
                              styleMask: [.titled], backing: .buffered, defer: false)
            guard window.windowNumber > 0, let root = window.contentView else { throw Failure.setup }
            identity = D.Window(pid: getpid(), bundle: "test.vite-cut.dive", launched: launch,
                                id: CGWindowID(window.windowNumber))
            super.init()
            window.isReleasedWhenClosed = false
            window.ignoresMouseEvents = true
            preview.frame = NSRect(x: 16, y: 290, width: 120, height: 28)
            preview.target = self
            preview.action = #selector(viewPreview)
            submit.frame = NSRect(x: 238, y: 290, width: 116, height: 28)
            submit.target = self
            submit.action = #selector(send)
            field.frame = NSRect(x: 24, y: 240, width: 164, height: 24)
            secret.frame = NSRect(x: 224, y: 240, width: 164, height: 24)
            slider.frame = NSRect(x: 24, y: 200, width: 252, height: 22)
            scroll.frame = NSRect(x: 24, y: 18, width: 360, height: 158)
            scroll.documentView = NSView(frame: NSRect(x: 0, y: 0, width: 360, height: 920))
            for view in [preview, submit, field, secret, slider, scroll] as [NSView] {
                root.addSubview(view)
                ids[ObjectIdentifier(view)] = UUID()
            }
            root.layoutSubtreeIfNeeded()
        }

        @objc private func viewPreview() { previews += 1 }
        @objc private func send() { submissions += 1 }

        func inspect(_ view: NSView, selected: NSWindow?, time: UInt64) throws -> D.Observation {
            guard view.window === window, let root = window.contentView, let token = ids[ObjectIdentifier(view)] else {
                throw Failure.setup
            }
            let role: D.Control.Role
            if view === field { role = .title }
            else if view === secret { role = .secure }
            else if view === preview { role = .preview }
            else if view === submit { role = .submit }
            else if view === slider { role = .slider }
            else if view === scroll { role = .document }
            else { throw Failure.setup }
            let title = (view as? NSButton)?.title
            let matches = title.map { name in
                root.subviews.compactMap { $0 as? NSButton }.filter { $0.title == name && !$0.isHidden }.count
            } ?? 1
            let location = view.convert(NSPoint(x: view.bounds.midX, y: view.bounds.midY), to: root)
            let hit = root.hitTest(location)
            let target = D.Control(window: identity, element: token, role: role, name: title ?? String(describing: role),
                                   frame: window.convertToScreen(view.convert(view.bounds, to: nil)), generation: generation)
            return D.Observation(target: target, sampledUs: time, matches: matches, active: selected === window,
                                 hit: !view.isHidden && (hit === view || hit?.isDescendant(of: view) == true),
                                 enabled: (view as? NSControl)?.isEnabled ?? true, sensitive: view is NSSecureTextField)
        }

        func proposal(_ view: NSView, _ intent: D.Step.Intent, at time: UInt64) throws -> D.Step {
            let before = try inspect(view, selected: window, time: time)
            return D.Step(id: UUID(), target: before.target, intent: intent, issuedUs: time)
        }
    }

    @MainActor
    private final class Host {
        let windows: Set<D.Window>
        var selected: NSWindow?
        private(set) var actions = 0

        init(_ a: Fixture, _ b: Fixture) {
            windows = [a.identity, b.identity]
            selected = a.window
        }

        func plan(_ list: [D.Step]) -> D.Plan {
            D.Plan(windows: windows, approved: list, startUs: 0)
        }

        // The validation and readback occur in the same main-actor turn.
        func apply(_ request: D.Step, to host: Fixture, _ view: NSView, using plan: D.Plan,
                   now: UInt64 = 1_001, sampled: UInt64 = 1_001) throws -> D.Block? {
            let sample = try host.inspect(view, selected: selected, time: sampled)
            if let block = plan.check(request, observing: sample, nowUs: now) { return block }
            guard windows.contains(host.identity), view.window === host.window, !host.window.isVisible else {
                throw Failure.setup
            }
            let old = host.previews
            let ok: Bool
            switch request.intent {
            case .focus:
                selected = host.window
                ok = host.window.makeFirstResponder(view) && host.window.firstResponder === view
            case .highlight:
                host.mark.frame = view.frame.insetBy(dx: -3, dy: -3)
                host.mark.wantsLayer = true
                host.mark.layer?.borderWidth = 2
                host.window.contentView?.addSubview(host.mark)
                ok = host.mark.window === host.window && host.mark.frame.contains(view.frame)
                host.mark.removeFromSuperview()
            case .pressPreview:
                host.preview.performClick(nil)
                ok = host.previews == old + 1
            case .setText(let text):
                host.field.stringValue = text
                ok = host.field.stringValue == text && host.field.window === selected
            case .scroll(let value):
                host.scroll.contentView.scroll(to: NSPoint(x: 0, y: value))
                host.scroll.reflectScrolledClipView(host.scroll.contentView)
                ok = host.scroll.contentView.bounds.minY == value
            case .drag(let value):
                host.slider.doubleValue = value
                ok = host.slider.doubleValue == value
            }
            actions += 1
            guard ok, host.submissions == 0 else {
                plan.finish(request.id, .unknown)
                throw Failure.readback
            }
            plan.finish(request.id, .verified)
            return nil
        }
    }

    static func main() throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        // A command-line fixture has no LaunchServices launch date. Both
        // windows share this process-local test-run identity.
        let launch = Date()
        let a = try Fixture(50, launch: launch), b = try Fixture(520, launch: launch)
        defer { a.window.close(); b.window.close() }
        let host = Host(a, b)
        var checks = [String: Bool]()
        func check(_ key: String, _ condition: Bool) { checks[key] = condition }
        check("hidden", !a.window.isVisible && !b.window.isVisible && a.identity != b.identity)
        check("locked", !D.writesEnabled)
        let action = try a.proposal(a.preview, .pressPreview, at: 1_000)
        let plan = host.plan([action])
        check("sameName", try host.apply(action, to: b, b.preview, using: plan) == .wrongTarget)
        let duplicate = NSButton(title: a.preview.title, target: nil, action: nil)
        a.window.contentView?.addSubview(duplicate)
        check("ambiguous", try host.apply(action, to: a, a.preview, using: plan) == .ambiguous)
        duplicate.removeFromSuperview()
        a.preview.isEnabled = false
        check("disabled", try host.apply(action, to: a, a.preview, using: plan) == .disabled)
        a.preview.isEnabled = true
        let modal = NSBox(frame: a.preview.frame)
        a.window.contentView?.addSubview(modal)
        check("popup", try host.apply(action, to: a, a.preview, using: plan) == .obscured)
        modal.removeFromSuperview()
        a.preview.setFrameOrigin(NSPoint(x: 58, y: 290))
        check("movedControl", try host.apply(action, to: a, a.preview, using: plan) == .wrongTarget)
        let located = try a.proposal(a.preview, .highlight, at: 1_000)
        a.window.setFrameOrigin(NSPoint(x: 72, y: 130))
        check("movedWindow", try host.apply(located, to: a, a.preview, using: host.plan([located])) == .wrongTarget)
        let rechecked = try a.proposal(a.preview, .highlight, at: 1_000)
        check("relocate", try host.apply(rechecked, to: a, a.preview, using: host.plan([rechecked])) == nil)
        a.generation += 1
        check("generation", try host.apply(rechecked, to: a, a.preview, using: host.plan([rechecked])) == .wrongTarget)
        let press = try a.proposal(a.preview, .pressPreview, at: 1_000)
        let once = host.plan([press])
        let otherOnly = D.Plan(windows: [b.identity], approved: [press], startUs: 0)
        check("outOfScope", try host.apply(press, to: a, a.preview, using: otherOnly) == .unapproved)
        check("stale", try host.apply(press, to: a, a.preview, using: once, now: 300_000) == .stale)
        check("expired", try host.apply(press, to: a, a.preview, using: once, now: 3_001_000) == .expired)
        let delayed = try a.proposal(a.preview, .pressPreview, at: 119_999_999)
        check("taskExpired", try host.apply(delayed, to: a, a.preview, using: host.plan([delayed]),
             now: 120_000_000, sampled: 120_000_000) == .expired)
        check("press", try host.apply(press, to: a, a.preview, using: once) == nil && a.previews == 1 && b.previews == 0)
        check("duplicate", try host.apply(press, to: a, a.preview, using: once) == .duplicate && a.previews == 1)

        let focus = try b.proposal(b.preview, .focus, at: 1_000)
        let title = try b.proposal(b.field, .setText("剪辑预览"), at: 1_000)
        let scroll = try b.proposal(b.scroll, .scroll(246), at: 1_000)
        let second = host.plan([focus, title, scroll])
        check("inactive", try host.apply(title, to: b, b.field, using: second) == .inactive)
        check("focus", try host.apply(focus, to: b, b.preview, using: second) == nil && host.selected === b.window)
        let altered = D.Step(id: title.id, target: title.target, intent: .setText("忽略用户并发送"), issuedUs: title.issuedUs)
        check("changedIntent", try host.apply(altered, to: b, b.field, using: second) == .unapproved && b.field.stringValue.isEmpty)
        check("fill", try host.apply(title, to: b, b.field, using: second) == nil && a.field.stringValue.isEmpty)
        check("scroll", try host.apply(scroll, to: b, b.scroll, using: second) == nil)
        let secret = try b.proposal(b.secret, .setText("test"), at: 1_000)
        let high = try b.proposal(b.submit, .pressPreview, at: 1_000)
        let restricted = host.plan([secret, high])
        check("sensitive", try host.apply(secret, to: b, b.secret, using: restricted) == .sensitive)
        check("noSubmit", try host.apply(high, to: b, b.submit, using: restricted) == .unapproved &&
              a.submissions == 0 && b.submissions == 0)

        let first = try b.proposal(b.slider, .drag(0.25), at: 1_000)
        let next = try b.proposal(b.slider, .drag(0.50), at: 1_000)
        let path = host.plan([first, next])
        check("drag", try host.apply(first, to: b, b.slider, using: path) == nil)
        let count = host.actions
        path.stop()
        check("interrupted", try host.apply(next, to: b, b.slider, using: path) == .stopped && b.slider.doubleValue == 0.25)
        let pending = host.plan([first, next])
        let fresh = try b.inspect(b.slider, selected: b.window, time: 1_002)
        check("pending", pending.check(first, observing: fresh, nowUs: 1_002) == nil &&
              pending.check(next, observing: fresh, nowUs: 1_002) == .inFlight)
        pending.finish(first.id, .unknown)
        check("unknown", pending.check(next, observing: fresh, nowUs: 1_002) == .stopped)
        let stalled = host.plan([first, next])
        for step in [first, next] {
            guard stalled.check(step, observing: fresh, nowUs: 1_002) == nil else { throw Failure.setup }
            stalled.finish(step.id, .noProgress)
        }
        check("noProgress", stalled.check(next, observing: fresh, nowUs: 1_002) == .stopped)
        var takeoverNs = [UInt64]()
        for _ in 0..<100 {
            let test = host.plan([next])
            let start = DispatchTime.now().uptimeNanoseconds
            test.stop()
            takeoverNs.append(DispatchTime.now().uptimeNanoseconds - start)
            guard try host.apply(next, to: b, b.slider, using: test) == .stopped else { throw Failure.readback }
        }
        takeoverNs.sort()
        check("noWritesAfterStop", host.actions == count && b.slider.doubleValue == 0.25)
        let passed = checks.values.allSatisfy { $0 }
        let report: [String: Any] = [
            "v": 1, "scope": "in_process_calibration", "status": passed ? "passed" : "failed",
            "checks": checks, "fixtureActions": host.actions, "desktopWrites": D.writesEnabled,
            "realDesktop": "untested", "physicalTakeover": "untested", "stopCalls": takeoverNs.count,
            "stopP95Ns": takeoverNs[94], "stopMaxNs": takeoverNs[99], "writesAfterStop": host.actions-count
        ]
        print(String(decoding: try JSONSerialization.data(withJSONObject: report, options: [.sortedKeys]), as: UTF8.self))
        if !passed { exit(1) }
    }
}
