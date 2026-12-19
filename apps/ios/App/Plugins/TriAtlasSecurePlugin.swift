import Foundation
import Security
import Capacitor

@objc(TriAtlasSecurePlugin)
public class TriAtlasSecurePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TriAtlasSecurePlugin"
    public let jsName = "TriAtlasSecure"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "get", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "set", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "remove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "keys", returnType: CAPPluginReturnPromise),
    ]

    private let service = "com.tripatlas.app.secure"
    private let queue = DispatchQueue(label: "com.tripatlas.secure")

    private func baseQuery() -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
        ]
    }

    private func read(key: String) -> String? {
        var query = baseQuery()
        query[kSecAttrAccount as String] = key
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    private func write(key: String, value: String) throws {
        let data = Data(value.utf8)
        var query = baseQuery()
        query[kSecAttrAccount as String] = key
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            let insert = query.merging(attributes) { _, new in new }
            let addStatus = SecItemAdd(insert as CFDictionary, nil)
            if addStatus != errSecSuccess {
                throw NSError(domain: NSOSStatusErrorDomain, code: Int(addStatus), userInfo: [NSLocalizedDescriptionKey: "安全存储写入失败"])
            }
        } else if status != errSecSuccess {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status), userInfo: [NSLocalizedDescriptionKey: "安全存储更新失败"])
        }
    }

    @objc func get(_ call: CAPPluginCall) {
        queue.async {
            let key = call.getString("key") ?? ""
            call.resolve(["value": self.read(key: key) ?? NSNull()])
        }
    }

    @objc func set(_ call: CAPPluginCall) {
        queue.async {
            let key = call.getString("key") ?? ""
            let value = call.getString("value") ?? ""
            do {
                try self.write(key: key, value: value)
                call.resolve()
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func remove(_ call: CAPPluginCall) {
        queue.async {
            let key = call.getString("key") ?? ""
            var query = self.baseQuery()
            query[kSecAttrAccount as String] = key
            SecItemDelete(query as CFDictionary)
            call.resolve()
        }
    }

    @objc func keys(_ call: CAPPluginCall) {
        queue.async {
            var query = self.baseQuery()
            query[kSecReturnAttributes as String] = true
            query[kSecMatchLimit as String] = kSecMatchLimitAll
            var result: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &result)
            var keys: [String] = []
            if status == errSecSuccess, let items = result as? [[String: Any]] {
                for item in items {
                    if let account = item[kSecAttrAccount as String] as? String {
                        keys.append(account)
                    }
                }
            }
            call.resolve(["keys": keys])
        }
    }
}
