import SwiftUI

struct CompanionQuota: Decodable, Identifiable {
    let profileId: String
    let kind: String
    let limits: [Limit]
    var id: String { profileId }

    struct Limit: Decodable {
        let name: String?
        let remainingPercent: Double
        let windowMinutes: Int?
        let resetsAt: TimeInterval?

        var title: String {
            let period: String
            switch windowMinutes {
            case 10080: period = DesktopLanguage.text("每周", "Weekly")
            case 1440: period = DesktopLanguage.text("每日", "Daily")
            case 300: period = DesktopLanguage.text("当前时段", "Session")
            case let minutes? where minutes % 60 == 0: period = DesktopLanguage.text("\(minutes / 60) 小时", "\(minutes / 60)h")
            case let minutes?: period = DesktopLanguage.text("\(minutes) 分钟", "\(minutes)m")
            case nil: return name ?? DesktopLanguage.text("当前时段", "Session")
            }
            return name.map { "\($0) · \(period)" } ?? period
        }

        func resetText(at now: Date) -> String? {
            guard let resetsAt else { return nil }
            let seconds = resetsAt - now.timeIntervalSince1970
            guard seconds > 0 else { return DesktopLanguage.text("等待刷新", "Refresh to check") }
            let minutes = Int(ceil(seconds / 60))
            let days = minutes / 1440, hours = minutes / 60 % 24
            let duration = days > 0
                ? DesktopLanguage.text("\(days) 天 \(hours) 小时", "\(days)d \(hours)h")
                : hours > 0 ? DesktopLanguage.text("\(hours) 小时 \(minutes % 60) 分钟", "\(hours)h \(minutes % 60)m")
                : DesktopLanguage.text("\(minutes) 分钟", "\(minutes)m")
            return DesktopLanguage.text("\(duration)后重置", "Resets in \(duration)")
        }
    }

    static func runtimeName(_ kind: String) -> String {
        ["codex": "Codex", "claude-code": "Claude Code", "antigravity": "Antigravity",
         "dsh": "DeepSeek Harness", "gemini": "Gemini", "pi": "Pi", "openclaw": "OpenClaw",
         "opencode": "OpenCode"][kind] ?? kind
    }
}

@MainActor final class CompanionUsage: ObservableObject {
    @Published private(set) var profiles: [CompanionQuota]?
    @Published private(set) var updatedAt: Date?
    private let accounts: DesktopAccounts?
    private var refresh: Task<Void, Never>?

    init(accounts: DesktopAccounts?) { self.accounts = accounts }

    func load() {
        dismiss()
        guard let accounts else { profiles = []; return }
        let identity = accounts.identity.revision
        refresh = Task { [weak self] in
            do {
                let (data, _) = try await accounts.requestData("/v1/runtime-profiles/quotas", post: false, body: nil, timeout: 7)
                let quotas = try JSONDecoder().decode([CompanionQuota].self, from: data)
                guard !Task.isCancelled else { return }
                guard identity == accounts.identity.revision else { self?.dismiss(); return }
                self?.profiles = quotas
                self?.updatedAt = Date()
            } catch {
                if !Task.isCancelled { self?.profiles = [] }
            }
        }
    }

    func dismiss() {
        refresh?.cancel()
        refresh = nil
        profiles = nil
        updatedAt = nil
    }
}

struct CompanionUsageOverlay: View {
    @ObservedObject var usage: CompanionUsage
    @State private var filter: String?
    private var unavailable: String { DesktopLanguage.text("暂不可用", "Unavailable") }

    var body: some View {
        TimelineView(.periodic(from: Date(), by: 60)) { context in
            card(usage.profiles ?? [], at: context.date)
        }
    }

    private func card(_ profiles: [CompanionQuota], at now: Date) -> some View {
        let kinds = Set(profiles.map(\.kind)).sorted()
        let all = DesktopLanguage.text("全部运行时", "All runtimes")
        return VStack(alignment: .leading, spacing: 9) {
            HStack {
                Text(DesktopLanguage.text("订阅剩余额度", "Subscription remaining"))
                    .font(.system(size: 12, weight: .semibold)).lineLimit(1).minimumScaleFactor(0.85)
                Spacer(minLength: 4)
                if !kinds.isEmpty {
                    Menu {
                        Button(all) { filter = nil }
                        ForEach(kinds, id: \.self) { kind in
                            Button(CompanionQuota.runtimeName(kind)) { filter = kind }
                        }
                    } label: { Text(filter.map(CompanionQuota.runtimeName) ?? all).lineLimit(1) }
                    .menuStyle(.borderlessButton).controlSize(.small).fixedSize()
                    .padding(.horizontal, 6).padding(.vertical, 3)
                    .background(Color.secondary.opacity(0.07), in: RoundedRectangle(cornerRadius: 6))
                    .accessibilityLabel(DesktopLanguage.text("按运行时筛选", "Filter by runtime"))
                }
            }
            if usage.profiles == nil {
                ProgressView().controlSize(.small).frame(maxWidth: .infinity)
            } else if profiles.isEmpty {
                Text(unavailable).foregroundStyle(.secondary)
            } else {
                VStack(alignment: .leading, spacing: 7) {
                    ForEach(profiles.filter { filter == nil || $0.kind == filter }) { profile in
                        Divider()
                        HStack {
                            Text(CompanionQuota.runtimeName(profile.kind)).font(.system(size: 13, weight: .semibold))
                            if profiles.filter({ $0.kind == profile.kind }).count > 1 {
                                Text(profile.profileId).lineLimit(1).foregroundStyle(.secondary)
                            }
                            Spacer()
                            if profile.limits.isEmpty { Text(unavailable).foregroundStyle(.secondary) }
                        }
                        ForEach(profile.limits.indices, id: \.self) { index in
                            row(profile.limits[index], at: now)
                        }
                    }
                }
            }
            if let time = usage.updatedAt {
                Divider()
                HStack(spacing: 5) {
                    Image(systemName: "clock")
                    Text(DesktopLanguage.text("更新于", "Updated"))
                    Text(time, style: .time)
                }.font(.system(size: 10)).foregroundStyle(.secondary)
            }
        }
        .font(.system(size: 11)).padding(13).frame(maxWidth: .infinity)
        .background(.white, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(.black.opacity(0.07)))
    }

    private func row(_ limit: CompanionQuota.Limit, at now: Date) -> some View {
        let low = limit.remainingPercent <= 20
        let percent = Int(limit.remainingPercent.rounded())
        return VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(limit.title).lineLimit(1)
                Spacer()
                Text(DesktopLanguage.text("剩余 \(percent)%", "\(percent)% left"))
                    .bold().monospacedDigit().foregroundStyle(low ? Color(red: 0.68, green: 0.31, blue: 0.02) : .primary)
            }
            GeometryReader { size in
                Capsule().fill(Color.secondary.opacity(0.17))
                    .overlay(alignment: .leading) {
                        Capsule().fill(low ? Color.orange : .blue)
                            .frame(width: size.size.width * limit.remainingPercent / 100)
                    }
            }.frame(height: 5).accessibilityHidden(true)
            if let reset = limit.resetText(at: now) {
                Text(reset).font(.system(size: 10)).foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }
}
