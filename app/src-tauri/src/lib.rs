mod clipboard;
mod deliver;
mod hud;

use std::path::PathBuf;

use serde::Serialize;
use tauri::Manager;
use windows::core::{w, PCWSTR, PWSTR};
use windows::Win32::UI::Controls::Dialogs::{
    GetOpenFileNameW, GetSaveFileNameW, OPENFILENAMEW, OFN_EXPLORER, OFN_FILEMUSTEXIST,
    OFN_HIDEREADONLY, OFN_OVERWRITEPROMPT, OFN_PATHMUSTEXIST,
};

#[derive(Serialize)]
struct OpenedNote {
    path: String,
    name: String,
    content: String,
}

const FILTER: &str = "网页便笺\0*.html;*.htm\0所有文件\0*.*\0\0";

fn pick_path(save: bool, default_name: &str) -> Option<PathBuf> {
    let filter: Vec<u16> = FILTER.encode_utf16().collect();
    let mut buf = [0u16; 1024];
    let name: Vec<u16> = default_name.encode_utf16().collect();
    if name.len() < buf.len() {
        buf[..name.len()].copy_from_slice(&name);
    }

    let mut ofn = OPENFILENAMEW {
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
        lpstrFilter: PCWSTR(filter.as_ptr()),
        lpstrFile: PWSTR(buf.as_mut_ptr()),
        nMaxFile: buf.len() as u32,
        lpstrDefExt: w!("html"),
        Flags: if save {
            OFN_EXPLORER | OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_HIDEREADONLY
        } else {
            OFN_EXPLORER | OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_HIDEREADONLY
        },
        ..Default::default()
    };

    let ok = unsafe {
        if save {
            GetSaveFileNameW(&mut ofn)
        } else {
            GetOpenFileNameW(&mut ofn)
        }
    };
    if !ok.as_bool() {
        return None;
    }
    let len = buf.iter().position(|&c| c == 0).unwrap_or(0);
    Some(PathBuf::from(String::from_utf16_lossy(&buf[..len])))
}

#[tauri::command(async)]
fn save_note(
    path: Option<String>,
    default_name: String,
    content: String,
) -> Result<Option<String>, String> {
    let target = match path {
        Some(path) => PathBuf::from(path),
        None => {
            let name = default_name.trim();
            let name = if name.is_empty() { "无标题便笺.html" } else { name };
            match pick_path(true, name) {
                Some(path) => path,
                None => return Ok(None),
            }
        }
    };
    std::fs::write(&target, content).map_err(|error| error.to_string())?;
    Ok(Some(target.to_string_lossy().into_owned()))
}

#[tauri::command(async)]
fn open_note() -> Result<Option<OpenedNote>, String> {
    let Some(path) = pick_path(false, "") else {
        return Ok(None);
    };
    let content = std::fs::read_to_string(&path).map_err(|error| error.to_string())?;
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(Some(OpenedNote {
        path: path.to_string_lossy().into_owned(),
        name,
        content,
    }))
}

// 复制的同时把内容记进便笺自己的剪贴板，供全局快捷键投放
#[tauri::command]
fn copy_selection(
    app: tauri::AppHandle,
    html: String,
    text: String,
    images: Vec<String>,
) -> Result<(), String> {
    deliver::remember(
        &app,
        deliver::Payload {
            html: html.clone(),
            text: text.clone(),
            images: images.clone(),
        },
    );
    clipboard::copy_selection(html, text, images)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(deliver::Stash::default())
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            hud::create(app.handle());
            deliver::listen(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            // 提示小窗也是窗口，关掉主窗口时要整个退出，别留个幽灵进程占着快捷键
            if window.label() == "main"
                && matches!(event, tauri::WindowEvent::CloseRequested { .. })
            {
                window.app_handle().exit(0);
            }
        })
        .invoke_handler(tauri::generate_handler![
            copy_selection,
            save_note,
            open_note
        ])
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
