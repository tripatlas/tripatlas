package com.tripatlas.app;

import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.file.Files;
import java.util.Locale;
import java.util.regex.Pattern;

/**
 * 附件私有目录存储：文件写入 app 私有 filesDir/triatlas/attachments，数据库只存元数据。
 * 仅接受安全 ID（字母数字下划线连字符），写入采用临时文件 + 原子重命名。
 */
@CapacitorPlugin(name = "TriAtlasFiles")
public class TriAtlasFilesPlugin extends Plugin {
    private static final Pattern SAFE_ID = Pattern.compile("^[A-Za-z0-9_-]{1,80}$");
    private static final int MAX_BYTES = 5 * 1024 * 1024;

    private File dir() throws IOException {
        File dir = new File(getContext().getFilesDir(), "triatlas/attachments");
        if (!dir.exists() && !dir.mkdirs()) throw new IOException("无法创建附件目录");
        return dir;
    }

    private File fileFor(String id) throws IOException {
        if (id == null || !SAFE_ID.matcher(id).matches()) throw new IOException("附件 ID 格式不正确");
        return new File(dir(), id);
    }

    private static boolean isTempName(String name) {
        String lower = name.toLowerCase(Locale.ROOT);
        return lower.endsWith(".tmp") || lower.endsWith(".partial") || lower.contains(".tmp-");
    }

    @PluginMethod
    public void put(PluginCall call) {
        String id = call.getString("id");
        String base64 = call.getString("base64");
        if (base64 == null) {
            call.reject("缺少附件内容");
            return;
        }
        byte[] bytes;
        try {
            bytes = Base64.decode(base64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("附件内容编码不正确");
            return;
        }
        if (bytes.length == 0) {
            call.reject("附件内容为空");
            return;
        }
        if (bytes.length > MAX_BYTES) {
            call.reject("附件不能超过 5 MB");
            return;
        }
        File temp = null;
        try {
            File target = fileFor(id);
            temp = new File(target.getParentFile(), target.getName() + "." + System.nanoTime() + ".tmp");
            try (FileOutputStream out = new FileOutputStream(temp)) {
                out.write(bytes);
                out.flush();
                out.getFD().sync();
            }
            if (!temp.renameTo(target)) throw new IOException("附件保存失败");
            temp = null;
            call.resolve();
        } catch (Exception e) {
            call.reject("附件保存失败: " + e.getMessage(), e);
        } finally {
            if (temp != null) {
                //noinspection ResultOfMethodCallIgnored
                temp.delete();
            }
        }
    }

    @PluginMethod
    public void get(PluginCall call) {
        String id = call.getString("id");
        try {
            File file = fileFor(id);
            JSObject ret = new JSObject();
            if (!file.exists()) {
                ret.put("base64", null);
                call.resolve(ret);
                return;
            }
            if (file.length() > MAX_BYTES) {
                call.reject("附件文件超过大小上限");
                return;
            }
            byte[] bytes = Files.readAllBytes(file.toPath());
            ret.put("base64", Base64.encodeToString(bytes, Base64.NO_WRAP));
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("附件读取失败: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void delete(PluginCall call) {
        String id = call.getString("id");
        try {
            File file = fileFor(id);
            if (file.exists() && !file.delete()) throw new IOException("无法删除附件文件");
            call.resolve();
        } catch (Exception e) {
            call.reject("附件删除失败: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void listIds(PluginCall call) {
        try {
            JSArray ids = new JSArray();
            File[] files = dir().listFiles();
            if (files != null) {
                for (File file : files) {
                    if (file.isFile() && SAFE_ID.matcher(file.getName()).matches()) {
                        ids.put(file.getName());
                    }
                }
            }
            JSObject ret = new JSObject();
            ret.put("ids", ids);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("附件列表读取失败: " + e.getMessage(), e);
        }
    }

    /** 清理崩溃遗留的临时写入文件（与数据库提交无关的孤儿文件由启动对账清理）。 */
    @PluginMethod
    public void cleanupTemp(PluginCall call) {
        try {
            int removed = 0;
            File[] files = dir().listFiles();
            if (files != null) {
                for (File file : files) {
                    if (file.isFile() && isTempName(file.getName()) && file.delete()) {
                        removed += 1;
                    }
                }
            }
            JSObject ret = new JSObject();
            ret.put("removed", removed);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("临时附件清理失败: " + e.getMessage(), e);
        }
    }
}
