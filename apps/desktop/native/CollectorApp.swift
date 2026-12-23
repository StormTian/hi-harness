import AppKit
import CryptoKit
import Foundation
import UserNotifications

struct CollectorConfig: Decodable {
    let url: String; let token: String; let connectionId: String; let deviceId: String
    let queuePath: String; let statusPath: String; let controlPath: String
    var portableCollectorRoot: String? = nil
    var channelDirectories: [String:String]? = nil
    let verification: Bool?
    let agentId: String?
    var devCodexIsolation: DevCodexIsolation? = nil
    var devEnvironmentSnapshotPath: String? = nil
    #if HH_DESKTOP_DEV

    #endif
}

extension RuntimeConnection {
    func configuration(in directory: URL) throws -> CollectorConfig {
        guard (connectionId == nil) == (deviceId == nil), deviceId?.isEmpty != true else { throw CollectorError.invalidConfig }
        let (endpoint, local) = directories(in: directory)
        let config = CollectorConfig(url: url, token: token, connectionId: connectionId ?? "client", deviceId: deviceId ?? "client",
            queuePath: local.appendingPathComponent("queue.sqlite").path,
            statusPath: local.appendingPathComponent("status.json").path,
            controlPath: local.appendingPathComponent("control").path, portableCollectorRoot: endpoint.path, verification: nil, agentId: agentId)
        try CollectorApp.validate(config)
        try FileManager.default.createDirectory(at: local, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        return config
    }
}

#if HH_DESKTOP_DEV

#endif

// Only the development coordinator supplies these private paths.
struct DevCodexIsolation: Decodable {
    let profileFile: String
    let runtimeStateFile: String
    let codexHome: String
    let canSetIsolation: Bool?

    var updateRequest: [String: String] {
        ["profileFile": profileFile, "managedRoot": URL(fileURLWithPath: codexHome).deletingLastPathComponent().path]
    }

    private func configuration() throws -> ([String: Any], [[String: Any]], Int) {
        let data = try Data(contentsOf: URL(fileURLWithPath: profileFile))
        guard let config = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let profiles = config["profiles"] as? [[String: Any]] else { throw BridgeError(code: "invalid_request") }
        let indexes = profiles.indices.filter { profiles[$0]["kind"] as? String == "codex" }
        guard indexes.count == 1, let index = indexes.first else { throw BridgeError(code: "unavailable") }
        let profile = profiles[index]
        // Do not overwrite a manually managed directory or its login preference.
        guard profile["codexHome"] as? String == codexHome ||
              (profile["codexHome"] == nil && profile["reuseLocalCodexLogin"] == nil) else {
            throw BridgeError(code: "conflict")
        }
        return (config, profiles, index)
    }

    func enabled() throws -> Bool {
        let (_, profiles, index) = try configuration()
        return profiles[index]["codexHome"] != nil
    }

    func save(_ enabled: Bool) throws {
        var (config, profiles, index) = try configuration()
        guard (profiles[index]["codexHome"] != nil) != enabled else { return }
        if enabled {
            let home = URL(fileURLWithPath: codexHome)
            guard home.resolvingSymlinksInPath().path == home.path else { throw BridgeError(code: "conflict") }
            try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            profiles[index]["codexHome"] = codexHome
            profiles[index].removeValue(forKey: "reuseLocalCodexLogin")
        } else {
            profiles[index].removeValue(forKey: "codexHome")
            profiles[index].removeValue(forKey: "reuseLocalCodexLogin")
        }
        config["profiles"] = profiles
        var data = try JSONSerialization.data(withJSONObject: config, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
        data.append(0x0a)
        try data.write(to: URL(fileURLWithPath: profileFile), options: .atomic)
    }

    func runtimeStamp() -> Date? {
        (try? FileManager.default.attributesOfItem(atPath: runtimeStateFile)[.modificationDate]) as? Date
    }
}
struct Upload: Encodable { let deviceId: String; let items: [CapturedNotification] }
struct Receipt: Decodable { let eventId: String; let status: String }

// Registered before startup so a cold-launch URL survives runtime and WebView initialization.
@MainActor final class DesktopPetAppLink: NSObject, NSApplicationDelegate {
    private weak var window: DesktopWindow?
    private var pending: URL?
    func application(_ application: NSApplication, open urls: [URL]) {
        guard let value = urls.last(where: { value in
            guard let url = URLComponents(url: value, resolvingAgainstBaseURL: false),
                  let scheme = PetAppLinkSource.registeredScheme,
                  url.scheme?.lowercased() == scheme, url.user == nil,
                  url.password == nil, url.port == nil else { return false }
            return (url.host == "settings" && url.path == "/pets") ||
                (url.host == "pets" && url.path == "/import") ||
                ((url.host?.isEmpty ?? true) && url.path.isEmpty)
        }) else { return }
        pending = value
        deliver()
    }
    func attach(_ window: DesktopWindow) { self.window = window; deliver() }
    private func deliver() {
        guard let pending, let window else { return }
        self.pending = nil
        window.openPetSettings(link: pending)
    }
}

// A launch owns one snapshot. Slow probes may finish later, but cannot overwrite the
// values for this launch after its deadline. Runtime restarts read the same file.
@MainActor private final class DeviceEnvironmentSnapshot {
    private let file: URL
    private let deadline = ContinuousClock.now + .seconds(3)
    private var fields: [String: String] = ["interfaceLanguage": DesktopLanguage.languageTag]
    private var remaining = 2
    private var finished = false

    private init(file: URL) { self.file = file }

    static func publish(to file: URL) {
        let snapshot = DeviceEnvironmentSnapshot(file: file)
        snapshot.write()
        Task.detached {
            let language = (UserDefaults.standard.persistentDomain(forName: UserDefaults.globalDomain)?["AppleLanguages"] as? [String])?.first
            await snapshot.receive("systemLanguage", language)
        }
        Task.detached {
            let zone = TimeZone.current.identifier
            await snapshot.receive("timeZone", zone)
        }
        Task {
            try? await Task.sleep(until: snapshot.deadline, clock: .continuous)
            snapshot.finish()
        }
    }

    private func receive(_ field: String, _ value: String?) {
        guard !finished, ContinuousClock.now <= deadline else { return }
        fields[field] = value
        remaining -= 1
        if remaining == 0 { finish() }
    }
    private func finish() {
        guard !finished else { return }
        finished = true
        if !fields.isEmpty { fields["operatingSystem"] = "macOS" }
        write()
    }
    private func write() {
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            try JSONEncoder().encode(fields).write(to: file, options: .atomic)
        } catch { NSLog("Device environment snapshot unavailable") }
    }
}

@main struct CollectorApp {
    @MainActor static var petAppLink: DesktopPetAppLink?
    @MainActor static var desktop: DesktopWindow?
    #if !HH_STANDALONE_CLIENT
    @MainActor static var installed: InstalledApplication?
    #endif
    @MainActor static var companionPreview: DesktopCompanion?
    @MainActor private static var startupInstant: ContinuousClock.Instant?
    @MainActor static func takeStartupReadyTime() -> Int? {
        let duration = startupElapsedTime()
        startupInstant = nil
        return duration
    }
    @MainActor static func startupElapsedTime() -> Int? {
        guard let start = startupInstant else { return nil }
        let elapsed = start.duration(to: .now).components
        return Int(elapsed.seconds * 1_000 + elapsed.attoseconds / 1_000_000_000_000_000)
    }
    static func main() {
        // Replace any inherited external TMPDIR with the OS per-user temporary directory before threads start.
        do { _ = try DesktopTemporaryDirectory.ensureProcessEnvironment() }
        catch {
            NSLog("System user temporary directory is unavailable: %@", error.localizedDescription)
            let cliSubmode = CommandLine.arguments.dropFirst().first == DesktopRelaunch.command
                || CommandLine.arguments.dropFirst().first == "--finish-desktop-update"
                || CommandLine.arguments.contains("--check-for-updates")
            if !cliSubmode {
                let app = NSApplication.shared
                app.setActivationPolicy(.regular)
                app.activate(ignoringOtherApps: true)
                let alert = NSAlert()
                alert.alertStyle = .critical
                alert.messageText = DesktopLanguage.text("无法启动 hi harness", "Could not start hi harness")
                alert.informativeText = DesktopLanguage.text(
                    "无法访问系统用户临时目录，请检查系统权限后重试。",
                    "The system user temporary directory is unavailable. Check system permissions and try again.")
                alert.addButton(withTitle: DesktopLanguage.text("关闭", "Close"))
                alert.runModal()
            }
            exit(1)
        }
        if CommandLine.arguments.dropFirst().first == DesktopRelaunch.command {
            Task { exit(await DesktopRelaunch.relaunch(arguments: Array(CommandLine.arguments.dropFirst(2)))) }
            RunLoop.main.run(); return
        }
        startupInstant = .now
        if CommandLine.arguments.dropFirst().first == "--finish-desktop-update" {
            Task { exit(await DesktopUpdateInstaller.finish(arguments: Array(CommandLine.arguments.dropFirst(2)))) }
            RunLoop.main.run(); return
        }
        DesktopEdition.beforeLaunch()
        if CommandLine.arguments.contains("--check-for-updates"), let resources = Bundle.main.resourceURL {
            Task { exit(await DesktopUpdates.commandLine(resources: resources)) }
            RunLoop.main.run(); return
        }
        let app = NSApplication.shared
        if PetAppLinkSource.registeredScheme != nil {
            petAppLink = DesktopPetAppLink()
            app.delegate = petAppLink
        }
        if CommandLine.arguments.contains("--companion-preview") {
            app.setActivationPolicy(.accessory)
            let preview = DesktopCompanion(preview: true); companionPreview = preview
            preview.show(); app.run(); return
        }
        let arguments = DesktopDevelopmentLaunch.restore(CommandLine.arguments, bundlePath: Bundle.main.bundleURL.path)
        let index = arguments.firstIndex(of: "--config")
        let connectionIndex = arguments.firstIndex(of: "--connection")
        #if !HH_STANDALONE_CLIENT
        if index == nil && connectionIndex == nil, let resources = Bundle.main.resourceURL,
           FileManager.default.fileExists(atPath: resources.appendingPathComponent("app/dist/desktop.js").path) {
            let override = CommandLine.arguments.firstIndex(of: "--data-directory").flatMap { CommandLine.arguments.count > $0 + 1 ? CommandLine.arguments[$0 + 1] : nil }
            guard let name = Bundle.main.object(forInfoDictionaryKey: "HHDataDirectoryName") as? String, !name.isEmpty else {
                NSLog("Missing HHDataDirectoryName in installed desktop bundle")
                exit(1)
            }
            let directory = override.map { URL(fileURLWithPath: $0) } ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/\(name)")
            app.setActivationPolicy(.regular)
            DeviceEnvironmentSnapshot.publish(to: directory.appendingPathComponent(".runtime/desktop-environment.json"))
            let controller = InstalledApplication(resources: resources, directory: directory); installed = controller
            controller.launch(); app.run(); return
        }
        #endif
        let explicitConnection = connectionIndex.flatMap { arguments.count > $0 + 1 ? arguments[$0 + 1] : nil }
        let legacyConfig = index.flatMap { arguments.count > $0 + 1 ? arguments[$0 + 1] : nil }
        var descriptor = explicitConnection ?? UserDefaults.standard.string(forKey: "runtimeConnectionFile")
        var configPath = legacyConfig ?? UserDefaults.standard.string(forKey: "desktopConfigPath")
        if legacyConfig == nil && (descriptor != nil || configPath == nil) {
            app.setActivationPolicy(.regular)
            if descriptor == nil {
                let panel = NSOpenPanel()
                panel.prompt = DesktopLanguage.text("连接", "Connect")
                panel.message = DesktopLanguage.text("选择 Runtime 发行提供的连接文件。", "Choose the connection file for your Runtime service.")
                panel.canChooseDirectories = false
                guard panel.runModal() == .OK, let file = panel.url else { return }
                descriptor = file.path
            }
            configPath = descriptor
        } else {
            descriptor = nil
            app.setActivationPolicy(.accessory)
        }
        guard let configPath else { return }
        let connectionFile = descriptor != nil
        let chatOnly = arguments.contains("--chat-only")
        let showUI = connectionFile || chatOnly || arguments.contains("--ui") || index == nil
        Task {
            var loaded: CollectorConfig?
            do {
                let data = try Data(contentsOf: URL(fileURLWithPath: configPath))
                let config: CollectorConfig
                var capture = !chatOnly
                if connectionFile {
                    let connection = try JSONDecoder().decode(RuntimeConnection.self, from: data)
                    let override = arguments.firstIndex(of: "--data-directory").flatMap { arguments.count > $0 + 1 ? arguments[$0 + 1] : nil }
                    let defaults = UserDefaults.standard
                    let savedDirectory = defaults.string(forKey: "runtimeConnectionFile") == configPath
                        ? defaults.string(forKey: "runtimeConnectionDirectory") : nil
                    let selectedDirectory = override ?? savedDirectory
                    if let selectedDirectory, !selectedDirectory.hasPrefix("/") { throw CollectorError.invalidConfig }
                    let appData = Bundle.main.object(forInfoDictionaryKey: "HHDataDirectoryName") as? String ?? "HH Desktop"
                    let directory = selectedDirectory.map { URL(fileURLWithPath: $0, isDirectory: true) }
                        ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/\(appData)/connections")
                    config = try connection.configuration(in: directory)
                    defaults.set(selectedDirectory, forKey: "runtimeConnectionDirectory")
                    capture = capture && connection.connectionId != nil
                } else {
                    config = try JSONDecoder().decode(CollectorConfig.self, from: data)
                }
                loaded = config
                try validate(config)
                let location = try DesktopLocation(arguments: arguments)
                if showUI {
                    if let file = config.devEnvironmentSnapshotPath {
                        DeviceEnvironmentSnapshot.publish(to: URL(fileURLWithPath: file))
                    }
                    UserDefaults.standard.set(configPath, forKey: connectionFile ? "runtimeConnectionFile" : "desktopConfigPath")
                    let window = DesktopWindow(config: config, location: location, initialPage: chatOnly || connectionFile ? "chat" : "connections", collectNotifications: capture); desktop = window
                    #if HH_DESKTOP_DEV
                    let storagePath = arguments.firstIndex(of: "--data-directory").flatMap { arguments.count > $0 + 1 ? arguments[$0 + 1] : nil }
                    if let storagePath, storagePath.hasPrefix("/") {
                        window.storageDirectory = URL(fileURLWithPath: storagePath, isDirectory: true)
                    }
                    DesktopDevelopmentLaunch.remember(configPath: configPath, location: location, chatOnly: chatOnly, bundlePath: Bundle.main.bundleURL.path, dataDirectory: window.storageDirectory)

                    if let isolation = config.devCodexIsolation,
                       isolation.canSetIsolation != false,
                       let enabled = try? isolation.enabled() {
                        window.configureDevCodexIsolation(isolation, enabled: enabled)
                    }
                    #endif
                    app.delegate = window; window.show()
                    return
                }
                try await collect(config)
            } catch {
                if let config = loaded { status(config, (error as? CollectorError)?.rawValue ?? "startup_\((error as NSError).domain)_\((error as NSError).code)") }
                FileHandle.standardError.write(Data("collector_start_failed\n".utf8)); exit(1)
            }
        }
        app.run()
    }
    @MainActor static func collect(
        _ config: CollectorConfig,
        queue existingQueue: CollectorQueue? = nil,
        subscriptions existingSubscriptions: NotificationSubscriptions? = nil,
        onStatus: (@MainActor ([String: Any]) -> Void)? = nil
    ) async throws {
        var lastStatus: CollectorStatusSnapshot?
        func recordStatus(_ state: String, captured: Int = 0, uploaded: Int = 0) {
            let payload: [String: Any] = [
                "state": state,
                "captured": captured,
                "uploaded": uploaded,
                "timestamp": ISO8601DateFormatter().string(from: Date()),
            ]
            onStatus?(payload)
            let next = CollectorStatusSnapshot(state: state, captured: captured, uploaded: uploaded)
            lastStatus = CollectorPollPolicy.persistStatus(
                payload: payload,
                statusPath: config.statusPath,
                previous: lastStatus,
                next: next
            )
        }
        do {
            recordStatus("starting")
            let identity = [config.connectionId, config.deviceId]
            let queue = try existingQueue ?? CollectorQueue(path: config.queuePath, startTime: Date().timeIntervalSinceReferenceDate, identity: identity.joined(separator: "\n"))
            let subscriptions = try existingSubscriptions ?? NotificationSubscriptions(directory: URL(fileURLWithPath: config.queuePath).deletingLastPathComponent())
            try queue.retainSubscriptions(subscriptions)
            if CommandLine.arguments.contains("--self-test") { try await notify() }
            var enabled = false
            var consecutiveFailures = 0
            while !Task.isCancelled {
                if (try? String(contentsOfFile: config.controlPath, encoding: .utf8)) == "stop" { NSApplication.shared.terminate(nil); return }
                var capturedCount = 0
                var uploadedCount = 0
                do {
                    // A paused/disconnected connection stops OS reads as well as uploads.
                    // Preserve the last confirmed policy across a temporary network outage.
                    // On app restart, collection waits for the service to confirm the connection again.
                    do { enabled = try await isConnected(config) }
                    catch let error as CollectorError where error == .unauthenticated { throw error }
                    catch { if !enabled { throw error } }
                    try Task.checkCancellation()
                    guard enabled else {
                        consecutiveFailures = 0
                        recordStatus("paused")
                        try await Task.sleep(nanoseconds: CollectorPollPolicy.sleepNanoseconds(enabled: false, captured: 0, uploaded: 0))
                        continue
                    }
                    let cursor = try queue.cursor()
                    let source = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Group Containers/group.com.apple.usernoted/db2/db").path
                    let page = try await readNotificationsAsync(path: source, afterTime: cursor.0, afterSequence: cursor.1, subscriptions: subscriptions.enabledSince)
                    try queue.capture(page)
                    let items = try queue.pending()
                    try Task.checkCancellation()
                    if !items.isEmpty { try await upload(config, items); try queue.acknowledge(items) }
                    consecutiveFailures = 0
                    capturedCount = page.rows.count
                    uploadedCount = items.count
                    recordStatus("running", captured: capturedCount, uploaded: uploadedCount)
                } catch is CancellationError { throw CancellationError() }
                catch let error as CollectorError where error == .unauthenticated { throw error }
                catch {
                    consecutiveFailures = min(consecutiveFailures + 1, 16)
                    recordStatus((error as? CollectorError)?.rawValue ?? "unavailable")
                }
                try await Task.sleep(nanoseconds: CollectorPollPolicy.sleepNanoseconds(enabled: enabled, captured: capturedCount, uploaded: uploadedCount, consecutiveFailures: consecutiveFailures))
            }
        } catch is CancellationError {
            // The owning desktop is closing or restarting its Runtime.
        } catch let error as CollectorError where error == .unauthenticated {
            throw error
        } catch {
            recordStatus((error as? CollectorError)?.rawValue ?? "collector_start_failed")
        }
    }
    static func validate(_ config: CollectorConfig) throws {
        guard let url = URL(string: config.url), let host = url.host, !host.isEmpty,
              url.scheme == "https" || (url.scheme == "http" && ["127.0.0.1", "::1", "[::1]"].contains(host)),
              url.path.isEmpty, url.query == nil, url.fragment == nil, url.user == nil, url.password == nil,
              config.token.count >= 16, config.token.rangeOfCharacter(from: .controlCharacters) == nil,
              config.connectionId.range(of: "^[a-zA-Z0-9_-]{1,100}$", options: .regularExpression) != nil else { throw CollectorError.invalidConfig }
        if let agentId = config.agentId, agentId.range(of: "^[a-zA-Z0-9_.:-]{1,160}$", options: .regularExpression) == nil { throw CollectorError.invalidConfig }
    }
    static func request(_ config: CollectorConfig, _ path: String) -> URLRequest {
        var request = URLRequest(url: URL(string: config.url + path)!, timeoutInterval: 10)
        request.setValue("Bearer " + config.token, forHTTPHeaderField: "Authorization")
        if let agentId = config.agentId { request.setValue(agentId, forHTTPHeaderField: "X-Agent-Id") }
        return request
    }
    static func isConnected(_ config: CollectorConfig) async throws -> Bool {
        let (data, response) = try await URLSession.shared.data(for: request(config, "/v1/connections"))
        if let code = (response as? HTTPURLResponse)?.statusCode, [401, 403].contains(code) { throw CollectorError.unauthenticated }
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw CollectorError.uploadFailed }
        guard let list = try JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { throw CollectorError.uploadFailed }
        return list.contains { $0["connectionId"] as? String == config.connectionId && $0["state"] as? String == "connected" }
    }
    static func upload(_ config: CollectorConfig, _ items: [CapturedNotification]) async throws {
        var request = request(config, "/v1/connections/\(config.connectionId)/ingest"); request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(Upload(deviceId: config.deviceId, items: items))
        let (data, response) = try await URLSession.shared.data(for: request)
        if let code = (response as? HTTPURLResponse)?.statusCode, [401, 403].contains(code) { throw CollectorError.unauthenticated }
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw CollectorError.uploadFailed }
        let receipts = try JSONDecoder().decode([Receipt].self, from: data)
        guard receipts.count == items.count, receipts.allSatisfy({ ["persisted", "duplicate"].contains($0.status) && !$0.eventId.isEmpty }) else { throw CollectorError.uploadFailed }
    }
    static func status(_ config: CollectorConfig, _ state: String, captured: Int = 0, uploaded: Int = 0) {
        let value: [String: Any] = ["state": state, "captured": captured, "uploaded": uploaded, "timestamp": ISO8601DateFormatter().string(from: Date())]
        if let data = try? JSONSerialization.data(withJSONObject: value) { try? data.write(to: URL(fileURLWithPath: config.statusPath), options: .atomic) }
    }
    static func notify() async throws {
        let center = UNUserNotificationCenter.current()
        guard try await center.requestAuthorization(options: [.alert, .sound]) else { throw CollectorError.notificationPermissionDenied }
        let content = UNMutableNotificationContent(); content.title = "hi harness Collector verification"; content.body = "Synthetic notification for the local Channel acceptance test."
        try await center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: UNTimeIntervalNotificationTrigger(timeInterval: 3, repeats: false)))
    }
}
