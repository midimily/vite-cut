import Foundation
import CoreGraphics

extension DiveDesktop {
    // A host observation can invalidate a proposed step. It cannot create a
    // grant. This validator has no system input, accessibility or dispatch API.
    struct Window: Hashable {
        let pid: Int32
        let bundle: String
        let launched: Date
        let id: CGWindowID
    }

    struct Control: Equatable {
        enum Role { case preview, title, document, slider, secure, submit }
        let window: Window
        let element: UUID
        let role: Role
        let name: String
        let frame: CGRect
        let generation: Int
    }

    struct Observation {
        let target: Control
        let sampledUs: UInt64
        let matches: Int
        let active, hit, enabled, sensitive: Bool
    }

    struct Step: Equatable {
        enum Intent: Equatable {
            case focus, highlight, pressPreview, setText(String), scroll(CGFloat), drag(Double)
        }
        let id: UUID
        let target: Control
        let intent: Intent
        let issuedUs: UInt64

        var allowed: Bool {
            switch (target.role, intent) {
            case (.secure, _), (.submit, _): return false
            case (_, .focus), (_, .highlight), (.preview, .pressPreview): return true
            case (.title, .setText(let text)):
                return !text.isEmpty && text.utf8.count <= 2048 &&
                    text.rangeOfCharacter(from: .controlCharacters) == nil
            case (.document, .scroll(let amount)): return (0...1_000_000).contains(amount)
            case (.slider, .drag(let value)): return (0...1).contains(value)
            default: return false
            }
        }
    }

    enum Block: String {
        case stopped, inFlight, duplicate, expired, unapproved, wrongTarget
        case sensitive, obscured, ambiguous, disabled, inactive, stale, limit
    }

    static func validate(_ step: Step, observation: Observation, nowUs: UInt64) -> Block? {
        let target = step.target
        guard nowUs >= step.issuedUs, nowUs - step.issuedUs < 3_000_000 else { return .expired }
        guard observation.sampledUs >= step.issuedUs, nowUs >= observation.sampledUs,
              nowUs - observation.sampledUs <= 250_000 else { return .stale }
        guard !observation.sensitive, observation.target.role != .secure else { return .sensitive }
        guard step.allowed, target.window.pid > 0, target.window.id > 0, !target.window.bundle.isEmpty,
              !target.name.isEmpty, target.generation >= 0 else { return .unapproved }
        guard observation.matches == 1 else { return .ambiguous }
        guard observation.target == target, !target.frame.isEmpty, !target.frame.isInfinite,
              target.frame.minX.isFinite, target.frame.minY.isFinite,
              target.frame.maxX.isFinite, target.frame.maxY.isFinite else { return .wrongTarget }
        guard observation.active || step.intent == .focus else { return .inactive }
        guard observation.enabled else { return .disabled }
        guard observation.hit else { return .obscured }
        return nil
    }

    /// A new task requires fresh, host-selected windows and exact steps. A
    /// takeover closes this plan permanently, including outstanding approvals.
    final class Plan: @unchecked Sendable {
        enum Result { case verified, noProgress, unknown }
        private let lock = NSLock()
        private let windows: Set<Window>
        private let grants: [Step]
        private let startUs: UInt64
        private var used = Set<UUID>()
        private var pending: UUID?
        private var stopped = false
        private var failures = 0

        init(windows: Set<Window>, approved: [Step], startUs: UInt64) {
            self.windows = windows
            self.grants = approved
            self.startUs = startUs
        }

        nonisolated func stop() { lock.withLock { stopped = true } }

        @MainActor
        func check(_ step: Step, observing observation: Observation, nowUs: UInt64) -> Block? {
            lock.withLock {
                guard !stopped else { return .stopped }
                guard pending == nil else { return .inFlight }
                guard !used.contains(step.id) else { return .duplicate }
                guard used.count < 20 else { return .limit }
                guard nowUs >= startUs, nowUs - startUs < 120_000_000, step.issuedUs >= startUs else {
                    return .expired
                }
                guard windows.contains(step.target.window), grants.contains(step) else { return .unapproved }
                if let reason = DiveDesktop.validate(step, observation: observation, nowUs: nowUs) { return reason }
                used.insert(step.id)
                pending = step.id
                return nil
            }
        }

        // Reconcile even after a stop. Unknown results and repeated misses
        // freeze further steps; the consumed operation is never retried.
        func finish(_ id: UUID, _ result: Result) {
            lock.withLock {
                guard pending == id else { return }
                pending = nil
                failures = result == .noProgress ? failures + 1 : 0
                if result == .unknown || failures >= 2 { stopped = true }
            }
        }
    }
}
