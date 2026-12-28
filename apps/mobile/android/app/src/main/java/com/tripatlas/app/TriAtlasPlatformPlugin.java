package com.tripatlas.app;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;

import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * 端侧文件导出/分享适配：
 * - saveTextFile: 调用系统文件选择器（SAF）把离线 HTML / 备份 JSON 保存到用户选定位置
 * - shareText: 写入应用缓存并通过 FileProvider 调用系统分享面板
 * - pickFile: 调用系统文件选择器（SAF）选择收据/附件文件并返回受限大小的内容
 */
@CapacitorPlugin(name = "TriAtlasPlatform")
public class TriAtlasPlatformPlugin extends Plugin {
    private static String safeName(String raw) {
        String value = raw == null ? "tripatlas.txt" : raw.trim();
        if (value.isEmpty()) value = "tripatlas.txt";
        return value.replaceAll("[\\\\/:*?\"<>|\\s]+", "_");
    }

    private String resolveName(PluginCall call, String defaultExt) {
        String name = safeName(call.getString("name", "tripatlas" + defaultExt));
        String lower = name.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".html") || lower.endsWith(".htm") || lower.endsWith(".json") || lower.endsWith(".txt")) {
            return name;
        }
        return name + defaultExt;
    }

    @PluginMethod
    public void saveTextFile(PluginCall call) {
        String content = call.getString("content");
        String mimeType = call.getString("mimeType", "text/plain");
        String name = resolveName(call, ".txt");
        if (content == null) {
            call.reject("缺少文件内容");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(mimeType);
        intent.putExtra(Intent.EXTRA_TITLE, name);
        startActivityForResult(call, intent, "saveFileResult");
    }

    @PluginMethod
    public void saveBinaryFile(PluginCall call) {
        String base64 = call.getString("base64");
        if (base64 == null) {
            call.reject("缺少文件内容");
            return;
        }
        String mimeType = call.getString("mimeType", "application/octet-stream");
        String name = safeName(call.getString("name", "tripatlas.bin"));
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType(mimeType);
        intent.putExtra(Intent.EXTRA_TITLE, name);
        startActivityForResult(call, intent, "saveBinaryFileResult");
    }

    @ActivityCallback
    private void saveBinaryFileResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK) {
            call.reject("已取消保存");
            return;
        }
        Intent data = result.getData();
        Uri uri = data == null ? null : data.getData();
        if (uri == null) {
            call.reject("未选择保存位置");
            return;
        }
        try {
            byte[] bytes = Base64.decode(call.getString("base64", ""), Base64.DEFAULT);
            String mimeType = call.getString("mimeType", "application/octet-stream");
            try (OutputStream out = getContext().getContentResolver().openOutputStream(uri, "w")) {
                if (out == null) throw new IllegalStateException("无法打开输出流");
                out.write(bytes);
            }
            JSObject ret = new JSObject();
            ret.put("uri", uri.toString());
            ret.put("mimeType", mimeType);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("保存文件失败: " + e.getMessage(), e);
        }
    }

    @ActivityCallback
    private void saveFileResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK) {
            call.reject("已取消保存");
            return;
        }
        Intent data = result.getData();
        Uri uri = data == null ? null : data.getData();
        if (uri == null) {
            call.reject("未选择保存位置");
            return;
        }
        try {
            String content = call.getString("content", "");
            String mimeType = call.getString("mimeType", "text/plain");
            try (OutputStream out = getContext().getContentResolver().openOutputStream(uri, "w")) {
                if (out == null) throw new IllegalStateException("无法打开输出流");
                out.write(content.getBytes(StandardCharsets.UTF_8));
            }
            JSObject ret = new JSObject();
            ret.put("uri", uri.toString());
            ret.put("mimeType", mimeType);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("保存文件失败: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void pickFile(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        startActivityForResult(call, intent, "pickFileResult");
    }

    private static byte[] readLimited(InputStream input, int maxBytes) throws IOException {
        if (input == null) throw new IOException("无法读取所选文件");
        try (InputStream in = input; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = in.read(buffer)) != -1) {
                if (out.size() + read > maxBytes) {
                    throw new IOException("所选文件超过大小上限");
                }
                out.write(buffer, 0, read);
            }
            return out.toByteArray();
        }
    }

    @ActivityCallback
    private void pickFileResult(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK) {
            JSObject cancelled = new JSObject();
            cancelled.put("cancelled", true);
            call.resolve(cancelled);
            return;
        }
        Intent data = result.getData();
        Uri uri = data == null ? null : data.getData();
        if (uri == null) {
            call.reject("未选择文件");
            return;
        }
        try {
            int maxBytes = Math.max(1, Math.min(call.getInt("maxBytes", 5 * 1024 * 1024), 20 * 1024 * 1024));
            String name = "附件";
            long declaredSize = -1;
            Context context = getContext();
            try (Cursor cursor = context.getContentResolver().query(
                    uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
                if (cursor != null && cursor.moveToFirst()) {
                    int nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    int sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE);
                    if (nameIndex >= 0 && !cursor.isNull(nameIndex)) name = cursor.getString(nameIndex);
                    if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) declaredSize = cursor.getLong(sizeIndex);
                }
            }
            if (declaredSize > maxBytes) {
                call.reject("所选文件超过大小上限（" + (maxBytes / (1024 * 1024)) + " MB）");
                return;
            }
            if (name != null) name = name.trim();
            if (name == null || name.isEmpty()) name = "附件";
            if (name.length() > 200) name = name.substring(0, 200);
            String mimeType = context.getContentResolver().getType(uri);
            if (mimeType == null || mimeType.isEmpty()) mimeType = "application/octet-stream";
            byte[] bytes;
            try (InputStream in = context.getContentResolver().openInputStream(uri)) {
                bytes = readLimited(in, maxBytes);
            } catch (IOException e) {
                if (e.getMessage() != null && e.getMessage().contains("大小上限")) {
                    call.reject("所选文件超过大小上限（" + (maxBytes / (1024 * 1024)) + " MB）");
                    return;
                }
                throw e;
            }
            if (bytes.length == 0) {
                call.reject("所选文件为空");
                return;
            }
            JSObject ret = new JSObject();
            ret.put("cancelled", false);
            ret.put("name", name);
            ret.put("mimeType", mimeType);
            ret.put("size", bytes.length);
            ret.put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP));
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("读取所选文件失败: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void copyText(PluginCall call) {
        String text = call.getString("text");
        if (text == null) {
            call.reject("缺少复制内容");
            return;
        }
        getActivity().runOnUiThread(() -> {
            try {
                ClipboardManager manager =
                        (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
                if (manager == null) {
                    call.reject("系统剪贴板不可用");
                    return;
                }
                manager.setPrimaryClip(ClipData.newPlainText("TriAtlas", text));
                call.resolve();
            } catch (Exception e) {
                call.reject("复制失败: " + e.getMessage(), e);
            }
        });
    }

    @PluginMethod
    public void markLaunchReady(PluginCall call) {
        if (getActivity() instanceof MainActivity) {
            ((MainActivity) getActivity()).markLaunchReady();
        }
        call.resolve();
    }

    @PluginMethod
    public void shareText(PluginCall call) {
        String title = call.getString("title", "TriAtlas");
        String text = call.getString("text");
        if (text == null) {
            call.reject("缺少分享内容");
            return;
        }
        String lower = title.toLowerCase(Locale.ROOT);
        boolean html = lower.endsWith(".html") || lower.endsWith(".htm") || text.startsWith("<!DOCTYPE") || text.startsWith("<html");
        boolean json = !html && (lower.endsWith(".json") || text.trim().startsWith("{"));
        String mime = html ? "text/html" : (json ? "application/json" : "text/plain");
        String ext = html ? ".html" : (json ? ".json" : ".txt");
        String name = resolveName(call, ext);
        if (!name.contains(".")) name = name + ext;
        try {
            Context context = getContext();
            File dir = new File(context.getCacheDir(), "exports");
            if (!dir.exists() && !dir.mkdirs()) {
                call.reject("无法创建缓存目录");
                return;
            }
            File file = new File(dir, name);
            try (FileOutputStream out = new FileOutputStream(file)) {
                out.write(text.getBytes(StandardCharsets.UTF_8));
            }
            Uri uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", file);
            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType(mime);
            send.putExtra(Intent.EXTRA_STREAM, uri);
            send.putExtra(Intent.EXTRA_SUBJECT, title);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            Intent chooser = Intent.createChooser(send, "分享 " + title);
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getActivity().startActivity(chooser);
            call.resolve();
        } catch (Exception e) {
            call.reject("分享失败: " + e.getMessage(), e);
        }
    }
}
