import UIKit
import Capacitor
import UniformTypeIdentifiers

@objc(TriAtlasPlatformPlugin)
public class TriAtlasPlatformPlugin: CAPPlugin, CAPBridgedPlugin, UIDocumentPickerDelegate {
    public let identifier = "TriAtlasPlatformPlugin"
    public let jsName = "TriAtlasPlatform"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "saveTextFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveBinaryFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "shareText", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "copyText", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pickFile", returnType: CAPPluginReturnPromise),
    ]

    private var pendingPick: CAPPluginCall?
    private var pendingMaxBytes = 20 * 1024 * 1024

    private func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let window = scenes.flatMap { $0.windows }.first { $0.isKeyWindow } ?? scenes.first?.windows.first
        var controller = window?.rootViewController
        while let presented = controller?.presentedViewController {
            controller = presented
        }
        return controller
    }

    @objc func saveTextFile(_ call: CAPPluginCall) {
        let name = call.getString("name") ?? "tripatlas-export.txt"
        let mimeType = call.getString("mimeType") ?? "text/plain"
        let content = call.getString("content") ?? ""
        DispatchQueue.main.async {
            do {
                let documents = try FileManager.default.url(
                    for: .documentDirectory,
                    in: .userDomainMask,
                    appropriateFor: nil,
                    create: true
                )
                let exports = documents.appendingPathComponent("Exports", isDirectory: true)
                try FileManager.default.createDirectory(at: exports, withIntermediateDirectories: true)
                let safeName = name.replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "\\", with: "_")
                let target = exports.appendingPathComponent(safeName)
                try content.write(to: target, atomically: true, encoding: .utf8)
                guard let presenter = self.topViewController() else {
                    call.reject("无法显示系统分享面板")
                    return
                }
                let activity = UIActivityViewController(activityItems: [target], applicationActivities: nil)
                activity.popoverPresentationController?.sourceView = presenter.view
                presenter.present(activity, animated: true)
                call.resolve(["uri": target.absoluteString, "mimeType": mimeType])
            } catch {
                call.reject("保存文件失败：\(error.localizedDescription)")
            }
        }
    }

    @objc func saveBinaryFile(_ call: CAPPluginCall) {
        let name = call.getString("name") ?? "tripatlas.bin"
        let mimeType = call.getString("mimeType") ?? "application/octet-stream"
        guard let base64 = call.getString("base64"), let data = Data(base64Encoded: base64) else {
            call.reject("缺少或无法解析文件内容")
            return
        }
        DispatchQueue.main.async {
            do {
                let documents = try FileManager.default.url(
                    for: .documentDirectory,
                    in: .userDomainMask,
                    appropriateFor: nil,
                    create: true
                )
                let exports = documents.appendingPathComponent("Exports", isDirectory: true)
                try FileManager.default.createDirectory(at: exports, withIntermediateDirectories: true)
                let safeName = name.replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "\\", with: "_")
                let target = exports.appendingPathComponent(safeName)
                try data.write(to: target, options: .atomic)
                guard let presenter = self.topViewController() else {
                    call.reject("无法显示系统分享面板")
                    return
                }
                let activity = UIActivityViewController(activityItems: [target], applicationActivities: nil)
                activity.popoverPresentationController?.sourceView = presenter.view
                presenter.present(activity, animated: true)
                call.resolve(["uri": target.absoluteString, "mimeType": mimeType])
            } catch {
                call.reject("保存文件失败：\(error.localizedDescription)")
            }
        }
    }

    @objc func shareText(_ call: CAPPluginCall) {
        let title = call.getString("title") ?? "TripAtlas"
        let text = call.getString("text") ?? ""
        DispatchQueue.main.async {
            guard let presenter = self.topViewController() else {
                call.reject("无法显示系统分享面板")
                return
            }
            let activity = UIActivityViewController(activityItems: [title, text], applicationActivities: nil)
            activity.popoverPresentationController?.sourceView = presenter.view
            presenter.present(activity, animated: true)
            call.resolve()
        }
    }

    @objc func copyText(_ call: CAPPluginCall) {
        let text = call.getString("text") ?? ""
        UIPasteboard.general.string = text
        call.resolve()
    }

    @objc func pickFile(_ call: CAPPluginCall) {
        let maxBytes = max(1, call.getInt("maxBytes") ?? 20 * 1024 * 1024)
        DispatchQueue.main.async {
            guard self.pendingPick == nil else {
                call.reject("已有文件选择进行中")
                return
            }
            self.pendingPick = call
            self.pendingMaxBytes = min(maxBytes, 20 * 1024 * 1024)
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: [UTType.item], asCopy: true)
            picker.delegate = self
            picker.allowsMultipleSelection = false
            self.topViewController()?.present(picker, animated: true)
        }
    }

    public func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let call = pendingPick else { return }
        pendingPick = nil
        guard let url = urls.first else {
            call.resolve(["cancelled": true])
            return
        }
        let scoped = url.startAccessingSecurityScopedResource()
        defer {
            if scoped { url.stopAccessingSecurityScopedResource() }
        }
        do {
            let values = try url.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey])
            if let size = values.fileSize, size > pendingMaxBytes {
                call.reject("所选文件超过大小上限")
                return
            }
            let data = try Data(contentsOf: url)
            if data.count > pendingMaxBytes {
                call.reject("所选文件超过大小上限")
                return
            }
            let mime = values.contentType?.preferredMIMEType ?? "application/octet-stream"
            call.resolve([
                "cancelled": false,
                "name": url.lastPathComponent,
                "mimeType": mime,
                "size": data.count,
                "base64": data.base64EncodedString(),
            ])
        } catch {
            call.reject("读取所选文件失败：\(error.localizedDescription)")
        }
    }

    public func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        guard let call = pendingPick else { return }
        pendingPick = nil
        call.resolve(["cancelled": true])
    }
}
