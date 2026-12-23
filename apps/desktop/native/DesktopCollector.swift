import Foundation
import CryptoKit

struct CollectorStatusSnapshot: Equatable {
    let state: String
    let captured: Int
    let uploaded: Int
}

enum CollectorPollPolicy {
    static let activeIntervalNs: UInt64 = 2_000_000_000
    static let idleIntervalNs: UInt64 = 5_000_000_000
    static let pausedIntervalNs: UInt64 = 10_000_000_000
    static let maxErrorBackoffNs: UInt64 = 30_000_000_000

    static func sleepNanoseconds(
        enabled: Bool,
        captured: Int,
        uploaded: Int,
        consecutiveFailures: Int = 0
    ) -> UInt64 {
        if consecutiveFailures > 0 {
            let base = enabled ? idleIntervalNs : activeIntervalNs
            let shift = min(consecutiveFailures - 1, 4)
            return min(base << shift, maxErrorBackoffNs)
        }
        if !enabled { return pausedIntervalNs }
        return (captured > 0 || uploaded > 0) ? activeIntervalNs : idleIntervalNs
    }

    static func shouldWriteStatus(previous: CollectorStatusSnapshot?, next: CollectorStatusSnapshot) -> Bool {
        guard let previous else { return true }
        return previous != next || next.captured > 0 || next.uploaded > 0
    }

    static func persistStatus(
        payload: [String: Any],
        statusPath: String,
        previous: CollectorStatusSnapshot?,
        next: CollectorStatusSnapshot
    ) -> CollectorStatusSnapshot? {
        guard shouldWriteStatus(previous: previous, next: next) else { return previous }
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              (try? data.write(to: URL(fileURLWithPath: statusPath), options: .atomic)) != nil else {
            return previous
        }
        return next
    }
}

// A device has one active account/PA at a time. Only its authenticated session chooses ownership.
@MainActor final class DesktopCollector {
    private enum Activation: Codable {
        case signedOut
        case active(owner: String, since: Double)
    }
    private struct Current {
        let version: String
        let config: CollectorConfig
        let queue: CollectorQueue
        let subscriptions: NotificationSubscriptions
    }
    private struct Selection {
        let version: String
        let owner: String
        let legacy: Bool
        let config: CollectorConfig
        let subscriptions: NotificationSubscriptions
    }
    private var selection: Selection?
    private var preparing: (version: String, task: Task<Selection, Error>)?
    private let config: CollectorConfig
    private let accounts: DesktopAccounts
    private var binding: Task<Void, Never>?
    private var task: Task<Void, Never>?
    private var revision: String?
    private var current: Current?
    private var liveStatus: [String: Any]?
    private var changingSubscriptions = false
    private var phase = "paused"
    private var directory: URL { URL(fileURLWithPath: config.queuePath).deletingLastPathComponent() }
    private var activationFile: URL { directory.appendingPathComponent("active-account.json") }
    var selectedApplications: Int {
        guard selection?.version == accounts.identity.revision else { return 0 }
        return selection?.subscriptions.enabledSince.count ?? 0
    }

    init(config: CollectorConfig, accounts: DesktopAccounts) {
        self.config = config; self.accounts = accounts
    }

    // The setup window also changes login identity, but must never start collection.
    static func endInterval(_ config: CollectorConfig) throws {
        try save(.signedOut, directory: URL(fileURLWithPath: config.queuePath).deletingLastPathComponent())
    }

    @discardableResult func refresh(newSelection: Bool = false) -> Task<Void, Never>? {
        let version = accounts.identity.revision
        guard revision != version else { return binding }
        revision = version
        let changedAt = Date().timeIntervalSinceReferenceDate
        let previousBinding = binding, previous = task
        previousBinding?.cancel(); previous?.cancel()
        current = nil; liveStatus = nil; phase = "starting"
        let credential: DesktopCredential?
        do {
            credential = try accounts.identity.current()
            // End the old interval before any await: a failed new binding must never revive it.
            // Startup and token rotation keep the existing interval for same-owner recovery.
            if credential == nil || newSelection { try Self.endInterval(config) }
            if credential == nil { phase = "paused" }
        } catch { failed(error); return nil }
        binding = Task {
            await previousBinding?.value
            await previous?.value
            guard !Task.isCancelled, accounts.identity.revision == version, credential != nil else { return }
            do {
                let prepared = try await prepareSelection()
                try Task.checkCancellation()
                guard accounts.identity.revision == version else { return }
                let selected = prepared.config, owner = prepared.owner, legacy = prepared.legacy
                let queue = try CollectorQueue(path: selected.queuePath, startTime: changedAt, identity: [config.connectionId, config.deviceId].joined(separator: "\n"))
                let activation = try load()
                let since: Double
                if case .active(let savedOwner, let savedSince) = activation, savedOwner == owner {
                    since = savedSince
                } else if activation == nil && legacy {
                    since = try queue.cursor().0
                } else {
                    since = changedAt
                }
                // Persist before advancing the cursor; a restart can safely reapply the same boundary.
                try Self.save(.active(owner: owner, since: since), directory: directory)
                try queue.advance(to: since)
                let selectedSource = Current(version: version, config: selected, queue: queue, subscriptions: prepared.subscriptions)
                current = selectedSource
                start(selectedSource, version: version)
            } catch {
                guard !Task.isCancelled, accounts.identity.revision == version else { return }
                failed(error)
            }
        }
        return binding
    }

    // Preparing account-scoped preferences never starts collection or creates an upload queue.
    private func prepareSelection() async throws -> Selection {
        let version = accounts.identity.revision
        if let selection, selection.version == version { return selection }
        if let preparing, preparing.version == version { return try await preparing.task.value }
        preparing?.task.cancel()
        let pending = Task { @MainActor [self] () throws -> Selection in
            guard let credential = try accounts.identity.current() else { throw BridgeError(code: "unauthenticated") }
            let session = try await accounts.request("/v1/auth/session", credential: credential)
            try Task.checkCancellation()
            guard accounts.identity.revision == version else { throw BridgeError(code: "identity_changed") }
            guard let view = session as? [String: Any],
                  let account = view["account"] as? [String: Any],
                  let tenantId = account["tenantId"] as? String,
                  let accountId = account["accountId"] as? String,
                  let agent = view["agent"] as? [String: Any],
                  let agentId = agent["agentId"] as? String, agentId == credential.agentId else { throw BridgeError(code: "invalid_response") }
            let key = try JSONSerialization.data(withJSONObject: [config.url, tenantId, accountId, agentId, config.connectionId, config.deviceId])
            let owner = SHA256.hash(data: key).map { String(format: "%02x", $0) }.joined()
            // The configured local account already has a durable queue; retain that exact path.
            let legacy = config.portableCollectorRoot == nil && (accountId == "local-user" || (credential.local && !accountId.hasPrefix("guest-"))) && agentId == (config.agentId ?? "default")
            let root = config.portableCollectorRoot.map { URL(fileURLWithPath: $0) } ?? directory
            let path = legacy ? directory : root.appendingPathComponent("accounts/" + owner)
            let selected = CollectorConfig(url: config.url, token: credential.token, connectionId: config.connectionId, deviceId: config.deviceId,
                queuePath: legacy ? config.queuePath : path.appendingPathComponent("queue.sqlite").path,
                statusPath: legacy ? config.statusPath : path.appendingPathComponent("status.json").path,
                controlPath: config.controlPath, verification: config.verification, agentId: agentId)
            let subscriptions = try NotificationSubscriptions(directory: path)
            return Selection(version: version, owner: owner, legacy: legacy, config: selected, subscriptions: subscriptions)
        }
        preparing = (version, pending)
        defer { if preparing?.version == version { preparing = nil } }
        let prepared = try await pending.value
        guard accounts.identity.revision == version else { throw BridgeError(code: "identity_changed") }
        selection = prepared
        return prepared
    }

    func status() -> [String: Any] {
        if let liveStatus, current != nil { return liveStatus }
        if let current, let data = try? Data(contentsOf: URL(fileURLWithPath: current.config.statusPath)),
           let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { return value }
        return ["state": phase, "timestamp": ISO8601DateFormatter().string(from: Date()), "captured": 0, "uploaded": 0]
    }
    func subscriptions() async throws -> [String: Any] {
        let prepared = try await prepareSelection()
        guard prepared.version == accounts.identity.revision else { throw BridgeError(code: "identity_changed") }
        return prepared.subscriptions.view()
    }

    func addApplication(_ url: URL) async throws -> [String: Any] {
        try await updateSubscriptions { try $0.add(url) }
    }
    func removeApplication(_ appId: String) async throws -> [String: Any] {
        try await updateSubscriptions { try $0.remove(appId) }
    }
    func setSubscription(appId: String, enabled: Bool) async throws -> [String: Any] {
        try await updateSubscriptions { try $0.set(appId, enabled: enabled) }
    }
    private func updateSubscriptions(_ update: (NotificationSubscriptions) throws -> Void) async throws -> [String: Any] {
        guard !changingSubscriptions else { throw BridgeError(code: "conflict") }
        changingSubscriptions = true; defer { changingSubscriptions = false }
        let prepared = try await prepareSelection()
        let version = prepared.version
        guard version == accounts.identity.revision else { throw BridgeError(code: "identity_changed") }
        guard let current, current.version == version else {
            try update(prepared.subscriptions)
            return prepared.subscriptions.view()
        }
        // Finish the old upload task before acknowledging a changed source selection.
        task?.cancel(); await task?.value
        guard version == accounts.identity.revision, self.current?.version == version else { throw BridgeError(code: "identity_changed") }
        defer { start(current, version: version) }
        try update(current.subscriptions)
        try current.queue.retainSubscriptions(current.subscriptions)
        return current.subscriptions.view()
    }
    func cancel() { binding?.cancel(); preparing?.task.cancel(); task?.cancel(); current = nil; liveStatus = nil; selection = nil; phase = "paused" }
    func stop() async { cancel(); await binding?.value; await task?.value }

    private func start(_ selected: Current, version: String) {
        liveStatus = nil
        task = Task {
            do {
                try await CollectorApp.collect(
                    selected.config,
                    queue: selected.queue,
                    subscriptions: selected.subscriptions,
                    onStatus: { [weak self] value in
                        guard let self, self.current?.version == version else { return }
                        self.liveStatus = value
                    }
                )
            }
            catch {
                guard !Task.isCancelled, accounts.identity.revision == version else { return }
                failed(error)
            }
        }
    }

    private func failed(_ error: Error) {
        current = nil; liveStatus = nil; revision = nil
        phase = (error as? BridgeError)?.code ?? (error as? CollectorError)?.rawValue ?? "unavailable"
        if phase == "unauthenticated" {
            do { try Self.endInterval(config) }
            catch { phase = "storageFailure" }
        }
    }
    private func load() throws -> Activation? {
        do { return try JSONDecoder().decode(Activation.self, from: Data(contentsOf: activationFile)) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile { return nil }
    }
    private static func save(_ value: Activation, directory: URL) throws {
        let activationFile = directory.appendingPathComponent("active-account.json")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try JSONEncoder().encode(value).write(to: activationFile, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: activationFile.path)
    }
}
