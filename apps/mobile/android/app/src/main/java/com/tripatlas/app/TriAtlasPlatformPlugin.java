package com.tripatlas.app;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;

import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * 端侧文件导出/分享适配：
 * - saveTextFile: 调用系统文件选择器（SAF）把离线 HTML / 备份 JSON 保存到用户选定位置
 * - shareText: 写入应用缓存并通过 FileProvider 调用系统分享面板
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
