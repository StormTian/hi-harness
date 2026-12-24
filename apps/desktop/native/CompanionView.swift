import AppKit
import SwiftUI

private let companionInk = Color(red: 0.17, green: 0.21, blue: 0.28)
private let companionBlue = Color(red: 0.25, green: 0.43, blue: 0.82)
private let companionMuted = Color(red: 0.48, green: 0.51, blue: 0.56)

private struct CompanionActions: View {
    @ObservedObject var model: DesktopCompanion

    var body: some View {
        HStack(spacing: 0) {
            Button { model.toggleComposer() } label: {
                Image(systemName: "square.and.pencil").frame(width: 36, height: 30)
            }
            .help(DesktopLanguage.text("写消息", "Write a message"))
            .accessibilityLabel(DesktopLanguage.text("写消息", "Write a message"))
            Rectangle().fill(companionInk.opacity(0.13)).frame(width: 1, height: 15)
            Button { model.togglePanel() } label: {
                Image(systemName: "bell").frame(width: 36, height: 30)
                    .overlay(alignment: .topTrailing) {
                        if model.unreadCount > 0 {
                            Text(model.unreadCount > 99 ? "99+" : String(model.unreadCount))
                                .font(.system(size: 9, weight: .semibold, design: .rounded))
                                .foregroundStyle(.white).padding(.horizontal, 3)
                                .frame(minWidth: 14, minHeight: 14).background(.green, in: Capsule())
                                .overlay(Capsule().stroke(.white, lineWidth: 1))
                                .allowsHitTesting(false)
                        }
                    }
            }
            .accessibilityLabel(model.bellActionTitle)
            .accessibilityValue(String(model.unreadCount))
            .help(model.bellActionTitle)
        }
        .buttonStyle(.plain).font(.system(size: 15, weight: .medium))
        .foregroundStyle(companionInk).padding(.horizontal, 4)
        .background(.white.opacity(0.98), in: Capsule())
        .overlay(Capsule().strokeBorder(companionInk.opacity(0.09)))
        .shadow(color: .black.opacity(0.10), radius: 4, y: 1)
    }
}

private struct CompanionGoalIcon: Shape {
    func path(in rect: CGRect) -> Path {
        // Same 24 × 24 geometry as the client's `goals` icon in components.tsx.
        var path = Path(roundedRect: CGRect(x: 3, y: 3, width: 18, height: 18), cornerRadius: 3)
        path.move(to: CGPoint(x: 7, y: 12))
        path.addLine(to: CGPoint(x: 10, y: 15))
        path.addLine(to: CGPoint(x: 17, y: 7))
        return path.applying(CGAffineTransform(a: rect.width / 24, b: 0, c: 0, d: rect.height / 24, tx: rect.minX, ty: rect.minY))
    }
}

struct CompanionPetView: View {
    @ObservedObject var model: DesktopCompanion
    @State private var pointerInside = false
    @State private var spriteHovered = false
    @State private var controlsHovered = false
    private var hovered: Bool { spriteHovered || controlsHovered }
    private var labelScale: Double { min(model.petScale, 1) }
    var body: some View {
        VStack(spacing: 0) {
            ZStack(alignment: .topTrailing) {
                ZStack {
                    Ellipse().fill(companionBlue.opacity(hovered ? 0.06 : 0.11))
                        .frame(width: 52, height: 7).blur(radius: 4).offset(y: 44)
                    CompanionPetArtwork(
                        pets: model.pets, state: model.spriteState, eventKey: model.spriteEventKey,
                        onClick: { model.toggleComposer() }, onDoubleClick: { model.open() }, onHover: { spriteHovered = $0 }
                    )
                }.frame(width: 108, height: 108)
                if model.pendingCount > 0 && !hovered {
                    Text("\(model.pendingCount)")
                        .font(.system(size: 11, weight: .semibold, design: .rounded))
                        .foregroundStyle(.white)
                        .frame(minWidth: 21, minHeight: 21)
                        .background(Color(red: 0.81, green: 0.48, blue: 0.29), in: Circle())
                        .overlay(Circle().stroke(.white.opacity(0.9), lineWidth: 2))
                        .offset(x: -6, y: 9)
                } else if model.resultCount > 0 && !hovered {
                    Circle().fill(companionBlue).frame(width: 10, height: 10)
                        .overlay(Circle().stroke(.white, lineWidth: 2)).offset(x: -12, y: 14)
                }
            }
            .scaleEffect(model.petScale)
            .frame(width: 108 * model.petScale, height: 108 * model.petScale)
            ZStack {
                Button { model.togglePanel() } label: {
                    HStack(spacing: 5 * labelScale) {
                        Circle().fill(model.connection == "connected" ? Color(red: 0.39, green: 0.64, blue: 0.52) : companionMuted).frame(width: 5 * labelScale, height: 5 * labelScale)
                        Text(model.pendingCount > 0 ? DesktopLanguage.text("等你一下", "Waiting for you") : model.resultCount > 0 ? DesktopLanguage.text("有新结果", "New results") : model.runningCount > 0 ? DesktopLanguage.text("正在处理", "Working") : model.connection == "connected" ? model.agentName : DesktopLanguage.text("连接中", "Connecting"))
                            .lineLimit(1)
                    }
                    .font(.system(size: 10 * labelScale, weight: .medium))
                    .foregroundStyle(.primary)
                    .padding(.horizontal, 10 * labelScale).padding(.vertical, 5 * labelScale)
                    .background(.thickMaterial, in: Capsule())
                    .overlay(Capsule().stroke(.primary.opacity(0.12), lineWidth: labelScale))
                }.buttonStyle(.plain).accessibilityLabel(model.bellActionTitle)
                .opacity(hovered || model.petLabelAutoHide || model.surface == .composer ? 0 : 1)
                .allowsHitTesting(!hovered && !model.petLabelAutoHide && model.surface != .composer)
                .accessibilityHidden(hovered || model.petLabelAutoHide || model.surface == .composer)
                if hovered && model.surface != .composer {
                    CompanionActions(model: model).scaleEffect(labelScale)
                }
            }.frame(height: 32 * labelScale)
        }
        .frame(width: model.petWindowSize.width, height: model.petWindowSize.height)
        .contentShape(Rectangle())
        .onHover { pointerInside = $0 }
        .task(id: pointerInside) {
            if !pointerInside && controlsHovered {
                do { try await Task.sleep(for: companionHoverExitDelay) } catch { return }
            }
            controlsHovered = pointerInside
        }
        .contextMenu { CompanionMenu(model: model) }
    }
}

private struct CompanionMenu: View {
    @ObservedObject var model: DesktopCompanion

    var body: some View {
        Button { model.open() } label: {
            Label(DesktopLanguage.openMainChat, systemImage: "arrow.up.right")
        }
        if !model.bellOpensMainChat {
            Button { model.togglePanel() } label: {
                Label(model.bellActionTitle, systemImage: "bell")
            }
        }
        Button { model.showUsage() } label: {
            Label(DesktopLanguage.text("查看剩余额度", "Usage"), systemImage: "chart.bar.fill")
        }
        Divider()
        if model.preview {
            Menu {
                Button(DesktopLanguage.text("安静陪伴", "Idle")) { model.setPreview("idle") }
                Button(DesktopLanguage.text("正在处理", "Working")) { model.setPreview("working") }
                Button(DesktopLanguage.text("需要你处理", "Needs your attention")) { model.setPreview("attention") }
                Button(DesktopLanguage.text("异常提醒", "Error")) { model.setPreview("failed") }
                Button(DesktopLanguage.text("有新结果", "New results")) { model.setPreview("result") }
                Button(DesktopLanguage.text("连接中断", "Offline")) { model.setPreview("offline") }
            } label: { Label(DesktopLanguage.text("外观预览", "Preview animations"), systemImage: "play") }
        }
        Menu {
            Button(model.isMuted ? DesktopLanguage.text("恢复提醒", "Resume notifications") : DesktopLanguage.text("安静一小时", "Mute for one hour")) { model.mute() }
            Toggle(DesktopLanguage.text("系统通知", "System notifications"), isOn: Binding(get: { model.notificationsEnabled }, set: { model.setNotifications($0) }))
            Toggle(DesktopLanguage.text("新结果提醒", "Notify about new results"), isOn: Binding(get: { model.resultNotificationsEnabled }, set: { model.setResultNotifications($0) }))
            Toggle(DesktopLanguage.text("桌宠气泡显示回复详情", "Show reply details in pet bubbles"), isOn: Binding(get: { model.showBubblePreviews }, set: { model.setBubblePreviews($0) }))
                .disabled(!model.canEditBubblePreviews)
            Toggle(DesktopLanguage.text("系统通知中显示内容预览", "Show previews in system notifications"), isOn: Binding(get: { model.showNotificationPreviews }, set: { model.setNotificationPreviews($0) }))
            Button(DesktopLanguage.text("管理宠物…", "Manage pets…")) { model.managePets() }
        } label: {
            Label(DesktopLanguage.text("桌宠设置", "Pet settings"), systemImage: "gearshape")
        }
        Button { model.togglePetVisibility() } label: {
            Label(model.petVisibilityMenuTitle, systemImage: model.petVisible ? "eye.slash" : "eye")
        }
    }
}

private struct CompanionStatus: View {
    let item: CompanionItem
    var body: some View {
        Image(systemName: item.symbol)
            .font(.system(size: 9, weight: .bold)).foregroundStyle(.white)
            .frame(width: 15, height: 15)
            .background(item.requiresAction ? Color.orange : Color.green, in: Circle())
            .accessibilityHidden(true)
    }
}

private struct CompanionExcerpt: View {
    let item: CompanionItem
    let title: String?
    let detail: String
    let lines: Int

    var body: some View {
        HStack(alignment: .top, spacing: 7) {
            CompanionStatus(item: item).padding(.top, 1)
            VStack(alignment: .leading, spacing: 1) {
                if let title {
                    Text(verbatim: title).fontWeight(.semibold).lineLimit(1)
                }
                Text(verbatim: detail)
                    .foregroundStyle(title == nil ? companionInk : Color.secondary)
                    .lineLimit(title == nil ? lines : lines - 1)
            }
            .font(.system(size: 13)).foregroundStyle(companionInk)
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

struct CompanionSpeechView: View {
    static let size = NSSize(width: 348, height: 74)

    static func frame(near pet: NSRect, in visibleFrame: NSRect) -> NSRect {
        let gap: CGFloat = 8
        let x = pet.midX - size.width / 2
        let y = pet.midY - size.height / 2
        let positions = [
            NSPoint(x: x, y: pet.maxY + gap),
            NSPoint(x: x, y: pet.minY - size.height - gap),
            NSPoint(x: pet.maxX + gap, y: y),
            NSPoint(x: pet.minX - size.width - gap, y: y),
        ]
        // Try all four sides after clamping. Give up the margin before covering the pet.
        for bounds in [visibleFrame.insetBy(dx: 12, dy: 12), visibleFrame] {
            guard bounds.width >= size.width, bounds.height >= size.height else { continue }
            for point in positions {
                let origin = NSPoint(
                    x: min(max(point.x, bounds.minX), bounds.maxX - size.width),
                    y: min(max(point.y, bounds.minY), bounds.maxY - size.height)
                )
                let bubble = NSRect(origin: origin, size: size)
                if !NSIntersectsRect(bubble, pet) { return bubble }
            }
        }
        // If no side fits, the corner farthest from the pet minimizes the overlap.
        let corner = NSPoint(
            x: pet.midX < visibleFrame.midX ? visibleFrame.maxX - size.width : visibleFrame.minX,
            y: pet.midY < visibleFrame.midY ? visibleFrame.maxY - size.height : visibleFrame.minY
        )
        return NSRect(origin: corner, size: size)
    }

    @ObservedObject var model: DesktopCompanion
    var body: some View {
        if let speech = model.speech {
            HStack(spacing: 4) {
                Button { model.openSpeech() } label: {
                    HStack(spacing: 5) {
                        CompanionExcerpt(item: speech.lead, title: speech.headline(previews: model.showBubblePreviews),
                            detail: speech.detail(previews: model.showBubblePreviews), lines: 2)
                        if let label = speech.groupLabel, model.showBubblePreviews && speech.lead.kind == "result" {
                            Text(String(speech.items.count)).font(.system(size: 11, weight: .semibold, design: .rounded))
                                .frame(minWidth: 20, minHeight: 20).background(companionInk.opacity(0.07), in: Capsule())
                                .accessibilityLabel(label)
                        }
                    }.frame(maxHeight: .infinity).contentShape(Rectangle())
                }.buttonStyle(.plain)
                Button { model.dismissSpeech() } label: {
                    Image(systemName: "xmark").font(.system(size: 11, weight: .medium)).frame(width: 26, height: 30)
                }.buttonStyle(.plain).foregroundStyle(.secondary)
                    .accessibilityLabel(DesktopLanguage.text("收起桌宠提醒", "Dismiss pet reminder"))
            }
            .foregroundStyle(companionInk)
            .padding(.leading, 15).padding(.trailing, 9)
            .background(Color(white: 0.988).opacity(0.98), in: RoundedRectangle(cornerRadius: 28))
            .overlay(RoundedRectangle(cornerRadius: 26).stroke(.white.opacity(0.85), lineWidth: 1))
            .background {
                if speech.items.count > 1 {
                    Capsule().fill(.white.opacity(0.92)).padding(.horizontal, 12).offset(y: 6)
                        .allowsHitTesting(false)
                }
            }
            .shadow(color: .black.opacity(0.13), radius: 5, y: 2)
            .padding(.horizontal, 9).padding(.top, 6).padding(.bottom, 12)
            .frame(width: Self.size.width, height: Self.size.height)
            .preferredColorScheme(.light)
            .onHover { model.speechHover($0) }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(DesktopLanguage.text("\(model.agentName) 的桌宠提醒", "Pet reminder from \(model.agentName)"))
        } else if let work = model.composingWork {
            Button { model.togglePanel() } label: {
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: model.showBubblePreviews && work.goalId != nil ? work.title : model.agentName)
                        .fontWeight(.semibold).foregroundStyle(companionInk)
                    Text(DesktopLanguage.text("正在处理", "Working")).foregroundStyle(.secondary)
                }
                .lineLimit(1).font(.system(size: 13))
                .padding(.horizontal, 16).frame(width: CompanionPanelView.composerSize.width, height: 56, alignment: .leading)
                .background(Color(white: 0.988).opacity(0.98), in: Capsule())
                .overlay(Capsule().strokeBorder(.white.opacity(0.9)))
            }
            .buttonStyle(.plain).preferredColorScheme(.light)
            .frame(width: Self.size.width, height: Self.size.height)
        }
    }
}

private struct CompanionResultRow: View {
    let item: CompanionItem
    let open: () -> Void
    @State private var hovered = false

    var body: some View {
        Button(action: open) {
            HStack(spacing: 6) {
                let text = item.replyExcerpt
                CompanionExcerpt(item: item, title: item.replyTitle,
                    detail: text.isEmpty ? DesktopLanguage.text("收到了新回复", "New reply") : text, lines: 3)
                Image(systemName: "arrow.up.right").font(.system(size: 10, weight: .medium))
                    .foregroundStyle(hovered ? companionBlue : companionMuted)
            }
            .padding(.horizontal, 16).padding(.vertical, 10)
            .frame(minHeight: 56)
            .background(Color(white: 0.988).opacity(0.98), in: RoundedRectangle(cornerRadius: 28))
            .overlay(RoundedRectangle(cornerRadius: 26).strokeBorder(hovered ? companionBlue.opacity(0.42) : .white.opacity(0.9)))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain).onHover { hovered = $0 }
        .accessibilityHint(DesktopLanguage.text("查看结果", "View result"))
    }
}

private struct CompanionActionRow: View {
    let item: CompanionItem
    @ObservedObject var model: DesktopCompanion
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { model.open(item) } label: {
                HStack(alignment: .top, spacing: 7) {
                    CompanionStatus(item: item).padding(.top, 1)
                    VStack(alignment: .leading, spacing: 6) {
                        if !item.isMainChat && item.displaySource != item.displayTitle {
                            Text(item.displaySource)
                                .font(.system(size: 10, weight: .medium)).foregroundStyle(companionMuted).lineLimit(1)
                        }
                        Text(item.displayTitle).font(.system(size: 13, weight: .medium)).foregroundStyle(companionInk).lineLimit(2)
                        if let context = model.confirmationContexts[item.key] {
                            Text(verbatim: context).font(.system(size: 12)).foregroundStyle(companionInk)
                                .fixedSize(horizontal: false, vertical: true)
                        } else {
                            Text(item.displaySummary).font(.system(size: 12)).foregroundStyle(companionMuted).lineSpacing(3).lineLimit(2)
                        }
                    }
                    Spacer(minLength: 0)
                }.contentShape(Rectangle())
            }.buttonStyle(.plain)
            HStack {
                Button { model.open(item) } label: {
                    HStack(spacing: 4) {
                        Text(item.kind == "approval" ? DesktopLanguage.text("查看请求", "Review request") : DesktopLanguage.text("查看详情", "View details"))
                        Image(systemName: "arrow.up.right").font(.system(size: 8, weight: .medium))
                    }.foregroundStyle(companionBlue)
                }
                Spacer()
                if model.submittedApprovals.contains(item.key) {
                    Text(DesktopLanguage.text("已提交", "Submitted")).foregroundStyle(companionMuted)
                } else if model.confirmationContexts[item.key] != nil {
                    Button(model.confirming == item.key ? DesktopLanguage.text("确认中…", "Approving…") : DesktopLanguage.text("确认一次", "Approve once")) {
                        model.confirmOnce(item)
                    }
                    .buttonStyle(.borderedProminent).controlSize(.small).tint(companionBlue)
                    .disabled(model.confirming != nil || model.connection != "connected" || model.confirmationFailures.contains(item.key))
                }
                if item.canDismiss {
                    Button(DesktopLanguage.text("不再提醒", "Dismiss reminder"), action: { model.dismissReminder(item) })
                        .foregroundStyle(companionMuted)
                        .help(DesktopLanguage.text("仅关闭这条提醒，执行记录仍保留在会话中。", "This dismisses the reminder. The session keeps the run record."))
                }
            }.buttonStyle(.plain).font(.system(size: 10, weight: .medium))
                .padding(.leading, 22).padding(.top, 2)
            if model.confirmationFailures.contains(item.key) {
                Text(DesktopLanguage.text("未能确认结果，请查看请求。", "Could not verify approval. Review the request."))
                    .font(.system(size: 11)).foregroundStyle(.red).padding(.leading, 22)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.white, in: RoundedRectangle(cornerRadius: 18))
        .overlay(RoundedRectangle(cornerRadius: 18).stroke(companionInk.opacity(0.045), lineWidth: 1))
    }
}
private struct CompanionComposer: View {
    @ObservedObject var chat: CompanionChat
    @ObservedObject var model: DesktopCompanion
    @FocusState private var chatFocused: Bool

    var body: some View {
        if let error = chat.error {
            Text(error.message)
                .font(.system(size: 11)).foregroundStyle(.brown)
                .padding(8).background(.white, in: RoundedRectangle(cornerRadius: 10))
        }
        HStack(spacing: 8) {
            Menu { CompanionMenu(model: model) } label: {
                Image(systemName: "plus")
                    .font(.system(size: 13, weight: .medium))
            }
            .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
            .frame(width: 24, height: 24)
            .background(companionInk.opacity(0.055), in: Circle())
            .accessibilityLabel(DesktopLanguage.text("更多操作", "More actions"))
            .accessibilityIdentifier("companion.tools")
            TextField(DesktopLanguage.text("和 \(model.agentName) 聊聊", "Chat with \(model.agentName)"), text: $chat.draft)
                .textFieldStyle(.plain)
                .focused($chatFocused)
                .onAppear { chatFocused = chat.canEdit }
                .disabled(!chat.canEdit)
                .onChange(of: chat.sending) { _, sending in
                    if !sending && model.panelIsKey { chatFocused = true }
                }
                .onSubmit { chat.send() }
            Button { chat.send() } label: {
                if chat.sending {
                    ProgressView().controlSize(.small).frame(width: 24, height: 24)
                } else {
                    Image(systemName: "arrow.up").font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(.white).frame(width: 24, height: 24)
                        .background(chat.canSend ? companionBlue : companionBlue.opacity(0.4), in: Circle())
                }
            }.disabled(!chat.canSend)
                .accessibilityLabel(DesktopLanguage.text("发送到主聊", "Send to Main Chat"))
        }
        .buttonStyle(.plain).font(.system(size: 13)).foregroundStyle(companionInk)
        .padding(.horizontal, 8).frame(height: CompanionPanelView.composerSize.height)
        .background(Color(white: 0.988), in: Capsule())
        .overlay(Capsule().strokeBorder(.white))
    }
}

struct CompanionPanelView: View {
    @ObservedObject var model: DesktopCompanion
    @State private var contentHeight: CGFloat = 0
    static let composerSize = NSSize(width: 330, height: 40)
    static let maxListHeight: CGFloat = 272

    // Use the same placements as AppKit. A shorter viewport can fit above
    // both windows even when the full list would have to cover the pet.
    static func listHeightLimit(near pet: NSRect, in screen: NSRect, avoiding bubble: NSRect?) -> CGFloat {
        func fits(_ height: CGFloat, avoidingPet: Bool) -> Bool {
            let size = NSSize(width: composerSize.width, height: height)
            let rect = frame(near: pet, size: size, in: screen, above: true, avoiding: bubble)
            return rect.height == height && bubble?.intersects(rect) != true && (!avoidingPet || !pet.intersects(rect))
        }
        if fits(maxListHeight, avoidingPet: true) { return maxListHeight }
        var low: CGFloat = 44, high = maxListHeight
        let avoidPet = fits(low, avoidingPet: true)
        // A giant pet may leave no usable row. Keep the reminder accessible.
        while low < high {
            let height = ceil((low + high) / 2)
            if fits(height, avoidingPet: avoidPet) { low = height }
            else { high = height - 1 }
        }
        return low == maxListHeight ? low : max(44, low - 4)
    }

    static func frame(near pet: NSRect, size: NSSize, in screen: NSRect,
                      above preferAbove: Bool = false, avoiding occupied: NSRect? = nil) -> NSRect {
        let safe = screen.insetBy(dx: 8, dy: 8)
        let width = min(safe.width, composerSize.width)
        let height = min(safe.height, max(composerSize.height, ceil(size.height)))
        let x = min(max(pet.midX - width / 2, safe.minX), safe.maxX - width)
        let below = pet.minY - height - 4
        let above = pet.maxY + 8
        let right = pet.maxX + 6, left = pet.minX - width - 6
        let y = min(max(pet.midY - height / 2, safe.minY), safe.maxY - height)
        var positions = [NSPoint(x: x, y: preferAbove ? above : below), NSPoint(x: x, y: preferAbove ? below : above)]
        if let occupied {
            positions.append(NSPoint(x: x, y: occupied.maxY + 4))
            positions.append(NSPoint(x: x, y: occupied.minY - height - 4))
        }
        positions += [NSPoint(x: right, y: y), NSPoint(x: left, y: y)]
        for point in positions {
            let rect = NSRect(origin: point, size: NSSize(width: width, height: height))
            if safe.contains(rect), !rect.intersects(pet), occupied?.intersects(rect) != true { return rect }
        }
        // A free rectangle can slide to the screen edge or the next obstacle.
        // If none fits, protect the reminder and its close button first.
        func overlap(_ frame: NSRect, _ other: NSRect) -> CGFloat {
            let hit = frame.intersection(other)
            return hit.width * hit.height
        }
        func cost(_ frame: NSRect) -> (CGFloat, CGFloat) {
            (occupied.map { overlap(frame, $0) } ?? 0, overlap(frame, pet))
        }
        var best = NSRect(x: safe.minX, y: safe.minY, width: width, height: height)
        let obstacles = [pet, occupied].compactMap { $0 }
        let xs = [safe.minX, safe.maxX - width] + obstacles.map { $0.maxX }
        let ys = [safe.minY, safe.maxY - height] + obstacles.map { $0.maxY }
        for left in xs where left <= safe.maxX - width && left >= safe.minX {
            for bottom in ys where bottom <= safe.maxY - height && bottom >= safe.minY {
                let candidate = NSRect(x: left, y: bottom, width: width, height: height)
                if cost(candidate) < cost(best) { best = candidate }
            }
        }
        return best
    }

    var body: some View {
        VStack(spacing: 6) {
            switch model.surface {
            case .composer:
                CompanionComposer(chat: model.chat, model: model)
            case .usage, .messages, .stack:
                ScrollView {
                    VStack(spacing: 6) {
                        if model.surface == .usage { CompanionUsageOverlay(usage: model.usage) }
                        else { messages }
                        if model.preview {
                            Text(DesktopLanguage.text("仅预览外观 · 示例事项", "Preview · Sample tasks"))
                                .font(.system(size: 10)).foregroundStyle(companionMuted)
                                .padding(.horizontal, 10).padding(.vertical, 4).background(.regularMaterial, in: Capsule())
                        }
                    }
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(height: min(max(44, contentHeight), model.listHeightLimit))
            case nil:
                EmptyView()
            }
        }
        .frame(width: Self.composerSize.width)
        .fixedSize(horizontal: false, vertical: true)
        .onGeometryChange(for: CGSize.self) { $0.size } action: { model.sizePanel($0) }
        .preferredColorScheme(.light)
        .onExitCommand { model.dismissPanel() }
    }

    private var messages: some View {
        VStack(alignment: .leading, spacing: 8) {
            let rows = model.panelItems
            if model.surface == .messages && !model.notificationError.isEmpty {
                Text(model.notificationError).font(.system(size: 11)).foregroundStyle(Color.brown)
                    .padding(8).background(.white, in: RoundedRectangle(cornerRadius: 10))
            }
            if model.noticeExpired {
                Text(DesktopLanguage.text("这条提醒已处理或已失效。", "This reminder was handled or has expired."))
                    .font(.system(size: 12)).foregroundStyle(companionMuted)
                    .padding(12).frame(maxWidth: .infinity).background(.white, in: Capsule())
            }
            if !model.noticeExpired && rows.isEmpty && (model.runningCount == 0 || model.connection != "connected") {
                VStack(spacing: 12) {
                    Image(systemName: model.connection == "offline" ? "wifi.slash" : model.runningCount > 0 ? "ellipsis" : "leaf")
                        .font(.system(size: 24, weight: .ultraLight)).foregroundStyle(companionBlue.opacity(0.65))
                    Text(model.connection == "offline" ? DesktopLanguage.text("正在尝试重新连接", "Reconnecting…") : model.connection == "signed-out" ? DesktopLanguage.text("打开主聊，登录你的账号", "Open Main Chat and sign in") : model.runningCount > 0 ? DesktopLanguage.text("正在处理 \(model.runningCount) 项工作", "Working on \(model.runningCount) tasks") : DesktopLanguage.text("此刻，没有需要操心的事", "Nothing needs your attention right now."))
                        .font(.system(size: 12)).foregroundStyle(companionInk)
                    if model.connection == "offline" {
                        Text(DesktopLanguage.text("已接纳工作的结果，请在恢复连接后核对。", "Check results for accepted work after reconnecting."))
                            .font(.system(size: 10)).foregroundStyle(companionMuted).multilineTextAlignment(.center)
                    } else if model.queuedCount > 0 {
                        Text(DesktopLanguage.text("还有 \(model.queuedCount) 项等待处理", "Queued tasks: \(model.queuedCount)"))
                            .font(.system(size: 10)).foregroundStyle(companionMuted)
                    }
                }
                .frame(maxWidth: .infinity).padding(14)
                .background(.white, in: RoundedRectangle(cornerRadius: 18))
            } else {
                ForEach(rows.filter(\.requiresAction)) { item in
                    CompanionActionRow(item: item, model: model)
                }
                ForEach(rows.filter { !$0.requiresAction }.reversed().sorted { $0.timestamp > $1.timestamp }) { item in
                    CompanionResultRow(item: item) { model.open(item) }
                }
            }
            if model.surface == .messages, model.connection == "connected", model.runningCount > 0 {
                VStack(alignment: .leading, spacing: 12) {
                    sectionLabel(DesktopLanguage.text("正在处理", "Working"), count: model.runningCount)
                    ForEach(model.activeWork) { work in
                        HStack(spacing: 8) {
                            if work.goalId != nil {
                                CompanionGoalIcon().stroke(companionInk, style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
                                    .frame(width: 18, height: 18).padding(4)
                                    .background(companionInk.opacity(0.05), in: Circle())
                            } else {
                                Image(systemName: "bubble.left").frame(width: 26, height: 26)
                            }
                            Text(work.goalId == nil ? DesktopLanguage.text("主聊", "Main Chat") : "Goal · \(work.title)")
                                .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                        }.font(.system(size: 12, weight: .medium)).foregroundStyle(companionInk)
                    }
                    if model.queuedCount > 0 {
                        Text(DesktopLanguage.text("还有 \(model.queuedCount) 项等待处理", "Queued tasks: \(model.queuedCount)")).font(.system(size: 10)).foregroundStyle(companionMuted)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding(15)
                .background(.white, in: RoundedRectangle(cornerRadius: 18))
            }
            if model.surface == .messages && model.resultCount > 0 {
                Button(DesktopLanguage.text("标为已读", "Mark as read")) { model.markResultsRead() }
                    .buttonStyle(.plain).font(.system(size: 11)).foregroundStyle(companionInk)
                    .padding(.horizontal, 12).padding(.vertical, 6).background(.white, in: Capsule())
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    private func sectionLabel(_ title: String, count: Int) -> some View {
        HStack(spacing: 6) {
            Text(title).font(.system(size: 10, weight: .medium)).foregroundStyle(companionMuted)
            Text("\(count)").font(.system(size: 9, weight: .medium, design: .rounded)).foregroundStyle(companionMuted.opacity(0.8))
        }
    }
}

private struct CompanionPetArtwork: View {
    @ObservedObject var pets: DesktopPets
    let state: CompanionSpriteState
    let eventKey: String?
    var onClick: () -> Void
    var onDoubleClick: (() -> Void)? = nil
    var onHover: (Bool) -> Void
    var body: some View {
        if let resource = pets.resource {
            CompanionSpriteArtwork(resource: resource, state: state, eventKey: eventKey, onClick: onClick, onDoubleClick: onDoubleClick, onHover: onHover)
        } else {
            Image(systemName: "pawprint").accessibilityLabel(DesktopLanguage.text("宠物无法加载", "Could not load pet")).help(pets.notice)
        }
    }
}
