import AppKit
import WebKit
import ImageIO
import UniformTypeIdentifiers

// The title bar follows the selected theme. WebKit must read the system
// appearance independently or prefers-color-scheme echoes the title bar.
class SystemAppearanceWebView: WKWebView {
    private var systemAppearance: NSKeyValueObservation?

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        systemAppearance = nil
        guard window != nil else { return }
        appearance = NSApp.effectiveAppearance
        systemAppearance = NSApp.observe(\.effectiveAppearance) { [weak self] _, _ in
            Task { @MainActor [weak self] in
                self?.appearance = NSApp.effectiveAppearance
            }
        }
    }
}

final class DesktopWebView: SystemAppearanceWebView {
    var previewImageData: Data?
    var savePreviewImage: (() -> Void)?
    @objc private func copyPreviewImage() {
        guard let data = previewImageData else { return }
        do { try DesktopAttachmentFile.copyImage(data) }
        catch {
            let alert = NSAlert()
            alert.messageText = DesktopLanguage.text("图片复制失败", "Could not copy the image")
            alert.informativeText = DesktopLanguage.text("请重新打开图片后再试。", "Open the image again and try again.")
            alert.addButton(withTitle: DesktopLanguage.text("关闭", "Close"))
            alert.runModal()
        }
    }
    @objc fileprivate func savePreviewImageFromMenu() { savePreviewImage?() }
    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        if previewImageData != nil {
            menu.removeAllItems()
            let copy = NSMenuItem(title: DesktopLanguage.text("复制图片", "Copy Image"), action: #selector(copyPreviewImage), keyEquivalent: "")
            copy.target = self
            menu.addItem(copy)
            let save = NSMenuItem(title: DesktopLanguage.text("另存为…", "Save As…"), action: #selector(savePreviewImageFromMenu), keyEquivalent: "")
            save.target = self
            menu.addItem(save)
            return
        }
        for item in menu.items where item.identifier?.rawValue == "WKMenuItemIdentifierReload" {
            menu.removeItem(item)
        }
    }
}

private final class ImagePreviewWindow: NSWindow {
    var gesture: ((NSEvent) -> Void)?
    var onClose: (() -> Void)?
    override func close() { super.close(); onClose?() }
    override func sendEvent(_ event: NSEvent) {
        if event.type == .keyDown && event.keyCode == 53 && attachedSheet == nil { close(); return }
        if event.type == .magnify || event.type == .scrollWheel {
            gesture?(event)
            return
        }
        super.sendEvent(event)
    }
}

@MainActor final class DesktopImagePreview: NSWindowController {
    init(data: Data, title: String, svg: Bool = false, onClose: @escaping () -> Void) throws {
        // SVG is rendered only as an image in the CSP-restricted preview.
        let mime = svg ? "image/svg+xml" : try DesktopAttachmentFile.image(data)
        let window = ImagePreviewWindow(contentRect: NSRect(x: 0, y: 0, width: 1000, height: 740), styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
        super.init(window: window)
        window.title = title
        window.onClose = onClose
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 440, height: 340)
        let web = DesktopWebView(frame: .zero)
        web.previewImageData = data
        web.savePreviewImage = { [weak self] in self?.save(data, title: title, mime: mime) }
        window.contentView = web
        // Handle native trackpad events before WebKit's page-zoom/scroll responders.
        window.gesture = { [weak web] event in
            guard let web else { return }
            let point = web.convert(event.locationInWindow, from: nil)
            let y = web.isFlipped ? point.y : web.bounds.height - point.y
            if event.type == .magnify {
                web.callAsyncJavaScript("zoomBy(factor, x, y)", arguments: ["factor": max(0.1, 1 + event.magnification), "x": point.x, "y": y], in: nil, in: .page, completionHandler: nil)
            } else if event.modifierFlags.contains(.control) || !event.hasPreciseScrollingDeltas {
                web.callAsyncJavaScript("zoomBy(factor, x, y)", arguments: ["factor": exp(event.scrollingDeltaY * 0.02), "x": point.x, "y": y], in: nil, in: .page, completionHandler: nil)
            } else {
                web.callAsyncJavaScript("panBy(x, y)", arguments: ["x": event.scrollingDeltaX, "y": event.scrollingDeltaY], in: nil, in: .page, completionHandler: nil)
            }
        }
        web.loadHTMLString("""
        <!doctype html><html lang="\(DesktopLanguage.languageTag)"><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
        <style>
        *{box-sizing:border-box}body{margin:0;overflow:hidden;background:#181a1d;color:#eceef1;font:13px -apple-system,sans-serif;user-select:none}
        #canvas{position:fixed;inset:0;overflow:hidden;cursor:grab;touch-action:none}#canvas.dragging{cursor:grabbing}
        img{position:absolute;left:50%;top:50%;max-width:none;transform-origin:center;pointer-events:none;will-change:transform}
        nav{position:fixed;bottom:22px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:3px;padding:5px 8px;border:1px solid #ffffff14;border-radius:12px;background:#292c30e8;box-shadow:0 6px 24px #0004;backdrop-filter:blur(16px)}
        button{height:30px;min-width:32px;padding:0 8px;border:0;border-radius:7px;background:none;color:inherit;font:inherit;cursor:pointer;display:grid;place-items:center}:focus{outline:none}button:is(:hover,:focus-visible){background:#ffffff12}#percent{min-width:56px;font-size:12px;font-variant-numeric:tabular-nums}
        .divider{height:16px;width:1px;background:#ffffff20;margin:0 4px}svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
        </style>
        <div id="canvas"><img id="image" alt="\(DesktopLanguage.text("图片预览", "Image preview"))" draggable="false" src="data:\(mime);base64,\(data.base64EncodedString())"></div>
        <nav aria-label="\(DesktopLanguage.text("图片缩放", "Image zoom"))">
        <button aria-label="\(DesktopLanguage.text("缩小", "Zoom out"))" title="\(DesktopLanguage.text("缩小", "Zoom out"))" onclick="zoomBy(0.8)"><svg viewBox="0 0 20 20"><path d="M4 10h12"/></svg></button>
        <button id="percent" aria-label="\(DesktopLanguage.text("原始大小", "Actual size"))" title="\(DesktopLanguage.text("原始大小（100%）", "Actual size (100%)"))" onclick="actual()">100%</button>
        <button aria-label="\(DesktopLanguage.text("放大", "Zoom in"))" title="\(DesktopLanguage.text("放大", "Zoom in"))" onclick="zoomBy(1.25)"><svg viewBox="0 0 20 20"><path d="M4 10h12M10 4v12"/></svg></button>
        <span class="divider"></span>
        <button aria-label="\(DesktopLanguage.text("适应窗口", "Fit to window"))" title="\(DesktopLanguage.text("适应窗口", "Fit to window"))" onclick="fit()"><svg viewBox="0 0 20 20"><path d="M7 3H3v4m10-4h4v4M3 13v4h4m10-4v4h-4"/></svg></button>
        </nav>
        <script>
        const img=document.getElementById('image'),canvas=document.getElementById('canvas'),percent=document.getElementById('percent');
        let scale=1,x=0,y=0,fitting=true,drag;
        function draw(){
          const boundX=(img.naturalWidth*scale+innerWidth)/2-48,boundY=(img.naturalHeight*scale+innerHeight)/2-48;
          x=Math.max(-boundX,Math.min(boundX,x));y=Math.max(-boundY,Math.min(boundY,y));
          img.style.transform=`translate(-50%,-50%) translate(${x}px,${y}px) scale(${scale})`;
          percent.textContent=Math.round(scale*100)+'%';
        }
        function fit(){if(!img.naturalWidth)return;fitting=true;scale=Math.min(1,(innerWidth-64)/img.naturalWidth,(innerHeight-112)/img.naturalHeight);x=0;y=-14;draw()}
        function actual(){fitting=false;scale=1;x=0;y=0;draw()}
        function zoomBy(factor,px=innerWidth/2,py=innerHeight/2){if(!img.naturalWidth)return;fitting=false;const next=Math.max(0.05,Math.min(8,scale*factor)),ratio=next/scale;x=(px-innerWidth/2)*(1-ratio)+x*ratio;y=(py-innerHeight/2)*(1-ratio)+y*ratio;scale=next;draw()}
        function panBy(dx,dy){fitting=false;x+=dx;y+=dy;draw()}
        img.onload=fit;window.onresize=()=>fitting?fit():draw();
        canvas.onpointerdown=e=>{if(e.button!==0)return;drag=[e.clientX,e.clientY];canvas.setPointerCapture(e.pointerId);canvas.classList.add('dragging')};
        canvas.onpointermove=e=>{if(!drag)return;panBy(e.clientX-drag[0],e.clientY-drag[1]);drag=[e.clientX,e.clientY]};
        canvas.onpointerup=canvas.onpointercancel=()=>{drag=undefined;canvas.classList.remove('dragging')};
        canvas.ondblclick=()=>fitting?actual():fit();
        document.onkeydown=e=>{if(e.key==='+'||e.key==='=')zoomBy(1.25);if(e.key==='-')zoomBy(.8);if(e.key==='0')fit()};
        </script></html>
        """, baseURL: nil)
        window.center()
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(web)
    }
    private func save(_ data: Data, title: String, mime: String) {
        guard let window, window.attachedSheet == nil else { return }
        let panel = NSSavePanel()
        panel.title = DesktopLanguage.text("另存图片", "Save Image")
        panel.prompt = DesktopLanguage.text("保存", "Save")
        panel.nameFieldStringValue = title
        if let type = UTType(mimeType: mime) { panel.allowedContentTypes = [type] }
        panel.beginSheetModal(for: window) { response in
            guard response == .OK, let url = panel.url else { return }
            do { try data.write(to: url, options: .atomic) }
            catch {
                let alert = NSAlert()
                alert.messageText = DesktopLanguage.text("图片保存失败", "Could not save the image")
                alert.informativeText = DesktopLanguage.text("请检查目标文件夹的写入权限后重试。", "Check that the destination folder is writable and try again.")
                alert.addButton(withTitle: DesktopLanguage.text("关闭", "Close"))
                alert.beginSheetModal(for: window)
            }
        }
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
}

enum DesktopAttachmentFile {
    static let limit = 20 * 1024 * 1024
    static func image(_ data: Data) throws -> String {
        guard data.count <= limit, let source = CGImageSourceCreateWithData(data as CFData, nil),
              let type = CGImageSourceGetType(source) as String?,
              let mime = UTType(type)?.preferredMIMEType,
              ["image/png", "image/jpeg", "image/gif", "image/webp"].contains(mime),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int,
              width > 0, height > 0, width <= 16000, height <= 16000, width * height <= 40_000_000 else {
            throw BridgeError(code: "invalid_image")
        }
        return mime
    }
    static func imageSource(_ data: Data, expectedMime: String? = nil) throws -> String {
        let mime = try image(data)
        if let expectedMime, expectedMime != mime { throw BridgeError(code: "invalid_image") }
        return "data:\(mime);base64,\(data.base64EncodedString())"
    }
    @MainActor static func copyImage(_ data: Data, to board: NSPasteboard = .general) throws {
        let mime = try image(data)
        guard let picture = NSImage(data: data), let tiff = picture.tiffRepresentation else {
            throw BridgeError(code: "invalid_image")
        }
        let item = NSPasteboardItem()
        item.setData(tiff, forType: .tiff)
        if mime == "image/gif" { item.setData(data, forType: NSPasteboard.PasteboardType("com.compuserve.gif")) }
        if mime == "image/png" { item.setData(data, forType: .png) }
        board.clearContents()
        guard board.writeObjects([item]) else { throw BridgeError(code: "clipboard_unavailable") }
    }
    static func read(_ url: URL, root: URL) throws -> Data {
        try read(url, roots: [root])
    }
    private static func canonicalURL(_ url: URL) -> URL? {
        // Foundation may shorten /private/var to /var, a symlink rejected by O_NOFOLLOW_ANY.
        guard let path = realpath(url.path, nil) else { return nil }
        defer { free(path) }
        return URL(fileURLWithFileSystemRepresentation: path, isDirectory: false, relativeTo: nil)
    }
    static func resolveAttachment(_ url: URL, id: String, workspace: URL) -> URL? {
        guard UUID(uuidString: id) != nil, let root = canonicalURL(workspace), let target = canonicalURL(url) else { return nil }
        let expected = root.appendingPathComponent(".hh-attachments").appendingPathComponent(id).appendingPathComponent(url.lastPathComponent)
        return target.path == expected.path ? target : nil
    }
    static func resolve(_ url: URL, within roots: [URL]) -> URL? {
        guard let target = canonicalURL(url) else { return nil }
        for root in roots {
            if let base = canonicalURL(root), target.path.hasPrefix(base.path + "/") { return target }
        }
        return nil
    }
    static func read(_ url: URL, roots: [URL]) throws -> Data {
        guard let target = resolve(url, within: roots) else { throw BridgeError(code: "image_outside_workspace") }
        return try readResolved(target)
    }
    static func readResolved(_ target: URL) throws -> Data {
        // Reject substitutions of any component after workspace resolution.
        let fd = Darwin.open(target.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW_ANY | O_NONBLOCK)
        guard fd >= 0 else { throw BridgeError(code: "file_outside_workspace") }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? handle.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_size <= limit else { throw BridgeError(code: "attachment_too_large") }
        let data = try handle.read(upToCount: limit + 1) ?? Data()
        guard data.count <= limit, data.count == info.st_size else { throw BridgeError(code: "attachment_too_large") }
        return data
    }
    static func save(_ data: Data, name: String, root: URL) throws -> [String: String] {
        guard data.count <= limit else { throw BridgeError(code: "attachment_too_large") }
        let safeName = URL(fileURLWithPath: name).lastPathComponent
        guard !safeName.isEmpty, safeName != ".", safeName != "..", !safeName.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { throw BridgeError(code: "invalid_request") }
        let parent = root.appendingPathComponent(".hh-attachments")
        guard parent.resolvingSymlinksInPath().path.hasPrefix(root.resolvingSymlinksInPath().path + "/") else { throw BridgeError(code: "attachment_outside_workspace") }
        let directory = parent.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        guard directory.resolvingSymlinksInPath().path.hasPrefix(root.resolvingSymlinksInPath().path + "/") else { throw BridgeError(code: "attachment_outside_workspace") }
        let target = directory.appendingPathComponent(safeName)
        try data.write(to: target, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: target.path)
        return ["path": target.path, "name": safeName, "kind": (try? image(data)) == nil ? "file" : "image"]
    }
}
