import AppKit
import Darwin
import Foundation

struct BridgeError: Error { let code: String }
enum CollectorError: String, Error { case invalidConfig, storageFailure }
struct CapturedNotification { let appId: String; let timestamp: String }
struct DesktopCredential { let token: String; let agentId: String; let local: Bool }
struct CollectorConfig {
    let url: String; let token: String; let connectionId: String; let deviceId: String
    let queuePath: String; let statusPath: String; var controlPath: String? = nil
    var verification: Bool? = nil; var agentId: String? = nil; var portableCollectorRoot: String? = nil
}
@MainActor final class Identity {
    var revision = "one"
    var credential: DesktopCredential? = DesktopCredential(token: "test", agentId: "default", local: true)
    func current() throws -> DesktopCredential? { credential }
}
@MainActor final class DesktopAccounts {
    let identity = Identity()
    func request(_ path: String, credential: DesktopCredential) async throws -> Any {
        ["account": ["tenantId": "test", "accountId": "local-user"], "agent": ["agentId": credential.agentId]]
    }
}
@MainActor final class CollectorQueue {
    init(path: String, startTime: Double, identity: String) throws {}
    func cursor() throws -> (Double, Int) { (0, 0) }
    func advance(to: Double) throws {}
    func retainSubscriptions(_ subscriptions: NotificationSubscriptions) throws {}
}
@MainActor enum CollectorApp {
    static var onStatusCallback: (@MainActor ([String: Any]) -> Void)?
    static func collect(
        _ config: CollectorConfig,
        queue: CollectorQueue,
        subscriptions: NotificationSubscriptions,
        onStatus: (@MainActor ([String: Any]) -> Void)? = nil
    ) async throws {
        onStatusCallback = onStatus
        try await Task.sleep(nanoseconds: 60_000_000_000)
    }
}

func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() {
        fputs("Assertion failed: \(message)\n", stderr)
        exit(1)
    }
}

func openDescriptors(matchingPath targetPath: String) -> [Int32] {
    let resolvedTarget = URL(fileURLWithPath: targetPath).resolvingSymlinksInPath().path
    var matched: [Int32] = []
    var buffer = [CChar](repeating: 0, count: Int(MAXPATHLEN))
    for fd in Int32(0)..<Int32(512) {
        guard fcntl(fd, F_GETFD) != -1 else { continue }
        if fcntl(fd, F_GETPATH, &buffer) == 0 {
            let path = URL(fileURLWithPath: String(cString: buffer)).resolvingSymlinksInPath().path
            if path == resolvedTarget {
                matched.append(fd)
            }
        }
    }
    return matched
}

func waitUntil(timeoutSeconds: Double = 3.0, _ predicate: () async -> Bool) async -> Bool {
    let deadline = Date().addingTimeInterval(timeoutSeconds)
    while Date() < deadline {
        if await predicate() { return true }
        try? await Task.sleep(nanoseconds: 10_000_000)
    }
    return await predicate()
}

@main struct NativeIdlePowerCheck {
    static func main() async throws {
        // 1. RuntimeLog keeps a single open fd across repeated writes, recovers from external unlink,
        // rotates at limit, and releases the fd on finish().
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("hh-idle-power-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: dir) }

        let activeLog = dir.appendingPathComponent("runtime.log")
        let log = try RuntimeLog(directory: dir, limit: 4096)

        for i in 0..<20 {
            try log.output.fileHandleForWriting.write(contentsOf: Data("line-\(i)\n".utf8))
            try await Task.sleep(nanoseconds: 2_000_000)
        }
        let sawInitial = await waitUntil {
            (try? String(contentsOf: activeLog, encoding: .utf8))?.contains("line-19\n") == true
        }
        expect(sawInitial, "RuntimeLog must flush initial lines to runtime.log")

        let fdsBefore = openDescriptors(matchingPath: activeLog.path)
        expect(fdsBefore.count == 1, "RuntimeLog should keep exactly 1 open fd for runtime.log, got \(fdsBefore)")

        for i in 20..<40 {
            try log.output.fileHandleForWriting.write(contentsOf: Data("line-\(i)\n".utf8))
            try await Task.sleep(nanoseconds: 2_000_000)
        }
        let sawMore = await waitUntil {
            (try? String(contentsOf: activeLog, encoding: .utf8))?.contains("line-39\n") == true
        }
        expect(sawMore, "RuntimeLog must flush subsequent lines to runtime.log")

        let fdsAfter = openDescriptors(matchingPath: activeLog.path)
        expect(fdsAfter == fdsBefore, "RuntimeLog must reuse the same fd across steady-state writes (\(fdsBefore) vs \(fdsAfter))")

        // External unlink must be detected via fstat/lstat inode check and cleanly recreated.
        try FileManager.default.removeItem(at: activeLog)
        try log.output.fileHandleForWriting.write(contentsOf: Data("after-unlink\n".utf8))
        let sawAfterUnlink = await waitUntil {
            (try? String(contentsOf: activeLog, encoding: .utf8))?.contains("after-unlink\n") == true
        }
        expect(sawAfterUnlink, "RuntimeLog must detect unlinked active file and recreate runtime.log")

        // Size rotation at 4096 bytes must close active fd, create archive, and write overflow into fresh runtime.log.
        let payload = Data(repeating: UInt8(ascii: "x"), count: 4500)
        try log.output.fileHandleForWriting.write(contentsOf: payload)
        let archive = dir.appendingPathComponent("runtime.log.000000000001")
        let rotated = await waitUntil {
            FileManager.default.fileExists(atPath: archive.path)
                && ((try? FileManager.default.attributesOfItem(atPath: activeLog.path)[.size] as? Int) ?? 0) > 0
        }
        expect(rotated, "RuntimeLog must rotate at limit and continue writing to fresh runtime.log")

        await log.finish()
        let fdsClosed = openDescriptors(matchingPath: activeLog.path)
        expect(fdsClosed.isEmpty, "RuntimeLog.finish() must close the persistent active fd, got \(fdsClosed)")

        // appendToExisting must still append and close its fd immediately.
        try RuntimeLog.appendToExisting(Data("post-finish\n".utf8), directory: dir)
        let finalContent = try String(contentsOf: activeLog, encoding: .utf8)
        expect(finalContent.hasSuffix("post-finish\n"), "appendToExisting must append after finish()")
        expect(openDescriptors(matchingPath: activeLog.path).isEmpty, "appendToExisting must not leak an open fd")

        // 2. CollectorPollPolicy skips unchanged idle status writes and backs off poll intervals.
        let starting = CollectorStatusSnapshot(state: "starting", captured: 0, uploaded: 0)
        let paused = CollectorStatusSnapshot(state: "paused", captured: 0, uploaded: 0)
        let runningIdle = CollectorStatusSnapshot(state: "running", captured: 0, uploaded: 0)
        let runningActive = CollectorStatusSnapshot(state: "running", captured: 1, uploaded: 1)
        let unavailable = CollectorStatusSnapshot(state: "unavailable", captured: 0, uploaded: 0)

        expect(CollectorPollPolicy.shouldWriteStatus(previous: nil, next: starting), "initial status must be written")
        expect(CollectorPollPolicy.shouldWriteStatus(previous: starting, next: paused), "state transition must be written")
        expect(!CollectorPollPolicy.shouldWriteStatus(previous: paused, next: paused), "unchanged paused status must be skipped")
        expect(CollectorPollPolicy.shouldWriteStatus(previous: paused, next: runningIdle), "paused -> running must be written")
        expect(!CollectorPollPolicy.shouldWriteStatus(previous: runningIdle, next: runningIdle), "unchanged idle running status must be skipped")
        expect(CollectorPollPolicy.shouldWriteStatus(previous: runningIdle, next: runningActive), "active capture must be written")
        expect(CollectorPollPolicy.shouldWriteStatus(previous: runningActive, next: runningActive), "repeated non-zero capture must still be written")
        expect(CollectorPollPolicy.shouldWriteStatus(previous: runningActive, next: runningIdle), "active -> idle reset must be written")
        expect(CollectorPollPolicy.shouldWriteStatus(previous: runningIdle, next: unavailable), "error transition must be written")
        expect(!CollectorPollPolicy.shouldWriteStatus(previous: unavailable, next: unavailable), "repeated identical error status must be skipped")

        // A transient atomic write failure must leave lastStatus unchanged so the next identical poll retries.
        let missingParentStatus = dir.appendingPathComponent("missing-dir/status.json")
        let pausedPayload: [String: Any] = ["state": "paused", "captured": 0, "uploaded": 0, "timestamp": "2026-12-21T00:00:00Z"]
        let afterFailedWrite = CollectorPollPolicy.persistStatus(
            payload: pausedPayload,
            statusPath: missingParentStatus.path,
            previous: starting,
            next: paused
        )
        expect(afterFailedWrite == starting, "failed atomic write must not advance lastStatus")
        try FileManager.default.createDirectory(
            at: missingParentStatus.deletingLastPathComponent(),
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        let afterRecoveredWrite = CollectorPollPolicy.persistStatus(
            payload: pausedPayload,
            statusPath: missingParentStatus.path,
            previous: afterFailedWrite,
            next: paused
        )
        expect(afterRecoveredWrite == paused, "next identical poll after storage recovery must retry and advance lastStatus")
        expect(FileManager.default.fileExists(atPath: missingParentStatus.path), "retried write must persist status.json")
        let recoveredInode = (try FileManager.default.attributesOfItem(atPath: missingParentStatus.path)[.systemFileNumber] as? UInt64) ?? 0
        let afterSkippedWrite = CollectorPollPolicy.persistStatus(
            payload: pausedPayload,
            statusPath: missingParentStatus.path,
            previous: afterRecoveredWrite,
            next: paused
        )
        let skippedInode = (try FileManager.default.attributesOfItem(atPath: missingParentStatus.path)[.systemFileNumber] as? UInt64) ?? 0
        expect(afterSkippedWrite == paused && skippedInode == recoveredInode, "subsequent identical poll after successful write must skip atomic rewrite")

        expect(CollectorPollPolicy.sleepNanoseconds(enabled: false, captured: 0, uploaded: 0) == 10_000_000_000, "paused poll must sleep 10s")
        expect(CollectorPollPolicy.sleepNanoseconds(enabled: true, captured: 0, uploaded: 0) == 5_000_000_000, "idle connected poll must sleep 5s")
        expect(CollectorPollPolicy.sleepNanoseconds(enabled: true, captured: 2, uploaded: 0) == 2_000_000_000, "active capture poll must sleep 2s")
        expect(CollectorPollPolicy.sleepNanoseconds(enabled: true, captured: 0, uploaded: 1) == 2_000_000_000, "active upload poll must sleep 2s")
        expect(CollectorPollPolicy.sleepNanoseconds(enabled: false, captured: 0, uploaded: 0, consecutiveFailures: 1) == 2_000_000_000, "1st startup error must retry in 2s")
        expect(CollectorPollPolicy.sleepNanoseconds(enabled: false, captured: 0, uploaded: 0, consecutiveFailures: 2) == 4_000_000_000, "2nd consecutive startup error must back off to 4s")
        expect(CollectorPollPolicy.sleepNanoseconds(enabled: false, captured: 0, uploaded: 0, consecutiveFailures: 3) == 8_000_000_000, "3rd consecutive startup error must back off to 8s")
        expect(CollectorPollPolicy.sleepNanoseconds(enabled: false, captured: 0, uploaded: 0, consecutiveFailures: 4) == 16_000_000_000, "4th consecutive startup error must back off to 16s")
        expect(CollectorPollPolicy.sleepNanoseconds(enabled: false, captured: 0, uploaded: 0, consecutiveFailures: 5) == 30_000_000_000, "5th consecutive startup error must cap at 30s")
        expect(CollectorPollPolicy.sleepNanoseconds(enabled: false, captured: 0, uploaded: 0, consecutiveFailures: 100) == 30_000_000_000, "large failure count must stay capped at 30s without overflow")
        expect(CollectorPollPolicy.sleepNanoseconds(enabled: true, captured: 0, uploaded: 0, consecutiveFailures: 1) == 5_000_000_000, "1st connected error must retry in 5s")
        expect(CollectorPollPolicy.sleepNanoseconds(enabled: true, captured: 0, uploaded: 0, consecutiveFailures: 2) == 10_000_000_000, "2nd connected error must back off to 10s")
        expect(CollectorPollPolicy.sleepNanoseconds(enabled: true, captured: 0, uploaded: 0, consecutiveFailures: 3) == 20_000_000_000, "3rd connected error must back off to 20s")
        expect(CollectorPollPolicy.sleepNanoseconds(enabled: true, captured: 0, uploaded: 0, consecutiveFailures: 4) == 30_000_000_000, "4th connected error must cap at 30s")
        expect(CollectorPollPolicy.sleepNanoseconds(enabled: false, captured: 0, uploaded: 0, consecutiveFailures: -1) == 10_000_000_000, "negative failure count must fall back to normal policy")

        // 2b. DesktopCollector.status() serves fresh in-memory heartbeats without requiring disk rewrites.
        let collectorDir = dir.appendingPathComponent("collector", isDirectory: true)
        try FileManager.default.createDirectory(at: collectorDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let statusFile = collectorDir.appendingPathComponent("status.json")
        let stalePayload: [String: Any] = ["state": "running", "captured": 0, "uploaded": 0, "timestamp": "2020-01-01T00:00:00Z"]
        try JSONSerialization.data(withJSONObject: stalePayload).write(to: statusFile, options: .atomic)

        let collectorConfig = CollectorConfig(
            url: "http://127.0.0.1:1",
            token: "0123456789abcdef",
            connectionId: "macos",
            deviceId: "device-1",
            queuePath: collectorDir.appendingPathComponent("queue.sqlite").path,
            statusPath: statusFile.path,
            agentId: "default"
        )
        let accounts = await MainActor.run { DesktopAccounts() }
        let collector = await MainActor.run { DesktopCollector(config: collectorConfig, accounts: accounts) }
        await MainActor.run { _ = collector.refresh() }
        let startedCollector = await waitUntil {
            let hasCallback = await MainActor.run { CollectorApp.onStatusCallback != nil }
            return hasCallback
        }
        expect(startedCollector, "DesktopCollector must start CollectorApp.collect with onStatus callback")

        let freshTimestamp = "2026-12-14T13:30:00Z"
        await MainActor.run {
            CollectorApp.onStatusCallback?(["state": "running", "captured": 0, "uploaded": 0, "timestamp": freshTimestamp])
        }
        let reported = await MainActor.run { collector.status() }
        expect(reported["state"] as? String == "running", "DesktopCollector.status() must report running state")
        expect(reported["timestamp"] as? String == freshTimestamp, "DesktopCollector.status() must return fresh in-memory timestamp over stale status.json")

        await collector.stop()
        let afterStop = await MainActor.run { collector.status() }
        expect(afterStop["state"] as? String == "paused", "DesktopCollector.status() must clear liveStatus on stop()")

        // 3. CompanionSpriteView timer tolerance allows coalescing in idle/sleeping while staying tight when active.
        expect(abs(CompanionSpriteView.timerTolerance(for: 0.1, state: .idle) - 0.015) < 1e-9, "idle 0.1s delay should floor tolerance at 15ms")
        expect(abs(CompanionSpriteView.timerTolerance(for: 0.5, state: .idle) - 0.05) < 1e-9, "idle 0.5s delay should use 10% tolerance")
        expect(abs(CompanionSpriteView.timerTolerance(for: 2.0, state: .sleeping) - 0.1) < 1e-9, "sleeping 2.0s delay should cap tolerance at 100ms")
        expect(abs(CompanionSpriteView.timerTolerance(for: 0.05, state: .working) - 0.005) < 1e-9, "working 0.05s delay should use 10% tolerance")
        expect(abs(CompanionSpriteView.timerTolerance(for: 0.5, state: .waving) - 0.01) < 1e-9, "active 0.5s delay should cap tolerance at 10ms")

        print("native idle power checks passed")
    }
}
