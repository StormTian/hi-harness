import AppKit
import Foundation

func allowedAuthorizationURL(_ url: URL) -> Bool {
    // Only a response from the authenticated service can reach this helper.
    // Provider destinations belong to installed authorization plugins, not this shell.
    return url.scheme == "https" && url.host != nil && url.user == nil && url.password == nil

}

// Shared native account transport for onboarding and the signed-in desktop.
// Provider/session secrets stay here; the WebView only receives public account metadata.
@MainActor final class DesktopAccounts {
    let identity: DesktopIdentity
    private let config: CollectorConfig
    private let transport: LocalTransport
    private let ownsManagementTarget: (CollectorConfig) -> Bool
    private var identityChanging = false
    private var loginTask: Task<DesktopCredential, Error>?
    init(config: CollectorConfig, transport: LocalTransport = LocalTransport(), requiresLogin: Bool = true, ownsManagementTarget: @escaping (CollectorConfig) -> Bool = { _ in false }) {
        self.ownsManagementTarget = ownsManagementTarget
        self.config = config; self.transport = transport
        identity = DesktopIdentity(config: config, requiresLogin: requiresLogin)
    }
    func cancelLogin() { loginTask?.cancel() }
    func windowReopened() async {
        guard let credential = try? identity.current(), !credential.local else { return }
        _ = try? await request("/v1/auth/session/reopen", post: true, credential: credential)
    }
    func perform(_ input: [String: Any]) async throws -> Any {
        guard let action = input["action"] as? String else { throw BridgeError(code: "invalid_request") }
        if action == "providers" { return try await request("/v1/auth/providers", credential: identity.local) }
        let current = try identity.current()
        if action == "session" {
            guard let current else { return ["session": NSNull(), "revision": NSNull()] }
            // Default to verifyProvider=true for safety; only initial cold-start hydration opts out
            // (verifyProvider=false) to avoid blocking first paint on external provider verification.
            let verifyProvider = (input["input"] as? [String: Any])?["verifyProvider"] as? Bool ?? true
            let path = verifyProvider ? "/v1/auth/session?verifyProvider=1" : "/v1/auth/session"
            do {
                let session = try await request(path, credential: current)
                return ["session": session, "revision": identity.revision, "serviceId": identity.serviceId]
            } catch let error as BridgeError where error.code == "unauthenticated" {
                try identity.save(nil)
                return ["session": NSNull(), "revision": NSNull()]
            }
        }
        guard !identityChanging else { throw BridgeError(code: "conflict") }
        identityChanging = true
        defer { identityChanging = false }
        let body = input["input"] as? [String: Any] ?? [:]
        var selected: DesktopCredential?
        switch action {
        case "updateProfile":
            guard let current, input["identity"] as? String == identity.revision else { throw BridgeError(code: "invalid_request") }
            return try await request("/v1/auth/profile", post: true, body: body, credential: current)
        case "changePassword":
            guard let current, input["identity"] as? String == identity.revision,
                  let currentPassword = body["currentPassword"] as? String, let newPassword = body["newPassword"] as? String else { throw BridgeError(code: "invalid_request") }
            guard let result = try await request("/v1/auth/password", post: true, body: ["currentPassword": currentPassword, "newPassword": newPassword], credential: current) as? [String: Any],
                  let token = result["token"] as? String else { throw BridgeError(code: "invalid_response") }
            selected = DesktopCredential(token: token, agentId: current.agentId, local: false)
        case "login", "register":
            guard let username = body["username"] as? String, let password = body["password"] as? String else { throw BridgeError(code: "invalid_request") }
            var credentials: [String: Any] = ["username": username, "password": password]
            let transfer = body["transferGuest"] as? String
            credentials["transferGuest"] = transfer
            if action == "register" {
                credentials["displayName"] = body["displayName"]
                credentials["agentName"] = body["agentName"]
            }
            guard let result = try await request("/v1/auth/\(action)", post: true, body: credentials, credential: transfer == nil ? nil : identity.local, anonymous: transfer == nil) as? [String: Any],
                  let token = result["token"] as? String, let agent = result["agent"] as? [String: Any], let agentId = agent["agentId"] as? String else { throw BridgeError(code: "invalid_response") }
            selected = DesktopCredential(token: token, agentId: agentId, local: false)
        case "externalLogin":
            guard let providerId = body["providerId"] as? String else { throw BridgeError(code: "invalid_request") }
            let task = Task { @MainActor [self] in try await externalLogin(providerId) }
            loginTask = task; defer { loginTask = nil }
            selected = try await task.value
        case "selectAgent":
            guard let current, input["identity"] as? String == identity.revision,
                  let agentId = body["agentId"] as? String, agentId.range(of: "^[A-Za-z0-9_.:-]{1,160}$", options: .regularExpression) != nil else { throw BridgeError(code: "invalid_request") }
            selected = DesktopCredential(token: current.token, agentId: agentId, local: current.local)
            _ = try await request("/v1/auth/session", credential: selected)
        case "logout":
            guard let current, input["identity"] as? String == identity.revision else { throw BridgeError(code: "unauthenticated") }
            if !current.local { _ = try await request("/v1/auth/logout", post: true, body: [:], credential: current) }
        case "local":
            selected = identity.local
            if let name = body["displayName"] as? String {
                _ = try await request("/v1/auth/profile", post: true, body: ["displayName": name], credential: selected)
            }
            _ = try await request("/v1/auth/session", credential: selected)
        default: throw BridgeError(code: "invalid_request")
        }
        try identity.save(selected)
        if action == "local", let voice = body["voice"] as? String {
            do {
                _ = try await requestData("/v1/me/reply-style", post: true, body: ["key": "voice", "value": voice], credential: selected, timeout: 2)
            } catch {
                return ["ok": true, "replyStyleUnconfirmed": true]
            }
        }
        return ["ok": true]
    }
    private func externalLogin(_ providerId: String) async throws -> DesktopCredential {
        guard let flow = try await request("/v1/auth/external/start", post: true, body: ["providerId": providerId], anonymous: true) as? [String: Any],
              let flowId = flow["flowId"] as? String, let secret = flow["secret"] as? String,
              let address = flow["authorizationUrl"] as? String, let url = URL(string: address), allowedAuthorizationURL(url) else { throw BridgeError(code: "invalid_response") }
        guard NSWorkspace.shared.open(url) else { throw BridgeError(code: "browser_unavailable") }
        for _ in 0..<200 {
            try await Task.sleep(nanoseconds: 1_500_000_000)
            guard let result = try await request("/v1/auth/external/complete", post: true, body: ["flowId": flowId, "secret": secret], anonymous: true) as? [String: Any] else { throw BridgeError(code: "invalid_response") }
            if result["status"] as? String == "pending" { continue }
            guard result["status"] as? String == "ready", let token = result["token"] as? String,
                  let agent = result["agent"] as? [String: Any], let agentId = agent["agentId"] as? String else { throw BridgeError(code: "invalid_response") }
            return DesktopCredential(token: token, agentId: agentId, local: false)
        }
        throw BridgeError(code: "login_expired")
    }
    func pluginAsset(_ path: String, expectedIdentity: String, maxBytes: Int = 8 * 1024 * 1024) async throws -> (Data, String) {
        guard expectedIdentity == identity.revision else { throw BridgeError(code: "identity_changed") }
        guard let selected = try identity.current() else { throw BridgeError(code: "unauthenticated") }
        var request = CollectorApp.request(config, path)
        request.setValue("Bearer " + selected.token, forHTTPHeaderField: "Authorization")
        request.setValue(selected.agentId, forHTTPHeaderField: "X-Agent-Id")
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 30
        let (data, response) = try await transport.session.data(for: request)
        guard expectedIdentity == identity.revision else { throw BridgeError(code: "identity_changed") }
        guard let response = response as? HTTPURLResponse, response.statusCode == 200,
              data.count <= maxBytes, let mime = response.value(forHTTPHeaderField: "Content-Type") else { throw BridgeError(code: "plugin_asset_unavailable") }
        return (data, mime)
    }

    func request(_ path: String, post: Bool = false, body: Any? = nil, credential: DesktopCredential? = nil, anonymous: Bool = false, timeout: TimeInterval? = nil) async throws -> Any {
        let (data, _) = try await requestData(path, post: post, body: body, credential: credential, anonymous: anonymous, timeout: timeout)
        return try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
    }

    func requestData(_ path: String, post: Bool, body: Any? = nil, archive: Data? = nil, expectedDigest: String? = nil, credential: DesktopCredential? = nil, anonymous: Bool = false, timeout: TimeInterval? = nil) async throws -> (Data, HTTPURLResponse) {
        let version = identity.revision
        var request = CollectorApp.request(config, path)
        let pluginPackageRequest = post && (path == "/v1/plugins/install" || path == "/v1/plugins/update" || path == "/v1/plugins/uninstall")
        let deviceManagementRequest =
            (!post && (path == "/v1/direct-access/status" || path == "/v1/devices")) ||
            (post && (path == "/v1/direct-access/settings" || path == "/v1/devices/pairing" || path == "/v1/devices/pairing/clear" || path.range(of: #"^/v1/devices/[a-zA-Z0-9_-]{1,128}/(?:revoke|rename)$"#, options: .regularExpression) != nil))
        var selected = anonymous ? nil : try (credential ?? identity.current())
        if let active = selected, !active.local, ownsManagementTarget(config),
           (pluginPackageRequest || path == "/v1/harness-installations" || path.hasPrefix("/v1/harness-installations/")),
           path != "/v1/harness-installations/opencode/setup", !path.hasSuffix("/connect") {
            // Verify that the signed-in account is still active before using the owned worker's device credential.
            _ = try await self.request("/v1/auth/session", credential: active)
            guard version == identity.revision, ownsManagementTarget(config) else { throw BridgeError(code: "identity_changed") }
            if pluginPackageRequest {
                // The device authorizes installation. The signed-in account selects the Agent.
                request.setValue(identity.local.token, forHTTPHeaderField: "X-HH-Install-Credential")
            } else {
                selected = identity.local
            }
        }
        if let active = selected, deviceManagementRequest {
            let canAuthorizeHost: Bool
            #if HH_DESKTOP_DEV
            let host = URL(string: config.url)?.host
            canAuthorizeHost = ownsManagementTarget(config) || host == "127.0.0.1" || host == "::1" || host == "localhost"
            #else
            canAuthorizeHost = ownsManagementTarget(config)
            #endif
            if canAuthorizeHost {
                if !active.local {
                    _ = try await self.request("/v1/auth/session", credential: active)
                    guard version == identity.revision else { throw BridgeError(code: "identity_changed") }
                }
                request.setValue(identity.local.token, forHTTPHeaderField: "X-HH-Host-Credential")
            }
        }
        request.setValue(selected.map { "Bearer " + $0.token }, forHTTPHeaderField: "Authorization")
        request.setValue(selected?.agentId, forHTTPHeaderField: "X-Agent-Id")
        let dshInstall = post && path == "/v1/harness-installations/dsh/install"
        if let timeout {
            request.timeoutInterval = timeout
        } else if pluginPackageRequest {
            request.timeoutInterval = 1900
        } else if dshInstall {
            request.timeoutInterval = 50 * 60
        } else {
            request.timeoutInterval = path.hasPrefix("/v1/harness-installations/") ? 1200 : 120
        }
        request.httpMethod = post ? "POST" : "GET"
        if let body { request.httpBody = try JSONSerialization.data(withJSONObject: body); request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        if let archive {
            request.httpBody = archive
            request.setValue("application/zip", forHTTPHeaderField: "Content-Type")
            request.setValue(expectedDigest, forHTTPHeaderField: path.hasPrefix("/v1/themes/") ? "X-HH-Asset-Expected-Digest" : "X-HH-Pet-Expected-Digest")
        }
        let (data, response) = try await transport.session.data(for: request)
        guard version == identity.revision else { throw BridgeError(code: "identity_changed") }
        guard let response = response as? HTTPURLResponse else { throw BridgeError(code: "service_unavailable") }
        guard (200..<300).contains(response.statusCode) else {
            if let value = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                let code = value["error"] as? String ?? (value["error"] as? [String: Any])?["code"] as? String
                if let code, (path == "/v1/chat/references" || path == "/v1/chat/references/list"),
                   ["harness_cli_missing", "harness_startup_failed", "not_connected", "insufficient_scope"].contains(code) {
                    throw BridgeError(code: code)
                }
                if let code, ["unauthenticated", "unauthorized", "pairing_invalid", "plugin_upgrade_required", "forbidden", "invalid_request", "conflict", "local_data_conflict", "codex_thread_busy", "sidechat_running", "sidechat_history_mismatch", "unavailable", "unknown_outcome", "not_implemented", "cursor_expired", "rate_limited", "not_found", "too_large"].contains(code) { throw BridgeError(code: code) }
            }
            throw BridgeError(code: "gateway_http_\(response.statusCode)")
        }
        return (data, response)
    }
}
