import AppKit
import Foundation
import WebKit

enum DesktopLanguage: String {
    case simplifiedChinese = "zh-CN"
    case english = "en"

    private static let preferenceKey = "hh.desktop.language"

    static var preferred: Self {
        UserDefaults.standard.string(forKey: preferenceKey).flatMap(Self.init(rawValue:)) ?? ((Locale.preferredLanguages.first ?? "").split(whereSeparator: { $0 == "-" || $0 == "_" }).first?.lowercased() == "zh" ? .simplifiedChinese : .english)
    }

    private static var active: Self { preferred }
    static var languageTag: String { active.rawValue }
    static func text(_ chinese: String, _ english: String) -> String {
        active == .english ? english : chinese
    }

    static var defaultAgentName: String { DesktopLanguage.text("小嗨", "hi bot") }

    static var openMainChat: String { DesktopLanguage.text("打开主会话", "Open Main Chat") }
    static var openPetMessages: String { DesktopLanguage.text("打开伙伴消息面板", "Open pet messages") }

    static var startupTitle: String { DesktopLanguage.text("小嗨启动中…", "Starting hi bot…") }
    static var startupPreparingSetup: String { DesktopLanguage.text("正在准备首次设置…", "Preparing initial setup…") }
    static var codexStartupDownloadFailed: String { DesktopLanguage.text("Codex 下载失败，请检查网络后重试。", "Could not download Codex. Check your connection and try again.") }
    static var codexStartupIntegrityFailed: String { DesktopLanguage.text("Codex 安装包校验失败，请重试下载。", "The Codex package failed verification. Try downloading again.") }
    static var codexStartupInstallFailed: String { DesktopLanguage.text("Codex 未能完成安装或启动检查，请查看运行日志后重试。", "Codex could not finish installation or startup checks. Check the runtime log and try again.") }
    static var codexReadyForModels: String { DesktopLanguage.text("Codex 已就绪。使用公司模型无需登录 Codex；账号授权沿用所选模型的设置。", "Codex is ready. Company models do not require Codex sign-in; authorization follows the selected model settings.") }
    static var codexStartupChecking: String { DesktopLanguage.text("正在检查 Codex…", "Checking Codex…") }
    static var codexStartupVerifying: String { DesktopLanguage.text("正在校验 Codex…", "Verifying Codex…") }
    static var codexStartupInstalling: String { DesktopLanguage.text("正在安装 Codex…", "Installing Codex…") }
    static func codexStartupDownloading(percent: Int, received: String, total: String) -> String {
        DesktopLanguage.text("正在下载 Codex \(percent)% · \(received) / \(total)", "Downloading Codex \(percent)% · \(received) / \(total)")
    }

    @MainActor static func prepareRestart() throws -> Bool {
        guard preferred != active else { return false }
        return try DesktopRelaunch.prepare(arguments: Array(CommandLine.arguments.dropFirst()))
    }

    func save() {
        UserDefaults.standard.set(rawValue, forKey: Self.preferenceKey)
    }

    @MainActor static func install(in configuration: WKWebViewConfiguration) {
        // rawValue is an allowlisted language tag.
        let script = WKUserScript(source: "window.__hhDesktopLanguage = '\(active.rawValue)';",
                                  injectionTime: .atDocumentStart, forMainFrameOnly: true)
        let controller = configuration.userContentController
        let retained = controller.userScripts.filter {
            !$0.source.hasPrefix("window.__hhDesktopLanguage = ")
        }
        controller.removeAllUserScripts()
        retained.forEach { controller.addUserScript($0) }
        controller.addUserScript(script)
    }
}

@MainActor
enum DesktopRelaunch {
    nonisolated static let command = "--relaunch-desktop"
    private static var restartHelper: Process?
    static var pending: Bool { restartHelper != nil }

    static func prepare(arguments: [String] = []) throws -> Bool {
        guard !pending, let executable = Bundle.main.executableURL else {
            return false
        }
        // Reopen only after the normal quit path releases the bundled runtime and its files.
        let helper = Process()
        helper.executableURL = executable
        helper.environment = try DesktopTemporaryDirectory.sanitizedProcessEnvironment()
        helper.arguments = [command, String(getpid())] + arguments
        try helper.run()
        restartHelper = helper
        return true
    }

    static func cancel() -> Bool {
        guard let helper = restartHelper else { return false }
        restartHelper = nil
        if helper.isRunning { helper.terminate() }
        return true
    }

    static func relaunch(arguments: [String]) async -> Int32 {
        guard let text = arguments.first, let pid = Int32(text), pid > 1 else { return 1 }
        let deadline = ContinuousClock.now + .seconds(120)
        while kill(pid, 0) == 0 {
            guard ContinuousClock.now < deadline else { NSLog("hi harness desktop restart timed out waiting for exit"); return 1 }
            try? await Task.sleep(for: .milliseconds(100))
        }
        let launch = NSWorkspace.OpenConfiguration()
        launch.arguments = Array(arguments.dropFirst())
        launch.createsNewApplicationInstance = true
        do {
            _ = try await NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: launch)
            return 0
        } catch {
            NSLog("hi harness desktop relaunch failed: %@", error.localizedDescription)
            let app = NSApplication.shared
            app.setActivationPolicy(.regular)
            app.activate(ignoringOtherApps: true)
            let alert = NSAlert()
            alert.messageText = DesktopLanguage.text("无法重新打开 hi harness", "Could not reopen hi harness")
            alert.informativeText = DesktopLanguage.text("请手动重新打开 hi harness。", "Open hi harness again manually.")
            alert.addButton(withTitle: DesktopLanguage.text("关闭", "Close"))
            alert.runModal()
            return 1
        }
    }
}
