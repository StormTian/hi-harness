import AppKit
import Combine
import Foundation

// The harness supplies only the loopback request constructor and desktop config;
// identity storage, HTTP account transport, WS, refresh and ledger are production sources.
struct CollectorConfig {
    let url: String
    let token = "companion-fixture-token"
    var statusPath: String { queuePath + ".status" }
    let queuePath: String
    let agentId: String? = "first"
}
struct BridgeError: Error { let code: String }
enum CollectorApp {
    static func request(_ config: CollectorConfig, _ path: String) -> URLRequest {
        URLRequest(url: URL(string: config.url + path)!)
    }
}

// Keep window drawing and run-loop events. The driver sends input directly to
// the real field editor and panel, and transfers key status between two windows.
// Physical input and asynchronous desktop focus changes are outside the script.
private final class CompanionTestApplication: NSApplication {
    override func sendEvent(_ event: NSEvent) {
        switch event.type {
        case .appKitDefined, .applicationDefined, .systemDefined, .periodic:
            super.sendEvent(event)
        default:
            break
        }
    }
}

@main struct CompanionTransportTest {
    @MainActor static func main() {
        UserDefaults.standard.set(CommandLine.arguments.contains("en") ? "en" : "zh-CN", forKey: "hh.desktop.language")
        let app = CompanionTestApplication.shared
        app.setActivationPolicy(.accessory)
        Task { @MainActor in
            if CommandLine.arguments[1] == "--bell" {
                verifyBell(app)
                exit(0)
            }
            let config = CollectorConfig(url: CommandLine.arguments[1], queuePath: CommandLine.arguments[2] + "/queue.sqlite")
            let accounts = DesktopAccounts(config: config, requiresLogin: false)
            let model = DesktopCompanion(accounts: accounts, config: config)
            // Keep the real pointer away from the synthetic hover and click targets.
            let frame = NSScreen.main!.visibleFrame
            let x = NSEvent.mouseLocation.x < frame.midX ? frame.maxX - 160 : frame.minX + 24
            UserDefaults.standard.set(NSStringFromPoint(NSPoint(x: x, y: frame.minY + 36)), forKey: "companion.position")
            var foreground = true
            var seen: Set<String> = []
            var opened: String?
            var unreadChanges: [CompanionUnread] = []
            var mainOpens = 0
            model.onOpen = { item in
                if item == nil { mainOpens += 1 }
                opened = item?.key
            }
            model.onUnreadChanged = { unreadChanges.append(model.unread) }
            model.isForeground = { foreground }
            model.isViewing = { seen.contains($0.key) }
            var visibilityChanges: [Bool] = []
            model.onPetVisibilityChanged = { visibilityChanges.append($0) }
            model.show()
            precondition(!model.canEditBubblePreviews)
            model.setBubblePreviews(false)
            precondition(model.showBubblePreviews)
            precondition(model.petVisible && app.windows.contains { $0.title == DesktopLanguage.text("hi harness 桌宠", "hi harness pet") && $0.isVisible })
            precondition(model.petVisibilityMenuTitle == DesktopLanguage.text("隐藏宠物", "Hide pet"))
            let pet = app.windows.first { $0.title == DesktopLanguage.text("hi harness 桌宠", "hi harness pet") }!
            let expandedFrame = pet.frame
            model.setPetCompacted(true)
            precondition(model.petVisible && !pet.isVisible)
            model.setPetCompacted(false)
            precondition(pet.isVisible && pet.frame == expandedFrame)
            model.setPetVisible(false)
            precondition(!model.petVisible && !app.windows.contains { $0.title == DesktopLanguage.text("hi harness 桌宠", "hi harness pet") && $0.isVisible })
            model.togglePanel()
            let panel = app.windows.first { $0.title == DesktopLanguage.text("hi harness 桌宠消息", "hi harness pet messages") }!
            // Ignore external pointer movement while dispatching test events directly.
            panel.ignoresMouseEvents = true
            do {
                try await until("hidden pet opens the messages panel") { panel.isVisible && panel.isKeyWindow }
                precondition(!model.petVisible && app.keyWindow === panel)
                precondition(model.petVisibilityMenuTitle == DesktopLanguage.text("展示宠物", "Show pet"))
                model.togglePetVisibility()
                precondition(model.petVisible && app.windows.contains { $0.title == DesktopLanguage.text("hi harness 桌宠", "hi harness pet") && $0.isVisible })
                precondition(visibilityChanges == [true, false, true])
                let english = DesktopLanguage.languageTag == "en"
                model.dismissPanel()
                let startup = StartupPetAnimation.cacheURL(collector: URL(fileURLWithPath: CommandLine.arguments[2]))
                precondition(FileManager.default.fileExists(atPath: startup.path))
                let installed = DesktopPets(accounts: accounts, config: config)
                await installed.refresh()
                precondition(!installed.notice.isEmpty && !FileManager.default.fileExists(atPath: startup.path))
                let reopened = DesktopPets(accounts: accounts, config: config)
                await reopened.refresh()
                precondition(reopened.notice == installed.notice && !FileManager.default.fileExists(atPath: startup.path))
                // WebSocket authentication can race the first HTTP read. Drive
                // the fixture from the observed baseline, never from a socket callback.
                try await until("initial history snapshot") { model.items.map(\.key) == ["history"] }
                _ = try await accounts.request("/fixture/advance", post: true)
                try await until("first approval and foreground reply") {
                    model.pendingCount == 1 && model.resultCount == 2
                }
                let approval = model.items.first(where: { $0.key == "approval" })!
                precondition(model.showBubblePreviews && !model.showNotificationPreviews)
                precondition(model.canEditBubblePreviews)
                let approvalSpeech = CompanionSpeech([approval])!
                precondition(approvalSpeech.headline(previews: true) == approvalSpeech.headline(previews: false))
                precondition(approvalSpeech.detail(previews: true) == approvalSpeech.detail(previews: false))
                precondition(approval.displayTitle == (english ? "Approval required" : "需要你确认"))
                precondition(approval.displaySource == (english ? "Side chat: 团队 <Ops>" : "旁聊：团队 <Ops>"))
                precondition(model.items.first(where: { $0.kind == "result" })?.displaySummary == "外部原文 / R&D")
                precondition(model.connection == "connected" && model.unreadCount == 3)
                precondition(unreadChanges.last == CompanionUnread(main: true, goalIds: []))
                precondition(model.activeWork.first?.title == "整理周报" && model.activeWork.first?.goalId == "weekly")
                precondition(model.items.contains { $0.key == "fresh" })
                precondition(model.items.contains { $0.key == "history" })
                precondition(model.speech == nil)
                pressBell(pet)
                try await until("bell opens messages only") {
                    model.surface == .messages && panel.isVisible && panel.isKeyWindow
                }
                model.dismissPanel()
                model.chat.draft = "keep this draft"
                press(pet, at: NSPoint(x: pet.frame.width / 2 - 19, y: 16))
                try await until("pen opens only the composer") {
                    model.surface == .composer && panel.isKeyWindow && panel.frame.size == CompanionPanelView.composerSize
                }
                let work = app.windows.first { $0.title == DesktopLanguage.text("hi harness 桌宠提醒", "hi harness pet reminder") }!
                precondition(model.speech == nil && work.isVisible && model.composingWork?.goalId == "weekly")
                precondition(!work.frame.intersects(panel.frame) && !pet.frame.intersects(panel.frame))
                model.open()
                try await until("open main chat without targeting an item") { mainOpens == 1 && !panel.isVisible }
                precondition(model.chat.draft == "keep this draft" && !work.isVisible)
                model.chat.draft = ""
                model.openNotice("approval")
                precondition(opened == "approval" && model.pendingCount == 1)
                seen = ["approval"]; model.viewingDidChange()
                precondition(model.pendingCount == 1 && model.unreadCount == 2)
                // Reading before the five-second batch is due cancels its banner.
                model.markResultsRead()
                precondition(model.pendingCount == 1 && model.resultCount == 0 && model.unreadCount == 0)
                precondition(unreadChanges.last == CompanionUnread(main: false, goalIds: []))
                try await Task.sleep(nanoseconds: 5_500_000_000)
                precondition(model.speech == nil)
                foreground = false
                model.toggleComposer()
                try await until("composer accepts incoming reminders") {
                    panel.isKeyWindow && model.surface == .composer && model.deliveryChannel == .bubble
                }
                _ = try await accounts.request("/fixture/advance", post: true)
                try await until { model.speech?.items.count == 2 }
                let reminder = app.windows.first { $0.title == DesktopLanguage.text("hi harness 桌宠提醒", "hi harness pet reminder") }!
                let reminderFrame = reminder.frame
                precondition(reminder.isVisible && reminderFrame.size == CompanionSpeechView.size)
                precondition(pet.screen!.visibleFrame.contains(reminderFrame) && !reminderFrame.intersects(pet.frame))
                precondition(model.speech!.items.allSatisfy { $0.kind == "result" })
                precondition(model.speech!.groupLabel == (english ? "2 new messages" : "有 2 条新消息"))
                precondition(model.speech!.detail(previews: true) == "Most recent reply")
                precondition(model.speech!.detail(previews: false) == (english ? "View all messages" : "查看全部消息"))
                let group = model.speech!
                model.dismissSpeech()
                precondition(work.isVisible && model.composingWork?.goalId == "weekly" && panel.isKeyWindow)
                model.dismissPanel()
                precondition(!work.isVisible)
                precondition(model.showSpeech(group.items))
                model.toggleComposer()
                try await until("keep the folded preview above the editor") { panel.isKeyWindow && reminder.isVisible }
                precondition(model.speech?.items.count == 2 && !panel.frame.intersects(reminder.frame))
                press(reminder, at: NSPoint(x: 102, y: 36))
                precondition(model.speech == nil && model.resultCount == 2 && model.unreadCount == 2)
                precondition(opened == "approval")
                try await until("grouped speech opens the messages panel") {
                    model.surface == .stack(group) && model.deliveryChannel == .bubble && panel.isVisible &&
                        app.keyWindow === panel && panel.frame.height >= 112
                }
                precondition(model.panelItems.count == 2 && model.panelItems.allSatisfy { $0.kind == "result" })
                precondition(pet.screen!.visibleFrame.contains(panel.frame) && !panel.frame.intersects(pet.frame))
                press(panel, at: NSPoint(x: 90, y: 28))
                try await until("open the older reply from the expanded stack") { opened == "result-a" && !panel.isVisible }
                precondition(opened == "result-a" && model.resultCount == 2)
                seen.insert("result-a"); model.viewingDidChange()
                precondition(model.resultCount == 1 && model.items.contains { $0.key == "result-b" })
                model.markResultsRead()
                model.openNotice("no-longer-present")
                precondition(model.noticeExpired && opened == "result-a")
                model.togglePanel()
                model.mute()
                _ = try await accounts.request("/fixture/advance", post: true)
                try await until { model.pendingCount == 2 && model.resultCount == 1 }
                try await Task.sleep(nanoseconds: 5_500_000_000)
                precondition(model.speech == nil)
                model.setBubblePreviews(false)
                model.setNotificationPreviews(true)
                model.resetIdentity()
                precondition(!model.canEditBubblePreviews)
                try await until { model.pendingCount == 2 && model.resultCount == 1 }
                precondition(model.canEditBubblePreviews)
                precondition(!model.showBubblePreviews && model.showNotificationPreviews)
                precondition(model.speech == nil)
                seen = []
                // A newly selected PA never inherits the old PA's live items or responses.
                model.chat.draft = "private first draft"
                let revision = accounts.identity.revision
                _ = try await accounts.perform(["action": "selectAgent", "identity": revision, "input": ["agentId": "second"]])
                model.hideForIdentityChange()
                precondition(model.chat.draft.isEmpty)
                model.resetIdentity()
                precondition(model.items.isEmpty && model.unreadCount == 0 && model.activeWork.isEmpty)
                precondition(unreadChanges.last == CompanionUnread(main: false, goalIds: []))
                try await until { !pet.isVisible && pet.alphaValue == 0 }
                // The new chat can dock the pet synchronously as it is revealed.
                model.onPetVisibilityChanged = { [weak model] visible in model?.setPetCompacted(visible) }
                model.revealPet()
                model.onPetVisibilityChanged = nil
                precondition(model.petVisible && !pet.isVisible)
                model.setPetCompacted(false)
                precondition(pet.isVisible && pet.alphaValue == 1 && pet.frame == expandedFrame)
                // Delay the first snapshot until the new PA's pet is visible and eligible for bubbles.
                _ = try await accounts.request("/fixture/revealed", post: true)
                try await until { model.pendingCount == 1 && model.items.first?.key == "second-approval" }
                precondition(model.resultCount == 1 && model.unreadCount == 2 && model.speech == nil)
                model.markResultsRead()
                precondition(model.items.allSatisfy { $0.conversationId == "second-chat" })
                precondition(model.activeWork.isEmpty && model.runningCount == 0)
                precondition(unreadChanges.last == CompanionUnread(main: true, goalIds: []))
                // A hidden SwiftUI bubble must not collapse and reopen across the display edge.
                precondition(!reminder.isVisible && reminder.frame.size == reminderFrame.size)
                // Background speech works with system notifications off and never steals focus.
                precondition(model.speech == nil)
                _ = try await accounts.request("/fixture/advance", post: true)
                try await until { model.speech?.items.first?.key == "second-fresh-approval" }
                precondition(reminder.isVisible && reminder.frame == reminderFrame)
                precondition(model.pendingCount == 2 && model.unreadCount == 2)
                precondition(!model.notificationsEnabled)
                precondition(app.keyWindow?.title != DesktopLanguage.text("hi harness 桌宠提醒", "hi harness pet reminder"))
                // Only actual destination visibility reads the item; an unresolved
                // approval remains pending after its speech has been removed.
                seen.insert("second-fresh-approval"); model.viewingDidChange()
                precondition(model.speech == nil && model.pendingCount == 2 && model.unreadCount == 1)
                _ = try await accounts.request("/fixture/advance", post: true)
                try await until { model.speech?.items.first?.key == "second-next-approval" }
                precondition(reminder.isVisible && reminder.frame == reminderFrame)
                model.openSpeech()
                precondition(opened == "second-next-approval" && model.speech == nil)
                precondition(model.pendingCount == 3 && model.unreadCount == 2)
                seen.insert("second-next-approval"); model.viewingDidChange()
                precondition(model.pendingCount == 3 && model.unreadCount == 1)
                // Short completed replies also speak, then disappear when hi harness enters foreground.
                let start = ContinuousClock.now
                _ = try await accounts.request("/fixture/advance", post: true)
                try await until { model.speech?.items.first?.key == "second-quick-result" }
                precondition(ContinuousClock.now - start < .seconds(4))
                precondition(model.showBubblePreviews && !model.showNotificationPreviews)
                let bubble = model.speech!
                precondition(bubble.headline(previews: model.showBubblePreviews) == "检查链接 可访问性")
                precondition(bubble.detail(previews: model.showBubblePreviews) == "Private preview")
                model.setBubblePreviews(false)
                precondition(bubble.headline(previews: model.showBubblePreviews) == (english ? "New reply" : "收到了新回复"))
                precondition(bubble.detail(previews: model.showBubblePreviews) == (english ? "Open conversation" : "打开会话查看详情"))
                model.setBubblePreviews(true)
                var mainReply = bubble.lead
                mainReply.presentation = CompanionPresentation(source: "main", conversationTitle: nil, variant: "reply")
                let mainBubble = CompanionSpeech([mainReply])!
                precondition(mainBubble.headline(previews: true) == nil)
                precondition(mainBubble.detail(previews: true) == "Private preview")
                precondition(mainBubble.headline(previews: false) == (english ? "New reply" : "收到了新回复"))
                var legacy = CompanionItem(key: "legacy", kind: "result", conversationId: "main", goalId: nil,
                    runId: nil, approvalId: nil, title: "主聊", summary: "主聊原文", createdAt: "",
                    requiresAction: false, systemNotification: false)
                precondition(CompanionSpeech([legacy])!.headline(previews: true) == nil)
                precondition(CompanionSpeech([legacy])!.detail(previews: true) == "主聊原文")
                precondition(CompanionSpeech([mainReply, legacy])!.headline(previews: true) == nil)
                precondition(CompanionSpeech([mainReply, legacy])!.headline(previews: false) == (english ? "2 new messages" : "有 2 条新消息"))
                let renamed = CompanionItem(key: "other", kind: "result", conversationId: "main", goalId: nil,
                    runId: nil, approvalId: nil, title: "Custom title", summary: "Hello", createdAt: "",
                    requiresAction: false, systemNotification: false)
                precondition(CompanionSpeech([renamed])!.headline(previews: true) == nil)
                legacy.summary = "[PR #527](https://example.com/pull/527) 还有\n两项"
                precondition(legacy.replyTitle == nil && legacy.replyExcerpt == "PR #527 还有 两项")
                precondition(legacy.summary.contains("https://"))
                legacy.conversationPurpose = "history"
                precondition(CompanionSpeech([legacy])!.headline(previews: true) == "主聊")
                mainReply.summary = "  \n"
                let empty = CompanionSpeech([mainReply])!
                precondition(empty.headline(previews: true) == (english ? "New reply" : "收到了新回复"))
                precondition(empty.detail(previews: true) == (english ? "Open conversation" : "打开会话查看详情"))
                mainReply.presentation = CompanionPresentation(source: "goal", conversationTitle: String(repeating: "研", count: 30), variant: "goal-update")
                precondition(CompanionSpeech([mainReply])!.headline(previews: true) == String(repeating: "研", count: 19) + "…")
                model.viewingDidChange()
                precondition(model.speech!.detail(previews: true) == "Private preview")
                precondition(model.speech!.retaining([], seen: []) == nil)
                var replaced = model.speech!.lead
                replaced.outputRequestId = "different-output"
                precondition(model.speech!.retaining([replaced], seen: []) == nil)
                precondition(model.speech!.items[0].systemNotification == false)
                foreground = true; model.viewingDidChange()
                precondition(model.speech == nil && model.resultCount == 1)
                foreground = false
                model.setResultNotifications(false)
                _ = try await accounts.request("/fixture/advance", post: true)
                try await until { model.resultCount == 2 }
                try await Task.sleep(nanoseconds: 5_500_000_000)
                precondition(model.speech == nil)
                model.resetIdentity()
                precondition(model.speech == nil)
                try await until { model.pendingCount == 3 }
                precondition(model.speech == nil)
                // Opening a foreground conversation reads all of its items, including
                // off-screen history and Goal reports, without reading other conversations.
                var openedConversation: String? = "second-chat"
                var viewedNewGoalReply = false
                model.isViewing = { item in
                    let viewing = foreground && openedConversation == item.conversationId
                    if viewing && item.key == "goal-b-new" { viewedNewGoalReply = true }
                    return viewing
                }
                _ = try await accounts.request("/fixture/advance", post: true)
                try await until { model.resultCount == 7 }
                model.viewingDidChange()
                precondition(model.unread == CompanionUnread(main: true, goalIds: ["goal-a", "goal-b"]))
                foreground = true; model.viewingDidChange()
                precondition(model.unread == CompanionUnread(main: false, goalIds: ["goal-a", "goal-b"]))
                precondition(model.pendingCount == 3 && model.resultCount == 4)
                openedConversation = "goal-a-chat"; model.viewingDidChange()
                precondition(model.unread == CompanionUnread(main: false, goalIds: ["goal-b"]))
                precondition(model.resultCount == 2 && model.pendingCount == 3)
                openedConversation = "goal-b-chat"; model.viewingDidChange()
                precondition(model.unread == CompanionUnread(main: false, goalIds: []))
                precondition(model.unreadCount == 1 && model.pendingCount == 3)
                // Focus changes also publish unread counts. Wait for this snapshot's
                // specific reply to reach the foreground read check before navigating.
                _ = try await accounts.request("/fixture/advance", post: true)
                try await until("incoming reply read in the open goal") { viewedNewGoalReply }
                precondition(model.unreadCount == 1 && model.resultCount == 1)
                precondition(model.items.contains { $0.key == "side-chat-result" })
                openedConversation = "side-chat"; model.viewingDidChange()
                precondition(model.unreadCount == 0 && model.resultCount == 0)
                // Reopening the same identity restores these reads; pending work stays pending.
                foreground = false; openedConversation = nil; model.resetIdentity()
                try await until { model.pendingCount == 3 }
                precondition(model.unreadCount == 0 && model.resultCount == 0)
                // Dismissing an error changes only the local ledger, including after reload.
                _ = try await accounts.request("/fixture/advance", post: true)
                try await until { model.pendingCount == 5 }
                for key in ["dismiss-failed", "dismiss-unknown"] {
                    let error = model.items.first { $0.key == key }!
                    precondition(error.canDismiss)
                    model.dismissReminder(error)
                }
                precondition(model.pendingCount == 3 && model.unreadCount == 0 && model.speech == nil)
                model.resetIdentity()
                try await until { model.connection == "connected" && model.pendingCount == 3 }
                precondition(!model.items.contains { $0.canDismiss })
                // The same keys in another PA are still visible; switching back restores dismissal.
                _ = try await accounts.perform(["action": "selectAgent", "identity": accounts.identity.revision, "input": ["agentId": "first"]])
                model.resetIdentity()
                try await until { model.items.filter(\.canDismiss).count == 2 }
                _ = try await accounts.perform(["action": "selectAgent", "identity": accounts.identity.revision, "input": ["agentId": "second"]])
                model.resetIdentity()
                try await until { model.connection == "connected" && model.pendingCount == 3 }
                precondition(model.unreadCount == 0 && !model.items.contains { $0.canDismiss })
                let request = model.items.first { $0.key == "second-approval" }!
                let reviewOnly: [String: Any] = ["id": "a2", "source": "native", "scope": "run", "continuation": "same-run", "kind": "command", "details": ["command": "pwd", "grantRoot": "/"]]
                precondition(request.confirmationContext(reviewOnly) == nil)
                precondition(model.confirmationContexts.isEmpty)
                model.togglePanel()
                try await until("approval details in the open panel") {
                    panel.isVisible && panel.isKeyWindow && model.confirmationContexts[request.key] != nil
                }
                precondition(model.confirmationContexts[request.key] == (english ? "Run command: pwd\nDirectory: /tmp" : "执行命令：pwd\n目录：/tmp"))
                let previous = opened
                model.confirmOnce(request)
                model.confirmOnce(request)
                try await until { model.pendingCount == 2 && model.confirming == nil }
                precondition(!model.items.contains(request) && opened == previous)
                let usage = model.usage
                precondition(usage.profiles == nil)
                model.showUsage()
                try await until("usage from pet menu") { usage.updatedAt != nil }
                precondition(model.surface == .usage && usage.profiles?.last?.limits.isEmpty == true)
                let weekly = usage.profiles!.first!.limits[1]
                precondition(weekly.remainingPercent == 12 && weekly.title == (english ? "Weekly" : "每周"))
                precondition(weekly.resetText(at: Date(timeIntervalSince1970: 1893451200)) == (english ? "Resets in 1h 20m" : "1 小时 20 分钟后重置"))
                model.togglePanel()
                precondition(model.surface == .messages && usage.profiles == nil && panel.isVisible)
                model.showUsage()
                try await until("reopen usage") { usage.updatedAt != nil }
                // Transfer focus to a known window before reopening. Ordering out the only
                // key panel can asynchronously deactivate the app during the next send.
                let other = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 100, height: 60),
                    styleMask: [.titled, .nonactivatingPanel], backing: .buffered, defer: false)
                other.makeKeyAndOrderFront(nil)
                try await until("close usage and panel") { !panel.isVisible && other.isKeyWindow }
                precondition(model.surface != .usage && usage.profiles == nil)
                // Direct transport failures need no key window. Open it separately for real keyboard input.
                model.chat.draft = "   "
                precondition(!model.chat.canSend)
                model.chat.send()
                model.chat.draft = "lookup"
                model.chat.send()
                try await until { model.chat.error == .notSent }
                precondition(model.chat.draft == "lookup" && !model.chat.sending)
                precondition(model.chat.error?.message == (english ? "Couldn’t open Main Chat. Try again." : "未能连接主聊，请重试。"))
                model.chat.draft = "rejected"
                model.chat.send()
                try await until { model.chat.error == .rejected }
                precondition(model.chat.draft == "rejected" && !model.chat.sending)
                precondition(model.chat.error?.message == (english ? "Message rejected. Check content or permissions." : "消息被拒绝，请检查内容或权限。"))
                model.chat.draft = "  你好 / hello "
                model.chat.send()
                model.chat.send()
                precondition(model.chat.sending && !model.chat.canSend)
                try await until { model.chat.error == .unconfirmed }
                precondition(model.chat.draft == "  你好 / hello ")
                // A failed conversation lookup on retry cannot disprove the first submission.
                model.chat.send()
                try await until { !model.chat.sending }
                precondition(model.chat.error == .unconfirmed && model.chat.draft == "  你好 / hello ")
                model.toggleComposer()
                precondition(model.surface != .usage && usage.profiles == nil)
                try await focusComposer(panel, draft: model.chat.draft)
                pressReturn(panel)
                try await until("retry confirmed and editor ready for a follow-up") {
                    !model.chat.sending && model.chat.draft.isEmpty && emptyEditor(panel) != nil
                }
                precondition(model.chat.error == nil)
                // Do not refocus after the receipt. A user must be able to continue typing immediately.
                try await typeAndSend("follow up", in: panel, chat: model.chat)
                try await until("follow-up confirmed without losing focus") {
                    !model.chat.sending && model.chat.draft.isEmpty && emptyEditor(panel) != nil
                }
                precondition(panel.isVisible && panel.isKeyWindow)
                other.makeKeyAndOrderFront(nil)
                try await until("dismiss on blur") { !panel.isVisible && other.isKeyWindow }
                // Hold the server response until the panel really lost focus.
                model.toggleComposer()
                try await focusComposer(panel, draft: "")
                try await typeAndSend("switch away", in: panel, chat: model.chat)
                try await until("send pending") { model.chat.sending }
                other.makeKeyAndOrderFront(nil)
                try await until("dismiss during send") { !panel.isVisible && other.isKeyWindow }
                precondition(model.chat.sending)
                _ = try await accounts.request("/fixture/blurred", post: true, timeout: 5)
                try await until("receipt while hidden") { !model.chat.sending && model.chat.draft.isEmpty }
                precondition(!panel.isVisible && other.isKeyWindow)
                other.orderOut(nil)
                // A previous scenario explicitly opted out of result notifications for this PA.
                model.setResultNotifications(true)
                foreground = false
                model.dismissSpeech()
                var sawDisconnect = false
                let observer = model.$connection.sink { if $0 == "offline" { sawDisconnect = true } }
                _ = try await accounts.request("/fixture/disconnect", post: true, timeout: 10)
                observer.cancel()
                precondition(sawDisconnect)
                try await until { model.connection == "connected" && model.items.contains { $0.key == "missed" } }
                precondition(!panel.isVisible && !panel.isKeyWindow, "Late receipt reopened the panel")
                precondition(model.speech == nil && model.resultCount == 1)
                // Both local alerts and managed outputs must stay silent while the
                // list advances across a full interruption or a read started in mute.
                for key in ["mute", "paused", "foreground"] {
                    if key == "paused" { model.mute() }
                    _ = try await accounts.request("/fixture/hold-read/" + key, post: true, timeout: 5)
                    if key == "foreground" {
                        foreground = true
                        model.viewingDidChange()
                        foreground = false
                    } else {
                        if key == "mute" { model.mute() }
                        model.mute()
                    }
                    _ = try await accounts.request("/fixture/release-read", post: true)
                    try await until { model.items.contains { $0.key == key } }
                    precondition(model.speech == nil && model.resultCount == 2)
                }
                // An approval in the same read survives a result-only interruption.
                _ = try await accounts.request("/fixture/hold-read/results", post: true, timeout: 5)
                model.setResultNotifications(false)
                model.setResultNotifications(true)
                _ = try await accounts.request("/fixture/release-read", post: true)
                try await until { model.speech?.lead.key == "still-urgent" }
                precondition(model.speech?.items.count == 1 && model.resultCount == 2)
                model.dismissSpeech()
                // Invalidate a held claim and its queued successor, then allow new alerts.
                _ = try await accounts.request("/fixture/preferences", post: true, timeout: 5)
                model.setResultNotifications(false)
                model.setResultNotifications(true)
                _ = try await accounts.request("/fixture/release/preference", post: true, timeout: 5)
                precondition(model.speech == nil && model.resultCount == 2)
                // Hold the claim while an approval arrives and is subsequently resolved.
                _ = try await accounts.request("/fixture/slow", post: true, timeout: 5)
                try await until {
                    model.speech?.lead.key == "urgent" &&
                        model.items.contains { $0.outputRequestId == "fast" && $0.outputChannels == [] }
                }
                _ = try await accounts.request("/fixture/release/fast", post: true, timeout: 5)
                try await until {
                    model.items.contains { $0.outputRequestId == "fast" && $0.outputChannels == ["companion_bubble"] }
                }
                let claimed = model.speech!
                let approved = claimed.items.first { $0.outputRequestId == "fast" }!
                var stale = model.items.first { $0.outputRequestId == "fast" }!
                stale.summary = "removed action"
                stale.outputChannels = []
                precondition(claimed.expanded(in: [stale]).first?.summary == approved.summary)
                stale.outputOffer = 2
                precondition(claimed.expanded(in: [stale]).isEmpty && claimed.retaining([stale], seen: []) == nil)
                _ = try await accounts.request("/fixture/resolve", post: true)
                try await until { model.speech?.lead.key == "live" && model.pendingCount == 0 }
                _ = try await accounts.request("/fixture/release/slow", post: true, timeout: 5)
                precondition(model.speech?.items.map(\.key) == ["live"])
                // Foreground suppresses the outstanding claim, without losing either receipt.
                _ = try await accounts.request("/fixture/interrupt", post: true, timeout: 5)
                try await until { model.speech?.lead.outputRequestId == "shown" }
                precondition(model.speech?.items.count == 1)
                precondition(model.speech?.lead.summary == "外部原文 / R&D")
                foreground = true
                model.viewingDidChange()
                _ = try await accounts.request("/fixture/release/interrupted", post: true, timeout: 5)
                precondition(model.speech == nil)
                try await verifyWindowFocus(model: model, accounts: accounts, panel: panel, reminder: reminder)
                // An authenticated chat remains usable when only notifications return 503.
                _ = try await accounts.request("/fixture/offline", post: true)
                try await until { model.connection == "offline" }
                model.chat.draft = "notifications offline"
                precondition(model.chat.canSend)
                model.chat.send()
                try await until { !model.chat.sending && model.chat.draft.isEmpty }
                precondition(model.chat.error == nil)
                model.close()

                // The standalone preview changes scenes without a live feed.
                let demo = DesktopCompanion(preview: true)
                demo.show()
                demo.setPreview("idle")
                demo.togglePanel()
                precondition(demo.surface == .messages)
                demo.toggleComposer()
                demo.setPreview("working")
                let demoBubble = app.windows.first {
                    $0.title == DesktopLanguage.text("hi harness 桌宠提醒", "hi harness pet reminder") && $0.isVisible
                }
                precondition(demo.composingWork?.goalId == "preview-todo" && demoBubble != nil)
                demo.setPreview("idle")
                precondition(demo.composingWork == nil && demoBubble?.isVisible == false)
                demo.close()
                print("native companion transport passed (\(DesktopLanguage.languageTag))")
                exit(0)
            } catch {
                let state = "visible=\(panel.isVisible) key=\(panel.isKeyWindow) editor=\(panel.firstResponder is NSTextView) sending=\(model.chat.sending) surface=\(String(describing: model.surface)) connection=\(model.connection) items=\(model.items.map(\.key))"
                FileHandle.standardError.write(Data("native companion transport failed (\(DesktopLanguage.languageTag)) \(error) \(state)\n".utf8))
                model.close()
                exit(1)
            }
        }
        app.run()
    }

    @MainActor static func verifyWindowFocus(
        model: DesktopCompanion, accounts: DesktopAccounts, panel: NSWindow, reminder: NSWindow
    ) async throws {
        // Use the production focus binding. A nonactivating panel can make NSApp
        // active while the visible main window is not receiving keyboard input.
        let main = NSWindow(contentRect: NSRect(x: 40, y: 40, width: 180, height: 100),
                            styleMask: [.titled], backing: .buffered, defer: false)
        main.ignoresMouseEvents = true
        // Finish the asynchronous app activation before transferring key status.
        // A nonactivating panel alone can satisfy NSApp.isActive while the OS
        // is still handing keyboard focus to the main window.
        main.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        defer { main.orderOut(nil) }
        try await until("main window owns system focus before the first transfer") {
            NSRunningApplication.current.isActive && NSApp.isActive &&
                main.isMainWindow && main.isKeyWindow && NSApp.keyWindow === main
        }
        var navigation = CompanionNavigation()
        navigation.ready = true
        navigation.reportConversation("second-chat", deliveryId: nil)
        model.bindMainWindow(main) { navigation.visibleConversationId }
        model.chat.draft = "unsent draft"
        model.toggleComposer()
        try await focusComposer(panel, draft: "unsent draft")
        try await until("pet editor active over a visible main chat") {
            NSApp.isActive && main.isVisible && !main.isKeyWindow && panel.isKeyWindow
        }
        for index in 1...3 {
            let id = "focus\(index)"
            _ = try await accounts.request("/fixture/focus/" + id, post: true)
            try await until("bubble \(index) with the field editor focused") {
                reminder.isVisible && model.speech?.items.count == index && model.speech?.lead.outputRequestId == id
            }
            precondition(panel.isKeyWindow && panel.firstResponder is NSTextView && !main.isKeyWindow)
            precondition(model.unreadCount == index && model.chat.draft == "unsent draft")
        }
        main.makeKeyAndOrderFront(nil)
        try await until("main window receives keyboard focus") {
            NSApp.isActive && main.isKeyWindow && !panel.isVisible
        }
        try await until("main chat clears its unread and closes the bubble") {
            !reminder.isVisible && model.speech == nil && model.unreadCount == 0
        }
        _ = try await accounts.request("/fixture/focus/suppressed", post: true)
        try await until("another chat remains unread in the foreground") {
            model.unreadCount == 1 && model.items.first?.outputRequestId == "suppressed"
        }
        precondition(model.speech == nil)
        model.toggleComposer()
        try await focusComposer(panel, draft: "unsent draft")
        precondition(NSApp.keyWindow === panel && !main.isKeyWindow)
        _ = try await accounts.request("/fixture/focus/resumed", post: true)
        try await until("only the new reply alerts after focus returns") {
            reminder.isVisible && model.speech?.items.map(\.outputRequestId) == ["resumed"] && model.unreadCount == 2
        }
        precondition(panel.isKeyWindow && model.chat.draft == "unsent draft")
        model.dismissSpeech()

        // Manage Pets activates the same main window, but covers the previous chat.
        model.onManagePets = {
            navigation.enqueue(.petSettings)
            main.makeKeyAndOrderFront(nil)
        }
        defer { model.onManagePets = nil }
        model.managePets()
        try await until("settings activate the main window") {
            main.isKeyWindow && NSApp.isActive && !panel.isVisible
        }
        guard case let (id, .petSettings)? = navigation.beginDelivery() else {
            preconditionFailure("Missing pet settings target")
        }
        navigation.reportConversation("second-chat", deliveryId: nil)
        navigation.dispatched(id, succeeded: true)
        navigation.reportConversation("second-chat", deliveryId: nil)
        model.viewingDidChange()
        precondition(navigation.visibleConversationId == nil && model.unreadCount == 2)
        _ = try await accounts.request("/fixture/focus/settings", post: true)
        try await until("covered replies and approvals stay unread in settings") {
            model.items.contains { $0.key == "covered-approval" } &&
                model.items.contains { $0.outputRequestId == "settings" } && model.unreadCount == 4
        }
        precondition(model.speech == nil && model.chat.draft == "unsent draft")
        navigation.reportConversation("second-chat", deliveryId: id.uuidString)
        model.viewingDidChange()
        precondition(model.unreadCount == 1 && model.items.contains { $0.outputRequestId == "suppressed" })
    }

    @MainActor static func verifyBell(_ app: NSApplication) {
        // Seed the regular pet with local scenes, without a network session or a preview-only click handler.
        let model = DesktopCompanion()
        model.show()
        defer { model.close() }
        let pet = app.windows.first { $0.title == DesktopLanguage.text("hi harness 桌宠", "hi harness pet") }!
        var mainOpens = 0
        model.onOpen = { item in
            precondition(item == nil)
            mainOpens += 1
        }
        model.chat.draft = "unsent"
        model.setPreview("idle")
        precondition(model.bellActionTitle == DesktopLanguage.text("打开主会话", "Open Main Chat"))
        pressBell(pet)
        precondition(mainOpens == 1 && model.surface == nil && model.chat.draft == "unsent")
        precondition(!app.windows.contains { $0.title == DesktopLanguage.text("hi harness 桌宠消息", "hi harness pet messages") })

        for scene in ["result", "working", "offline"] {
            model.setPreview(scene)
            precondition(model.bellActionTitle == DesktopLanguage.text("打开伙伴消息面板", "Open pet messages"))
            pressBell(pet)
            precondition(mainOpens == 1 && model.surface == .messages)
            model.dismissPanel()
        }
        model.setPreview("attention")
        model.isViewing = { _ in true }
        model.viewingDidChange()
        precondition(model.unreadCount == 0 && model.pendingCount == 1)
        pressBell(pet)
        precondition(model.surface == .messages && mainOpens == 1)
        model.dismissPanel()
        model.setPreview("result")
        model.markResultsRead()
        pressBell(pet)
        precondition(mainOpens == 2 && model.surface == nil)
    }

    // Exercise the native hover tracking area without moving the physical pointer.
    @MainActor static func pressBell(_ pet: NSWindow) {
        let hoverTarget = findSprite(in: pet.contentView!)!
        let center = NSPoint(x: pet.frame.width / 2, y: pet.frame.height / 2)
        hoverTarget.mouseEntered(with: NSEvent.enterExitEvent(with: .mouseEntered, location: center,
            modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: pet.windowNumber, context: nil, eventNumber: 0, trackingNumber: 0, userData: nil)!)
        pet.contentView?.layoutSubtreeIfNeeded()
        press(pet, at: NSPoint(x: center.x + 19, y: 16))
    }

    @MainActor static func findSprite(in view: NSView) -> CompanionSpriteView? {
        if let sprite = view as? CompanionSpriteView { return sprite }
        for child in view.subviews {
            if let result = findSprite(in: child) { return result }
        }
        return nil
    }

    @MainActor static func press(_ panel: NSWindow, at point: NSPoint) {
        panel.displayIfNeeded()
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            panel.sendEvent(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: panel.windowNumber,
                context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!)
        }
    }

    @MainActor static func focusComposer(_ panel: NSWindow, draft: String) async throws {
        @MainActor func input(in view: NSView) -> NSTextField? {
            if let field = view as? NSTextField, field.isEditable && field.isEnabled { return field }
            for child in view.subviews {
                if let field = input(in: child) { return field }
            }
            return nil
        }
        try await until("editable composer with restored draft") {
            panel.isVisible && panel.isKeyWindow && input(in: panel.contentView!)?.stringValue == draft
        }
        precondition(panel.makeFirstResponder(input(in: panel.contentView!)))
        try await until("focused companion field editor") {
            guard let editor = panel.firstResponder as? NSTextView else { return false }
            return editor.isFieldEditor && editor.isEditable && editor.string == draft
        }
    }

    @MainActor static func emptyEditor(_ panel: NSWindow) -> NSTextView? {
        guard panel.isVisible && panel.isKeyWindow, let editor = panel.firstResponder as? NSTextView,
              editor.isFieldEditor, editor.isEditable, editor.string.isEmpty else { return nil }
        return editor
    }

    @MainActor static func typeAndSend(_ text: String, in panel: NSWindow, chat: CompanionChat) async throws {
        guard let editor = emptyEditor(panel) else { preconditionFailure("Missing focused composer") }
        editor.insertText(text, replacementRange: NSRange(location: 0, length: 0))
        try await until("text field updates draft") { chat.draft == text && chat.canSend }
        pressReturn(panel)
    }

    @MainActor static func pressReturn(_ panel: NSWindow) {
        precondition(panel.isVisible && panel.isKeyWindow)
        panel.sendEvent(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: panel.windowNumber,
            context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36)!)
    }

    @MainActor static func until(_ condition: String = "condition", line: Int = #line, _ predicate: () -> Bool) async throws {
        for _ in 0..<150 {
            if predicate() { return }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        throw NSError(domain: "companion-test waiting for " + condition, code: line)
    }
}
