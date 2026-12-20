import Foundation
import Capacitor

@objc(TriAtlasSyncHttpPlugin)
public class TriAtlasSyncHttpPlugin: CAPPlugin, CAPBridgedPlugin, URLSessionDataDelegate, URLSessionTaskDelegate {
    public let identifier = "TriAtlasSyncHttpPlugin"
    public let jsName = "TriAtlasSyncHttp"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "request", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancel", returnType: CAPPluginReturnPromise),
    ]

    private var session: URLSession!
    private let lock = NSLock()
    private var pending: [String: PendingRequest] = [:]

    private final class PendingRequest {
        let call: CAPPluginCall
        let maxBytes: Int
        let responseBinary: Bool
        var data = Data()
        var response: HTTPURLResponse?
        var tooLarge = false

        init(call: CAPPluginCall, maxBytes: Int, responseBinary: Bool) {
            self.call = call
            self.maxBytes = maxBytes
            self.responseBinary = responseBinary
        }
    }

    override public func load() {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpMaximumConnectionsPerHost = 4
        session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }

    private func isLoopback(_ host: String) -> Bool {
        let lower = host.lowercased()
        return lower == "localhost" || lower == "127.0.0.1" || lower == "::1" || lower == "[::1]"
    }

    @objc func request(_ call: CAPPluginCall) {
        guard let requestId = call.getString("requestId"), let rawUrl = call.getString("url"), let url = URL(string: rawUrl) else {
            call.reject("同步请求参数不完整")
            return
        }
        let allowInsecure = call.getBool("allowInsecureLocalhost") ?? false
        guard let scheme = url.scheme?.lowercased(), let host = url.host else {
            call.reject("同步请求地址不合法")
            return
        }
        if scheme != "https" && !(scheme == "http" && allowInsecure && isLoopback(host)) {
            call.reject("同步请求必须使用 HTTPS（仅调试时允许本机 localhost）")
            return
        }
        let method = call.getString("method") ?? "GET"
        let timeoutMs = call.getInt("timeoutMs") ?? 30_000
        let maxBytes = max(1, call.getInt("maxResponseBytes") ?? 4 * 1024 * 1024)
        let responseBinary = call.getBool("responseBinary") ?? false
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = max(1, Double(timeoutMs) / 1000.0)
        let headers = call.getObject("headers") ?? [:]
        for (key, value) in headers {
            if let text = value as? String {
                request.setValue(text, forHTTPHeaderField: key)
            }
        }
        if let bodyBase64 = call.getString("bodyBase64") {
            request.httpBody = Data(base64Encoded: bodyBase64)
        }
        let task = session.dataTask(with: request)
        lock.lock()
        pending[requestId] = PendingRequest(call: call, maxBytes: maxBytes, responseBinary: responseBinary)
        lock.unlock()
        task.taskDescription = requestId
        task.resume()
    }

    @objc func cancel(_ call: CAPPluginCall) {
        let requestId = call.getString("requestId") ?? ""
        session.getAllTasks { tasks in
            for task in tasks where task.taskDescription == requestId {
                task.cancel()
            }
        }
        call.resolve()
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        // 禁止跟随重定向，避免鉴权头被转发到其他来源。
        let requestId = task.taskDescription ?? ""
        lock.lock()
        let entry = pending.removeValue(forKey: requestId)
        lock.unlock()
        entry?.call.reject("服务器重定向已经被拒绝", "REDIRECT_BLOCKED")
        completionHandler(nil)
    }

    public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        let requestId = dataTask.taskDescription ?? ""
        lock.lock()
        let entry = pending[requestId]
        lock.unlock()
        if let entry, let http = response as? HTTPURLResponse {
            entry.response = http
            if http.expectedContentLength > 0 && http.expectedContentLength > Int64(entry.maxBytes) {
                entry.tooLarge = true
                completionHandler(.cancel)
                return
            }
        }
        completionHandler(.allow)
    }

    public func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let requestId = dataTask.taskDescription ?? ""
        lock.lock()
        let entry = pending[requestId]
        lock.unlock()
        guard let entry, !entry.tooLarge else { return }
        entry.data.append(data)
        if entry.data.count > entry.maxBytes {
            entry.tooLarge = true
            dataTask.cancel()
        }
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        let requestId = task.taskDescription ?? ""
        lock.lock()
        let entry = pending.removeValue(forKey: requestId)
        lock.unlock()
        guard let entry else { return }
        if entry.tooLarge {
            entry.call.reject("同步响应超过大小上限", "SYNC_RESPONSE_TOO_LARGE")
            return
        }
        if let error {
            let nsError = error as NSError
            switch nsError.code {
            case NSURLErrorCancelled:
                entry.call.reject("请求已取消", "CANCELLED")
            case NSURLErrorTimedOut:
                entry.call.reject("同步请求超时", "TIMEOUT")
            case NSURLErrorServerCertificateUntrusted,
                 NSURLErrorServerCertificateHasBadDate,
                 NSURLErrorServerCertificateNotYetValid,
                 NSURLErrorServerCertificateHasUnknownRoot,
                 NSURLErrorSecureConnectionFailed,
                 NSURLErrorClientCertificateRejected,
                 NSURLErrorClientCertificateRequired:
                entry.call.reject("TLS 证书校验失败，无法建立安全连接", "TLS_ERROR")
            default:
                entry.call.reject("网络请求失败：" + error.localizedDescription, "NETWORK_UNAVAILABLE")
            }
            return
        }
        guard let http = entry.response ?? (task.response as? HTTPURLResponse) else {
            entry.call.reject("未收到同步响应", "NETWORK_UNAVAILABLE")
            return
        }
        var payload: [String: Any] = ["status": http.statusCode]
        var headers: [String: String] = [:]
        for (key, value) in http.allHeaderFields {
            headers[String(describing: key)] = String(describing: value)
        }
        payload["headers"] = headers
        if entry.responseBinary {
            payload["bodyBase64"] = entry.data.base64EncodedString()
        } else {
            payload["bodyText"] = String(data: entry.data, encoding: .utf8) ?? ""
        }
        entry.call.resolve(payload)
    }
}
