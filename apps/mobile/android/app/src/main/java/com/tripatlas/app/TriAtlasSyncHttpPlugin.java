package com.tripatlas.app;

import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

import javax.net.ssl.SSLException;

/**
 * 同步专用原生 HTTPS 传输插件（与 AI 直连用的 TriAtlasHttp 隔离，避免影响外部模型请求）。
 *
 * 约束：仅 HTTPS（调试时允许显式开启的 localhost HTTP）、禁止跟随重定向（不向新源转发鉴权头）、
 * 响应按上限有界读取、支持超时与取消。HTTP 状态码原样返回，仅传输级失败时 reject。
 */
@CapacitorPlugin(name = "TriAtlasSyncHttp")
public class TriAtlasSyncHttpPlugin extends Plugin {
    private static final int MAX_RESPONSE_LIMIT = 64 * 1024 * 1024;
    private static final int MAX_TIMEOUT_MS = 600_000;

    private static final class CancelToken {
        volatile boolean cancelled = false;
        volatile HttpURLConnection connection = null;

        void cancel() {
            cancelled = true;
            HttpURLConnection c = connection;
            if (c != null) {
                try {
                    c.disconnect();
                } catch (Exception ignored) {
                    // 取消属于尽力而为；请求线程会读取取消标记并 reject。
                }
            }
        }
    }

    private static final class ResponseTooLargeException extends IOException {
        ResponseTooLargeException() {
            super("response too large");
        }
    }

    private final ConcurrentHashMap<String, CancelToken> active = new ConcurrentHashMap<>();

    private static boolean isLoopbackHost(String host) {
        if (host == null) return false;
        String h = host.toLowerCase(Locale.ROOT);
        return "localhost".equals(h) || "127.0.0.1".equals(h) || "::1".equals(h) || "[::1]".equals(h);
    }

    private static boolean isCertificateFailure(Throwable error) {
        Throwable current = error;
        int depth = 0;
        while (current != null && depth < 8) {
            if (current instanceof SSLException) return true;
            String name = current.getClass().getName();
            if (name.contains("Certificate") || name.contains("SSLHandshake")) return true;
            current = current.getCause();
            depth += 1;
        }
        return false;
    }

    private static byte[] readBounded(InputStream input, int maxBytes, CancelToken token)
            throws IOException, ResponseTooLargeException {
        if (input == null) return new byte[0];
        try (InputStream in = input; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int total = 0;
            int read;
            while ((read = in.read(buffer)) != -1) {
                if (token.cancelled) throw new IOException("cancelled");
                if (read == 0) continue;
                if (total + read > maxBytes) throw new ResponseTooLargeException();
                out.write(buffer, 0, read);
                total += read;
            }
            return out.toByteArray();
        }
    }

    private static JSObject responseHeaders(HttpURLConnection connection) {
        JSObject headers = new JSObject();
        Map<String, List<String>> fields = connection.getHeaderFields();
        if (fields == null) return headers;
        for (Map.Entry<String, List<String>> entry : fields.entrySet()) {
            String key = entry.getKey();
            List<String> values = entry.getValue();
            if (key == null || values == null || values.isEmpty()) continue;
            String joined = String.join(", ", values);
            headers.put(key.toLowerCase(Locale.ROOT), joined);
        }
        return headers;
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        String requestId = call.getString("requestId");
        if (requestId != null) {
            CancelToken token = active.remove(requestId);
            if (token != null) token.cancel();
        }
        call.resolve();
    }

    @PluginMethod
    public void request(PluginCall call) {
        String requestId = call.getString("requestId");
        if (requestId == null || requestId.trim().isEmpty()) requestId = UUID.randomUUID().toString();
        final String id = requestId;
        final String urlText = call.getString("url");
        if (urlText == null || urlText.trim().isEmpty()) {
            call.reject("请求地址不合法", "INVALID_URL");
            return;
        }

        final String method = call.getString("method", "GET");
        if (!"GET".equals(method) && !"POST".equals(method) && !"PUT".equals(method)
                && !"PATCH".equals(method) && !"DELETE".equals(method)) {
            call.reject("不支持的请求方法", "INVALID_METHOD");
            return;
        }

        final boolean allowInsecureLocalhost = Boolean.TRUE.equals(call.getBoolean("allowInsecureLocalhost", false));
        final boolean responseBinary = Boolean.TRUE.equals(call.getBoolean("responseBinary", false));
        final int timeoutMs = Math.max(250, Math.min(call.getInt("timeoutMs", 30_000), MAX_TIMEOUT_MS));
        final int rawMaxBytes = call.getInt("maxResponseBytes", 8 * 1024 * 1024);
        final int maxResponseBytes = Math.max(1, Math.min(rawMaxBytes, MAX_RESPONSE_LIMIT));
        final JSObject headers = call.getObject("headers", new JSObject());
        final String bodyBase64 = call.getString("bodyBase64", null);

        final URL target;
        try {
            target = new URL(urlText);
        } catch (Exception error) {
            call.reject("请求地址不合法", "INVALID_URL");
            return;
        }
        String protocol = target.getProtocol();
        if (!"https".equalsIgnoreCase(protocol)) {
            if (!(allowInsecureLocalhost && "http".equalsIgnoreCase(protocol) && isLoopbackHost(target.getHost()))) {
                call.reject("同步请求必须使用 HTTPS", "INSECURE_TRANSPORT");
                return;
            }
        }
        if (target.getUserInfo() != null) {
            call.reject("请求地址不合法", "INVALID_URL");
            return;
        }

        final byte[] payload;
        if (bodyBase64 != null && !bodyBase64.isEmpty()) {
            try {
                payload = Base64.decode(bodyBase64, Base64.DEFAULT);
            } catch (Exception error) {
                call.reject("请求体编码不正确", "INVALID_BODY");
                return;
            }
        } else {
            payload = new byte[0];
        }

        final CancelToken token = new CancelToken();
        active.put(id, token);

        new Thread(() -> {
            HttpURLConnection connection = null;
            try {
                connection = (HttpURLConnection) target.openConnection();
                token.connection = connection;
                connection.setRequestMethod(method);
                connection.setInstanceFollowRedirects(false);
                connection.setUseCaches(false);
                connection.setConnectTimeout(timeoutMs);
                connection.setReadTimeout(timeoutMs);
                Iterator<String> keys = headers.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    String value = headers.optString(key, null);
                    if (value != null && !"host".equalsIgnoreCase(key) && !"content-length".equalsIgnoreCase(key)) {
                        connection.setRequestProperty(key, value);
                    }
                }
                if ("POST".equals(method) || payload.length > 0) {
                    connection.setDoOutput(true);
                    connection.setFixedLengthStreamingMode(payload.length);
                    try (OutputStream out = connection.getOutputStream()) {
                        int offset = 0;
                        while (offset < payload.length) {
                            if (token.cancelled) throw new IOException("cancelled");
                            int chunk = Math.min(16 * 1024, payload.length - offset);
                            out.write(payload, offset, chunk);
                            offset += chunk;
                        }
                        out.flush();
                    }
                }
                int status = connection.getResponseCode();
                if (status >= 300 && status < 400) {
                    call.reject("服务端返回重定向，已拒绝跟随", "REDIRECT_BLOCKED");
                    return;
                }
                long declaredLength = connection.getContentLengthLong();
                if (declaredLength > maxResponseBytes) {
                    call.reject("响应体超过大小上限", "SYNC_RESPONSE_TOO_LARGE");
                    return;
                }
                InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
                byte[] bytes = readBounded(stream, maxResponseBytes, token);
                if (token.cancelled) {
                    call.reject("请求已取消", "CANCELLED");
                    return;
                }
                JSObject ret = new JSObject();
                ret.put("status", status);
                ret.put("headers", responseHeaders(connection));
                if (responseBinary) {
                    ret.put("bodyBase64", Base64.encodeToString(bytes, Base64.NO_WRAP));
                } else {
                    ret.put("bodyText", new String(bytes, java.nio.charset.StandardCharsets.UTF_8));
                }
                call.resolve(ret);
            } catch (ResponseTooLargeException error) {
                call.reject("响应体超过大小上限", "SYNC_RESPONSE_TOO_LARGE");
            } catch (SocketTimeoutException error) {
                call.reject("同步请求超时", "TIMEOUT");
            } catch (Exception error) {
                if (token.cancelled) {
                    call.reject("请求已取消", "CANCELLED");
                } else if (isCertificateFailure(error)) {
                    call.reject("TLS 证书校验失败，无法建立安全连接", "TLS_ERROR");
                } else {
                    String message = error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
                    call.reject("网络请求失败：" + message, "NETWORK_UNAVAILABLE");
                }
            } finally {
                active.remove(id, token);
                if (connection != null) {
                    try {
                        connection.disconnect();
                    } catch (Exception ignored) {
                        // 忽略断开连接异常。
                    }
                }
            }
        }, "TriAtlasSyncHttp").start();
    }
}
