import Foundation
import Capacitor
import SQLite3

private let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

@objc(TriAtlasSqlitePlugin)
public class TriAtlasSqlitePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TriAtlasSqlitePlugin"
    public let jsName = "TriAtlasSqlite"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "execute", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "query", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "databasePath", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "noBackupDir", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pruneBackupFiles", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "remove", returnType: CAPPluginReturnPromise),
    ]

    private let queue = DispatchQueue(label: "com.tripatlas.sqlite")
    private var handles: [String: OpaquePointer] = [:]

    private func databaseURL(_ name: String) throws -> URL {
        guard !name.isEmpty, name.range(of: "^[A-Za-z0-9_.-]{1,120}$", options: .regularExpression) != nil else {
            throw NSError(domain: "TriAtlasSqlite", code: 1, userInfo: [NSLocalizedDescriptionKey: "数据库名格式不正确"])
        }
        let base = try FileManager.default.url(
            for: .applicationSupportDirectory,
            in: .userDomainMask,
            appropriateFor: nil,
            create: true
        ).appendingPathComponent("triatlas/databases", isDirectory: true)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        return base.appendingPathComponent(name.hasSuffix(".db") ? name : "\(name).db")
    }

    private func openHandle(_ name: String) throws -> OpaquePointer {
        if let existing = handles[name] { return existing }
        let url = try databaseURL(name)
        var handle: OpaquePointer?
        if sqlite3_open_v2(url.path, &handle, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) != SQLITE_OK {
            let message = handle.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "无法打开数据库"
            if let handle { sqlite3_close(handle) }
            throw NSError(domain: "TriAtlasSqlite", code: 2, userInfo: [NSLocalizedDescriptionKey: message])
        }
        guard let opened = handle else {
            throw NSError(domain: "TriAtlasSqlite", code: 3, userInfo: [NSLocalizedDescriptionKey: "数据库句柄为空"])
        }
        sqlite3_busy_timeout(opened, 5_000)
        handles[name] = opened
        return opened
    }

    private func bind(_ stmt: OpaquePointer?, _ params: [Any]) {
        for (offset, value) in params.enumerated() {
            let index = Int32(offset + 1)
            if value is NSNull {
                sqlite3_bind_null(stmt, index)
            } else if let text = value as? String {
                sqlite3_bind_text(stmt, index, text, -1, SQLITE_TRANSIENT)
            } else if let number = value as? NSNumber {
                if CFGetTypeID(number) == CFBooleanGetTypeID() {
                    sqlite3_bind_int(stmt, index, number.boolValue ? 1 : 0)
                } else {
                    let doubleValue = number.doubleValue
                    if doubleValue.rounded() == doubleValue && abs(doubleValue) < 9_007_199_254_740_992 {
                        sqlite3_bind_int64(stmt, index, number.int64Value)
                    } else {
                        sqlite3_bind_double(stmt, index, doubleValue)
                    }
                }
            } else {
                sqlite3_bind_text(stmt, index, String(describing: value), -1, SQLITE_TRANSIENT)
            }
        }
    }

    private func errorMessage(_ db: OpaquePointer?) -> String {
        guard let db else { return "数据库不可用" }
        return String(cString: sqlite3_errmsg(db))
    }

    @objc func open(_ call: CAPPluginCall) {
        queue.async {
            do {
                let name = call.getString("name") ?? ""
                let url = try self.databaseURL(name)
                _ = try self.openHandle(name)
                call.resolve(["path": url.path])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        queue.async {
            let name = call.getString("name") ?? ""
            if let handle = self.handles.removeValue(forKey: name) {
                sqlite3_close(handle)
            }
            call.resolve()
        }
    }

    @objc func execute(_ call: CAPPluginCall) {
        queue.async {
            do {
                let name = call.getString("name") ?? ""
                let sql = call.getString("sql") ?? ""
                let params = call.getArray("params", JSValue.self)?.map { $0 as Any } ?? []
                let db = try self.openHandle(name)
                var stmt: OpaquePointer?
                if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) != SQLITE_OK {
                    throw NSError(domain: "TriAtlasSqlite", code: 4, userInfo: [NSLocalizedDescriptionKey: self.errorMessage(db)])
                }
                defer { sqlite3_finalize(stmt) }
                self.bind(stmt, params)
                let code = sqlite3_step(stmt)
                if code != SQLITE_DONE && code != SQLITE_ROW {
                    throw NSError(domain: "TriAtlasSqlite", code: 5, userInfo: [NSLocalizedDescriptionKey: self.errorMessage(db)])
                }
                call.resolve([
                    "changes": Int(sqlite3_changes(db)),
                    "lastInsertRowid": Int(sqlite3_last_insert_rowid(db)),
                ])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func query(_ call: CAPPluginCall) {
        queue.async {
            do {
                let name = call.getString("name") ?? ""
                let sql = call.getString("sql") ?? ""
                let params = call.getArray("params", JSValue.self)?.map { $0 as Any } ?? []
                let db = try self.openHandle(name)
                var stmt: OpaquePointer?
                if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) != SQLITE_OK {
                    throw NSError(domain: "TriAtlasSqlite", code: 4, userInfo: [NSLocalizedDescriptionKey: self.errorMessage(db)])
                }
                defer { sqlite3_finalize(stmt) }
                self.bind(stmt, params)
                var rows: [[String: Any]] = []
                let columnCount = sqlite3_column_count(stmt)
                while true {
                    let code = sqlite3_step(stmt)
                    if code == SQLITE_DONE { break }
                    if code != SQLITE_ROW {
                        throw NSError(domain: "TriAtlasSqlite", code: 5, userInfo: [NSLocalizedDescriptionKey: self.errorMessage(db)])
                    }
                    var row: [String: Any] = [:]
                    for index in 0..<columnCount {
                        let column = String(cString: sqlite3_column_name(stmt, index))
                        switch sqlite3_column_type(stmt, index) {
                        case SQLITE_INTEGER:
                            row[column] = Int(sqlite3_column_int64(stmt, index))
                        case SQLITE_FLOAT:
                            row[column] = sqlite3_column_double(stmt, index)
                        case SQLITE_TEXT:
                            row[column] = String(cString: sqlite3_column_text(stmt, index))
                        case SQLITE_BLOB:
                            if let bytes = sqlite3_column_blob(stmt, index) {
                                row[column] = Data(bytes: bytes, count: Int(sqlite3_column_bytes(stmt, index))).base64EncodedString()
                            } else {
                                row[column] = NSNull()
                            }
                        default:
                            row[column] = NSNull()
                        }
                    }
                    rows.append(row)
                }
                call.resolve(["rows": rows])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func databasePath(_ call: CAPPluginCall) {
        queue.async {
            let name = call.getString("name") ?? ""
            do {
                let url = try self.databaseURL(name)
                call.resolve(["path": url.path])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func noBackupDir(_ call: CAPPluginCall) {
        queue.async {
            do {
                let base = try FileManager.default.url(
                    for: .libraryDirectory,
                    in: .userDomainMask,
                    appropriateFor: nil,
                    create: true
                ).appendingPathComponent("NoBackup/triatlas", isDirectory: true)
                try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
                call.resolve(["path": base.path])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func pruneBackupFiles(_ call: CAPPluginCall) {
        queue.async {
            do {
                let prefix = call.getString("prefix") ?? ""
                let keep = max(1, call.getInt("keep") ?? 3)
                let base = try FileManager.default.url(
                    for: .libraryDirectory,
                    in: .userDomainMask,
                    appropriateFor: nil,
                    create: true
                ).appendingPathComponent("NoBackup/triatlas", isDirectory: true)
                let files = (try? FileManager.default.contentsOfDirectory(
                    at: base,
                    includingPropertiesForKeys: [.contentModificationDateKey],
                    options: [.skipsHiddenFiles]
                )) ?? []
                let matching = files.filter { $0.lastPathComponent.hasPrefix(prefix) }.sorted { left, right in
                    let l = (try? left.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                    let r = (try? right.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                    return l > r
                }
                var deleted = 0
                for file in matching.dropFirst(keep) {
                    if (try? FileManager.default.removeItem(at: file)) != nil { deleted += 1 }
                }
                call.resolve(["deleted": deleted])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func remove(_ call: CAPPluginCall) {
        queue.async {
            let name = call.getString("name") ?? ""
            do {
                if let handle = self.handles.removeValue(forKey: name) {
                    sqlite3_close(handle)
                }
                let url = try self.databaseURL(name)
                let fm = FileManager.default
                for suffix in ["", "-wal", "-shm", "-journal"] {
                    let target = URL(fileURLWithPath: url.path + suffix)
                    if fm.fileExists(atPath: target.path) {
                        try fm.removeItem(at: target)
                    }
                }
                call.resolve()
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }
}
