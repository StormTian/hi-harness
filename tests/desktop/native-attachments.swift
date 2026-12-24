import Foundation
import AppKit
import ImageIO
import WebKit

struct BridgeError: Error { let code: String }
@main struct AttachmentChecks {
    @MainActor static func main() async throws {
        let page = "/v1/chat/conversations/c-1?limit=200"
        for query in ["&paged=1", "&beforeSeq=201&paged=1", "&beforeMessageId=native%3A1%2Fabc&paged=1", "&paged=1&nativeCursor=abc%2B%3D"] {
            precondition(DesktopLocation.allowsPagedChat(verb: "GET", path: page + query))
            precondition(!DesktopLocation.allowsPagedChat(verb: "POST", path: page + query))
        }
        for path in ["/v1/chat/conversations/c-1?limit=201&paged=1", "/v1/chat/conversations/c-1/messages?limit=200&paged=1"] {
            precondition(!DesktopLocation.allowsPagedChat(verb: "GET", path: path))
        }
        for query in ["&paged=0", "&paged=1&paged=1", "&beforeSeq=0&paged=1", "&beforeSeq=1&paged=1&nativeCursor=a",
                      "&beforeMessageId=&paged=1", "&paged=1&nativeCursor=%ZZ", "&paged=1&nativeCursor=a#b", "&paged=1&nativeCursor=" + String(repeating: "a", count: 4097)] {
            precondition(!DesktopLocation.allowsPagedChat(verb: "GET", path: page + query))
        }
        let resource = "/v1/chat/conversations/c-1/messages/native%3A1%2Fabc%20%28%E5%9B%BE%29/inline-images/0"
        precondition(DesktopLocation.allowsChatImage(verb: "GET", path: resource))
        precondition(!DesktopLocation.allowsChatImage(verb: "POST", path: resource))
        let attachment = "/v1/chat/attachments/" + UUID().uuidString + "/content"
        precondition(DesktopLocation.allowsChatImage(verb: "GET", path: attachment))
        precondition(!DesktopLocation.allowsChatImage(verb: "POST", path: attachment))
        precondition(!DesktopLocation.allowsChatImage(verb: "GET", path: attachment + "?path=other"))
        precondition(!DesktopLocation.allowsChatImage(verb: "GET", path: "/v1/chat/attachments/not-an-id/content"))
        for invalid in ["file:///tmp/test.png", resource + "?path=other", resource + "0", resource + "/..",
                        resource.replacingOccurrences(of: "native%3A1%2Fabc%20%28%E5%9B%BE%29", with: ".."),
                        resource.replacingOccurrences(of: "native%3A1%2Fabc%20%28%E5%9B%BE%29", with: "%00")] {
            precondition(!DesktopLocation.allowsChatImage(verb: "GET", path: invalid))
        }
        let manager = FileManager.default
        let root = manager.temporaryDirectory.appendingPathComponent("hh-attachment-test-" + UUID().uuidString)
        let outside = root.appendingPathExtension("outside")
        try manager.createDirectory(at: root, withIntermediateDirectories: true)
        try manager.createDirectory(at: outside, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: root); try? manager.removeItem(at: outside) }
        let gif = Data(base64Encoded: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")!
        let saved = try DesktopAttachmentFile.save(gif, name: "动画 [1] #?.gif", root: root)
        precondition(saved["kind"] == "image")
        let stored = try DesktopAttachmentFile.read(URL(fileURLWithPath: saved["path"]!), root: root)
        let mime = try DesktopAttachmentFile.image(stored)
        precondition(stored == gif && mime == "image/gif")
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        try DesktopAttachmentFile.copyImage(gif, to: board)
        precondition(board.data(forType: NSPasteboard.PasteboardType("com.compuserve.gif")) == gif)
        precondition(board.data(forType: .tiff) != nil)
        do { try DesktopAttachmentFile.copyImage(Data("invalid".utf8), to: board); fatalError("expected rejection") } catch {}
        precondition(board.data(forType: NSPasteboard.PasteboardType("com.compuserve.gif")) == gif)
        let document = try DesktopAttachmentFile.save(Data("hello".utf8), name: "../notes.txt", root: root)
        precondition(document["name"] == "notes.txt" && document["kind"] == "file")
        func rejects(_ operation: () throws -> Void) {
            do { try operation(); fatalError("expected rejection") } catch {}
        }
        let source = try DesktopAttachmentFile.imageSource(stored, expectedMime: mime)
        precondition(source == "data:image/gif;base64," + gif.base64EncodedString())
        rejects { _ = try DesktopAttachmentFile.imageSource(stored, expectedMime: "image/png") }
        rejects { _ = try DesktopAttachmentFile.imageSource(Data("not an image".utf8), expectedMime: "image/png") }
        rejects { _ = try DesktopAttachmentFile.save(Data(repeating: 0, count: DesktopAttachmentFile.limit + 1), name: "large.bin", root: root) }
        rejects { _ = try DesktopAttachmentFile.save(Data(), name: "bad\nname", root: root) }
        let secret = outside.appendingPathComponent("outside.gif")
        try gif.write(to: secret)
        rejects { _ = try DesktopAttachmentFile.read(secret, root: root) }
        let link = root.appendingPathComponent("link.gif")
        try manager.createSymbolicLink(at: link, withDestinationURL: secret)
        rejects { _ = try DesktopAttachmentFile.read(link, root: root) }
        let report = URL(fileURLWithPath: document["path"]!)
        let id = report.deletingLastPathComponent().lastPathComponent
        precondition(DesktopAttachmentFile.resolveAttachment(report, id: id, workspace: root)?.resolvingSymlinksInPath() == report.resolvingSymlinksInPath())
        precondition(DesktopAttachmentFile.resolveAttachment(report, id: UUID().uuidString, workspace: root) == nil)
        precondition(DesktopAttachmentFile.resolveAttachment(report, id: id, workspace: outside) == nil)
        precondition(DesktopAttachmentFile.resolveAttachment(secret, id: id, workspace: root) == nil)
        let alias = report.deletingLastPathComponent().appendingPathComponent("alias")
        try manager.createSymbolicLink(at: alias, withDestinationURL: secret)
        precondition(DesktopAttachmentFile.resolveAttachment(alias, id: id, workspace: root) == nil)
        precondition(DesktopAttachmentFile.resolve(report, within: [root])?.resolvingSymlinksInPath() == report.resolvingSymlinksInPath())
        precondition(DesktopAttachmentFile.resolve(report, within: []) == nil)
        precondition(DesktopAttachmentFile.resolve(secret, within: [root]) == nil)
        precondition(DesktopAttachmentFile.resolve(link, within: [root]) == nil)
        let resolved = DesktopAttachmentFile.resolve(report, within: [root])!
        let original = try DesktopAttachmentFile.readResolved(resolved)
        precondition(original == Data("hello".utf8))
        rejects { _ = try DesktopAttachmentFile.readResolved(resolved.deletingLastPathComponent()) }
        try manager.removeItem(at: report)
        try manager.createSymbolicLink(at: report, withDestinationURL: secret)
        rejects { _ = try DesktopAttachmentFile.readResolved(resolved) }
        let folder = root.appendingPathComponent("folder")
        try manager.createDirectory(at: folder, withIntermediateDirectories: true)
        let nested = folder.appendingPathComponent(secret.lastPathComponent)
        try original.write(to: nested)
        let canonical = DesktopAttachmentFile.resolve(nested, within: [root])!
        try manager.removeItem(at: folder)
        try manager.createSymbolicLink(at: folder, withDestinationURL: outside)
        rejects { _ = try DesktopAttachmentFile.readResolved(canonical) }
        try manager.removeItem(at: root.appendingPathComponent(".hh-attachments"))
        try manager.createSymbolicLink(at: root.appendingPathComponent(".hh-attachments"), withDestinationURL: outside)
        rejects { _ = try DesktopAttachmentFile.save(gif, name: "escape.gif", root: root) }
        let outsideFiles = try manager.contentsOfDirectory(atPath: outside.path)
        precondition(outsideFiles == ["outside.gif"])
        let english = CommandLine.arguments.contains("en")
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.accessory)
        let preview = try DesktopImagePreview(data: gif, title: "preview.gif") {}
        defer { preview.close() }
        let window = preview.window!
        let web = window.contentView as! DesktopWebView
        let deadline = ContinuousClock.now + .seconds(10)
        while (try? await web.evaluateJavaScript("document.getElementById('image')?.naturalWidth === 1")) as? Bool != true {
            precondition(ContinuousClock.now < deadline, "image preview did not load")
            try await Task.sleep(for: .milliseconds(50))
        }
        // A manually themed title bar must not mask changes to the system appearance.
        let originalAppearance = NSApp.appearance
        defer { NSApp.appearance = originalAppearance }
        for dark in [false, true, false] {
            window.appearance = NSAppearance(named: dark ? .aqua : .darkAqua)
            NSApp.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            let until = ContinuousClock.now + .seconds(3)
            while (try await web.evaluateJavaScript("matchMedia('(prefers-color-scheme: dark)').matches") as? Bool) != dark {
                precondition(ContinuousClock.now < until, "WebKit followed the window instead of the system")
                try await Task.sleep(for: .milliseconds(30))
            }
        }
        let language = try await web.evaluateJavaScript("document.documentElement.lang") as? String
        precondition(language == (english ? "en" : "zh-CN"))
        let labels = try await web.evaluateJavaScript("[document.querySelector('img').alt, ...[...document.querySelectorAll('[aria-label]')].map(el => el.getAttribute('aria-label'))]") as! [String]
        precondition(labels == (english
            ? ["Image preview", "Image zoom", "Zoom out", "Actual size", "Zoom in", "Fit to window"]
            : ["图片预览", "图片缩放", "缩小", "原始大小", "放大", "适应窗口"]))
        let percent = try await web.evaluateJavaScript("document.querySelectorAll('nav button')[2].click(); document.getElementById('percent').textContent") as? String
        precondition(percent == "125%")
        let reset = try await web.evaluateJavaScript("document.getElementById('percent').click(); document.getElementById('percent').textContent") as? String
        precondition(reset == "100%")
        let menu = NSMenu()
        let event = NSEvent.mouseEvent(with: .rightMouseDown, location: .zero, modifierFlags: [],
            timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 0,
            clickCount: 1, pressure: 1)!
        web.willOpenMenu(menu, with: event)
        precondition(menu.items.map(\.title) == (english ? ["Copy Image", "Save As…"] : ["复制图片", "另存为…"]))
        print("native image preview \(language!): labels passed, zoom 125% → 100%, context menu \(menu.items.map(\.title).joined(separator: ", "))")
        print("attachments: original GIF bytes, file import, size limits and workspace containment passed")
    }
}
