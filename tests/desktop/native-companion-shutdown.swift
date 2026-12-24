import AppKit
import Foundation

struct CollectorConfig {
    let url: String
    let token = "shutdown-test-token"
    let queuePath: String
    var statusPath: String { URL(fileURLWithPath: queuePath).deletingLastPathComponent().appendingPathComponent("status.json").path }
    let agentId: String? = "first"
}
struct BridgeError: Error { let code: String }
enum CollectorApp {
    static func request(_ config: CollectorConfig, _ path: String) -> URLRequest {
        URLRequest(url: URL(string: config.url + path)!)
    }
}

@main struct CompanionShutdownTest {
    private static func checkReplyLinks() {
        var reply = CompanionItem(key: "output:a", kind: "result", conversationId: "chat",
            goalId: nil, runId: nil, approvalId: nil, title: "Reply", summary: "",
            createdAt: "", requiresAction: false, systemNotification: false)
        for (text, expected) in [
            ("[PR #527](https://example.com/pull/527) 还有两项", "PR #527 还有两项"),
            ("看[文档](https://e.io/a(b(c)))，见[另一个](http://e.io/ok)！", "看文档，见另一个！"),
            ("[项目](https://e.io/a\\)b) suffix", "项目 suffix"),
            ("[主页](https://e.io/path(truncated…", "主页"),
            ("[帮助](https://e.io/partial 后文", "帮助 后文"),
            ("[注](relative) https://e.io/a(b)", "[注](relative) https://e.io/a(b)"),
        ] {
            reply.summary = text
            precondition(reply.replyExcerpt == expected)
        }
    }

    private static func checkDeferredUnread() {
        checkReplyLinks()
        var main = CompanionItem(key: "output:m", kind: "result", conversationId: "m",
            goalId: nil, runId: "r", approvalId: nil, title: "Reply", summary: "Main",
            createdAt: "2026-12-21T10:00:00Z", requiresAction: false, systemNotification: false,
            messageId: "main-message", outputRequestId: "m", outputChannels: [])
        var goal = CompanionItem(key: "output:g", kind: "result", conversationId: "g",
            goalId: "goal", runId: "s", approvalId: nil, title: "Reply", summary: "Goal",
            createdAt: main.createdAt, requiresAction: false, systemNotification: false,
            messageId: "goal-message", outputRequestId: "g", outputChannels: [])
        var ledger = CompanionLedger()
        _ = ledger.receive([])
        precondition(ledger.receive([main, goal]).isEmpty)
        precondition(ledger.unread([main, goal]) == CompanionUnread(main: true, goalIds: ["goal"]))
        precondition(CompanionSpeech([main, goal]) == nil)
        ledger.markSeen(main.key)
        var restored = CompanionLedger(seen: Array(ledger.seen), attempted: Array(ledger.attempted))
        precondition(restored.receive([main, goal]).isEmpty)
        precondition(restored.unread([main, goal]) == CompanionUnread(main: false, goalIds: ["goal"]))
        main.outputChannels = ["companion_bubble"]
        goal.outputChannels = ["companion_bubble"]
        precondition(restored.receive([main, goal]).map(\.key) == [goal.key])
        precondition(restored.receive([main, goal]).isEmpty)

        // Losing channels during a claim is not itself permission to retry.
        goal.outputChannels = []
        precondition(restored.receive([goal]).isEmpty)
        goal.outputChannels = ["companion_bubble"]
        precondition(restored.receive([goal]).isEmpty)
        // The server withdrew the first offer for quiet hours. Only unread results
        // may alert, even if the host restarted during the silent interval.
        main.outputOffer = 1
        goal.outputOffer = 1
        goal.outputChannels = []
        var resumed = CompanionLedger(seen: Array(restored.seen), attempted: Array(restored.attempted))
        precondition(resumed.receive([goal]).isEmpty)
        goal.outputChannels = ["desktop_notification", "companion_bubble"]
        precondition(resumed.receive([main, goal]).map(\.key) == [goal.key])
        precondition(resumed.receive([goal]).isEmpty)
        goal.outputOffer = 2
        goal.seen = true
        precondition(resumed.receive([goal]).isEmpty)
    }

    private static func checkBubblePreview() {
        func reply(_ key: String, _ createdAt: String, action: Bool = false) -> CompanionItem {
            CompanionItem(key: key, kind: action ? "approval" : "result", conversationId: "main",
                goalId: nil, runId: nil, approvalId: nil, title: "Reply", summary: key,
                createdAt: createdAt, requiresAction: action, systemNotification: action)
        }
        let first = reply("first", "2026-12-21T10:00:00Z")
        let newest = reply("newest", "2026-12-21T10:00:00.001Z")
        var delayed = reply("delayed", "2026-12-21T17:59:59+08:00")
        delayed.outputRequestId = "claim"
        delayed.outputChannels = ["companion_bubble"]
        let visible = CompanionSpeech([first])!
        let grouped = CompanionSpeech(visible.items + [newest, delayed, first])!
        precondition(grouped.items.count == 3 && grouped.detail(previews: true) == newest.summary)
        precondition(CompanionSpeech([newest, first])?.lead == newest)
        let live = [delayed, newest, first]
        precondition(grouped.retaining(live, seen: [newest.key])?.lead == first)
        let tied = reply("tied", newest.createdAt)
        let updated = CompanionSpeech(grouped.items + [tied])!
        precondition(updated.lead == tied && updated.retaining([tied] + live, seen: [])?.lead == tied)
        let approval = reply("private", first.createdAt, action: true)
        let urgent = CompanionSpeech([approval, newest])!
        precondition(urgent.lead == approval && urgent.detail(previews: true) == urgent.detail(previews: false))
        precondition(urgent.retaining([newest], seen: [])?.lead == newest)
    }

    @MainActor private static func checkBubblePlacement() {
        let compact = NSRect(x: 0, y: 0, width: 1024, height: 768)
        // At 450% scale there is room below with a 5pt gap, but neither side fits.
        let tall = NSRect(x: 224, y: 91, width: 576, height: 630)
        let below = CompanionSpeechView.frame(near: tall, in: compact)
        precondition(compact.insetBy(dx: 12, dy: 12).contains(below) && below.maxY == tall.minY - 5)
        let tight = tall.offsetBy(dx: 0, dy: -12)
        let flush = CompanionSpeechView.frame(near: tight, in: compact)
        precondition(compact.contains(flush) && flush.maxY <= tight.minY)
        // A centered 500% pet leaves no completely clear side on this display.
        let centered = NSRect(x: 192, y: 34, width: 640, height: 700)
        let corner = CompanionSpeechView.frame(near: centered, in: compact)
        precondition(compact.contains(corner) && corner.intersection(centered).size == NSSize(width: 156, height: 40))

        // An incoming reminder must leave the full stack and its close button
        // accessible even when only a diagonal placement fits the work area.
        for origin in [NSPoint.zero, NSPoint(x: -900, y: -80)] {
            let work = NSRect(origin: origin, size: NSSize(width: 900, height: 600))
            for left in [384, 388] {
                let pet = NSRect(x: work.minX + CGFloat(left), y: work.minY + 180, width: 128, height: 140)
                let bubble = CompanionSpeechView.frame(near: pet, in: work)
                let size = NSSize(width: 330, height: 272)
                let stack = CompanionPanelView.frame(near: pet, size: size, in: work, above: true, avoiding: bubble)
                precondition(work.contains(stack) && stack.size == size)
                precondition(!stack.intersects(bubble) && !stack.intersects(pet))
            }
        }

        let narrow = NSRect(x: -800, y: -520, width: 800, height: 520)
        let anchor = NSRect(x: -531, y: -406, width: 128, height: 140)
        let incoming = CompanionSpeechView.frame(near: anchor, in: narrow)
        let cap = CompanionPanelView.listHeightLimit(near: anchor, in: narrow, avoiding: incoming)
        precondition(cap >= 44 && cap < 272)
        let list = CompanionPanelView.frame(near: anchor, size: NSSize(width: 330, height: cap),
            in: narrow, above: true, avoiding: incoming)
        precondition(narrow.contains(list) && !list.intersects(incoming))
        precondition(CompanionPanelView.listHeightLimit(near: anchor, in: narrow, avoiding: nil) == 272)

        // The same scroll viewport is used for long message groups and usage.
        for pet in [NSRect(x: -528, y: -490, width: 256, height: 280),
                    NSRect(x: -464, y: -406, width: 128, height: 140)] {
            let alert = CompanionSpeechView.frame(near: pet, in: narrow)
            let limit = CompanionPanelView.listHeightLimit(near: pet, in: narrow, avoiding: alert)
            precondition(limit >= 116 && limit < 272)
            for height in [44, limit, 272, 288] {
                let panel = CompanionPanelView.frame(near: pet, size: NSSize(width: 330, height: min(height, limit)),
                    in: narrow, above: true, avoiding: alert)
                precondition(narrow.contains(panel) && !panel.intersects(alert) && !panel.intersects(pet))
            }
        }

        // The second display can be on either side and have a different Dock inset.
        for screen in [NSRect(x: -1440, y: 25, width: 1440, height: 800),
                       NSRect(x: 0, y: -90, width: 1280, height: 720)] {
            let safe = screen.insetBy(dx: 12, dy: 12)
            let lower = NSRect(x: safe.maxX - 128, y: safe.minY, width: 128, height: 140)
            let upper = NSRect(x: safe.minX, y: safe.maxY - 140, width: 128, height: 140)
            let large = NSRect(x: safe.minX, y: safe.midY - 350, width: 640, height: 700)
            for pet in [lower, upper, large] {
                let bubble = CompanionSpeechView.frame(near: pet, in: screen)
                precondition(bubble.size == CompanionSpeechView.size && safe.contains(bubble))
                precondition(!bubble.intersects(pet))
                let editor = CompanionPanelView.frame(near: pet, size: CompanionPanelView.composerSize,
                    in: screen, avoiding: bubble)
                precondition(screen.contains(editor) && !editor.intersects(pet) && !editor.intersects(bubble))
                for height in [40, 90, 320] {
                    let size = NSSize(width: 330, height: height)
                    let frame = CompanionPanelView.frame(near: pet, size: size, in: screen)
                    precondition(frame.size == size && screen.contains(frame) && !frame.intersects(pet))
                }
            }
            precondition(CompanionSpeechView.frame(near: lower, in: screen).minY > lower.maxY)
            precondition(CompanionSpeechView.frame(near: upper, in: screen).maxY < upper.minY)
        }
    }

    @MainActor static func main() {
        checkBubblePlacement()
        checkBubblePreview()
        checkDeferredUnread()
        var publisher = CompanionUnreadPublisher()
        let empty = CompanionUnread(main: false, goalIds: [])
        let mainOnly = CompanionUnread(main: true, goalIds: [])
        let goals = CompanionUnread(main: true, goalIds: ["goal"])

        // Deduplicates in-flight and delivered payloads for the same (identity, unread).
        let first = publisher.beginPublish(identity: "first", unread: empty)!
        precondition(publisher.beginPublish(identity: "first", unread: empty) == nil)
        publisher.finishPublish(generation: first.generation, id: first.id, succeeded: true)
        precondition(publisher.beginPublish(identity: "first", unread: empty) == nil)

        // Failed delivery does not cache and allows immediate retry.
        let failed = publisher.beginPublish(identity: "first", unread: mainOnly)!
        publisher.finishPublish(generation: failed.generation, id: failed.id, succeeded: false)
        let retry = publisher.beginPublish(identity: "first", unread: mainOnly)!
        publisher.finishPublish(generation: retry.generation, id: retry.id, succeeded: true)
        precondition(publisher.beginPublish(identity: "first", unread: mainOnly) == nil)

        // A -> B -> A while B is in flight: if B succeeds in JS and A fails, A must retry.
        let inFlightB = publisher.beginPublish(identity: "first", unread: goals)!
        let backToA = publisher.beginPublish(identity: "first", unread: mainOnly)!
        publisher.finishPublish(generation: inFlightB.generation, id: inFlightB.id, succeeded: true)
        publisher.finishPublish(generation: backToA.generation, id: backToA.id, succeeded: false)
        let retryA = publisher.beginPublish(identity: "first", unread: mainOnly)!
        publisher.finishPublish(generation: retryA.generation, id: retryA.id, succeeded: true)
        precondition(publisher.beginPublish(identity: "first", unread: mainOnly) == nil)
        precondition(publisher.beginPublish(identity: "first", unread: goals) != nil)

        // Forced replay on companionReady still publishes, and retries if forced delivery fails.
        let ready = publisher.beginPublish(identity: "second", unread: goals)!
        publisher.finishPublish(generation: ready.generation, id: ready.id, succeeded: true)
        precondition(publisher.beginPublish(identity: "second", unread: goals) == nil)
        let forcedFail = publisher.beginPublish(identity: "second", unread: goals, force: true)!
        publisher.finishPublish(generation: forcedFail.generation, id: forcedFail.id, succeeded: false)
        let forcedRetry = publisher.beginPublish(identity: "second", unread: goals)!
        publisher.finishPublish(generation: forcedRetry.generation, id: forcedRetry.id, succeeded: true)
        precondition(publisher.beginPublish(identity: "second", unread: goals) == nil)

        // Reset invalidates prior-generation callbacks and clears delivered cache.
        let stale = publisher.beginPublish(identity: "second", unread: empty)!
        publisher.reset()
        publisher.finishPublish(generation: stale.generation, id: stale.id, succeeded: true)
        precondition(publisher.beginPublish(identity: "second", unread: empty) != nil)
        precondition(publisher.beginPublish(identity: "second", unread: goals) != nil)

        // The first snapshot is scoped to the ledger, even if the prior PA was online.
        var ledger = CompanionLedger()
        var result = CompanionItem(key: "reply", kind: "result", conversationId: "chat", goalId: nil,
            runId: nil, approvalId: nil, title: "Reply", summary: "Text", createdAt: "",
            requiresAction: false, systemNotification: false, outputRequestId: "request",
            outputChannels: ["companion_bubble"])
        precondition(ledger.receive([result]).isEmpty && ledger.visible([result]) == [result])
        ledger = CompanionLedger()
        precondition(ledger.receive([]).isEmpty && ledger.receive([result]) == [result])
        let bubble = CompanionSpeech([result])!
        result.outputChannels = []
        result.summary = "Snapshot after claim"
        precondition(bubble.retaining([result], seen: []) == bubble)
        result.seen = true
        precondition(bubble.retaining([result], seen: []) == nil)
        ledger.disconnected()
        precondition(ledger.receive([result]).isEmpty && ledger.visible([result]).isEmpty)

        // The same result can acquire a new summary and destination without a new alert.
        let goal = CompanionItem(key: "result:source-run", kind: "result", conversationId: "goal-chat",
            goalId: "g1", runId: "source-run", approvalId: nil, title: "Goal", summary: "Draft",
            createdAt: "", requiresAction: false, systemNotification: false)
        var report = CompanionItem(key: goal.key, kind: "result", conversationId: "main", goalId: nil,
            runId: "main-reply", approvalId: nil, title: "Main Chat", summary: "Report ready",
            createdAt: "", requiresAction: false, systemNotification: false, messageId: "spoken-reply")
        let original = CompanionSpeech([goal])!
        let refreshed = original.retaining([report], seen: [])
        precondition(refreshed?.lead == report && refreshed?.detail(previews: true) == "Report ready")
        precondition(original.retaining([report], seen: [goal.key]) == nil)
        report.outputChannels = []
        precondition(original.retaining([report], seen: []) == nil)

        var dock = CompanionPetDock()
        let pet = CGRect(x: 10, y: 10, width: 100, height: 100)
        let message = CGRect(x: 100, y: 100, width: 160, height: 60)
        precondition(!dock.isCompact(pet: pet, messages: [message], canDock: false))
        precondition(dock.isCompact(pet: pet, messages: [message], canDock: true))
        dock.expand()
        precondition(!dock.isCompact(pet: pet, messages: [message], canDock: true))
        // Losing key status must not end a manual expansion over the same text.
        precondition(!dock.isCompact(pet: pet, messages: [message], canDock: false))
        precondition(!dock.isCompact(pet: pet, messages: [message], canDock: true))
        precondition(!dock.isCompact(pet: pet, messages: [], canDock: false))
        precondition(dock.isCompact(pet: pet, messages: [message], canDock: true))
        precondition(!dock.isCompact(pet: nil, messages: [message], canDock: true))

        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        Task { @MainActor in
            let config = CollectorConfig(url: CommandLine.arguments[1], queuePath: CommandLine.arguments[2] + "/queue.sqlite")
            let accounts = DesktopAccounts(config: config, requiresLogin: false)
            let model = DesktopCompanion(accounts: accounts, config: config)
            var opened = false
            model.onOpen = { _ in opened = true }
            model.isForeground = { false }
            do {
                try await checkChat(accounts)
                try await checkReconnect(accounts, config)
                try model.setPetScale(0.25)
                precondition(model.petScale == 0.25)
                try model.setPetScale(5)
                precondition(model.petScale == 5)
                for invalid in [0.24, 5.01, Double.nan] {
                    do {
                        try model.setPetScale(invalid)
                        preconditionFailure("Invalid scale accepted")
                    } catch { precondition(model.petScale == 5) }
                }
                let restored = DesktopCompanion(accounts: accounts, config: config)
                precondition(restored.petScale == 5)
                try model.setPetScale(1)
                // Exercise the actual transport without ever creating a visible pet or window.
                model.resetIdentity()
                try await until { model.items.count == 1 }
                let usage = model.usage
                precondition(usage.profiles == nil)
                usage.load()
                try await until { usage.updatedAt != nil }
                precondition(usage.profiles?.first?.limits.first?.remainingPercent == 0)
                usage.dismiss()
                precondition(usage.profiles == nil && usage.updatedAt == nil)
                usage.load()
                try await until { usage.updatedAt != nil }
                _ = try await accounts.request("/test/invalidate", post: true)
                for _ in 0..<100 {
                    let status = try await accounts.request("/test/status") as! [String: Any]
                    if status["waiting"] as? Bool == true { break }
                    try await Task.sleep(nanoseconds: 50_000_000)
                }
                let status = try await accounts.request("/test/status") as! [String: Any]
                guard status["waiting"] as? Bool == true else { throw NSError(domain: "shutdown-request-not-started", code: 1) }
                model.close()
                precondition(usage.profiles == nil && usage.updatedAt == nil)
                guard model.items.isEmpty && model.activeWork.isEmpty && model.speech == nil else { throw NSError(domain: "shutdown-left-visible-state", code: 2) }
                guard model.unreadCount == 0 && model.runningCount == 0 && model.queuedCount == 0 else { throw NSError(domain: "shutdown-left-work-state", code: 3) }
                _ = try await accounts.request("/test/release", post: true)
                model.resetIdentity()
                model.open()
                model.togglePanel()
                try await Task.sleep(nanoseconds: 1_200_000_000)
                guard model.items.isEmpty && model.speech == nil && !opened else { throw NSError(domain: "shutdown-revived", code: 4) }
                guard app.windows.isEmpty else { throw NSError(domain: "shutdown-created-window", code: 5) }
                let after = try await accounts.request("/test/status") as! [String: Any]
                guard after["notificationRequests"] as? Int == 6 else { throw NSError(domain: "shutdown-restarted-requests", code: 6) }
                model.close()
                print("native companion shutdown passed")
                exit(0)
            } catch {
                model.close()
                FileHandle.standardError.write(Data("native companion shutdown failed: \(error)\n".utf8))
                exit(1)
            }
        }
        app.run()
    }
    @MainActor static func checkChat(_ accounts: DesktopAccounts) async throws {
        let chat = CompanionChat(accounts: accounts)
        chat.bind()
        for (index, text) in ["  A ", "B", "A", "B", "A", "A", "C", "C"].enumerated() {
            if index == 7 {
                chat.reset()
                chat.bind()
            }
            chat.draft = text
            precondition(chat.canSend)
            chat.send()
            try await until { !chat.sending }
            if [0, 1, 2, 6].contains(index) {
                precondition(chat.error == .unconfirmed && chat.draft == text)
            } else {
                precondition(chat.error == nil && chat.draft.isEmpty)
            }
        }
    }

    @MainActor static func checkReconnect(_ accounts: DesktopAccounts, _ config: CollectorConfig) async throws {
        var ledger = CompanionLedger()
        var cursors: [String] = []
        var fresh: [String] = []
        var disconnected = false
        let feed = CompanionAttention(accounts: accounts, config: config) { event in
            switch event {
            case .reading: break
            case .snapshot(let snapshot):
                cursors.append(snapshot.cursor)
                fresh += ledger.receive(snapshot.items).map(\.key)
            case .disconnected:
                ledger.disconnected()
                disconnected = true
            case .signedOut:
                preconditionFailure("Socket loss must preserve the account")
            }
        }
        defer { feed.close() }
        feed.refresh()
        try await until { disconnected }
        _ = try await accounts.request("/test/stale", post: true)
        try await until { cursors.count >= 3 }
        precondition(cursors == ["phase-1", "phase-3", "phase-4"], "Unexpected reads: \(cursors)")
        precondition(fresh == ["fresh"], "The reconnect baseline must not replay missed items: \(fresh)")
    }

    @MainActor static func until(_ predicate: () -> Bool) async throws {
        for _ in 0..<100 {
            if predicate() { return }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        throw NSError(domain: "companion-shutdown", code: 1)
    }
}
