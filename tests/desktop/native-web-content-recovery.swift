import AppKit
import WebKit

// No window is shown and no request leaves the test.
@MainActor private final class TestWebView: WKWebView {
    var loads: [URL] = []
    var reloads = 0
    var currentURL: URL?
    var latest: WKNavigation?
    override var url: URL? { currentURL ?? loads.last }
    override func reload() -> WKNavigation? {
        reloads += 1
        return nil // WebKit could not create a navigation, so the host must load the entry.
    }
    override func load(_ request: URLRequest) -> WKNavigation? {
        loads.append(request.url!)
        latest = super.loadHTMLString("<p>Test</p>", baseURL: nil)
        return latest
    }
}

@main struct WebContentRecoveryCheck {
    @MainActor static func main() {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let web = TestWebView(frame: NSRect(x: 0, y: 0, width: 600, height: 540), configuration: configuration)
        let entry = URL(string: "hh://app/index.html#chat")!
        let recovery = DesktopWebContentRecovery()
        let location = try! DesktopLocation(arguments: [])
        let now = ProcessInfo.processInfo.systemUptime
        var reveals = 0
        recovery.recover(web, location: location, entry: entry, now: now) { reveals += 1 }
        let first = web.latest!
        precondition(web.loads == [entry] && reveals == 0)

        // A second termination before launchContentReady must surface a native way out.
        for second in [1.0, 2.0] {
            recovery.recover(web, location: location, entry: entry, now: now + second) { reveals += 1 }
        }
        precondition(web.loads == [entry] && reveals == 1)
        let prompts = web.subviews.compactMap { $0 as? NSStackView }
        precondition(prompts.count == 1)
        precondition(prompts[0].layer?.backgroundColor?.alpha == 1)
        let button = prompts[0].arrangedSubviews.compactMap { $0 as? NSButton }.first!
        precondition(button.title == (CommandLine.arguments.last == "en" ? "Reload Page" : "重新加载页面"))
        button.performClick(nil)
        precondition(web.loads == [entry, entry] && prompts[0].superview == nil)
        recovery.finished(first, failed: true)
        recovery.finished(web.latest, failed: false)
        recovery.recover(web, location: location, entry: entry, now: now + 60) { reveals += 1 }
        precondition(web.loads == [entry, entry, entry] && web.reloads == 2 && reveals == 1)
        recovery.finished(web.latest, failed: true)
        precondition(reveals == 2)
        web.currentURL = URL(string: "about:blank")
        web.subviews.compactMap { $0 as? NSStackView }.first!.arrangedSubviews
            .compactMap { $0 as? NSButton }.first!.performClick(nil)
        precondition(web.loads.count == 4 && web.loads.last == entry && web.reloads == 2)

        var navigation = CompanionNavigation()
        navigation.ready = true
        navigation.enqueue(.budget)
        let (stale, _) = navigation.beginDelivery()!
        let originalPage = navigation.page
        navigation.pageEnded()
        precondition(navigation.page != originalPage && navigation.beginDelivery() == nil)
        navigation.dispatched(stale, succeeded: true)
        navigation.ready = true
        guard case let (budget, .budget)? = navigation.beginDelivery() else {
            preconditionFailure("A callback from the terminated page consumed the budget request")
        }

        navigation.pageEnded()
        let item = CompanionItem(key: "latest", kind: "result", conversationId: "chat-1", goalId: nil,
                                 runId: "active-run", approvalId: nil, title: "Done", summary: "",
                                 createdAt: "", requiresAction: false, systemNotification: false,
                                 conversationPurpose: "history")
        navigation.enqueue(.attention(nil))
        navigation.enqueue(.attention(item))
        navigation.pageEnded() // Provisional navigation starts after the companion click.
        precondition(navigation.beginDelivery() == nil)
        navigation.ready = true
        guard case let (delivery, .attention(target))? = navigation.beginDelivery() else {
            preconditionFailure("The ready page did not receive the latest companion target")
        }
        precondition(target == item)
        navigation.dispatched(budget, succeeded: true)
        precondition(navigation.beginDelivery() == nil)
        navigation.dispatched(delivery, succeeded: true)
        // dispatchEvent returned, but React is still waiting for client.get.
        navigation.pageEnded()
        navigation.ready = true
        guard case let (replacement, .attention(replayed))? = navigation.beginDelivery() else {
            preconditionFailure("The second termination lost the pending side chat")
        }
        precondition(replayed == item)
        navigation.acknowledge(delivery)
        navigation.dispatched(replacement, succeeded: false)
        let (retry, _) = navigation.beginDelivery()!
        navigation.acknowledge(retry)
        navigation.dispatched(retry, succeeded: true)
        navigation.pageEnded()
        navigation.ready = true
        precondition(navigation.beginDelivery() == nil)
        navigation.enqueue(.budget)
        navigation.dispatched(navigation.beginDelivery()!.0, succeeded: true)
        precondition(navigation.beginDelivery() == nil)
        navigation.pageEnded()
        navigation.ready = true
        navigation.reportConversation("chat-1", deliveryId: nil)
        precondition(navigation.visibleConversationId == "chat-1")
        navigation.enqueue(.attention(item))
        navigation.reportConversation("chat-1", deliveryId: nil)
        precondition(navigation.visibleConversationId == nil)
        let (oldChat, _) = navigation.beginDelivery()!
        navigation.dispatched(oldChat, succeeded: true)
        navigation.reportConversation("chat-1", deliveryId: nil)
        precondition(navigation.visibleConversationId == nil)
        navigation.reportConversation("chat-2", deliveryId: oldChat.uuidString)
        precondition(navigation.visibleConversationId == "chat-2")
        navigation.enqueue(.petSettings)
        navigation.acknowledge(oldChat)
        precondition(navigation.visibleConversationId == nil)
        let (oldSettings, _) = navigation.beginDelivery()!
        navigation.pageEnded()
        navigation.reportConversation("chat-1", deliveryId: nil)
        navigation.dispatched(oldSettings, succeeded: true)
        precondition(navigation.visibleConversationId == nil && navigation.beginDelivery() == nil)
        navigation.ready = true
        guard case let (settings, .petSettings)? = navigation.beginDelivery() else {
            preconditionFailure("The new page lost the request to open pet settings")
        }
        navigation.reportConversation("chat-1", deliveryId: nil)
        navigation.dispatched(settings, succeeded: true)
        for stale in [nil, oldChat.uuidString, oldSettings.uuidString] {
            navigation.reportConversation("chat-1", deliveryId: stale)
            precondition(navigation.visibleConversationId == nil)
        }
        precondition(navigation.beginDelivery() == nil)
        navigation.reportConversation("chat-2", deliveryId: settings.uuidString)
        navigation.reportConversation(nil, deliveryId: oldChat.uuidString)
        precondition(navigation.visibleConversationId == "chat-2")
        navigation.pageEnded()
        precondition(navigation.visibleConversationId == nil)
        print("Web content recovery passed")
    }
}
