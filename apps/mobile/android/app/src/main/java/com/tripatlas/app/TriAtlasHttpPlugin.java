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
import java.util.Iterator;

/**
 * 原生 HTTP 传输（仅用于用户配置的外部模型地址直连）。
 * WebView 因 CORS 拦截 fetch 时作为 AiTransport 的传输回退，不经过任何 TriAtlas 平台代理。
 */
@CapacitorPlugin(name = "TriAtlasHttp")
public class TriAtlasHttpPlugin extends Plugin {
    private static String readBody(InputStream input) throws IOException {
        if (input == null) return "";
        try (InputStream in = input; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
            return out.toString("UTF-8");
        }
    }

    @PluginMethod
    public void request(PluginCall call) {
        final String url = call.getString("url");
        if (url == null || !(url.startsWith("https://") || url.startsWith("http://"))) {
            call.reject("请求地址不合法");
            return;
        }
        final String method = call.getString("method", "POST");
        if (!"POST".equals(method)) {
            call.reject("仅支持 POST 请求");
            return;
        }
        final String body = call.getString("body", "");
        final JSObject headers = call.getObject("headers", new JSObject());
        final int timeoutMs = Math.max(1000, Math.min(call.getInt("timeoutMs", 120000), 300000));

        new Thread(() -> {
            HttpURLConnection connection = null;
            try {
                URL target = new URL(url);
                String protocol = target.getProtocol();
                if (!"https".equalsIgnoreCase(protocol) && !"http".equalsIgnoreCase(protocol)) {
                    call.reject("请求地址不合法");
                    return;
                }
                connection = (HttpURLConnection) target.openConnection();
                connection.setRequestMethod("POST");
                connection.setConnectTimeout(timeoutMs);
                connection.setReadTimeout(timeoutMs);
                connection.setDoOutput(true);
                if (headers != null) {
                    Iterator<String> keys = headers.keys();
                    while (keys.hasNext()) {
                        String key = keys.next();
                        String value = headers.optString(key, null);
                        if (value != null) connection.setRequestProperty(key, value);
                    }
                }
                byte[] payload = body.getBytes(StandardCharsets.UTF_8);
                connection.setFixedLengthStreamingMode(payload.length);
                try (OutputStream out = connection.getOutputStream()) {
                    out.write(payload);
                }
                int status = connection.getResponseCode();
                InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
                String text = readBody(stream);
                JSObject ret = new JSObject();
                ret.put("status", status);
                ret.put("bodyText", text);
                call.resolve(ret);
            } catch (SocketTimeoutException e) {
                call.reject("请求超时（" + Math.round(timeoutMs / 1000.0) + " 秒）", e);
            } catch (Exception e) {
                String message = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
                call.reject("网络请求失败：" + message, e);
            } finally {
                if (connection != null) connection.disconnect();
            }
        }, "TriAtlasHttp").start();
    }
}
