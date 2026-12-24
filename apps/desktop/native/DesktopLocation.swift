import Foundation

enum DesktopLocationError: Error { case invalidDevelopmentURL, invalidBundledAsset }

// Only development binaries can load the explicitly selected local Vite origin.
// Navigation and privileged bridge messages must use the same trust decision.
struct DesktopLocation {
    let developmentURL: URL?
    private static let launchID = UUID().uuidString

    init(arguments: [String]) throws {
        guard let index = arguments.firstIndex(of: "--dev-url") else {
            developmentURL = nil
            return
        }
        #if HH_DESKTOP_DEV
        guard arguments.count > index + 1, arguments[index + 1] == "http://127.0.0.1:4318" else {
            throw DesktopLocationError.invalidDevelopmentURL
        }
        developmentURL = URL(string: arguments[index + 1])!
        #else
        throw DesktopLocationError.invalidDevelopmentURL
        #endif
    }

    // Pet artwork can be an SVG document. Asset reads never grant it page or native-bridge access.
    func allows(_ url: URL?) -> Bool {
        guard let url, !url.path.hasPrefix("/hh-pets/"), !url.path.hasPrefix("/hh-theme-archive/"), !url.path.hasPrefix("/hh-pet-archive/"), !url.path.hasPrefix("/hh-default-pet/") else { return false }
        return allowsOrigin(url)
    }

    private func allowsOrigin(_ url: URL) -> Bool {
        guard url.user == nil, url.password == nil else { return false }
        if let developmentURL {
            return url.scheme == developmentURL.scheme && url.host == developmentURL.host && url.port == developmentURL.port
        }
        return url.scheme == "hh" && url.host == "app" && url.port == nil
    }

    func entry(page: String) -> URL {
        URL(string: (developmentURL?.absoluteString.appending("/") ?? "hh://app/index.html") + "#" + page)!
    }

    func bundledAsset(_ url: URL, root: URL) throws -> URL {
        guard allowsOrigin(url), url.scheme == "hh" else { throw DesktopLocationError.invalidBundledAsset }
        // Foundation normalizes /private/tmp to /tmp. Compare both sides in the same form,
        // and resolve symlinks before checking containment so assets cannot escape the bundle.
        let base = root.resolvingSymlinksInPath().standardizedFileURL
        let file = base.appendingPathComponent(url.path == "/" ? "/index.html" : url.path).resolvingSymlinksInPath().standardizedFileURL
        guard file.path.hasPrefix(base.path + "/") else { throw DesktopLocationError.invalidBundledAsset }
        return file
    }

    // Stable package paths are scoped to the selected identity and a single activation.
    static func pluginAsset(_ url: URL) throws -> (identity: String, path: String) {
        guard url.scheme == "hh", url.host == "app", url.port == nil,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              let encoded = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath,
              encoded.range(of: #"^/hh-plugins/[A-Za-z0-9_-]{1,80}/[a-z][a-z0-9-]{0,63}/[A-Za-z0-9][A-Za-z0-9._-]{0,79}/[a-fA-F0-9-]{36}/[A-Za-z0-9_./-]+$"#, options: .regularExpression) != nil else { throw DesktopLocationError.invalidBundledAsset }
        let parts = encoded.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.dropFirst().allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else { throw DesktopLocationError.invalidBundledAsset }
        return (String(parts[2]), "/v1/plugins/" + parts[3] + "/assets/" + parts[4] + "/" + parts[5] + "/" + parts.dropFirst(6).joined(separator: "/"))
    }

    // The main window and installed welcome page share the same bundled UI and CSP.
    static func petAsset(_ url: URL) throws -> (identity: String, path: String) {
        guard url.scheme == "hh", url.host == "app", url.port == nil,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              let encoded = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath,
              encoded.range(of: #"^/hh-pets/[A-Za-z0-9_-]{1,80}/[a-z][a-z0-9-]{0,63}/[A-Za-z0-9][A-Za-z0-9._-]{0,79}/[a-f0-9]{64}/[A-Za-z0-9_/-]+\.(?:png|svg|gif)$"#, options: .regularExpression) != nil else { throw DesktopLocationError.invalidBundledAsset }
        let parts = encoded.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.dropFirst().allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else { throw DesktopLocationError.invalidBundledAsset }
        return (String(parts[2]), "/v1/pets/" + parts[3] + "/assets/" + parts[4] + "/" + parts[5] + "/" + parts.dropFirst(6).joined(separator: "/"))
    }

    // Synced skill directories may use any visible directory name, not only lowercase kebab-case.
    static func allowsSkillRoute(verb: String, path: String) -> Bool {
        guard path.utf8.count <= 1024 else { return false }
        if path == "/v1/chat/skills" { return verb == "GET" || verb == "POST" }
        guard path.hasPrefix("/v1/chat/skills/") else { return false }
        let remainder = String(path.dropFirst("/v1/chat/skills/".count))
        let parts = remainder.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let subpath = String(parts[0])
        let query = parts.count == 2 ? String(parts[1]) : nil
        let sourceId = #"^[a-z0-9][a-z0-9-]{0,63}$"#
        if verb == "GET" {
            if let query {
                guard query.hasPrefix("source="),
                      String(query.dropFirst("source=".count)).range(of: sourceId, options: .regularExpression) != nil else {
                    return false
                }
            }
            return validEncodedSkillName(subpath)
        }
        guard verb == "POST", query == nil else { return false }
        if subpath.hasSuffix("-sync") {
            let source = String(subpath.dropLast("-sync".count))
            return source.range(of: sourceId, options: .regularExpression) != nil
        }
        let segments = subpath.split(separator: "/", omittingEmptySubsequences: false)
        guard segments.count == 2, (segments[1] == "enabled" || segments[1] == "delete") else { return false }
        return validEncodedSkillName(String(segments[0]))
    }

    // Match the SDK's unread page and its single optional history cursor in wire order.
    static func allowsPagedChat(verb: String, path: String) -> Bool {
        // A UTF-16 code unit can need three percent-encoded UTF-8 bytes.
        let maxCursorLength = 4096
        guard verb == "GET", path.utf8.count <= 300 + 9 * maxCursorLength,
              path.range(of: #"\A/v1/chat/conversations/[A-Za-z0-9_-]{1,200}\?limit=200&"#, options: .regularExpression) != nil else { return false }
        let fields = path.split(separator: "&", maxSplits: 2, omittingEmptySubsequences: false)
        if fields.count == 2 { return fields[1] == "paged=1" }
        guard fields.count == 3 else { return false }
        func validCursor(_ field: Substring, prefix: String, limit: Int) -> Bool {
            guard field.hasPrefix(prefix) else { return false }
            let encoded = String(field.dropFirst(prefix.count))
            guard encoded.range(of: #"\A[A-Za-z0-9*_.+%-]+\z"#, options: .regularExpression) != nil,
                  let value = encoded.removingPercentEncoding else { return false }
            return value.utf16.count <= limit
        }
        if fields[1] == "paged=1" {
            return validCursor(fields[2], prefix: "nativeCursor=", limit: maxCursorLength)
        }
        guard fields[2] == "paged=1" else { return false }
        if fields[1].range(of: #"\AbeforeSeq=[1-9][0-9]{0,15}\z"#, options: .regularExpression) != nil,
           let sequence = UInt64(fields[1].dropFirst("beforeSeq=".count)) {
            return sequence <= 9_007_199_254_740_991 // Number.MAX_SAFE_INTEGER in the Gateway
        }
        return validCursor(fields[1], prefix: "beforeMessageId=", limit: 1024)
    }

    static func allowsChatImage(verb: String, path: String) -> Bool {
        guard verb == "GET", path.utf8.count <= 4096 else { return false }
        if path.hasPrefix("/v1/chat/attachments/") {
            return path.range(of: #"\A/v1/chat/attachments/[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}/content\z"#, options: .regularExpression) != nil
        }
        guard path.hasPrefix("/v1/chat/conversations/"),
              path.range(of: #"\A/v1/chat/conversations/[a-zA-Z0-9_-]{1,200}/messages/[^/]+/inline-images/(?:0|[1-9][0-9]{0,8})\z"#, options: .regularExpression) != nil else { return false }
        // Native history IDs may contain encoded slashes and Unicode. Accept only the
        // canonical single segment emitted by chatInlineImagePath.
        let encoded = String(path.split(separator: "/")[5])
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.!~*'")
        guard let id = encoded.removingPercentEncoding, id != ".", id != "..",
              id.rangeOfCharacter(from: .controlCharacters) == nil else { return false }
        return id.addingPercentEncoding(withAllowedCharacters: allowed) == encoded
    }

    static func allowsGoalUpdatesV2Route(verb: String, path: String) -> Bool {
        guard verb == "GET", path.utf8.count <= 1024, !path.contains("#") else { return false }
        let parts = path.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
        let pathname = String(parts[0])
        let query = parts.count == 2 ? String(parts[1]) : nil
        if pathname == "/v1/goal-updates/v2/feed" {
            guard let query else { return true }
            let pairs = query.split(separator: "&", omittingEmptySubsequences: false)
            guard pairs.count <= 6 else { return false }
            return pairs.allSatisfy {
                String($0).range(
                    of: #"^(?:cursor=[a-zA-Z0-9_-]{1,512}|tz=[a-zA-Z0-9%_.+-]{1,128}|days=(?:[1-9]|1[0-4])|limit=(?:[1-9][0-9]?|100)|afterSeq=\d{1,18}|goalId=[a-zA-Z0-9_-]{1,128})$"#,
                    options: .regularExpression
                ) != nil
            }
        }
        if pathname.range(of: #"^/v1/goal-updates/v2/items/[a-zA-Z0-9_-]{1,128}$"#, options: .regularExpression) != nil {
            return query == nil
        }
        if pathname.range(
            of: #"^/v1/goal-updates/v2/items/[a-zA-Z0-9_-]{1,128}/attachments/[a-zA-Z0-9_-]{1,64}/preview$"#,
            options: .regularExpression
        ) != nil {
            return query == nil
        }
        if pathname.range(
            of: #"^/v1/goal-updates/v2/items/[a-zA-Z0-9_-]{1,128}/(?:cover|inline-images/(?:0|[1-9]\d{0,4}))$"#,
            options: .regularExpression
        ) != nil {
            return query == nil
        }
        if pathname.range(of: #"^/v1/tasks/[a-zA-Z0-9_-]{1,128}/progress$"#, options: .regularExpression) != nil {
            guard let query else { return true }
            let pairs = query.split(separator: "&", omittingEmptySubsequences: false)
            guard pairs.count <= 3 else { return false }
            return pairs.allSatisfy {
                String($0).range(
                    of: #"^(?:limit=(?:[1-9][0-9]?|100)|cursor=[a-zA-Z0-9_-]{1,512}|goalId=[a-zA-Z0-9_-]{1,128})$"#,
                    options: .regularExpression
                ) != nil
            }
        }
        if pathname.range(of: #"^/v1/goals/[a-zA-Z0-9_-]{1,128}/tasks/counts$"#, options: .regularExpression) != nil {
            return query == nil
        }
        if pathname.range(of: #"^/v1/goals/[a-zA-Z0-9_-]{1,128}/progress$"#, options: .regularExpression) != nil {
            guard let query else { return true }
            let pairs = query.split(separator: "&", omittingEmptySubsequences: false)
            guard pairs.count <= 3 else { return false }
            return pairs.allSatisfy {
                String($0).range(
                    of: #"^(?:limit=(?:[1-9][0-9]?|100)|cursor=[a-zA-Z0-9%_.~-]{1,512}|scope=(?:all|goal_only|legacy_only))$"#,
                    options: .regularExpression
                ) != nil
            }
        }
        return false
    }

    private static func validEncodedSkillName(_ segment: String) -> Bool {
        guard segment.range(of: #"^(?:[A-Za-z0-9._~!*'()-]|%[0-9A-Fa-f]{2})+$"#, options: .regularExpression) != nil,
              let decoded = segment.removingPercentEncoding else { return false }
        return !decoded.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            decoded.unicodeScalars.first != "." &&
            decoded.unicodeScalars.allSatisfy({
                $0 != "/" && $0 != "\\" && $0.properties.generalCategory != .control
            })
    }

    // Preview documents have opaque origins and never receive the main-frame bridge.
    func allowsNavigation(_ url: URL?, isMainFrame: Bool) -> Bool {
        if !isMainFrame, let url,
           url.absoluteString == "about:srcdoc" || url.absoluteString == "about:blank" {
            return true
        }
        return allows(url)
    }

    func bundledResponse(_ url: URL, root: URL) throws -> (HTTPURLResponse, Data) {
        let file = try bundledAsset(url, root: root)
        var data = try Data(contentsOf: file)
        if file.pathExtension == "html", let html = String(data: data, encoding: .utf8) {
            let iconSource = (Bundle.main.object(forInfoDictionaryKey: "HHModelIconSource") as? String).map { " " + $0 } ?? ""
            let analyticsSource = (Bundle.main.object(forInfoDictionaryKey: "HHDesktopAnalyticsEndpoint") as? String).map { " " + $0 } ?? ""
            let launch = "<meta name=\"hh-launch-id\" content=\"\(Self.launchID)\">"
            let policy = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; media-src data: blob:; script-src hh:; style-src hh: 'unsafe-inline'; img-src hh: data: blob:\(iconSource); frame-src 'self' https: http:; font-src hh:; connect-src hh://app/hh-pets/ hh://app/hh-default-pet/ hh://app/hh-pet-archive/ hh://app/hh-theme-archive/ blob:\(analyticsSource); base-uri 'none'; form-action 'none'\">"
            data = Data(html.replacingOccurrences(of: "<head>", with: "<head>" + policy + launch).utf8)
        }
        let mime = ["html": "text/html", "js": "text/javascript", "css": "text/css", "svg": "image/svg+xml", "gif": "image/gif", "png": "image/png"][file.pathExtension] ?? "application/octet-stream"
        var headers = ["Content-Type": mime + "; charset=utf-8", "Content-Length": String(data.count), "Access-Control-Allow-Origin": "*"]
        if file.pathExtension == "svg" { headers["Content-Security-Policy"] = "sandbox; default-src 'none'" }
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!
        return (response, data)
    }
}

// Finder/Dock reopens a development app without the launcher's arguments.
// Scope the saved launch to its bundle path so parallel worktrees cannot borrow each other's config.
enum DesktopDevelopmentLaunch {
    static func restore(_ arguments: [String], bundlePath: String, defaults: UserDefaults = .standard) -> [String] {
        #if HH_DESKTOP_DEV
        if arguments.count == 1, let saved = defaults.stringArray(forKey: "desktopDevelopmentLaunch:" + bundlePath) {
            return [arguments[0]] + saved
        }
        #endif
        return arguments
    }

    static func remember(configPath: String, location: DesktopLocation, chatOnly: Bool, bundlePath: String, dataDirectory: URL? = nil, defaults: UserDefaults = .standard) {
        #if HH_DESKTOP_DEV
        var arguments = ["--config", configPath, chatOnly ? "--chat-only" : "--ui"]
        if let url = location.developmentURL { arguments += ["--dev-url", url.absoluteString] }
        if let dataDirectory { arguments += ["--data-directory", dataDirectory.path] }
        defaults.set(arguments, forKey: "desktopDevelopmentLaunch:" + bundlePath)
        #endif
    }
}
