import AppKit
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
    var accountId = "local-user"
    var requests = 0
    func request(_ path: String, credential: DesktopCredential) async throws -> Any {
        requests += 1
        await Task.yield()
        return ["account": ["tenantId": "test", "accountId": accountId], "agent": ["agentId": credential.agentId]]
    }
}
@MainActor final class CollectorQueue {
    static var created = 0
    init(path: String, startTime: Double, identity: String) throws { Self.created += 1 }
    func cursor() throws -> (Double, Int) { (0, 0) }
    func advance(to: Double) throws {}
    func retainSubscriptions(_ subscriptions: NotificationSubscriptions) throws {}
}
@MainActor enum CollectorApp {
    static var starts = 0
    static func collect(
        _ config: CollectorConfig,
        queue: CollectorQueue,
        subscriptions: NotificationSubscriptions,
        onStatus: (@MainActor ([String: Any]) -> Void)? = nil
    ) async throws {
        starts += 1
        try await Task.sleep(nanoseconds: 60_000_000_000)
    }
}
@main struct Check {
    @MainActor static func main() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let app = root.appendingPathComponent("Example.app")
        try FileManager.default.createDirectory(at: app.appendingPathComponent("Contents"), withIntermediateDirectories: true)
        let plist: [String: Any] = ["CFBundleIdentifier": "test.notification.preferences", "CFBundleName": "Example"]
        try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0).write(to: app.appendingPathComponent("Contents/Info.plist"))
        let config = CollectorConfig(url: "http://localhost:1", token: "test", connectionId: "macos", deviceId: "test", queuePath: root.appendingPathComponent("collector/queue.sqlite").path, statusPath: root.appendingPathComponent("collector/status.json").path, agentId: "default")
        let accounts = DesktopAccounts()
        let collector = DesktopCollector(config: config, accounts: accounts)
        let empty = try await collector.subscriptions()
        precondition(empty["selectedCount"] as? Int == 0)
        let added = try await collector.addApplication(app)
        precondition(added["selectedCount"] as? Int == 1)
        precondition(collector.selectedApplications == 1)
        precondition(CollectorQueue.created == 0 && CollectorApp.starts == 0)
        precondition(!FileManager.default.fileExists(atPath: root.appendingPathComponent("collector/active-account.json").path))
        let restored = DesktopCollector(config: config, accounts: accounts)
        let saved = try await restored.subscriptions()
        precondition(saved["selectedCount"] as? Int == 1)
        _ = try await restored.setSubscription(appId: "test.notification.preferences", enabled: false)
        precondition(restored.selectedApplications == 0)
        accounts.identity.revision = "two"
        accounts.accountId = "guest-other"
        precondition(collector.selectedApplications == 0)
        let other = try await collector.subscriptions()
        precondition(other["selectedCount"] as? Int == 0)
        _ = try await collector.addApplication(app)
        precondition(collector.selectedApplications == 1)
        precondition(CollectorQueue.created == 0 && CollectorApp.starts == 0)
        await collector.refresh()?.value
        await Task.yield()
        precondition(CollectorQueue.created == 1 && CollectorApp.starts == 1)
        _ = try await collector.setSubscription(appId: "test.notification.preferences", enabled: false)
        precondition(collector.selectedApplications == 0)
        // A new identity can edit its preferences even before refresh rebinds collection.
        accounts.identity.revision = "three"
        accounts.accountId = "guest-third"
        _ = try await collector.addApplication(app)
        precondition(collector.selectedApplications == 1)
        accounts.identity.revision = "four"
        accounts.accountId = "guest-other"
        let previous = try await collector.subscriptions()
        precondition(previous["selectedCount"] as? Int == 0)
        await collector.stop()
        accounts.identity.revision = "logout"
        accounts.identity.credential = nil
        do { _ = try await collector.subscriptions(); fatalError("signed-out access succeeded") }
        catch let error as BridgeError { precondition(error.code == "unauthenticated") }
        print("notification preferences before collection: persistence, isolation and logout passed")
    }
}
