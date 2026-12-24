import AppKit
import SwiftUI
import UserNotifications
import CryptoKit

private final class CompanionPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}
private final class CompanionSpeechPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

@MainActor final class DesktopCompanion: NSObject, ObservableObject, UNUserNotificationCenterDelegate, NSMenuDelegate {
    // Keep the blue brand color in both light and dark menu bars.
    static let statusIcon: NSImage = {
        guard let url = Bundle.main.url(forResource: "HHStatusIcon", withExtension: "png"),
              let image = NSImage(contentsOf: url) else { fatalError("Missing Blue Homie status icon") }
        image.size = NSSize(width: 22, height: 22)
        image.isTemplate = false
        return image
    }()
    @Published private(set) var petScale: Double = {
        let saved = UserDefaults.standard.double(forKey: "companion.petScale")
        return saved.isFinite && (0.25...5).contains(saved) ? saved : 1
    }()
    @Published private(set) var petVisible = false {
        didSet {
            guard oldValue != petVisible else { return }
            statusItem?.menu?.items.first { $0.action == #selector(togglePetVisibility) }?.title = petVisibilityMenuTitle
            onPetVisibilityChanged?(petVisible)
        }
    }
    var onPetVisibilityChanged: ((Bool) -> Void)?
    var onPetFrameChanged: (() -> Void)?
    private var petCompacted = false
    var visiblePetFrame: NSRect? { petVisible ? pet?.frame : nil }
    var petVisibilityMenuTitle: String {
        petVisible ? DesktopLanguage.text("隐藏宠物", "Hide pet") : DesktopLanguage.text("展示宠物", "Show pet")
    }
    @Published private(set) var petLabelAutoHide = UserDefaults.standard.bool(forKey: "companion.petLabelAutoHide")
    func setPetLabelAutoHide(_ enabled: Bool) {
        petLabelAutoHide = enabled
        defaults.set(enabled, forKey: "companion.petLabelAutoHide")
    }
    var petWindowSize: NSSize { NSSize(width: 128 * petScale, height: 140 * petScale) }
    func setPetScale(_ scale: Double) throws {
        guard scale.isFinite, (0.25...5).contains(scale) else { throw BridgeError(code: "invalid_request") }
        petScale = scale
        defaults.set(scale, forKey: "companion.petScale")
        if let pet {
            let size = petWindowSize
            pet.setFrame(NSRect(origin: clamped(pet.frame.origin, size: size), size: size), display: true)
            didMove()
        }
    }
    @Published var items: [CompanionItem] = [] {
        didSet {
            updateStatusItem()
            onUnreadChanged?()
            if case .stack = surface, panelItems.isEmpty { dismissPanel() }
            else { loadApprovalContexts() }
        }
    }
    @Published private(set) var confirmationContexts: [String: String] = [:]
    @Published private(set) var confirming: String?
    @Published private(set) var confirmationFailures = Set<String>()
    @Published private(set) var submittedApprovals = Set<String>()
    private var approvalLookup: Task<Void, Never>?
    private var approvalDecision: Task<Void, Never>?
    private var approvalItems: [CompanionItem]?
    private var approvalIdentity: String?
    @Published var runningCount = 0
    @Published var queuedCount = 0
    @Published var activeWork: [CompanionWork] = []
    @Published private(set) var connection = "connecting"
    let chat: CompanionChat
    private var delivery: CompanionDelivery?
    @Published var agentName = DesktopLanguage.defaultAgentName
    private var notificationChoice = UUID()
    @Published var notificationsEnabled = false
    @Published var notificationError = ""
    @Published var noticeExpired = false
    @Published var resultNotificationsEnabled = true
    @Published var showNotificationPreviews = false
    @Published private(set) var showBubblePreviews = true
    var canEditBubblePreviews: Bool { !scopeKey.isEmpty && !isClosed && connection != "signed-out" }
    @Published var mutedUntil: Date?
    @Published private(set) var speech: CompanionSpeech?
    let pets: DesktopPets
    var onManagePets: (() -> Void)?
    @objc func managePets() { onManagePets?() }
    let preview: Bool
    var onOpen: ((CompanionItem?) -> Void)?
    var onOpenBudget: (() -> Void)?
    var onUnreadChanged: (() -> Void)?
    var isViewing: ((CompanionItem) -> Bool)?
    var isForeground: (() -> Bool)?
    private let accounts: DesktopAccounts?
    lazy var usage = CompanionUsage(accounts: accounts)
    private let config: CollectorConfig?
    private var attention: CompanionAttention?
    private var ledger = CompanionLedger()
    private var allItems: [CompanionItem] = []
    private var isClosed = false
    private var generation = UUID()
    private var scopeKey = ""
    private var sessionTask: Task<Void, Never>?
    private var budgetTask: Task<Void, Never>?
    private var budgetCheck: Task<Void, Never>?
    private var readTask: Task<Void, Never>?
    private var panel: NSPanel?
    enum Surface: Equatable {
        case composer, messages, stack(CompanionSpeech), usage
    }
    @Published private(set) var surface: Surface?
    @Published private(set) var listHeightLimit = CompanionPanelView.maxListHeight
    var showingMessages: Bool {
        switch surface {
        case .messages, .stack: return true
        default: return false
        }
    }
    var panelItems: [CompanionItem] {
        guard case let .stack(group) = surface else { return items }
        return group.expanded(in: items)
    }
    var panelIsKey: Bool { panel?.isVisible == true && panel?.isKeyWindow == true }
    private var panelClickMonitors: [Any] = []
    private var pet: NSPanel?
    private var speechPanel: NSPanel?
    private var speechTask: Task<Void, Never>?
    private var statusItem: NSStatusItem?
    private var observers: [NSObjectProtocol] = []
    private var previewScene = "idle"
    private var defaults: UserDefaults { .standard }
    var unreadCount: Int { items.filter { !ledger.seen.contains($0.key) }.count }
    var unread: CompanionUnread { ledger.unread(items) }
    var pendingCount: Int { items.filter(\.requiresAction).count }
    var resultCount: Int { items.filter { !$0.requiresAction }.count }
    var spriteState: CompanionSpriteState {
        if items.contains(where: { ["failed", "unknown"].contains($0.kind) }) { return .failed }
        if pendingCount > 0 { return .waiting }
        if runningCount > 0 { return .working }
        if resultCount > 0 { return .review }
        return .idle
    }
    var spriteEventKey: String? {
        switch spriteState {
        case .working: return activeWork.last?.id
        case .failed: return items.last { ["failed", "unknown"].contains($0.kind) }?.key
        case .waiting: return items.last { $0.requiresAction }?.key
        case .review: return items.last?.key
        default: return nil
        }
    }
    var isMuted: Bool { mutedUntil.map { $0 > Date() } ?? false }
    init(accounts: DesktopAccounts? = nil, config: CollectorConfig? = nil, preview: Bool = false, pets: DesktopPets? = nil) {
        self.accounts = accounts; self.config = config; self.preview = preview
        self.chat = CompanionChat(accounts: preview ? nil : accounts)
        self.pets = pets ?? DesktopPets()
        super.init()
    }
    func show() {
        guard !isClosed else { return }
        if pet != nil { revealPet(); return }
        let pet = CompanionPanel(contentRect: NSRect(origin: .zero, size: petWindowSize), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        pet.title = DesktopLanguage.text("hi harness 桌宠", "hi harness pet")
        pet.isOpaque = false; pet.backgroundColor = .clear; pet.hasShadow = false
        pet.level = .floating; pet.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        pet.acceptsMouseMovedEvents = true
        pet.isMovableByWindowBackground = true; pet.hidesOnDeactivate = false
        pet.contentView = NSHostingView(rootView: CompanionPetView(model: self).focusEffectDisabled())
        let screen = (NSScreen.main ?? NSScreen.screens[0]).visibleFrame
        let saved = defaults.string(forKey: "companion.position").map { NSPointFromString($0) }
        let origin = saved ?? NSPoint(x: screen.maxX - 160, y: screen.minY + 36)
        pet.setFrameOrigin(clamped(origin, size: pet.frame.size))
        pet.contentView?.layoutSubtreeIfNeeded()
        pet.contentView?.displayIfNeeded()
        pet.alphaValue = 0
        pet.orderFrontRegardless()
        NSAnimationContext.runAnimationGroup { context in
            context.duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0 : 0.5
            context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            pet.animator().alphaValue = 1
        }
        self.pet = pet
        petVisible = true
        let status = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        let menu = NSMenu()
        menu.delegate = self
        menu.addItem(withTitle: DesktopLanguage.text("打开 hi harness", "Open hi harness"), action: #selector(openHH), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: bellActionTitle, action: #selector(togglePanel), keyEquivalent: "")
        menu.addItem(withTitle: DesktopLanguage.text("管理宠物…", "Manage pets…"), action: #selector(managePets), keyEquivalent: "")
        menu.addItem(withTitle: petVisibilityMenuTitle, action: #selector(togglePetVisibility), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: DesktopLanguage.text("退出 hi harness", "Quit hi harness"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        for item in menu.items where item.action != #selector(NSApplication.terminate(_:)) { item.target = self }
        status.menu = menu; statusItem = status; updateStatusItem()
        observers.append(NotificationCenter.default.addObserver(forName: NSWindow.didMoveNotification, object: pet, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in self?.didMove() }
        })
        observers.append(NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in self?.viewingDidChange() }
        })
        observers.append(NotificationCenter.default.addObserver(forName: NSWindow.didBecomeKeyNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in self?.viewingDidChange() }
        })
        observers.append(NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in self?.didMove() }
        })
        if preview { setPreview("attention"); NSApplication.shared.setActivationPolicy(.regular); NSApplication.shared.activate(ignoringOtherApps: true) }
        else { UNUserNotificationCenter.current().delegate = self; resetIdentity() }
    }
    private func updateStatusItem() {
        guard let button = statusItem?.button else { return }
        let count = unreadCount
        let label = count > 0 ? DesktopLanguage.text("hi harness，\(count) 条未读消息", "hi harness, \(count) unread messages") : DesktopLanguage.text("hi harness，没有未读消息", "hi harness, no unread messages")
        button.toolTip = label
        button.setAccessibilityLabel(label)
        button.image = Self.statusIcon
        button.imagePosition = .imageLeading
        button.font = .monospacedDigitSystemFont(ofSize: 10, weight: .medium)
        button.title = count > 0 ? (count > 99 ? "99+" : String(count)) : ""
    }

    @objc func openHH() { open() }
    func close() {
        isClosed = true
        endSession()
        dismissSpeech(); speechPanel?.close(); speechPanel = nil
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers = []
        dismissPanel(); pet?.close(); panel?.close(); pet = nil; panel = nil; petVisible = false
        if let statusItem { NSStatusBar.system.removeStatusItem(statusItem) }; statusItem = nil
        allItems = []; items = []; runningCount = 0; queuedCount = 0; activeWork = []; noticeExpired = false
        notificationsEnabled = false
        let center = UNUserNotificationCenter.current()
        if (center.delegate as AnyObject?) === self {
            center.delegate = nil
            center.removeAllPendingNotificationRequests()
            center.removeAllDeliveredNotifications()
        }
    }
    func hideForIdentityChange() {
        chat.reset()
        dismissSpeech()
        dismissPanel()
        petVisible = false
        if let pet {
            NSAnimationContext.runAnimationGroup({ context in
                context.duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0 : 0.5
                context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                pet.animator().alphaValue = 0
            }, completionHandler: { [weak self, weak pet] in
                Task { @MainActor in
                    guard let self, !self.petVisible else { return }
                    pet?.orderOut(nil)
                }
            })
        }
    }
    private func endSession() {
        generation = UUID()
        sessionTask?.cancel(); sessionTask = nil
        attention?.close(); attention = nil
        delivery?.close(); delivery = nil
        budgetTask?.cancel(); budgetTask = nil
        budgetCheck?.cancel(); budgetCheck = nil
        readTask?.cancel(); readTask = nil
        chat.reset()
        resetApprovals()
    }

    func resetIdentity() {
        guard !isClosed else { return }
        endSession()
        dismissSpeech()
        allItems = []; items = []; runningCount = 0; queuedCount = 0; activeWork = []; noticeExpired = false
        connection = "connecting"
        ledger = CompanionLedger(); scopeKey = ""; agentName = DesktopLanguage.defaultAgentName; mutedUntil = nil
        notificationsEnabled = false; resultNotificationsEnabled = true; showNotificationPreviews = false; showBubblePreviews = true; notificationError = ""; dismissPanel()
        UNUserNotificationCenter.current().removeAllPendingNotificationRequests()
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        guard let accounts, let config else { return }
        let current = generation
        sessionTask = Task { [weak self] in
            var delay = 1
            while let self, self.generation == current {
                do {
                    guard let credential = try accounts.identity.current() else { self.signedOut(); return }
                    let response = try await accounts.request("/v1/auth/session")
                    guard self.generation == current else { return }
                    guard let session = response as? [String: Any],
                          let account = session["account"] as? [String: Any], let accountId = account["accountId"] as? String, let tenantId = account["tenantId"] as? String,
                          let agent = session["agent"] as? [String: Any], let name = agent["name"] as? String else { self.signedOut(); return }
                    self.agentName = agent["usesDefaultName"] as? Bool == true ? DesktopLanguage.defaultAgentName : name
                    self.loadPreferences(scope: config.url + "\n" + tenantId + "\n" + accountId + "\n" + credential.agentId)
                    self.chat.bind()
                    self.delivery = CompanionDelivery(host: self, accounts: accounts, scope: self.scopeKey)
                    self.attention = CompanionAttention(accounts: accounts, config: config) { [weak self] event in
                        self?.receiveAttention(event)
                    }
                    self.attention?.refresh()
                    self.monitorBudget()
                    return
                } catch {
                    guard self.generation == current else { return }
                    if let error = error as? BridgeError, ["unauthenticated", "identity_changed"].contains(error.code) {
                        self.signedOut()
                        return
                    }
                    self.connection = "offline"
                    do { try await Task.sleep(for: .seconds(delay)) } catch { return }
                    delay = min(30, delay * 2)
                }
            }
        }
    }

    private func loadPreferences(scope: String) {
        scopeKey = "companion." + SHA256.hash(data: Data(scope.utf8)).map { String(format: "%02x", $0) }.joined()
        ledger = CompanionLedger(seen: defaults.stringArray(forKey: scopeKey + ".seen") ?? [], attempted: defaults.stringArray(forKey: scopeKey + ".attempted") ?? [], delivered: defaults.stringArray(forKey: scopeKey + ".delivered") ?? [], dismissed: defaults.stringArray(forKey: scopeKey + ".dismissed") ?? [])
        notificationsEnabled = defaults.bool(forKey: scopeKey + ".enabled")
        resultNotificationsEnabled = defaults.object(forKey: scopeKey + ".results") as? Bool ?? true
        showNotificationPreviews = defaults.bool(forKey: scopeKey + ".previews")
        // Honor a prior explicit opt-out once, then keep the two surfaces independent.
        if let saved = defaults.object(forKey: scopeKey + ".bubblePreviews") as? Bool {
            showBubblePreviews = saved
        } else {
            showBubblePreviews = defaults.object(forKey: scopeKey + ".previews") as? Bool ?? true
            defaults.set(showBubblePreviews, forKey: scopeKey + ".bubblePreviews")
        }
        mutedUntil = defaults.object(forKey: scopeKey + ".muted") as? Date
    }

    private func signedOut() {
        endSession()
        connection = "signed-out"
        dismissSpeech()
        allItems = []
        items = []
        runningCount = 0; queuedCount = 0; activeWork = []
        dismissPanel()
    }

    private func receiveAttention(_ event: CompanionAttention.Event) {
        switch event {
        case .signedOut:
            signedOut()
        case .disconnected:
            connection = "offline"
            refreshBubble()
            ledger.disconnected()
            delivery?.interrupt()
            clearApprovalContexts()
        case .reading:
            delivery?.beginSnapshot()
        case .snapshot(let snapshot):
            connection = "connected"
            runningCount = snapshot.runningCount
            queuedCount = snapshot.queuedCount
            activeWork = snapshot.activeWork ?? []
            refreshBubble()
            let keys = Set(snapshot.items.map(\.key))
            confirmationFailures.formIntersection(keys)
            submittedApprovals.formIntersection(keys)
            allItems = snapshot.items
            let fresh = ledger.receive(snapshot.items)
            for item in snapshot.items where isViewing?(item) == true { ledger.markSeen(item.key) }
            items = ledger.visible(snapshot.items)
            saveLedger()
            clearResolvedNotifications()
            delivery?.receive(fresh)
            checkBudget()
        }
    }

    private func saveLedger() {
        guard !scopeKey.isEmpty else { return }
        defaults.set(Array(ledger.attempted).sorted(), forKey: scopeKey + ".attempted")
        defaults.set(Array(ledger.seen).sorted(), forKey: scopeKey + ".seen")
        defaults.set(Array(ledger.delivered).sorted(), forKey: scopeKey + ".delivered")
        defaults.set(Array(ledger.dismissed).sorted(), forKey: scopeKey + ".dismissed")
    }
    private func clearResolvedNotifications() {
        if let speech {
            self.speech = speech.retaining(allItems, seen: ledger.seen)
            if self.speech == nil { dismissSpeech() }
        }
        let current = generation, scope = scopeKey
        UNUserNotificationCenter.current().getDeliveredNotifications { [weak self] notifications in
            Task { @MainActor in
                guard let self, self.generation == current else { return }
                let unseen = Set(self.allItems.filter { !self.ledger.seen.contains($0.key) }.map(\.key))
                let expired = notifications.filter {
                    guard $0.request.content.userInfo["scope"] as? String == scope,
                          let keys = $0.request.content.userInfo["keys"] as? [String] else { return false }
                    return keys.contains { !unseen.contains($0) }
                }.map { $0.request.identifier }
                let ownCount = notifications.filter { $0.request.content.userInfo["scope"] as? String == scope }.count
                if ownCount > 0 { NSLog("hi harness notification store: current=%ld removed=%ld", ownCount, expired.count) }
                UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: expired)
            }
        }
    }
    func open(_ item: CompanionItem? = nil) {
        guard !isClosed else { return }
        dismissSpeech()
        dismissPanel()
        if preview { togglePanel(); return }
        onOpen?(item)
    }
    func openNotice(_ key: String) { openNotices([key]) }
    private func openNotices(_ keys: [String]) {
        let matching = allItems.filter { keys.contains($0.key) }
        let destinations = keys.count == 1 ? matching : ledger.visible(matching)
        if destinations.count == 1, let item = destinations.first {
            open(item)
        } else {
            showPanel(.messages)
            noticeExpired = destinations.isEmpty
        }
    }
    func bindMainWindow(_ window: NSWindow, visibleConversationId: @escaping () -> String?) {
        let foreground = { [weak window] in
            guard let window else { return false }
            // A nonactivating pet panel can make NSApp active while the main window is in the background.
            return NSApp.isActive && window.isKeyWindow && window.isVisible && !window.isMiniaturized
        }
        isForeground = foreground
        isViewing = { item in foreground() && visibleConversationId() == item.conversationId }
    }
    func viewingDidChange() {
        if isForeground?() == true {
            if speech != nil { dismissSpeech() }
            delivery?.interrupt()
        }
        for item in allItems where isViewing?(item) == true { ledger.markSeen(item.key) }
        items = ledger.visible(allItems); saveLedger()
        if !preview { clearResolvedNotifications() }
    }
    func markResultsRead() {
        let results = items.filter { !$0.requiresAction }
        for item in results { ledger.markSeen(item.key) }
        if !preview, let accounts, !results.isEmpty {
            let groups = Dictionary(grouping: results, by: \.conversationId)
            let previous = readTask, current = generation
            readTask = Task { [weak self] in
                await previous?.value
                for (conversationId, group) in groups {
                    let ids = group.compactMap(\.messageId)
                    for offset in stride(from: 0, to: ids.count, by: 100) {
                        guard self?.generation == current, !Task.isCancelled else { return }
                        let body: [String: Any] = ["conversationId": conversationId, "messageIds": Array(ids.dropFirst(offset).prefix(100))]
                        // Local state remains usable while disconnected. Visible rows resend receipts.
                        _ = try? await accounts.request("/v1/notifications/read", post: true, body: body, timeout: 8)
                    }
                }
            }
        }
        items = ledger.visible(allItems); saveLedger(); if !preview { clearResolvedNotifications() }
    }
    func dismissReminder(_ item: CompanionItem) {
        ledger.dismiss(item.key)
        items = ledger.visible(allItems); saveLedger()
        if !preview { clearResolvedNotifications() }
    }
    func setResultNotifications(_ enabled: Bool) {
        guard enabled != resultNotificationsEnabled else { return }
        delivery?.resultsChanged()
        resultNotificationsEnabled = enabled
        if !scopeKey.isEmpty { defaults.set(enabled, forKey: scopeKey + ".results") }
    }
    func setNotificationPreviews(_ enabled: Bool) {
        showNotificationPreviews = enabled
        if !scopeKey.isEmpty { defaults.set(enabled, forKey: scopeKey + ".previews") }
    }
    func setBubblePreviews(_ enabled: Bool) {
        guard canEditBubblePreviews else { return }
        defaults.set(enabled, forKey: scopeKey + ".bubblePreviews")
        showBubblePreviews = enabled
    }
    private func monitorBudget() {
        budgetTask = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
                guard let self else { return }
                self.checkBudget()
            }
        }
    }

    private func checkBudget() {
        guard budgetCheck == nil, notificationsEnabled, !isMuted else { return }
        let current = generation
        budgetCheck = Task { [weak self] in
            guard let self, self.generation == current else { return }
            await self.presentBudgetPause(generation: current)
            if self.generation == current { self.budgetCheck = nil }
        }
    }

    // The server claims one attempt per account cycle across Agents and app restarts.
    // Permission/quiet mode are checked before claiming; an uncertain send is never retried.
    private func presentBudgetPause(generation current: UUID) async {
        guard generation == current, !scopeKey.isEmpty, !isMuted, notificationsEnabled, let accounts else { return }
        do {
            guard let budget = try await accounts.request("/v1/background-budget") as? [String: Any],
                  budget["allowed"] as? Bool == false, budget["pausedThisCycle"] as? Bool == true,
                  let cycle = budget["cycleStart"] as? String else { return }
            let center = UNUserNotificationCenter.current()
            let settings = await center.notificationSettings()
            guard generation == current, !isMuted, notificationsEnabled, settings.authorizationStatus == .authorized else { return }
            let claim = try await accounts.request("/v1/background-budget/notification", post: true, body: ["cycleStart": cycle]) as? [String: Any]
            guard claim?["claimed"] as? Bool == true, generation == current, !isMuted, notificationsEnabled else { return }
            let content = UNMutableNotificationContent()
            content.title = DesktopLanguage.text("后台预算已用尽", "Background budget exhausted")
            content.body = DesktopLanguage.text("自动任务已暂停，用户消息不受影响。点击查看或调整后台预算。", "Automatic tasks are paused. Your requests are unaffected. Click to view or adjust the background budget.")
            content.threadIdentifier = scopeKey
            content.userInfo = ["scope": scopeKey, "budgetCycle": cycle]
            let identifier = scopeKey + ":budget:" + cycle
            try await center.add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
            if generation != current { center.removeDeliveredNotifications(withIdentifiers: [identifier]) }
        } catch {
            if generation == current {
                notificationError = DesktopLanguage.text("预算通知暂不可用，请在模型消耗页查看后台预算。", "Budget notification unavailable. Check the background budget on the Model usage page.")
            }
        }
    }
    func mute() {
        mutedUntil = isMuted ? nil : Date().addingTimeInterval(3600)
        if isMuted {
            dismissSpeech()
            delivery?.interrupt()
        }
        if !isMuted { refreshBubble() }
        if !scopeKey.isEmpty { defaults.set(mutedUntil, forKey: scopeKey + ".muted") }
    }
    private func applyNotifications(_ enabled: Bool) {
        guard notificationsEnabled != enabled else { return }
        delivery?.bannersChanged()
        notificationsEnabled = enabled
        if !scopeKey.isEmpty { defaults.set(enabled, forKey: scopeKey + ".enabled") }
    }

    func setNotifications(_ enabled: Bool) {
        notificationError = ""
        guard !preview else { notificationsEnabled = enabled; return }
        let choice = UUID()
        notificationChoice = choice
        guard enabled else { applyNotifications(false); return }
        let current = generation
        Task {
            do {
                let center = UNUserNotificationCenter.current()
                let settings = await center.notificationSettings()
                guard self.generation == current && self.notificationChoice == choice else { return }
                if settings.authorizationStatus == .denied {
                    self.notificationError = DesktopLanguage.text("系统通知已关闭，请到系统设置 → 通知中允许当前 hi harness 应用。", "System notifications are off. Allow notifications for hi harness in System Settings.")
                    return
                }
                let allowed = try await center.requestAuthorization(options: [.alert])
                guard self.generation == current && self.notificationChoice == choice else { return }
                guard allowed else { self.notificationError = DesktopLanguage.text("系统通知尚未允许，请在系统设置中开启。", "Allow notifications in System Settings."); return }
                self.applyNotifications(true)
            } catch {
                let error = error as NSError
                NSLog("hi harness notification authorization failed: %@ (%ld)", error.domain, error.code)
                if self.generation == current && self.notificationChoice == choice {
                    self.notificationError = error.domain == UNErrorDomain && error.code == UNError.Code.notificationsNotAllowed.rawValue
                        ? DesktopLanguage.text("系统未允许通知，请到系统设置 → 通知中允许当前 hi harness 应用。", "Allow hi harness notifications in System Settings → Notifications.")
                        : DesktopLanguage.text("暂时无法开启系统通知，请稍后重试。", "Could not enable system notifications. Try again later.")
                }
            }
        }
    }
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        Task { @MainActor [weak self] in
            if let self, !self.isClosed, !self.isMuted, self.notificationsEnabled,
               notification.request.content.userInfo["scope"] as? String == self.scopeKey,
               notification.request.content.userInfo["budgetCycle"] as? String != nil {
                completionHandler([.banner, .list]); return
            }
            guard let self, !self.isMuted, self.notificationsEnabled, self.isForeground?() != true,
                  notification.request.content.userInfo["scope"] as? String == self.scopeKey,
                  let keys = notification.request.content.userInfo["keys"] as? [String],
                  !keys.isEmpty, keys.allSatisfy({ key in
                      !self.ledger.seen.contains(key) && self.allItems.contains { $0.key == key }
                  }) else { completionHandler([]); return }
            completionHandler([.banner, .list])
        }
    }
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        Task { @MainActor [weak self] in
            if let self, !self.isClosed, response.actionIdentifier == UNNotificationDefaultActionIdentifier,
               response.notification.request.content.userInfo["scope"] as? String == self.scopeKey,
               response.notification.request.content.userInfo["budgetCycle"] as? String != nil {
                self.onOpenBudget?()
                completionHandler(); return
            }
            if let self, !self.isClosed, response.actionIdentifier == UNNotificationDefaultActionIdentifier,
               response.notification.request.content.userInfo["scope"] as? String == self.scopeKey,
               let keys = response.notification.request.content.userInfo["keys"] as? [String] {
                self.openNotices(keys)
            }
            // Dismissing a system notification never marks its business item as read/resolved.
            completionHandler()
        }
    }
    private func resetApprovals() {
        approvalDecision?.cancel(); approvalDecision = nil
        confirming = nil; confirmationFailures = []; submittedApprovals = []
        clearApprovalContexts()
    }

    private func clearApprovalContexts() {
        approvalLookup?.cancel(); approvalLookup = nil
        approvalItems = nil; approvalIdentity = nil; confirmationContexts = [:]
    }

    // Only the open panel needs details. Keep them out of the ledger and notification previews.
    private func loadApprovalContexts() {
        guard showingMessages, panel?.isVisible == true, !preview, let accounts else { return }
        guard connection == "connected" else { clearApprovalContexts(); return }
        let pending = panelItems.filter { $0.approvalPath != nil }
        if let approvalItems, approvalIdentity == accounts.identity.revision,
           pending.elementsEqual(approvalItems, by: { $0.matchesApproval($1) }) { return }
        clearApprovalContexts()
        guard !pending.isEmpty else { return }
        approvalItems = pending
        let identity = accounts.identity.revision
        approvalIdentity = identity
        approvalLookup = Task { [weak self] in
            var loaded = Set<String>()
            var retryOnRefresh = false
            for item in pending {
                guard !Task.isCancelled, identity == accounts.identity.revision,
                      let path = item.approvalPath, let runId = item.runId else { return }
                let url = path + "?runId=" + runId
                guard loaded.insert(url).inserted else { continue }
                let result: [String: Any]?
                do {
                    result = try await accounts.request(url, timeout: 8) as? [String: Any]
                } catch let error as BridgeError where ["not_found", "not_implemented", "gateway_http_404"].contains(error.code) {
                    continue // Older gateways retain the review-only action.
                } catch {
                    retryOnRefresh = true
                    continue
                }
                guard !Task.isCancelled, identity == accounts.identity.revision else { return }
                guard result?["runId"] as? String == runId,
                      let requests = result?["requests"] as? [[String: Any]] else { continue }
                for row in pending where row.runId == runId && row.conversationId == item.conversationId {
                    if let request = requests.first(where: { $0["id"] as? String == row.approvalId }),
                       let context = row.confirmationContext(request) {
                        self?.confirmationContexts[row.key] = context
                    }
                }
            }
            // A transient GET failure must not cache a missing context across snapshots.
            if retryOnRefresh, !Task.isCancelled, identity == accounts.identity.revision {
                self?.approvalItems = nil
            }
        }
    }

    func confirmOnce(_ item: CompanionItem) {
        guard !isClosed, connection == "connected", let accounts, confirming == nil,
              let path = item.approvalPath, let runId = item.runId, let approvalId = item.approvalId,
              let identity = approvalIdentity, accounts.identity.revision == identity,
              !submittedApprovals.contains(item.key), !confirmationFailures.contains(item.key),
              items.contains(where: { $0.matchesApproval(item) }), confirmationContexts[item.key] != nil else { return }
        confirming = item.key
        let current = generation
        approvalDecision = Task { [weak self] in
            guard let self, !Task.isCancelled, self.generation == current else { return }
            defer {
                if self.generation == current { self.confirming = nil; self.approvalDecision = nil }
            }
            guard accounts.identity.revision == identity, self.items.contains(where: { $0.matchesApproval(item) }) else { return }
            let body = ["runId": runId, "approvalId": approvalId, "decision": "allow"]
            let result = try? await accounts.request(path, post: true, body: body, timeout: 8) as? [String: Any]
            guard !Task.isCancelled, self.generation == current, accounts.identity.revision == identity else { return }
            if self.items.contains(where: { $0.matchesApproval(item) }) {
                if result?["status"] as? String == "accepted" { self.submittedApprovals.insert(item.key) }
                else { self.confirmationFailures.insert(item.key) }
            }
            // Let the server resolve the item without holding the submit lock through a refresh.
            self.attention?.refresh()
        }
    }

    func toggleComposer() {
        if surface == .composer { dismissPanel() } else { showPanel(.composer) }
    }
    var bellOpensMainChat: Bool {
        !preview && connection == "connected" && notificationError.isEmpty && items.isEmpty &&
            runningCount == 0 && queuedCount == 0 && activeWork.isEmpty
    }
    var bellActionTitle: String {
        bellOpensMainChat ? DesktopLanguage.openMainChat : DesktopLanguage.openPetMessages
    }
    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.items.first { $0.action == #selector(togglePanel) }?.title = bellActionTitle
    }
    @objc func togglePanel() {
        if bellOpensMainChat { open() }
        else if surface == .messages { dismissPanel() }
        else { showPanel(.messages) }
    }
    func showUsage() { showPanel(.usage) }

    private func showPanel(_ next: Surface) {
        guard !isClosed, pet != nil else { return }
        noticeExpired = false
        if surface != next {
            if surface == .usage { usage.dismiss() }
            clearApprovalContexts()
            surface = next
            if next == .usage { usage.load() }
            switch next {
            case .messages, .stack: dismissSpeech()
            case .composer, .usage: refreshBubble()
            }
        }
        if let panel, panel.isVisible {
            sizePanel(panel.frame.size)
            loadApprovalContexts()
            return
        }
        if panel == nil {
            let panel = CompanionPanel(contentRect: NSRect(origin: .zero, size: CompanionPanelView.composerSize), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
            panel.title = DesktopLanguage.text("hi harness 桌宠消息", "hi harness pet messages")
            panel.isOpaque = false; panel.backgroundColor = .clear; panel.hasShadow = true
            panel.level = .floating; panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
            panel.hidesOnDeactivate = false; panel.isMovableByWindowBackground = true
            panel.acceptsMouseMovedEvents = true
            self.panel = panel
            observers.append(NotificationCenter.default.addObserver(forName: NSWindow.didResignKeyNotification, object: panel, queue: .main) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self, self.panel?.isVisible == true, !self.panelIsKey else { return }
                    self.dismissPanel()
                }
            })
        }
        guard pet != nil, let panel else { return }
        // The native window follows the visible controls so empty space never intercepts clicks.
        let host = NSHostingView(rootView: CompanionPanelView(model: self).focusEffectDisabled())
        host.sizingOptions = []
        panel.contentView = host
        sizePanel(host.fittingSize)
        panel.makeKeyAndOrderFront(nil)
        loadApprovalContexts()
        // Outside-click monitors bypass NSWindow's own mouse-event filtering.
        guard !panel.ignoresMouseEvents else { return }
        let mouseDown: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown, .otherMouseDown]
        if let monitor = NSEvent.addLocalMonitorForEvents(matching: mouseDown, handler: { [weak self] event in
            if let self, event.window !== self.panel, event.window !== self.pet, event.window !== self.speechPanel { self.dismissPanel() }
            return event
        }) { panelClickMonitors.append(monitor) }
        if let monitor = NSEvent.addGlobalMonitorForEvents(matching: mouseDown, handler: { [weak self] _ in
            self?.dismissPanel()
        }) { panelClickMonitors.append(monitor) }
    }
    func sizePanel(_ size: NSSize) {
        guard let surface, let panel, let pet, let screen = pet.screen ?? NSScreen.main else { return }
        let occupied = speech != nil || composingWork != nil ? speechPanel?.frame : nil
        var measured = size
        if surface != .composer {
            let limit = CompanionPanelView.listHeightLimit(near: pet.frame, in: screen.visibleFrame, avoiding: occupied)
            if listHeightLimit != limit { listHeightLimit = limit }
            measured.height = min(size.height, limit)
        }
        let target = CompanionPanelView.frame(near: pet.frame, size: measured, in: screen.visibleFrame,
            above: surface != .composer, avoiding: occupied)
        if panel.frame != target { panel.setFrame(target, display: true, animate: false) }
    }
    func dismissPanel() {
        surface = nil
        if speech == nil { speechPanel?.orderOut(nil) }
        usage.dismiss()
        clearApprovalContexts()
        for monitor in panelClickMonitors { NSEvent.removeMonitor(monitor) }
        panelClickMonitors.removeAll()
        // A hidden SwiftUI editor must not regain the key window on a late receipt.
        panel?.makeFirstResponder(nil)
        panel?.orderOut(nil)
        panel?.contentView = nil
    }
    @objc func togglePetVisibility() { setPetVisible(!petVisible) }
    func setPetVisible(_ visible: Bool) {
        if visible { revealPet() }
        else { hidePet() }
    }
    func revealPet() {
        guard let pet else { return }
        let wasVisible = petVisible
        petVisible = true
        guard !petCompacted else { return }
        if !wasVisible { pet.alphaValue = 0 }
        pet.orderFrontRegardless()
        NSAnimationContext.runAnimationGroup { context in
            context.duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0 : 0.5
            pet.animator().alphaValue = 1
        }
    }
    func hidePet() { dismissSpeech(); pet?.orderOut(nil); petVisible = false; dismissPanel() }
    func setPetCompacted(_ compacted: Bool) {
        guard compacted != petCompacted else { return }
        petCompacted = compacted
        if compacted {
            dismissSpeech()
            dismissPanel()
            pet?.orderOut(nil)
        } else if petVisible {
            pet?.alphaValue = 1
            pet?.orderFrontRegardless()
        }
    }
    private func clamped(_ point: NSPoint, size: NSSize) -> NSPoint {
        let screen = NSScreen.screens.first(where: { $0.visibleFrame.intersects(NSRect(origin: point, size: size)) }) ?? NSScreen.main ?? NSScreen.screens[0]
        let frame = screen.visibleFrame
        return NSPoint(x: min(max(point.x, frame.minX + 12), frame.maxX - size.width - 12), y: min(max(point.y, frame.minY + 12), frame.maxY - size.height - 12))
    }
    private func didMove() {
        guard let pet else { return }
        defaults.set(NSStringFromPoint(pet.frame.origin), forKey: "companion.position")
        if speechPanel?.isVisible == true { positionSpeech() }
        if let panel, panel.isVisible { sizePanel(panel.frame.size) }
        onPetFrameChanged?()
    }
    @discardableResult func showSpeech(_ candidates: [CompanionItem]) -> Bool {
        guard !candidates.isEmpty, deliveryChannel == .bubble,
              let next = CompanionSpeech((speech?.items ?? []) + candidates) else { return false }
        speech = next
        refreshBubble()
        speechHover(speechPanel?.frame.contains(NSEvent.mouseLocation) == true)
        return true
    }

    // The status above the editor is a view of current work, not a notification.
    var composingWork: CompanionWork? {
        guard surface == .composer, petVisible, !petCompacted, !isClosed, connection == "connected", !isMuted else { return nil }
        return activeWork.last
    }
    // Reminders take precedence over work. Only reposition the other window when
    // the occupied area changes, including when a reminder arrives after editing began.
    private func refreshBubble() {
        let visible = speech != nil || composingWork != nil
        guard visible != (speechPanel?.isVisible == true) else { return }
        if visible { revealBubble() }
        else {
            speechPanel?.orderOut(nil)
            if let panel, panel.isVisible { sizePanel(panel.frame.size) }
        }
    }
    private func revealBubble() {
        if speechPanel == nil {
            let bubble = CompanionSpeechPanel(contentRect: NSRect(origin: .zero, size: CompanionSpeechView.size), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
            bubble.title = DesktopLanguage.text("hi harness 桌宠提醒", "hi harness pet reminder")
            bubble.isOpaque = false; bubble.backgroundColor = .clear; bubble.hasShadow = true
            bubble.level = .floating; bubble.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
            bubble.hidesOnDeactivate = false
            let content = NSHostingView(rootView: CompanionSpeechView(model: self).focusEffectDisabled())
            // The SwiftUI view is empty between alerts. Keep its window at the full bubble size.
            content.sizingOptions = []
            bubble.contentView = content
            speechPanel = bubble
        }
        positionSpeech()
        if let panel, panel.isVisible { sizePanel(panel.frame.size) }
        speechPanel?.orderFrontRegardless()
    }
    private func positionSpeech() {
        guard let pet, let bubble = speechPanel else { return }
        let screen = pet.screen ?? NSScreen.main ?? NSScreen.screens[0]
        let target = CompanionSpeechView.frame(near: pet.frame, in: screen.visibleFrame)
        if bubble.frame != target { bubble.setFrame(target, display: true, animate: false) }
    }
    func dismissSpeech() {
        speechTask?.cancel(); speechTask = nil; speech = nil
        refreshBubble()
    }
    func speechHover(_ hovered: Bool) {
        speechTask?.cancel(); speechTask = nil
        guard !hovered, speech != nil else { return }
        speechTask = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: 12_000_000_000) } catch { return }
            self?.dismissSpeech()
        }
    }
    func openSpeech() {
        guard let speech else { return }
        if speech.items.count > 1 {
            // Expand only these messages. Follow live state for reads and approval changes.
            guard !speech.expanded(in: items).isEmpty else { dismissSpeech(); return }
            showPanel(.stack(speech))
        } else if preview { togglePanel() }
        else { openNotice(speech.lead.key) }
    }
    func setPreview(_ scene: String) {
        dismissSpeech()
        ledger = CompanionLedger()
        previewScene = scene; connection = scene == "offline" ? "offline" : "connected"
        runningCount = scene == "working" ? 2 : 0; queuedCount = scene == "working" ? 1 : 0
        activeWork = scene == "working" ? [CompanionWork(id: "preview-work-weekly", title: DesktopLanguage.text("整理周报", "Prepare weekly report"), goalId: "preview-weekly"), CompanionWork(id: "preview-work-todo", title: DesktopLanguage.text("跟进待办", "Follow up on tasks"), goalId: "preview-todo")] : []
        let now = ISO8601DateFormatter().string(from: Date())
        switch scene {
        case "attention":
            items = [CompanionItem(key: "preview-approval", kind: "approval", conversationId: "preview", goalId: nil, runId: nil, approvalId: nil, title: DesktopLanguage.text("需要你确认", "Needs confirmation"), summary: DesktopLanguage.text("会议安排正在等待日历访问授权。查看请求后，决定是否允许。", "Meeting scheduling needs calendar access. Review the request and decide whether to allow it."), createdAt: now, requiresAction: true, systemNotification: true), CompanionItem(key: "preview-result", kind: "result", conversationId: "preview", goalId: nil, runId: nil, approvalId: nil, title: DesktopLanguage.text("周报草稿已准备好", "Weekly report draft is ready"), summary: DesktopLanguage.text("已整理本周的项目进展、风险与下一步安排，等你来看看。", "Review this week’s progress, risks, and next steps."), createdAt: now, requiresAction: false, systemNotification: true)]
        case "result":
            items = [CompanionItem(key: "preview-result", kind: "result", conversationId: "preview", goalId: nil, runId: nil, approvalId: nil, title: DesktopLanguage.text("周报草稿已准备好", "Weekly report draft is ready"), summary: DesktopLanguage.text("已整理本周的项目进展、风险与下一步安排，等你来看看。", "Review this week’s progress, risks, and next steps."), createdAt: now, requiresAction: false, systemNotification: true)]
        case "failed":
            items = [CompanionItem(key: "preview-failed", kind: "failed", conversationId: "preview", goalId: "preview-goal", runId: "preview-run", approvalId: nil, title: DesktopLanguage.text("这次处理没有完成", "This run did not finish"), summary: DesktopLanguage.text("跟进我等着的回复遇到了问题，打开会话查看原因。", "Could not follow up on replies. Open the session for details."), createdAt: now, requiresAction: true, systemNotification: true, sourceLabel: DesktopLanguage.text("Goal：跟进我等着的回复", "Goal: Follow up on replies"))]
        default: items = []
        }
        allItems = items
        refreshBubble()
        if scene == "attention" { dismissPanel(); showSpeech(items) }
    }
}

extension DesktopCompanion: CompanionDeliveryHost {
    var deliveryChannel: CompanionChannel? {
        guard !isClosed, !isMuted, isForeground?() != true else { return nil }
        // Only the full inbox already shows every incoming item.
        if pet?.isVisible == true && surface != .messages { return .bubble }
        return notificationsEnabled ? .banner : nil
    }

    func currentDeliveryItem(_ candidate: CompanionItem) -> CompanionItem? {
        guard let item = allItems.first(where: {
                  $0.key == candidate.key && $0.outputRequestId == candidate.outputRequestId &&
                  $0.outputOffer == candidate.outputOffer
              }),
              !ledger.seen.contains(item.key), isViewing?(item) != true,
              item.requiresAction || resultNotificationsEnabled else { return nil }
        return item
    }

    func recordDelivery(_ items: [CompanionItem], via channel: CompanionChannel) {
        ledger.markDelivered(items)
        saveLedger()
        if channel == .banner { clearResolvedNotifications() }
    }
}
