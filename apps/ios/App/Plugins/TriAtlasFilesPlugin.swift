import Foundation
import Capacitor

@objc(TriAtlasFilesPlugin)
public class TriAtlasFilesPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TriAtlasFilesPlugin"
    public let jsName = "TriAtlasFiles"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "put", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "get", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "delete", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listIds", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cleanupTemp", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "removeSpace", returnType: CAPPluginReturnPromise),
    ]

    private let maxBytes = 5 * 1024 * 1024
    private let safeId = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{1,80}$")

    private func isValidId(_ value: String) -> Bool {
        let range = NSRange(location: 0, length: value.utf16.count)
        return safeId.firstMatch(in: value, options: [], range: range) != nil
    }

    private func baseDir() throws -> URL {
        let appSupport = try FileManager.default.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        )
        let dir = appSupport.appendingPathComponent("triatlas/attachments", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func directory(spaceId: String?) throws -> URL {
        let base = try baseDir()
        guard let spaceId, !spaceId.isEmpty else { return base }
        guard isValidId(spaceId) else {
            throw NSError(domain: "TriAtlasFiles", code: 1, userInfo: [NSLocalizedDescriptionKey: "空间 ID 格式不正确"])
        }
        let dir = base.appendingPathComponent(spaceId, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func fileURL(spaceId: String?, id: String) throws -> URL {
        guard isValidId(id) else {
            throw NSError(domain: "TriAtlasFiles", code: 2, userInfo: [NSLocalizedDescriptionKey: "附件 ID 格式不正确"])
        }
        return try directory(spaceId: spaceId).appendingPathComponent(id)
    }

    private func isTempName(_ name: String) -> Bool {
        let lower = name.lowercased()
        return lower.hasSuffix(".tmp") || lower.hasSuffix(".partial") || lower.contains(".tmp-")
    }

    @objc func put(_ call: CAPPluginCall) {
        guard let id = call.getString("id"), let base64 = call.getString("base64"), let data = Data(base64Encoded: base64) else {
            call.reject("缺少附件内容")
            return
        }
        if data.isEmpty {
            call.reject("附件内容为空")
            return
        }
        if data.count > maxBytes {
            call.reject("附件不能超过 5 MB")
            return
        }
        do {
            let target = try fileURL(spaceId: call.getString("spaceId"), id: id)
            let temp = target.deletingLastPathComponent().appendingPathComponent("\(id).\(UUID().uuidString).tmp")
            try data.write(to: temp, options: .atomic)
            if FileManager.default.fileExists(atPath: target.path) {
                try FileManager.default.removeItem(at: target)
            }
            try FileManager.default.moveItem(at: temp, to: target)
            call.resolve()
        } catch {
            call.reject("附件保存失败：\(error.localizedDescription)")
        }
    }

    @objc func get(_ call: CAPPluginCall) {
        do {
            let id = call.getString("id") ?? ""
            let file = try fileURL(spaceId: call.getString("spaceId"), id: id)
            guard FileManager.default.fileExists(atPath: file.path) else {
                call.resolve(["base64": NSNull()])
                return
            }
            let data = try Data(contentsOf: file)
            if data.count > maxBytes {
                call.reject("附件文件超过大小上限")
                return
            }
            call.resolve(["base64": data.base64EncodedString()])
        } catch {
            call.reject("附件读取失败：\(error.localizedDescription)")
        }
    }

    @objc func delete(_ call: CAPPluginCall) {
        do {
            let id = call.getString("id") ?? ""
            let file = try fileURL(spaceId: call.getString("spaceId"), id: id)
            if FileManager.default.fileExists(atPath: file.path) {
                try FileManager.default.removeItem(at: file)
            }
            call.resolve()
        } catch {
            call.reject("附件删除失败：\(error.localizedDescription)")
        }
    }

    @objc func listIds(_ call: CAPPluginCall) {
        do {
            let dir = try directory(spaceId: call.getString("spaceId"))
            let files = try FileManager.default.contentsOfDirectory(atPath: dir.path)
            let ids = files.filter { isValidId($0) }
            call.resolve(["ids": ids])
        } catch {
            call.reject("附件列表读取失败：\(error.localizedDescription)")
        }
    }

    @objc func cleanupTemp(_ call: CAPPluginCall) {
        do {
            let dir = try directory(spaceId: call.getString("spaceId"))
            var removed = 0
            for name in try FileManager.default.contentsOfDirectory(atPath: dir.path) where isTempName(name) {
                try? FileManager.default.removeItem(at: dir.appendingPathComponent(name))
                removed += 1
            }
            call.resolve(["removed": removed])
        } catch {
            call.reject("临时附件清理失败：\(error.localizedDescription)")
        }
    }

    @objc func removeSpace(_ call: CAPPluginCall) {
        do {
            let spaceId = call.getString("spaceId") ?? ""
            guard isValidId(spaceId) else {
                call.reject("空间 ID 格式不正确")
                return
            }
            let dir = try baseDir().appendingPathComponent(spaceId, isDirectory: true)
            if FileManager.default.fileExists(atPath: dir.path) {
                try FileManager.default.removeItem(at: dir)
            }
            call.resolve()
        } catch {
            call.reject("空间附件清理失败：\(error.localizedDescription)")
        }
    }
}
