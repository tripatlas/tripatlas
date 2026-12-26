package com.tripatlas.app;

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
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * 原生 HTTP 传输（仅用于用户配置的外部模型地址直连）。
 * WebView 因 CORS 拦截 fetch 时作为 AiTransport 的传输回退，不经过任何 TriAtlas 平台代理。
 *
 * 与同步插件保持同等网络约束：
 * - 仅 POST 与 HTTPS；http 只在显式 allowInsecureLocalhost 开关且主机为回环地址时允许；
 * - 禁止跟随重定向（3xx 直接拒绝，不向新源转发请求）；
 * - 过滤 Host/Content-Length/Connection 等由连接层管理的请求头；
 * - 响应按 maxResponseBytes 流式有界读取，超过上限失败而不截断；
 * - 请求在固定大小线程池中执行，并发受限，不阻塞 Capacitor 插件线程。
 */
@CapacitorPlugin(name = "TriAtlasHttp")
public class TriAtlasHttpPlugin extends Plugin {
    private static final int MAX_RESPONSE_LIMIT = 64 * 1024 * 1024;
    private static final int DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
    private static final int MAX_CONCURRENT_REQUESTS = 4;
    private static final int REQUEST_QUEUE_CAPACITY = 16;

    private static final class ResponseTooLargeException extends IOException {
        ResponseTooLargeException() {
            super("response too large");
        }
    }

    private final ThreadPoolExecutor executor = new ThreadPoolExecutor(
            MAX_CONCURRENT_REQUESTS,
            MAX_CONCURRENT_REQUESTS,
            30L,
            TimeUnit.SECONDS,
            new ArrayBlockingQueue<Runnable>(REQUEST_QUEUE_CAPACITY),
            new ThreadFactory() {
                private final AtomicInteger counter = new AtomicInteger(1);

                @Override
                public Thread newThread(Runnable runnable) {
                    Thread thread = new Thread(runnable, "TriAtlasHttp-" + counter.getAndIncrement());
                    thread.setDaemon(true);
                    return thread;
                }
            },
            new ThreadPoolExecutor.AbortPolicy()
    );

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    private boolean isLoopbackHost(String host) {
        if (host == null) return false;
        String h = host.toLowerCase(Locale.ROOT);
        return "localhost".equals(h) || "127.0.0.1".equals(h) || "::1".equals(h) || "[::1]".equals(h);
    }

    private static boolean isForbiddenRequestHeader(String key) {
        return "host".equalsIgnoreCase(key)
                || "content-length".equalsIgnoreCase(key)
                || "connection".equalsIgnoreCase(key);
    }

    private static String readBounded(InputStream input, int maxBytes) throws IOException {
        if (input == null) return "";
        try (InputStream in = input; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int total = 0;
            int read;
            while ((read = in.read(buffer)) != -1) {
                if (read == 0) continue;
                if (total + read > maxBytes) throw new ResponseTooLargeException();
                out.write(buffer, 0, read);
                total += read;
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private boolean schedule(Runnable task) {
        try {
            executor.execute(task);
            return true;
        } catch (RejectedExecutionException error) {
            return false;
        }
    }

    @PluginMethod
    public void request(PluginCall call) {
        final String url = call.getString("url");
        if (url == null || url.trim().isEmpty()) {
            call.reject("请求地址不合法", "INVALID_URL");
            return;
        }
        final String method = call.getString("method", "POST");
        if (!"POST".equals(method)) {
            call.reject("仅支持 POST 请求", "INVALID_METHOD");
            return;
        }
        final boolean allowInsecureLocalhost = Boolean.TRUE.equals(call.getBoolean("allowInsecureLocalhost", false));
        final URL target;
        try {
            target = new URL(url);
        } catch (Exception error) {
            call.reject("请求地址不合法", "INVALID_URL");
            return;
        }
        final String protocol = target.getProtocol();
        if (!"https".equalsIgnoreCase(protocol)) {
            boolean loopbackHttp = allowInsecureLocalhost
                    && "http".equalsIgnoreCase(protocol)
                    && isLoopbackHost(target.getHost());
            if (!loopbackHttp) {
                call.reject("请求地址必须使用 HTTPS（仅显式回环开关允许 localhost HTTP）", "INSECURE_TRANSPORT");
                return;
            }
        }
        if (target.getUserInfo() != null) {
            call.reject("请求地址不合法", "INVALID_URL");
            return;
        }

        final String body = call.getString("body", "");
        final int timeoutMs = Math.max(1000, Math.min(call.getInt("timeoutMs", 120000), 300000));
        final int rawMaxBytes = call.getInt("maxResponseBytes", DEFAULT_MAX_RESPONSE_BYTES);
        final int maxResponseBytes = Math.max(1, Math.min(rawMaxBytes, MAX_RESPONSE_LIMIT));
        final List<String[]> headers = new ArrayList<>();
        final JSObject headerObject = call.getObject("headers", new JSObject());
        if (headerObject != null) {
            Iterator<String> keys = headerObject.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                String value = headerObject.optString(key, null);
                if (value != null && !isForbiddenRequestHeader(key)) {
                    headers.add(new String[]{key, value});
                }
            }
        }

        Runnable task = () -> {
            HttpURLConnection connection = null;
            try {
                connection = (HttpURLConnection) target.openConnection();
                connection.setRequestMethod("POST");
                connection.setInstanceFollowRedirects(false);
                connection.setUseCaches(false);
                connection.setConnectTimeout(timeoutMs);
                connection.setReadTimeout(timeoutMs);
                connection.setDoOutput(true);
                for (String[] header : headers) {
                    connection.setRequestProperty(header[0], header[1]);
                }
                byte[] payload = body.getBytes(StandardCharsets.UTF_8);
                connection.setFixedLengthStreamingMode(payload.length);
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(payload);
                }
                int status = connection.getResponseCode();
                if (status >= 300 && status < 400) {
                    call.reject("服务端返回重定向，已拒绝跟随", "REDIRECT_BLOCKED");
                    return;
                }
                long declaredLength = connection.getContentLengthLong();
                if (declaredLength > maxResponseBytes) {
                    call.reject("响应体超过大小上限", "RESPONSE_TOO_LARGE");
                    return;
                }
                InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
                String text = readBounded(stream, maxResponseBytes);
                JSObject ret = new JSObject();
                ret.put("status", status);
                ret.put("bodyText", text);
                call.resolve(ret);
            } catch (ResponseTooLargeException e) {
                call.reject("响应体超过大小上限", "RESPONSE_TOO_LARGE");
            } catch (SocketTimeoutException e) {
                call.reject("请求超时（" + Math.round(timeoutMs / 1000.0) + " 秒）", "TIMEOUT");
            } catch (Exception e) {
                String message = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                call.reject("网络请求失败：" + message, "NETWORK_UNAVAILABLE");
            } finally {
                if (connection != null) {
                    try {
                        connection.disconnect();
                    } catch (Exception ignored) {
                        // 忽略断开连接异常。
                    }
                }
            }
        };
        if (!schedule(task)) {
            call.reject("当前请求过多，请稍后重试", "BUSY");
        }
    }
}
