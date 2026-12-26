package com.tripatlas.app;

import android.app.Activity;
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

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/**
 * 客户端更新专用原生插件：只提供通用宿主能力。
 *
 * - 仅 HTTPS、仅 GET，跟随最多 5 次重定向且每一跳主机必须在调用方给出的白名单内；
 * - 网络与哈希 I/O 在有界线程池执行，不占用 Capacitor 插件线程；同时只允许一个下载任务，并可取消；
 * - 清单文本按上限有界读取；APK 流式下载到应用私有缓存目录并计算 SHA-256；
 * - 安装前对缓存 APK 重新计算 SHA-256，与下载时校验通过的预期值比对，不一致则拒绝；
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
    private static final int WORKER_THREADS = 2;
    private static final int TASK_QUEUE_CAPACITY = 8;

    private static final class CancelToken {
        volatile boolean cancelled = false;
        volatile HttpURLConnection connection = null;

        void cancel() {
            cancelled = true;
            HttpURLConnection current = connection;
            if (current != null) {
                try {
                    current.disconnect();
                } catch (Exception ignored) {
                    // 取消属于尽力而为；工作线程会检查 cancelled 标记并统一 reject。
                }
            }
        }
    }

    private static final class DownloadTask {
        final PluginCall call;
        final String downloadId;
        final String fileName;
        final File target;
        final File tempFile;
        final String url;
        final String expectedSha;
        final int expectedSize;
        final int maxBytes;
        final int timeoutMs;
        final List<String> allowedHosts;
        final CancelToken token = new CancelToken();

        DownloadTask(
                PluginCall call,
                String downloadId,
                String fileName,
                File target,
                File tempFile,
                String url,
                String expectedSha,
                int expectedSize,
                int maxBytes,
                int timeoutMs,
                List<String> allowedHosts
        ) {
            this.call = call;
            this.downloadId = downloadId;
            this.fileName = fileName;
            this.target = target;
            this.tempFile = tempFile;
            this.url = url;
            this.expectedSha = expectedSha;
            this.expectedSize = expectedSize;
            this.maxBytes = maxBytes;
            this.timeoutMs = timeoutMs;
            this.allowedHosts = allowedHosts;
        }
    }

    /** 当前唯一进行中的下载任务；用于单下载约束与取消。 */
    private final AtomicReference<DownloadTask> activeDownload = new AtomicReference<>();
    /** 下载时校验通过的预期 SHA-256，按缓存文件名记录；插件实例重建后需重新下载。 */
    private final Map<String, String> verifiedShaByFile = new ConcurrentHashMap<>();
    private final ThreadPoolExecutor executor = new ThreadPoolExecutor(
            WORKER_THREADS,
            WORKER_THREADS,
            30L,
            TimeUnit.SECONDS,
            new ArrayBlockingQueue<Runnable>(TASK_QUEUE_CAPACITY),
            new ThreadFactory() {
                private final AtomicInteger counter = new AtomicInteger(1);

                @Override
                public Thread newThread(Runnable runnable) {
                    Thread thread = new Thread(runnable, "TriAtlasUpdater-" + counter.getAndIncrement());
                    thread.setDaemon(true);
                    return thread;
                }
            },
            new ThreadPoolExecutor.AbortPolicy()
    );

    @Override
    protected void handleOnDestroy() {
        DownloadTask task = activeDownload.getAndSet(null);
        if (task != null) task.token.cancel();
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    private static void reject(PluginCall call, String code, String message) {
        call.reject(code + ": " + message, code);
    }

    private boolean schedule(Runnable task) {
        try {
            executor.execute(task);
            return true;
        } catch (RejectedExecutionException error) {
            return false;
        }
    }

    private void runTask(PluginCall call, Runnable task) {
        if (!schedule(task)) {
            reject(call, "BUSY", "更新任务较多，请稍后重试");
        }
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
            String rangeHeader,
            CancelToken token
    ) throws IOException {
        URL current = validateUrl(rawUrl, allowedHosts);
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            if (token.cancelled) throw new IOException("CANCELLED");
            HttpURLConnection connection = (HttpURLConnection) current.openConnection();
            token.connection = connection;
            try {
                connection.setInstanceFollowRedirects(false);
                connection.setRequestMethod("GET");
                connection.setUseCaches(false);
                connection.setConnectTimeout(Math.max(250, Math.min(timeoutMs, CONNECT_TIMEOUT_MS)));
                connection.setReadTimeout(Math.max(250, timeoutMs));
                connection.setRequestProperty("Accept-Encoding", "identity");
                if (rangeHeader != null) connection.setRequestProperty("Range", rangeHeader);
                int status = connection.getResponseCode();
                if (token.cancelled) throw new IOException("CANCELLED");
                if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                    String location = connection.getHeaderField("Location");
                    connection.disconnect();
                    if (token.connection == connection) token.connection = null;
                    if (location == null || location.trim().isEmpty()) throw new IOException("HTTP_ERROR");
                    URL next = new URL(current, location.trim());
                    current = validateUrl(next.toString(), allowedHosts);
                    continue;
                }
                if (status < 200 || status >= 300) {
                    throw new IOException("HTTP_ERROR");
                }
                return connection;
            } catch (IOException error) {
                try {
                    connection.disconnect();
                } catch (Exception ignored) {
                    // 忽略断开连接异常。
                }
                if (token.connection == connection) token.connection = null;
                if (token.cancelled) throw new IOException("CANCELLED");
                throw error;
            }
        }
        throw new IOException("HTTP_ERROR");
    }

    private static String sha256Hex(byte[] digest) {
        StringBuilder builder = new StringBuilder(digest.length * 2);
        for (byte b : digest) builder.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        return builder.toString();
    }

    private static String sha256File(File file) throws IOException {
        MessageDigest digest;
        try {
            digest = MessageDigest.getInstance("SHA-256");
        } catch (Exception error) {
            throw new IOException("CHECKSUM");
        }
        try (InputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[64 * 1024];
            int read;
            while ((read = input.read(buffer)) != -1) {
                if (read > 0) digest.update(buffer, 0, read);
            }
        }
        return sha256Hex(digest.digest());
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
        final String targetUrl = urlText.trim();
        runTask(call, () -> executeFetchText(call, targetUrl, allowedHosts, timeoutMs, maxBytes));
    }

    private void executeFetchText(
            PluginCall call,
            String urlText,
            List<String> allowedHosts,
            int timeoutMs,
            int maxBytes
    ) {
        CancelToken token = new CancelToken();
        HttpURLConnection connection = null;
        try {
            connection = openFollowingRedirects(urlText, allowedHosts, timeoutMs, null, token);
            long declared = connection.getContentLengthLong();
            if (declared > maxBytes) {
                reject(call, "MANIFEST_INVALID", "版本清单超过大小上限");
                return;
            }
            byte[] bytes;
            try (InputStream input = connection.getInputStream()) {
                ByteArrayOutputStream output = new ByteArrayOutputStream();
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
            result.put("text", new String(bytes, StandardCharsets.UTF_8));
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
            token.connection = null;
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
        final String targetUrl = urlText.trim();
        runTask(call, () -> executeProbe(call, targetUrl, allowedHosts, timeoutMs, rangeBytes));
    }

    private void executeProbe(
            PluginCall call,
            String urlText,
            List<String> allowedHosts,
            int timeoutMs,
            int rangeBytes
    ) {
        CancelToken token = new CancelToken();
        long started = System.nanoTime();
        HttpURLConnection connection = null;
        try {
            connection = openFollowingRedirects(urlText, allowedHosts, timeoutMs, "bytes=0-" + (rangeBytes - 1), token);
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
        } catch (Exception error) {
            JSObject result = new JSObject();
            result.put("ok", false);
            result.put("latencyMs", 0);
            call.resolve(result);
        } finally {
            token.connection = null;
            if (connection != null) connection.disconnect();
        }
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        DownloadTask task = activeDownload.get();
        if (task != null) task.token.cancel();
        JSObject result = new JSObject();
        result.put("cancelled", task != null);
        call.resolve(result);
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
        final String fileName;
        final File target;
        final File tempFile;
        try {
            fileName = safeApkName(call.getString("fileName"));
            File dir = updatesDir();
            target = new File(dir, fileName);
            tempFile = new File(dir, fileName + ".part");
        } catch (IOException error) {
            reject(call, "INVALID_FILE_NAME", "安装包文件名不合法");
            return;
        }
        final DownloadTask task = new DownloadTask(
                call,
                downloadId,
                fileName,
                target,
                tempFile,
                urlText.trim(),
                expectedSha,
                expectedSize,
                maxBytes,
                timeoutMs,
                allowedHosts
        );
        if (!activeDownload.compareAndSet(null, task)) {
            reject(call, "DOWNLOAD_IN_PROGRESS", "已有下载任务进行中，请稍后重试");
            return;
        }
        if (!schedule(() -> executeDownload(task))) {
            activeDownload.compareAndSet(task, null);
            reject(call, "BUSY", "更新任务较多，请稍后重试");
        }
    }

    private void executeDownload(DownloadTask task) {
        PluginCall call = task.call;
        CancelToken token = task.token;
        HttpURLConnection connection = null;
        File tempFile = task.tempFile;
        try {
            if (token.cancelled) throw new IOException("CANCELLED");
            if (tempFile.exists() && !tempFile.delete()) throw new IOException("STORAGE");
            connection = openFollowingRedirects(task.url, task.allowedHosts, task.timeoutMs, null, token);
            long total = connection.getContentLengthLong();
            long totalBytes = total > 0 ? total : -1L;
            if (totalBytes > task.maxBytes) {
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
                    if (token.cancelled) throw new IOException("CANCELLED");
                    if (read == 0) continue;
                    received += read;
                    if (received > task.maxBytes) {
                        throw new IOException("FILE_TOO_LARGE");
                    }
                    output.write(buffer, 0, read);
                    digest.update(buffer, 0, read);
                    long now = System.currentTimeMillis();
                    if (now - lastNotifyAt >= 120 || (totalBytes > 0 && received == totalBytes)) {
                        lastNotifyAt = now;
                        JSObject progress = new JSObject();
                        progress.put("downloadId", task.downloadId);
                        progress.put("received", received);
                        if (totalBytes > 0) progress.put("total", totalBytes);
                        notifyListeners("downloadProgress", progress);
                    }
                }
                output.flush();
            }
            if (token.cancelled) throw new IOException("CANCELLED");
            if (task.expectedSize > 0 && received != task.expectedSize) {
                reject(call, "SIZE_MISMATCH", "安装包大小与版本清单不一致");
                return;
            }
            String sha = sha256Hex(digest.digest());
            if (!sha.equals(task.expectedSha)) {
                reject(call, "CHECKSUM_MISMATCH", "安装包校验失败");
                return;
            }
            if (task.target.exists() && !task.target.delete()) throw new IOException("STORAGE");
            if (!tempFile.renameTo(task.target)) throw new IOException("STORAGE");
            tempFile = null;
            verifiedShaByFile.put(task.fileName, task.expectedSha);
            JSObject result = new JSObject();
            result.put("fileRef", task.fileName);
            result.put("sha256", sha);
            result.put("size", received);
            call.resolve(result);
        } catch (IOException error) {
            if (token.cancelled) {
                reject(call, "CANCELLED", "下载已取消");
            } else {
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
            }
        } catch (Exception error) {
            if (token.cancelled) {
                reject(call, "CANCELLED", "下载已取消");
            } else {
                reject(call, "UNKNOWN", "下载或校验安装包失败");
            }
        } finally {
            token.connection = null;
            if (connection != null) {
                try {
                    connection.disconnect();
                } catch (Exception ignored) {
                    // 忽略断开连接异常。
                }
            }
            if (tempFile != null && tempFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tempFile.delete();
            }
            activeDownload.compareAndSet(task, null);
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
        final String fileRef;
        try {
            fileRef = safeFileRef(call.getString("fileRef"));
        } catch (IOException error) {
            reject(call, "INVALID_FILE_NAME", "安装包文件名不合法");
            return;
        }
        final File file;
        try {
            file = new File(updatesDir(), fileRef);
        } catch (IOException error) {
            reject(call, "STORAGE", "无法访问安装包目录");
            return;
        }
        if (!file.exists()) {
            reject(call, "NO_DOWNLOAD", "安装包不存在，请重新下载");
            return;
        }
        if (!getContext().getPackageManager().canRequestPackageInstalls()) {
            reject(call, "PERMISSION_REQUIRED", "需要允许安装未知来源应用");
            return;
        }
        String expectedParam = call.getString("expectedSha256");
        String expectedSha = expectedParam == null ? null : expectedParam.trim().toLowerCase(Locale.ROOT);
        if (expectedSha != null && expectedSha.isEmpty()) expectedSha = null;
        if (expectedSha == null) expectedSha = verifiedShaByFile.get(fileRef);
        if (expectedSha == null || !expectedSha.matches("[0-9a-f]{64}")) {
            reject(call, "CHECKSUM_REQUIRED", "缺少安装包校验值，请重新下载");
            return;
        }
        final String expected = expectedSha;
        runTask(call, () -> executeInstall(call, fileRef, file, expected));
    }

    private void executeInstall(PluginCall call, String fileRef, File file, String expectedSha) {
        final String actualSha;
        try {
            actualSha = sha256File(file);
        } catch (IOException error) {
            reject(call, "STORAGE", "读取安装包失败，请重新下载");
            return;
        } catch (Exception error) {
            reject(call, "UNKNOWN", "安装包校验失败");
            return;
        }
        if (!actualSha.equals(expectedSha)) {
            verifiedShaByFile.remove(fileRef, expectedSha);
            reject(call, "CHECKSUM_MISMATCH", "安装包校验失败，请重新下载");
            return;
        }
        Runnable launch = () -> {
            try {
                if (!file.exists()) {
                    reject(call, "NO_DOWNLOAD", "安装包不存在，请重新下载");
                    return;
                }
                Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", file);
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(uri, "application/vnd.android.package-archive");
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(intent);
                call.resolve();
            } catch (Exception error) {
                reject(call, "UNKNOWN", "无法调起系统安装器");
            }
        };
        Activity activity = getActivity();
        if (activity != null) {
            activity.runOnUiThread(launch);
        } else {
            launch.run();
        }
    }

    @PluginMethod
    public void removeDownload(PluginCall call) {
        try {
            String fileRef = safeFileRef(call.getString("fileRef"));
            DownloadTask task = activeDownload.get();
            if (task != null && task.fileName.equals(fileRef)) {
                task.token.cancel();
            }
            File file = new File(updatesDir(), fileRef);
            if (file.exists()) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
            }
            verifiedShaByFile.remove(fileRef);
            call.resolve();
        } catch (Exception error) {
            reject(call, "UNKNOWN", "清理更新安装包失败");
        }
    }
}
