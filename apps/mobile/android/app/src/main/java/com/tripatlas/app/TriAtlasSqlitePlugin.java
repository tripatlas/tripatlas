package com.tripatlas.app;

import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.File;
import java.util.HashMap;
import java.util.Map;

/**
 * 包装 Android 系统 SQLiteDatabase 的薄插件，只做连接、执行与查询，
 * 不含任何业务模型或迁移逻辑（迁移、仓储都在 JS 侧的 @tripatlas/local-data）。
 * 绑定参数仅支持字符串 / 数字 / null（rawQuery 的 selectionArgs 是字符串数组）。
 */
@CapacitorPlugin(name = "TriAtlasSqlite")
public class TriAtlasSqlitePlugin extends Plugin {
    private final Map<String, SQLiteDatabase> databases = new HashMap<>();

    private SQLiteDatabase requireDb(PluginCall call) {
        String name = call.getString("name");
        SQLiteDatabase db = name == null ? null : databases.get(name);
        if (db == null || !db.isOpen()) {
            call.reject("数据库未打开: " + name);
            return null;
        }
        return db;
    }

    @PluginMethod
    public void open(PluginCall call) {
        String name = call.getString("name");
        if (name == null || name.isEmpty()) {
            call.reject("缺少数据库名");
            return;
        }
        SQLiteDatabase existing = databases.get(name);
        if (existing != null && existing.isOpen()) {
            call.resolve();
            return;
        }
        File file = getContext().getDatabasePath(name);
        File parent = file.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            call.reject("无法创建数据库目录");
            return;
        }
        try {
            SQLiteDatabase db = SQLiteDatabase.openOrCreateDatabase(file, null);
            databases.put(name, db);
            call.resolve();
        } catch (Exception e) {
            call.reject("打开数据库失败: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void close(PluginCall call) {
        String name = call.getString("name");
        if (name == null) {
            call.reject("缺少数据库名");
            return;
        }
        SQLiteDatabase db = databases.remove(name);
        if (db != null && db.isOpen()) {
            db.close();
        }
        call.resolve();
    }

    @PluginMethod
    public void execute(PluginCall call) {
        SQLiteDatabase db = requireDb(call);
        if (db == null) {
            return;
        }
        String sql = call.getString("sql");
        if (sql == null) {
            call.reject("缺少 SQL");
            return;
        }
        JSArray params = call.getArray("params");
        try {
            if (params == null || params.length() == 0) {
                db.execSQL(sql);
            } else {
                Object[] bindArgs = new Object[params.length()];
                for (int i = 0; i < params.length(); i++) {
                    bindArgs[i] = normalizeParam(params.get(i));
                }
                db.execSQL(sql, bindArgs);
            }
            // 无参写入与绑定参数写入共用同一 changes() 读取，空参数分支不再恒返回 0。
            long changes = queryLong(db, "SELECT changes()");
            JSObject result = new JSObject();
            result.put("changes", changes);
            if (changes > 0 && looksLikeInsert(sql)) {
                result.put("lastInsertRowid", queryLong(db, "SELECT last_insert_rowid()"));
            }
            call.resolve(result);
        } catch (Exception e) {
            call.reject("SQLite 执行失败: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void query(PluginCall call) {
        SQLiteDatabase db = requireDb(call);
        if (db == null) {
            return;
        }
        String sql = call.getString("sql");
        if (sql == null) {
            call.reject("缺少 SQL");
            return;
        }
        JSArray params = call.getArray("params");
        try {
            Cursor cursor;
            if (params == null || params.length() == 0) {
                cursor = db.rawQuery(sql, null);
            } else {
                String[] args = new String[params.length()];
                for (int i = 0; i < params.length(); i++) {
                    Object value = params.get(i);
                    args[i] = (value == null || value == JSONObject.NULL) ? null : String.valueOf(value);
                }
                cursor = db.rawQuery(sql, args);
            }
            JSArray rows = new JSArray();
            try {
                String[] columns = cursor.getColumnNames();
                while (cursor.moveToNext()) {
                    JSObject row = new JSObject();
                    for (int i = 0; i < columns.length; i++) {
                        switch (cursor.getType(i)) {
                            case Cursor.FIELD_TYPE_NULL:
                                row.put(columns[i], JSONObject.NULL);
                                break;
                            case Cursor.FIELD_TYPE_INTEGER:
                                row.put(columns[i], cursor.getLong(i));
                                break;
                            case Cursor.FIELD_TYPE_FLOAT:
                                row.put(columns[i], cursor.getDouble(i));
                                break;
                            case Cursor.FIELD_TYPE_BLOB:
                                row.put(columns[i], JSONObject.NULL);
                                break;
                            default:
                                row.put(columns[i], cursor.getString(i));
                                break;
                        }
                    }
                    rows.put(row);
                }
            } finally {
                cursor.close();
            }
            JSObject result = new JSObject();
            result.put("rows", rows);
            call.resolve(result);
        } catch (Exception e) {
            call.reject("SQLite 查询失败: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void databasePath(PluginCall call) {
        String name = call.getString("name");
        if (name == null || name.isEmpty()) {
            call.reject("缺少数据库名");
            return;
        }
        JSObject result = new JSObject();
        result.put("path", getContext().getDatabasePath(name).getAbsolutePath());
        call.resolve(result);
    }

    @PluginMethod
    public void noBackupDir(PluginCall call) {
        try {
            File dir = new File(getContext().getNoBackupFilesDir(), "triatlas");
            if (!dir.exists() && !dir.mkdirs()) throw new IllegalStateException("无法创建 no_backup 目录");
            JSObject result = new JSObject();
            result.put("path", dir.getAbsolutePath());
            call.resolve(result);
        } catch (Exception e) {
            call.reject("无法获取 no_backup 目录: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void pruneBackupFiles(PluginCall call) {
        String prefix = call.getString("prefix");
        if (prefix == null || prefix.isEmpty()) {
            call.reject("缺少备份前缀");
            return;
        }
        int keep = call.getInt("keep", 3);
        if (keep < 0) keep = 0;
        try {
            File dir = new File(getContext().getNoBackupFilesDir(), "triatlas");
            File[] files = dir.listFiles((d, name) -> name.startsWith(prefix));
            int deleted = 0;
            if (files != null && files.length > keep) {
                java.util.Arrays.sort(files, (a, b) -> Long.compare(b.lastModified(), a.lastModified()));
                for (int i = keep; i < files.length; i++) {
                    if (files[i].isFile() && files[i].delete()) deleted++;
                }
            }
            JSObject result = new JSObject();
            result.put("deleted", deleted);
            call.resolve(result);
        } catch (Exception e) {
            call.reject("清理旧迁移备份失败: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void remove(PluginCall call) {
        String name = call.getString("name");
        if (name == null || name.isEmpty()) {
            call.reject("缺少数据库名");
            return;
        }
        SQLiteDatabase db = databases.remove(name);
        if (db != null && db.isOpen()) {
            db.close();
        }
        getContext().deleteDatabase(name);
        call.resolve();
    }

    private static Object normalizeParam(Object value) {
        if (value == null || value == JSONObject.NULL) {
            return null;
        }
        if (value instanceof Number || value instanceof String) {
            return value;
        }
        return String.valueOf(value);
    }

    private static long queryLong(SQLiteDatabase db, String sql) {
        Cursor cursor = db.rawQuery(sql, null);
        try {
            return cursor.moveToFirst() ? cursor.getLong(0) : 0L;
        } finally {
            cursor.close();
        }
    }

    private static boolean looksLikeInsert(String sql) {
        String normalized = sql.trim().toUpperCase(java.util.Locale.ROOT);
        return normalized.startsWith("INSERT") || normalized.startsWith("REPLACE");
    }
}
