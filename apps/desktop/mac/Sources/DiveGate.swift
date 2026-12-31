import Foundation

/// One confirmation admits one split and its save. Stop never queues behind an MCP call.
final class DiveGate: @unchecked Sendable {
    private let lock = NSLock()
    private var stopped = false
    private var operation: UUID?
    private var started = false
    private var writes = 0
    private var deadline = ContinuousClock.now

    var dispatched: Int { lock.withLock { writes } }

    func stop() { lock.withLock { stopped = true } }

    func bind(_ id: UUID) throws {
        try lock.withLock {
            guard !stopped, !started else { throw CancellationError() }
            operation = id
            deadline = .now + .seconds(120)
        }
    }

    func check(_ id: UUID, start: Bool = false) throws {
        try lock.withLock {
            try validate(id)
            if start {
                guard !started else { throw CutError("本次分割已提交，请核对原回执。") }
                started = true
            }
        }
    }

    private func validate(_ id: UUID) throws {
        try Task.checkCancellation()
        guard !stopped, operation == id else { throw CancellationError() }
        guard ContinuousClock.now < deadline else { throw CutError("分割提案已过期，请重新检查。") }
    }

    func permit(_ id: UUID, step: Int, before: @escaping @Sendable () throws -> Void) -> Engine.WriteGuard {
        { [self] send in
            try before()
            return try lock.withLock {
                try validate(id)
                guard started, step == writes, (0...1).contains(step) else { throw CancellationError() }
                let sent = send()
                if sent > 0 { writes += 1 }
                return sent
            }
        }
    }
}
