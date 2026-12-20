package com.tripatlas.app;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONException;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * 客户端更新专用原生插件：只提供通用宿主能力。
 *
 * - 仅 HTTPS、仅 GET，跟随最多 5 次重定向且每一跳主机必须在调用方给出的白名单内；
 * - 清单文本按上限有界读取；APK 流式下载到应用私有缓存目录并计算 SHA-256；
 * - 安装走系统安装器（FileProvider + ACTION_VIEW），不静默安装；权限由系统页面授予。
 * 版本比较、清单解析与线路选择全部在 TypeScript 核心层。
 */
@CapacitorPlugin(name = "TriAtlasUpdater")
public class TriAtlasUpdaterPlugin extends Plugin {
    private static final int MAX_REDIRECTS = 5;
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int MAX_TEXT_BYTES = 1024 * 1024;
    private static final int MAX_DOWNLOAD_BYTES = 220 * 1024 * 1024;
    private static final String UPDATE_DIR_NAME = "triatlas-updates";

    private static void reject(PluginCall call, String code, String message) {
        call.reject(code + ": " + message, code);
    }

    private static List<String> readAllowedHosts(PluginCall call) {
        List<String> hosts = new ArrayList<>();
        JSArray array = call.getArray("allowedHosts");
        if (array != null) {
            for (int i = 0; i < array.length(); i++) {
                try {
                    String host = array.getString(i);
                    if (host != null && !host.trim().isEmpty()) {
                        hosts.add(host.trim().toLowerCase(Locale.ROOT));
                    }
                } catch (JSONException ignored) {
                    // 忽略非法条目。
                }
            }
        }
        return hosts;
    }

    private static URL validateUrl(String raw, List<String> allowedHosts) throws IOException {
        URL url;
        try {
            url = new URL(raw);
        } catch (Exception error) {
            throw new IOException("INVALID_URL");
        }
        if (!"https".equalsIgnoreCase(url.getProtocol())) throw new IOException("HTTPS_REQUIRED");
        if (url.getUserInfo() != null) throw new IOException("INVALID_URL");
        String host = url.getHost() == null ? "" : url.getHost().toLowerCase(Locale.ROOT);
        if (host.isEmpty() || !allowedHosts.contains(host)) throw new IOException("HOST_NOT_ALLOWED");
        return url;
    }

    private HttpURLConnection openFollowingRedirects(
            String rawUrl,
            List<String> allowedHosts,
            int timeoutMs,
            String rangeHeader
    ) throws IOException {
        URL current = validateUrl(rawUrl, allowedHosts);
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            HttpURLConnection connection = (HttpURLConnection) current.openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(Math.max(250, Math.min(timeoutMs, CONNECT_TIMEOUT_MS)));
            connection.setReadTimeout(Math.max(250, timeoutMs));
            connection.setRequestProperty("Accept-Encoding", "identity");
            if (rangeHeader != null) connection.setRequestProperty("Range", rangeHeader);
            int status = connection.getResponseCode();
            if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                String location = connection.getHeaderField("Location");
                connection.disconnect();
                if (location == null || location.trim().isEmpty()) throw new IOException("HTTP_ERROR");
                URL next = new URL(current, location.trim());
                current = validateUrl(next.toString(), allowedHosts);
                continue;
            }
            if (status < 200 || status >= 300) {
                connection.disconnect();
                throw new IOException("HTTP_ERROR");
            }
            return connection;
        }
        throw new IOException("HTTP_ERROR");
    }

    private static String sha256Hex(byte[] digest) {
        StringBuilder builder = new StringBuilder(digest.length * 2);
        for (byte b : digest) builder.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        return builder.toString();
    }

    private File updatesDir() throws IOException {
        File dir = new File(getContext().getCacheDir(), UPDATE_DIR_NAME);
        if (!dir.exists() && !dir.mkdirs()) throw new IOException("STORAGE");
        return dir;
    }

    private static String safeApkName(String raw) throws IOException {
        if (raw == null) throw new IOException("INVALID_FILE_NAME");
        String name = raw.trim();
        if (!name.matches("[A-Za-z0-9._-]+\\.apk") || name.contains("..")) {
            throw new IOException("INVALID_FILE_NAME");
        }
        return name;
    }

    private static String safeFileRef(String raw) throws IOException {
        return safeApkName(raw);
    }

    private static String describeIoError(IOException error) {
        String message = error.getMessage();
        if (message != null && message.matches("[A-Z_]+")) return message;
        if (error instanceof SocketTimeoutException) return "TIMEOUT";
        return "NETWORK";
    }

    @PluginMethod
    public void getAppInfo(PluginCall call) {
        try {
            PackageInfo info = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            long versionCode = Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
            JSObject result = new JSObject();
            result.put("versionName", info.versionName == null ? "" : info.versionName);
            result.put("versionCode", versionCode);
            call.resolve(result);
        } catch (Exception error) {
            reject(call, "UNKNOWN", "无法读取应用版本信息");
        }
    }

    @PluginMethod
    public void fetchText(PluginCall call) {
        String urlText = call.getString("url");
        int timeoutMs = Math.max(250, Math.min(call.getInt("timeoutMs", 15_000), 60_000));
        int maxBytes = Math.max(1, Math.min(call.getInt("maxBytes", 256 * 1024), MAX_TEXT_BYTES));
        List<String> allowedHosts = readAllowedHosts(call);
        if (urlText == null || urlText.trim().isEmpty()) {
            reject(call, "INVALID_URL", "版本清单地址不合法");
            return;
        }
        HttpURLConnection connection = null;
        try {
            connection = openFollowingRedirects(urlText.trim(), allowedHosts, timeoutMs, null);
            long declared = connection.getContentLengthLong();
            if (declared > maxBytes) {
                reject(call, "MANIFEST_INVALID", "版本清单超过大小上限");
                return;
            }
            byte[] bytes;
            try (InputStream input = connection.getInputStream()) {
                java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream();
                byte[] buffer = new byte[8192];
                int total = 0;
                int read;
                while ((read = input.read(buffer)) != -1) {
                    if (read == 0) continue;
                    total += read;
                    if (total > maxBytes) {
                        reject(call, "MANIFEST_INVALID", "版本清单超过大小上限");
                        return;
                    }
                    output.write(buffer, 0, read);
                }
                bytes = output.toByteArray();
            }
            JSObject result = new JSObject();
            result.put("text", new String(bytes, java.nio.charset.StandardCharsets.UTF_8));
            call.resolve(result);
        } catch (IOException error) {
            String code = describeIoError(error);
            if ("HTTP_ERROR".equals(code)) {
                reject(call, "MANIFEST_UNAVAILABLE", "获取版本清单失败");
            } else if ("NETWORK".equals(code) || "TIMEOUT".equals(code)) {
                reject(call, code, "网络不可用或请求超时");
            } else {
                reject(call, code, "版本清单地址不合法或不受信任");
            }
        } catch (Exception error) {
            reject(call, "UNKNOWN", "获取版本清单失败");
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    @PluginMethod
    public void probe(PluginCall call) {
        String urlText = call.getString("url");
        int timeoutMs = Math.max(250, Math.min(call.getInt("timeoutMs", 2500), 15_000));
        int rangeBytes = Math.max(1, Math.min(call.getInt("rangeBytes", 128 * 1024), 1024 * 1024));
        List<String> allowedHosts = readAllowedHosts(call);
        if (urlText == null || urlText.trim().isEmpty()) {
            reject(call, "INVALID_URL", "探测地址不合法");
            return;
        }
        long started = System.nanoTime();
        HttpURLConnection connection = null;
        try {
            connection = openFollowingRedirects(urlText.trim(), allowedHosts, timeoutMs, "bytes=0-" + (rangeBytes - 1));
            long headersAt = System.nanoTime();
            int bytes = 0;
            try (InputStream input = connection.getInputStream()) {
                byte[] buffer = new byte[8192];
                int read;
                while (bytes < rangeBytes && (read = input.read(buffer, 0, Math.min(buffer.length, rangeBytes - bytes))) != -1) {
                    if (read > 0) bytes += read;
                }
            }
            long finishedAt = System.nanoTime();
            double latencyMs = Math.max(1.0, (headersAt - started) / 1_000_000.0);
            JSObject result = new JSObject();
            result.put("ok", true);
            result.put("latencyMs", latencyMs);
            if (bytes > 0) {
                double elapsedSeconds = Math.max(0.001, (finishedAt - started) / 1_000_000_000.0);
                result.put("bytesPerSecond", Math.round(bytes / elapsedSeconds));
            }
            call.resolve(result);
        } catch (IOException error) {
            JSObject result = new JSObject();
            result.put("ok", false);
            result.put("latencyMs", 0);
            call.resolve(result);
        } catch (Exception error) {
            JSObject result = new JSObject();
            result.put("ok", false);
            result.put("latencyMs", 0);
            call.resolve(result);
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    @PluginMethod
    public void downloadApk(PluginCall call) {
        String urlText = call.getString("url");
        String downloadId = call.getString("downloadId", "");
        String expectedSha = call.getString("expectedSha256", "").trim().toLowerCase(Locale.ROOT);
        int expectedSize = call.getInt("expectedSize", -1);
        int maxBytes = Math.max(1, Math.min(call.getInt("maxBytes", MAX_DOWNLOAD_BYTES), MAX_DOWNLOAD_BYTES));
        int timeoutMs = Math.max(1000, Math.min(call.getInt("timeoutMs", 15_000), 60_000));
        List<String> allowedHosts = readAllowedHosts(call);
        if (urlText == null || urlText.trim().isEmpty() || !expectedSha.matches("[0-9a-f]{64}")) {
            reject(call, "INVALID_URL", "更新下载参数不合法");
            return;
        }
        File tempFile = null;
        HttpURLConnection connection = null;
        try {
            String fileName = safeApkName(call.getString("fileName"));
            File target = new File(updatesDir(), fileName);
            tempFile = new File(updatesDir(), fileName + ".part");
            if (tempFile.exists() && !tempFile.delete()) throw new IOException("STORAGE");
            connection = openFollowingRedirects(urlText.trim(), allowedHosts, timeoutMs, null);
            long total = connection.getContentLengthLong();
            long totalBytes = total > 0 ? total : -1L;
            if (totalBytes > maxBytes) {
                reject(call, "FILE_TOO_LARGE", "安装包超过大小上限");
                return;
            }
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long received = 0;
            long lastNotifyAt = 0;
            try (InputStream input = connection.getInputStream(); OutputStream output = new FileOutputStream(tempFile)) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = input.read(buffer)) != -1) {
                    if (read == 0) continue;
                    received += read;
                    if (received > maxBytes) {
                        throw new IOException("FILE_TOO_LARGE");
                    }
                    output.write(buffer, 0, read);
                    digest.update(buffer, 0, read);
                    long now = System.currentTimeMillis();
                    if (now - lastNotifyAt >= 120 || (totalBytes > 0 && received == totalBytes)) {
                        lastNotifyAt = now;
                        JSObject progress = new JSObject();
                        progress.put("downloadId", downloadId);
                        progress.put("received", received);
                        if (totalBytes > 0) progress.put("total", totalBytes);
                        notifyListeners("downloadProgress", progress);
                    }
                }
                output.flush();
            }
            if (expectedSize > 0 && received != expectedSize) {
                reject(call, "SIZE_MISMATCH", "安装包大小与版本清单不一致");
                return;
            }
            String sha = sha256Hex(digest.digest());
            if (!sha.equals(expectedSha)) {
                reject(call, "CHECKSUM_MISMATCH", "安装包校验失败");
                return;
            }
            if (target.exists() && !target.delete()) throw new IOException("STORAGE");
            if (!tempFile.renameTo(target)) throw new IOException("STORAGE");
            tempFile = null;
            JSObject result = new JSObject();
            result.put("fileRef", fileName);
            result.put("sha256", sha);
            result.put("size", received);
            call.resolve(result);
        } catch (IOException error) {
            String code = describeIoError(error);
            if ("NETWORK".equals(code) || "TIMEOUT".equals(code)) {
                reject(call, code, "下载失败，请检查网络后重试");
            } else if ("HTTP_ERROR".equals(code)) {
                reject(call, "NETWORK", "下载失败，服务器返回错误");
            } else if ("INVALID_URL".equals(code) || "HTTPS_REQUIRED".equals(code) || "HOST_NOT_ALLOWED".equals(code)) {
                reject(call, code, "更新地址不受信任");
            } else {
                reject(call, code, "下载或校验安装包失败");
            }
        } catch (Exception error) {
            reject(call, "UNKNOWN", "下载或校验安装包失败");
        } finally {
            if (connection != null) connection.disconnect();
            if (tempFile != null && tempFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tempFile.delete();
            }
        }
    }

    @PluginMethod
    public void canRequestPackageInstalls(PluginCall call) {
        JSObject result = new JSObject();
        result.put("allowed", getContext().getPackageManager().canRequestPackageInstalls());
        call.resolve(result);
    }

    @PluginMethod
    public void openInstallPermissionSettings(PluginCall call) {
        try {
            Intent intent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
            intent.setData(Uri.parse("package:" + getContext().getPackageName()));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception error) {
            reject(call, "UNKNOWN", "无法打开安装权限设置");
        }
    }

    @PluginMethod
    public void installApk(PluginCall call) {
        try {
            String fileRef = safeFileRef(call.getString("fileRef"));
            File file = new File(updatesDir(), fileRef);
            if (!file.exists()) {
                reject(call, "NO_DOWNLOAD", "安装包不存在，请重新下载");
                return;
            }
            if (!getContext().getPackageManager().canRequestPackageInstalls()) {
                reject(call, "PERMISSION_REQUIRED", "需要允许安装未知来源应用");
                return;
            }
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (IOException error) {
            reject(call, "INVALID_FILE_NAME", "安装包文件名不合法");
        } catch (Exception error) {
            reject(call, "UNKNOWN", "无法调起系统安装器");
        }
    }

    @PluginMethod
    public void removeDownload(PluginCall call) {
        try {
            String fileRef = safeFileRef(call.getString("fileRef"));
            File file = new File(updatesDir(), fileRef);
            if (file.exists()) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
            }
            call.resolve();
        } catch (Exception error) {
            reject(call, "UNKNOWN", "清理更新安装包失败");
        }
    }
}
