import AppKit
import SwiftUI

let companionHoverExitDelay: Duration = .milliseconds(250)

private typealias SpritePose = (cell: Int, deadline: Double?)

// Keep a brief work run visible for a complete gesture; urgent states still interrupt immediately.
struct CompanionSpritePlayback {
    let definition: PetDefinition
    private(set) var state: CompanionSpriteState = .idle
    private(set) var started: Double
    private var eventKey: String?
    private var requested: CompanionSpriteState = .idle
    private var greetingStarted: Double?
    private var lookResumesAt = 0.0
    private var lookFrame: Int?
    private var forwardStarted: Double?
    private let forwardClip: PetClip?
    private var choices = PetMotionChoices()
    private(set) var currentClip: PetClip
    private var greetingClip: PetClip?
    init(definition: PetDefinition, forwardClip: PetClip? = nil, at now: Double) {
        self.definition = definition; self.forwardClip = forwardClip; started = now
        currentClip = choices.choose(.idle, definition: definition, at: now)
    }
    mutating func choose(_ state: CompanionSpriteState, at now: Double) -> PetClip {
        choices.choose(state, definition: definition, at: now)
    }
    mutating func setState(_ state: CompanionSpriteState, eventKey: String? = nil, at now: Double) {
        requested = state
        if self.state == state {
            if self.eventKey != eventKey {
                currentClip = choose(state, at: now)
                started = now
            }
            self.eventKey = eventKey
            return
        }
        self.eventKey = eventKey
        if state == .working || state == .waiting || state == .failed || state == .sleeping {
            greetingStarted = nil; lookResumesAt = now
        }
        stopLooking()
        if self.state == .working, state != .waiting, state != .failed,
           now - started < currentClip.duration { return }
        self.state = state; started = now; currentClip = choose(state, at: now)
    }
    mutating func greet(at now: Double) {
        guard now >= lookResumesAt else { return }
        greetingStarted = now
        let clip = choose(.waving, at: now)
        greetingClip = clip
        lookResumesAt = now + clip.duration + 0.25
    }
    @discardableResult mutating func look(at offset: CGPoint, at now: Double) -> Bool {
        let frame: Int?
        let centered = definition.lookDirections == nil || hypot(offset.x, offset.y) < 12
        if centered {
            frame = definition.forwardCell
        } else if let directions = definition.lookDirections {
            let angle = atan2(offset.x, offset.y) + 2 * .pi
            frame = directions[Int((angle / (2 * .pi) * 16).rounded()) % 16]
        } else {
            frame = nil
        }
        let animated = centered && forwardClip != nil
        guard lookFrame != frame || (forwardStarted != nil) != animated else { return false }
        lookFrame = frame
        forwardStarted = animated ? now : nil
        return true
    }
    mutating func stopLooking() { lookFrame = nil; forwardStarted = nil }
    mutating func frame(at now: Double) -> Int { pose(at: now).cell }

    fileprivate mutating func advanceState(at now: Double) -> Double? {
        guard state != requested else { return nil }
        let deadline = started + currentClip.duration
        if now < deadline { return deadline }
        state = requested; started = now; stopLooking(); currentClip = choose(state, at: now)
        return nil
    }

    fileprivate mutating func pose(at now: Double) -> SpritePose {
        let stateDeadline = advanceState(at: now)
        let visible: SpritePose
        if let greetingStarted, let greetingClip, now - greetingStarted < greetingClip.duration {
            let pose = Self.pose(definition, clip: greetingClip, started: greetingStarted, at: now)
            visible = (pose.cell, min(pose.deadline ?? .infinity, greetingStarted + greetingClip.duration))
        } else if now < lookResumesAt {
            visible = (definition.posterFrame, lookResumesAt)
        } else {
            greetingStarted = nil
            if let forwardClip, let forwardStarted {
                visible = Self.pose(definition, clip: forwardClip, started: forwardStarted, at: now)
            } else if let lookFrame { visible = (lookFrame, nil) }
            else { visible = Self.pose(definition, clip: currentClip, started: started, at: now) }
        }
        if let stateDeadline { return (visible.cell, min(visible.deadline ?? .infinity, stateDeadline)) }
        return visible
    }

    fileprivate static func pose(_ definition: PetDefinition, clip: PetClip, started: Double, at now: Double) -> SpritePose {
        let pose = clip.pose(at: now - started)
        return (definition.cell(pose.frame, in: clip), pose.delay.map { now + $0 })
    }
}

final class CompanionSpriteView: NSView {
    var onClick: (() -> Void)?
    var onDoubleClick: (() -> Void)?
    var onHover: ((Bool) -> Void)?
    private var pendingHoverExit: Task<Void, Never>?
    private var pendingClick: Task<Void, Never>?
    private var resource: PetResource
    private var playback: CompanionSpritePlayback
    private var dragClip: PetClip?
    private var dragStarted = 0.0
    private var displayedCell: Int?
    private var spriteState: CompanionSpriteState = .idle
    private var spriteEventKey: String?
    private var occlusionObserver: NSObjectProtocol?
    private var pressed = false
    private var hovered = false
    private var start: NSPoint?
    private var windowOrigin: NSPoint?
    private var dragged = false
    private var dragRight = true
    private var timer: Timer?
    private var tracking: NSTrackingArea?
    private var observers: [NSObjectProtocol] = []
    private func updateAccessibilityText() {
        let text = resource.item.localizedText(for: DesktopLanguage.languageTag)
        setAccessibilityLabel(DesktopLanguage.text("\(text.name)，点击互动，拖动调整位置", "\(text.name), click to interact or drag to move"))
        setAccessibilityHelp(text.description)
    }
    private var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    init(frame: NSRect, resource: PetResource) {
        self.resource = resource
        playback = CompanionSpritePlayback(definition: resource.definition, forwardClip: resource.forwardClip, at: ProcessInfo.processInfo.systemUptime)
        super.init(frame: frame)
        wantsLayer = true
        layerContentsRedrawPolicy = .onSetNeedsDisplay
        setAccessibilityElement(true); setAccessibilityRole(.button)
        updateAccessibilityText()
        observers.append(NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil, queue: .main) { [weak self] _ in self?.updatePlayback(forceRedraw: true) })
    }
    required init?(coder: NSCoder) { fatalError("CompanionSpriteView is created programmatically") }
    deinit {
        pendingHoverExit?.cancel()
        timer?.invalidate()
        if let occlusionObserver { NotificationCenter.default.removeObserver(occlusionObserver) }
        for observer in observers {
            NotificationCenter.default.removeObserver(observer)
            NSWorkspace.shared.notificationCenter.removeObserver(observer)
        }
    }
    override var mouseDownCanMoveWindow: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if let occlusionObserver { NotificationCenter.default.removeObserver(occlusionObserver) }
        occlusionObserver = nil
        if let window {
            window.acceptsMouseMovedEvents = true
            occlusionObserver = NotificationCenter.default.addObserver(forName: NSWindow.didChangeOcclusionStateNotification, object: window, queue: .main) { [weak self] _ in self?.updatePlayback() }
        }
        if window == nil {
            pendingHoverExit?.cancel(); pendingHoverExit = nil
            hovered = false; playback.stopLooking()
        }
        updatePlayback(forceRedraw: true)
    }
    private func updatePlayback(forceRedraw: Bool = false) {
        timer?.invalidate(); timer = nil
        let now = ProcessInfo.processInfo.systemUptime
        let pose = currentPose(at: now)
        if forceRedraw || pose.cell != displayedCell {
            displayedCell = pose.cell
            needsDisplay = true
        }
        guard window?.isVisible == true, window?.occlusionState.contains(.visible) == true,
              let deadline = pose.deadline else { return }
        let delay = max(0.001, deadline - now)
        let timer = Timer(timeInterval: delay, repeats: false) { [weak self] _ in
            self?.updatePlayback()
        }
        timer.tolerance = Self.timerTolerance(for: delay, state: playback.state)
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }
    static func timerTolerance(for delay: TimeInterval, state: CompanionSpriteState) -> TimeInterval {
        let clamped = max(0.001, delay)
        switch state {
        case .idle, .sleeping:
            return min(0.1, max(0.015, clamped * 0.1))
        default:
            return min(0.01, clamped * 0.1)
        }
    }
    func setResource(_ resource: PetResource) {
        guard self.resource.item.key != resource.item.key else { return }
        self.resource = resource
        let now = ProcessInfo.processInfo.systemUptime
        playback = CompanionSpritePlayback(definition: resource.definition, forwardClip: resource.forwardClip, at: now)
        playback.setState(spriteState, eventKey: spriteEventKey, at: now)
        dragged = false; pressed = false
        updateAccessibilityText()
        updatePlayback(forceRedraw: true)
    }
    func setState(_ state: CompanionSpriteState, eventKey: String? = nil) {
        guard state != spriteState || eventKey != spriteEventKey else { return }
        spriteState = state; spriteEventKey = eventKey
        playback.setState(state, eventKey: eventKey, at: ProcessInfo.processInfo.systemUptime)
        updatePlayback()
    }
    private func currentPose(at now: Double) -> SpritePose {
        if reduceMotion {
            let deadline = playback.advanceState(at: now)
            let cell = playback.state == .sleeping ? resource.definition.cell(playback.currentClip.frames[0], in: playback.currentClip) : resource.definition.posterFrame
            return (cell, deadline)
        }
        if dragged, let dragClip {
            return CompanionSpritePlayback.pose(resource.definition, clip: dragClip, started: dragStarted, at: now)
        }
        return playback.pose(at: now)
    }
    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        // A new transparent pose must erase the previous silhouette in the backing layer.
        NSGraphicsContext.current!.cgContext.clear(bounds)
        let cell = displayedCell ?? currentPose(at: ProcessInfo.processInfo.systemUptime).cell
        let scale: CGFloat = reduceMotion ? 1 : pressed ? 0.98 : hovered ? 1.025 : 1
        let ratio = CGFloat(resource.definition.frameWidth) / CGFloat(resource.definition.frameHeight)
        let height = min(bounds.height, bounds.width / ratio) * scale, width = height * ratio
        let rect = NSRect(x: bounds.midX - width / 2, y: bounds.midY - height / 2, width: width, height: height)
        NSGraphicsContext.current?.imageInterpolation = .high
        resource.cells[cell].draw(in: rect)
    }
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        // inVisibleRect follows layout changes itself; replacing it synthesizes extra enter events.
        guard tracking == nil else { return }
        let area = NSTrackingArea(rect: bounds, options: [.activeAlways, .inVisibleRect, .mouseEnteredAndExited, .mouseMoved], owner: self)
        addTrackingArea(area); tracking = area
    }
    override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
    override func mouseEntered(with event: NSEvent) {
        pendingHoverExit?.cancel(); pendingHoverExit = nil
        if !hovered {
            hovered = true; onHover?(true); updatePlayback(forceRedraw: true)
        }
        mouseMoved(with: event)
    }
    override func mouseMoved(with event: NSEvent) {
        guard !reduceMotion else { return }
        let point = convert(event.locationInWindow, from: nil)
        let offset = CGPoint(x: point.x - bounds.midX, y: point.y - bounds.midY)
        if playback.look(at: offset, at: ProcessInfo.processInfo.systemUptime) { updatePlayback() }
    }
    override func mouseExited(with event: NSEvent) {
        guard hovered, pendingHoverExit == nil else { return }
        pendingHoverExit = Task { [weak self] in
            do { try await Task.sleep(for: companionHoverExitDelay) } catch { return }
            guard let self else { return }
            pendingHoverExit = nil
            hovered = false; playback.stopLooking(); onHover?(false); updatePlayback(forceRedraw: true)
        }
    }
    override func mouseDown(with event: NSEvent) {
        pendingClick?.cancel(); pendingClick = nil
        start = NSEvent.mouseLocation; windowOrigin = window?.frame.origin; dragged = false; pressed = true; updatePlayback(forceRedraw: true)
    }
    override func mouseDragged(with event: NSEvent) {
        guard let start, let windowOrigin else { return }
        let delta = NSPoint(x: NSEvent.mouseLocation.x - start.x, y: NSEvent.mouseLocation.y - start.y)
        if abs(delta.x) + abs(delta.y) > 4 {
            let startsClip = !dragged || dragRight != (delta.x >= 0)
            if startsClip {
                dragStarted = ProcessInfo.processInfo.systemUptime
                dragClip = playback.choose(delta.x >= 0 ? .right : .left, at: dragStarted)
            }
            dragged = true; dragRight = delta.x >= 0
            window?.setFrameOrigin(NSPoint(x: windowOrigin.x + delta.x, y: windowOrigin.y + delta.y))
            if startsClip { updatePlayback() }
        }
    }
    override func mouseUp(with event: NSEvent) {
        guard start != nil else { return }
        let wasDragged = dragged
        start = nil; windowOrigin = nil; pressed = false; dragged = false
        if !wasDragged { playback.greet(at: ProcessInfo.processInfo.systemUptime) }
        updatePlayback(forceRedraw: true)
        guard !wasDragged else { return }
        guard let onDoubleClick else { onClick?(); return }
        switch event.clickCount {
        case 1:
            // Resolve a double-click before showing the panel, which can cover the pet.
            pendingClick = Task { [weak self] in
                do { try await Task.sleep(for: .seconds(NSEvent.doubleClickInterval)) } catch { return }
                guard let self else { return }
                self.pendingClick = nil
                if self.window?.isVisible == true { self.onClick?() }
            }
        case 2: onDoubleClick()
        default: break
        }
    }
    override func accessibilityPerformPress() -> Bool {
        pendingClick?.cancel(); pendingClick = nil
        playback.greet(at: ProcessInfo.processInfo.systemUptime); updatePlayback()
        onClick?()
        return true
    }
}

struct CompanionSpriteArtwork: NSViewRepresentable {
    let resource: PetResource
    let state: CompanionSpriteState
    let eventKey: String?
    var onClick: () -> Void
    var onDoubleClick: (() -> Void)?
    var onHover: (Bool) -> Void
    func makeNSView(context: Context) -> CompanionSpriteView { CompanionSpriteView(frame: .zero, resource: resource) }
    func updateNSView(_ view: CompanionSpriteView, context: Context) {
        view.setResource(resource); view.onClick = onClick; view.onDoubleClick = onDoubleClick; view.onHover = onHover; view.setState(state, eventKey: eventKey)
    }
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: CompanionSpriteView, context: Context) -> CGSize? { proposal.replacingUnspecifiedDimensions(by: CGSize(width: 108, height: 108)) }
}
