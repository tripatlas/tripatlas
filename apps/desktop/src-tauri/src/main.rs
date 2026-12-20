#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::path::{Path, PathBuf};

use tauri::Manager;

fn sanitize_filename(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("tripatlas-export");
    let cleaned: String = base
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_' | ' ') {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "tripatlas-export".to_string()
    } else {
        trimmed.chars().take(120).collect()
    }
}

fn unique_download_path(downloads: &Path, filename: &str) -> PathBuf {
    let candidate = downloads.join(filename);
    if !candidate.exists() {
        return candidate;
    }
    let path = Path::new(filename);
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("tripatlas-export");
    let ext = path.extension().and_then(|value| value.to_str());
    for index in 1..10_000 {
        let name = match ext {
            Some(ext) => format!("{stem} ({index}).{ext}"),
            None => format!("{stem} ({index})"),
        };
        let next = downloads.join(name);
        if !next.exists() {
            return next;
        }
    }
    downloads.join(format!("{stem}-{}.export", std::process::id()))
}

#[tauri::command]
fn desktop_save_file(app: tauri::AppHandle, filename: String, contents: Vec<u8>) -> Result<String, String> {
    let downloads = app
        .path()
        .download_dir()
        .or_else(|_| app.path().document_dir())
        .map_err(|error| format!("无法定位下载目录：{error}"))?;
    fs::create_dir_all(&downloads).map_err(|error| format!("无法创建下载目录：{error}"))?;
    let target = unique_download_path(&downloads, &sanitize_filename(&filename));
    fs::write(&target, contents).map_err(|error| format!("保存文件失败：{error}"))?;
    Ok(target.to_string_lossy().to_string())
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![desktop_save_file])
        .setup(|app| {
            tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
                .title("TripAtlas")
                .inner_size(1280.0, 820.0)
                .min_inner_size(960.0, 640.0)
                .resizable(true)
                .initialization_script(include_str!("../host.js"))
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("运行 TripAtlas 桌面客户端失败");
}
