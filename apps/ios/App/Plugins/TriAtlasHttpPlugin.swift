import Foundation
import Capacitor

@objc(TriAtlasHttpPlugin)
public class TriAtlasHttpPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TriAtlasHttpPlugin"
    public let jsName = "TriAtlasHttp"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "request", returnType: CAPPluginReturnPromise),
    ]

    private let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: config)
    }()

    @objc func request(_ call: CAPPluginCall) {
        guard let rawUrl = call.getString("url"), let url = URL(string: rawUrl) else {
            call.reject("请求地址不合法")
            return
        }
        let method = call.getString("method") ?? "POST"
        let headers = call.getObject("headers") ?? [:]
        let body = call.getString("body") ?? ""
        let timeoutMs = call.getInt("timeoutMs") ?? 120_000
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = max(1, Double(timeoutMs) / 1000.0)
        request.httpBody = body.data(using: .utf8)
        for (key, value) in headers {
            if let text = value as? String {
                request.setValue(text, forHTTPHeaderField: key)
            }
        }
        session.dataTask(with: request) { data, response, error in
            if let error {
                call.reject(error.localizedDescription)
                return
            }
            guard let http = response as? HTTPURLResponse else {
                call.reject("未收到 HTTP 响应")
                return
            }
            let text = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            call.resolve(["status": http.statusCode, "bodyText": text])
        }.resume()
    }
}
