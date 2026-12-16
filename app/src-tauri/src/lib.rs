mod attachments;
mod autoadd;
mod clipboard;
mod deliver;
mod hud;
mod panel;
mod settings;
mod webview_mem;

use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};

use serde::Serialize;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager};
use tauri_plugin_autostart::ManagerExt;
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
    CoTaskMemFree, CoUninitialize,
};
use windows::Win32::UI::Controls::Dialogs::{
    GetOpenFileNameW, GetSaveFileNameW, OFN_EXPLORER, OFN_FILEMUSTEXIST, OFN_HIDEREADONLY,
    OFN_OVERWRITEPROMPT, OFN_PATHMUSTEXIST, OPENFILENAMEW,
};
use windows::Win32::UI::Shell::{
    FOS_PICKFOLDERS, FileOpenDialog, IFileOpenDialog, SIGDN_FILESYSPATH, ShellExecuteW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    HWND_NOTOPMOST, HWND_TOPMOST, SW_SHOWNORMAL, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    SetForegroundWindow, SetWindowPos,
};
use windows::core::{HSTRING, IUnknown, PCWSTR, PWSTR, w};

#[derive(Serialize)]
struct OpenedNote {
    path: String,
    name: String,
    content: String,
}

#[derive(Serialize)]
struct NoteSummary {
    path: String,
    name: String,
    modified: u64,
    content: String,
}

#[derive(Serialize)]
struct CopyResult {
    complete: bool,
    // 有附件还在写缓存：剪贴板没有改动，前端据此取消剪切
    pending: bool,
}

// 每个便笺窗口打开的文件；总览靠它把点击落到已经开着的窗口上
#[derive(Default)]
struct NoteWindows {
    paths: Mutex<HashMap<String, String>>,
    // 新建窗口要打开的文件，等前端就绪后来取
    initial: Mutex<HashMap<String, String>>,
}

// 总览只读开头一段；整篇读进来只为渲染一张 220×150 的卡片
const PREVIEW_BYTES: usize = 256 * 1024;
const MAX_NOTES: usize = 200;

const FILTER: &str = "网页便笺\0*.html;*.htm\0所有文件\0*.*\0\0";

fn pick_path(save: bool, initial: &str, owner: Option<HWND>) -> Option<PathBuf> {
    let filter: Vec<u16> = FILTER.encode_utf16().collect();
    let mut buf = [0u16; 1024];
    let initial: Vec<u16> = initial.encode_utf16().collect();
    if initial.len() < buf.len() {
        buf[..initial.len()].copy_from_slice(&initial);
    }

    let mut ofn = OPENFILENAMEW {
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: owner.unwrap_or_default(),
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

const UNTITLED: &str = "无标题便笺";

fn note_file_name(name: &str) -> String {
    let name = name.trim();
    let name = if name.is_empty() { UNTITLED } else { name };
    if name.to_ascii_lowercase().ends_with(".html") {
        name.to_string()
    } else {
        format!("{name}.html")
    }
}

fn untitled_name_at(n: u32) -> String {
    if n == 1 {
        UNTITLED.to_string()
    } else {
        format!("{UNTITLED} ({n})")
    }
}

// 每个窗口打开时取一个默认标题：第一个“无标题便笺”，之后依次编号，重名仍交给保存时处理
static UNTITLED_SEQ: AtomicU32 = AtomicU32::new(0);

#[tauri::command]
fn untitled_name() -> String {
    untitled_name_at(UNTITLED_SEQ.fetch_add(1, Ordering::Relaxed) + 1)
}

// 写便笺的同时更新附件引用；引用更新失败只记日志，不影响便笺本身
fn write_note(app: &tauri::AppHandle, target: &PathBuf, content: &str) -> Result<(), String> {
    std::fs::write(target, content).map_err(|error| error.to_string())?;
    if let Err(error) = attachments::sync_note(app, target, content) {
        log::error!("附件引用更新失败: {error}");
    }
    Ok(())
}

#[tauri::command(async)]
fn save_note(
    app: tauri::AppHandle,
    path: Option<String>,
    default_name: String,
    content: String,
    dir: Option<String>,
) -> Result<Option<String>, String> {
    let target = match path {
        Some(path) => PathBuf::from(path),
        None => {
            let name = note_file_name(&default_name);
            let dir = dir.filter(|dir| !dir.trim().is_empty());

            // 设置里选了保存文件夹就直接落盘；同名文件已存在时仍弹窗，免得覆盖旧便笺
            if let Some(dir) = &dir {
                let direct = PathBuf::from(dir).join(&name);
                if !direct.exists() {
                    write_note(&app, &direct, &content)?;
                    return Ok(Some(direct.to_string_lossy().into_owned()));
                }
            }

            let initial = match dir {
                Some(dir) => PathBuf::from(dir).join(&name),
                None => PathBuf::from(&name),
            };
            let initial = initial.to_string_lossy().into_owned();
            match pick_path(true, &initial, None) {
                Some(path) => path,
                None => return Ok(None),
            }
        }
    };
    write_note(&app, &target, &content)?;
    Ok(Some(target.to_string_lossy().into_owned()))
}

// 标题不能带路径分隔符或 Windows 保留字符，否则改名会把文件挪到别处或直接失败
fn safe_note_name(name: &str) -> Result<String, String> {
    if name.chars().any(|c| "\\/:*?\"<>|".contains(c)) {
        return Err("标题里不能有 \\ / : * ? \" < > |".to_string());
    }
    Ok(note_file_name(name))
}

// 双击标题改名：文件跟着改名，附件引用记到新路径；旧路径的引用在退出清理时移除
#[tauri::command(async)]
fn rename_note(app: tauri::AppHandle, path: String, name: String) -> Result<String, String> {
    let from = PathBuf::from(&path);
    let dir = from.parent().ok_or_else(|| "便笺路径无效".to_string())?;
    let target = dir.join(safe_note_name(&name)?);
    let same = target
        .to_string_lossy()
        .eq_ignore_ascii_case(&from.to_string_lossy());
    if same {
        return Ok(path);
    }
    if target.exists() {
        return Err(format!("{} 已存在", target.to_string_lossy()));
    }
    std::fs::rename(&from, &target).map_err(|error| error.to_string())?;
    if let Ok(content) = std::fs::read_to_string(&target) {
        if let Err(error) = attachments::sync_note(&app, &target, &content) {
            log::error!("附件引用更新失败: {error}");
        }
    }
    Ok(target.to_string_lossy().into_owned())
}

// 删除便笺：只删便笺文件本身，附件缓存留给退出时的清理
#[tauri::command(async)]
fn delete_note(path: String) -> Result<(), String> {
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        // 文件本来就不在了也当作删除成功
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

// 总览删除：文件删掉后，已经打开它的便笺窗口也要处理
fn delete_note_and_windows(app: &tauri::AppHandle, path: &str) -> Result<(), String> {
    delete_note(path.to_string())?;

    let labels: Vec<String> = app
        .state::<NoteWindows>()
        .paths
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, saved)| saved.eq_ignore_ascii_case(path))
        .map(|(label, _)| label.clone())
        .collect();
    for label in labels {
        if label == "main" {
            // 主窗口不能关，交给前端清空编辑器
            let hidden = app
                .get_webview_window("main")
                .is_some_and(|window| !window.is_visible().unwrap_or(false));
            if hidden {
                // 后台挂起时脚本不跑，先唤醒再发事件
                if let Some(window) = app.get_webview_window("main") {
                    webview_mem::resume(&window);
                }
            }
            let _ = app.emit_to(
                "main",
                "desknote-note-deleted",
                serde_json::json!({ "path": path }),
            );
            if hidden {
                let app = app.clone();
                std::thread::spawn(move || {
                    // shortcut: 等前端处理完事件再重新挂起，固定延时；事件处理变慢时需要改成前端确认
                    std::thread::sleep(std::time::Duration::from_millis(500));
                    if let Some(window) = app.get_webview_window("main") {
                        if !window.is_visible().unwrap_or(false) {
                            webview_mem::suspend(&window);
                        }
                    }
                });
            }
        } else if label.starts_with("note-") {
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.destroy();
            }
        }
    }
    Ok(())
}

#[tauri::command(async)]
fn delete_notes(app: tauri::AppHandle, paths: Vec<String>) -> Result<(), String> {
    let mut first_error = None;
    for path in paths {
        if let Err(error) = delete_note_and_windows(&app, &path) {
            first_error.get_or_insert(error);
        }
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

// 在资源管理器里选中这个便笺
#[tauri::command]
fn reveal_note(path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    if !target.is_file() {
        return Err("便笺文件不存在".to_string());
    }
    let params = HSTRING::from(format!("/select,\"{}\"", target.display()));
    if unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            w!("explorer.exe"),
            &params,
            None,
            SW_SHOWNORMAL,
        )
    }
    .0 as usize
        > 32
    {
        Ok(())
    } else {
        Err("无法在资源管理器中显示".to_string())
    }
}

fn opened_note(app: &tauri::AppHandle, path: PathBuf) -> Result<OpenedNote, String> {
    let content = std::fs::read_to_string(&path).map_err(|error| error.to_string())?;
    if let Err(error) = attachments::sync_note(app, &path, &content) {
        log::error!("附件引用更新失败: {error}");
    }
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(OpenedNote {
        path: path.to_string_lossy().into_owned(),
        name,
        content,
    })
}

#[tauri::command(async)]
fn open_note(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<Option<OpenedNote>, String> {
    let Some(path) = pick_path(false, "", window.hwnd().ok()) else {
        return Ok(None);
    };
    opened_note(&app, path).map(Some)
}

// 总览：扫一层保存目录，按修改时间倒序。完整网页（浏览器另存的那种）不是便笺，跳过
fn scan_notes(dir: &std::path::Path) -> Result<Vec<NoteSummary>, String> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.to_string()),
    };

    let mut notes = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let extension = path
            .extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        if !path.is_file() || (extension != "html" && extension != "htm") {
            continue;
        }
        let modified = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|elapsed| elapsed.as_millis() as u64)
            .unwrap_or(0);
        let Ok(file) = std::fs::File::open(&path) else {
            continue;
        };
        let mut bytes = Vec::with_capacity(PREVIEW_BYTES);
        if file
            .take(PREVIEW_BYTES as u64)
            .read_to_end(&mut bytes)
            .is_err()
        {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        // 便笺是 HTML 片段；浏览器另存的完整网页以 <!doctype 或 <html 开头
        let head: String = text
            .trim_start_matches('\u{feff}')
            .trim_start()
            .chars()
            .take(64)
            .collect::<String>()
            .to_ascii_lowercase();
        if head.starts_with("<html") || head.starts_with("<!doctype") {
            continue;
        }
        notes.push(NoteSummary {
            path: path.to_string_lossy().into_owned(),
            name: path
                .file_stem()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default(),
            modified,
            content: text.into_owned(),
        });
    }

    notes.sort_by(|a, b| b.modified.cmp(&a.modified));
    notes.truncate(MAX_NOTES);
    Ok(notes)
}

#[tauri::command(async)]
fn list_notes(dir: Option<String>) -> Result<Vec<NoteSummary>, String> {
    let Some(dir) = dir.filter(|dir| !dir.trim().is_empty()) else {
        return Ok(Vec::new());
    };
    scan_notes(std::path::Path::new(&dir))
}

// 复制的同时把内容记进便笺自己的剪贴板，供全局快捷键投放
#[tauri::command]
fn copy_selection(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    html: String,
    text: String,
    preview: Option<String>,
    images: Vec<String>,
    files: Vec<clipboard::ClipFile>,
    segments: Vec<deliver::Segment>,
    delete_on_paste: bool,
    cut: bool,
) -> Result<CopyResult, String> {
    // 附件还在写缓存时不能写半份剪贴板，也不能记进剪贴栏
    if files
        .iter()
        .any(|file| attachments::is_importing(&file.file))
    {
        hud::status(
            &app,
            if cut {
                "附件保存中，剪切已取消"
            } else {
                "附件保存中，请稍后再复制"
            },
        );
        return Ok(CopyResult {
            complete: false,
            pending: true,
        });
    }

    let payload = deliver::remember(
        &app,
        deliver::Payload {
            html: html.clone(),
            text: text.clone(),
            preview: deliver::stash_preview(preview.as_deref().unwrap_or(&text)),
            images: images.clone(),
            files: files.clone(),
            segments,
            ..Default::default()
        },
    );
    let complete = clipboard::copy_selection(&app, html, text, images, files)?;
    if !complete {
        hud::status(&app, "有附件不可用，未完整复制");
    }
    // 图片或附件没写全时粘贴出去的并不完整，不能删原文
    deliver::set_pending_delete(
        delete_on_paste && complete,
        payload,
        window.label().to_string(),
    );
    Ok(CopyResult {
        complete,
        pending: false,
    })
}

// 拖入或粘贴的文件先存进应用附件缓存，便笺里只留内容键
#[tauri::command(async)]
fn import_attachment(
    app: tauri::AppHandle,
    data: String,
    token: Option<String>,
) -> Result<String, String> {
    attachments::import_tracked(&app, &data, token.as_deref())
}

// 大文件分块导入：前端每次送一块，后端边收边写，避免整份读进内存
#[tauri::command(async)]
fn begin_upload(app: tauri::AppHandle, token: Option<String>) -> Result<u64, String> {
    attachments::begin_upload(&app, token.as_deref())
}

#[tauri::command(async)]
fn append_upload(id: u64, data: String) -> Result<(), String> {
    attachments::append_upload(id, &data)
}

#[tauri::command(async)]
fn finish_upload(app: tauri::AppHandle, id: u64) -> Result<attachments::StoredFile, String> {
    attachments::finish_upload(&app, id)
}

#[tauri::command(async)]
fn abort_upload(id: u64) {
    attachments::abort_upload(id)
}

#[tauri::command(async)]
fn import_local_attachment(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    path: PathBuf,
    reference: bool,
    token: Option<String>,
) -> Result<serde_json::Value, String> {
    if !path.is_absolute() {
        return Err("附件需要本地文件路径".to_string());
    }
    let meta = std::fs::metadata(&path).map_err(|error| error.to_string())?;
    if !meta.is_file() {
        return Err("只能添加文件".to_string());
    }
    let size = meta.len();
    if !reference {
        if size > autoadd::FILE_LIMIT {
            return Err("单独保存的附件最大 1 GB".to_string());
        }
        if size > autoadd::IMAGE_LIMIT && attachments::file_mime(&path).starts_with("image/") {
            return Err("单独保存的图片最大 50 MB".to_string());
        }
    }
    let stored = if reference {
        attachments::link_file(&app, &path)?
    } else {
        let progress = token.map(|token| attachments::ProgressSink {
            label: window.label().to_string(),
            token,
        });
        attachments::import_path(&app, &path, progress.as_ref())?
    };
    if stored.mime.starts_with("image/") && size <= autoadd::IMAGE_LIMIT {
        return Ok(
            serde_json::json!({ "type": "image", "src": attachments::reference(&stored.key) }),
        );
    }
    let name = path
        .file_name()
        .ok_or_else(|| "无法获取文件名".to_string())?;
    Ok(serde_json::json!({
        "type": "file",
        "file": stored.key,
        "name": name.to_string_lossy(),
        "mime": stored.mime,
        "size": size,
    }))
}

#[tauri::command]
fn clipboard_file_paths(names: Vec<String>) -> Option<Vec<PathBuf>> {
    autoadd::clipboard_file_paths(&names)
}

#[tauri::command(async)]
fn open_attachment(app: tauri::AppHandle, file: String, name: String) -> Result<(), String> {
    let target = if attachments::is_link(&file) {
        attachments::resolve_link(&app, &file).ok_or_else(|| "找不到原文件".to_string())?
    } else {
        // 缓存文件以内容键命名，临时副本保留扩展名以便系统选择默认应用。
        let source =
            attachments::resolve(&app, &file).ok_or_else(|| "附件不存在或已被清理".to_string())?;
        let dir = std::env::temp_dir().join("desknote-open").join(&file);
        std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        let target = dir.join(clipboard::safe_file_name(&name));
        std::fs::copy(&source, &target).map_err(|error| error.to_string())?;
        target
    };

    let target = HSTRING::from(target.as_os_str());
    // ShellExecuteW 的返回值大于 32 才算打开成功
    if unsafe { ShellExecuteW(None, w!("open"), &target, None, None, SW_SHOWNORMAL) }.0 as usize
        > 32
    {
        Ok(())
    } else {
        Err("系统里没有能打开这个文件的应用".to_string())
    }
}

#[tauri::command]
fn hide_clipboard(app: tauri::AppHandle) {
    panel::hide(&app);
}

#[tauri::command]
fn list_stash(app: tauri::AppHandle) -> Vec<deliver::StashItem> {
    deliver::list(&app)
}

#[tauri::command(async)]
fn paste_stash(app: tauri::AppHandle, id: u64) -> Result<(), String> {
    deliver::paste_from_stash(&app, id)
}

// 便笺内部 Ctrl+V：剪贴板还是本应用写的内容时，拿回原始 HTML（图片仍是附件引用）
#[tauri::command]
fn paste_payload(app: tauri::AppHandle) -> Option<deliver::Payload> {
    deliver::own_payload(&app)
}

#[tauri::command]
fn clear_stash(app: tauri::AppHandle) {
    deliver::clear(&app);
}

#[tauri::command]
fn set_hotkeys(copy: String, paste: String, open: String, show: String) -> Result<(), String> {
    deliver::set_hotkeys(copy, paste, open, show)
}

#[tauri::command]
fn pause_hotkeys(paused: bool) {
    deliver::set_paused(paused);
}

#[tauri::command]
fn set_auto_add(image: bool, text: bool, file: bool) {
    autoadd::set_enabled(image, text, file);
}

// 便笺里发生粘贴（Ctrl+V 或右键菜单）：按粘贴的文字消费对应的自动添加条目
#[tauri::command]
fn note_pasted(app: tauri::AppHandle, text: String) {
    autoadd::consume_on_note_paste(&app, &text);
}

// 便笺里粘贴图片：按图片内容消费对应的自动添加条目
#[tauri::command]
fn note_pasted_image(app: tauri::AppHandle, data: String) {
    autoadd::consume_on_note_paste_image(&app, &data);
}

// 便笺里粘贴文件（右键菜单粘贴没有键盘钩子）：先按文件名匹配，再退回按剪贴板匹配
#[tauri::command]
fn note_pasted_files(app: tauri::AppHandle, names: Vec<String>) {
    if !autoadd::consume_on_note_paste_files(&app, &names) {
        autoadd::consume_on_paste(&app);
    }
}

#[tauri::command]
fn cache_dir(app: tauri::AppHandle) -> String {
    attachments::current_dir(&app)
}

#[tauri::command(async)]
fn set_cache_dir(app: tauri::AppHandle, dir: Option<String>) -> Result<String, String> {
    attachments::set_dir(&app, dir.as_deref())
}

// 手动清理：keep 是当前编辑器里还没保存的附件引用
#[tauri::command(async)]
fn cleanup_attachments(app: tauri::AppHandle, keep: Vec<String>) -> Result<usize, String> {
    attachments::cleanup_now(&app, &keep)
}

fn exit_app(app: &tauri::AppHandle) {
    attachments::cleanup(app);
    app.exit(0);
}

#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    exit_app(&app);
}

// 托盘菜单关掉后系统会拒绝 SetForegroundWindow，被挡住的窗口不会自己跑到前面；
// 先短暂置顶把窗口压到最前，再交回普通层级
#[tauri::command]
fn focus_window(window: tauri::WebviewWindow) -> Result<(), String> {
    webview_mem::resume(&window);
    let _ = window.unminimize();
    let _ = window.show();
    let hwnd = window.hwnd().map_err(|error| error.to_string())?;
    unsafe {
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
        let _ = SetWindowPos(
            hwnd,
            Some(HWND_NOTOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE,
        );
        let _ = SetForegroundWindow(hwnd);
    }
    Ok(())
}

// 托盘“退出”的待处理窗口队列，主窗口放最后
static QUIT_QUEUE: Mutex<Vec<String>> = Mutex::new(Vec::new());

// 问队列里的下一个窗口；都处理完才真正退出
// shortcut: 前端不响应（WebView 卡死）时退出流程会停住，需要时再加超时
fn quit_next(app: &tauri::AppHandle) {
    let next = QUIT_QUEUE.lock().unwrap().first().cloned();
    match next {
        Some(label) => {
            // 主窗口可能在后台挂起，先唤醒再通知退出流程
            if let Some(window) = app.get_webview_window(&label) {
                webview_mem::resume(&window);
            }
            if let Err(error) = app.emit_to(label.as_str(), "desknote-quit-window", ()) {
                log::error!("退出流程通知窗口 {label} 失败: {error}");
                QUIT_QUEUE.lock().unwrap().remove(0);
                quit_next(app);
            }
        }
        None => exit_app(app),
    }
}

fn start_quit(app: &tauri::AppHandle) {
    let mut queue = QUIT_QUEUE.lock().unwrap();
    if !queue.is_empty() {
        return; // 退出流程已在进行中（可能正等着用户处理弹窗）
    }
    let mut labels: Vec<String> = app
        .webview_windows()
        .keys()
        .filter(|label| label.as_str() == "main" || label.starts_with("note-"))
        .cloned()
        .collect();
    labels.sort_by_key(|label| label == "main");
    *queue = labels;
    drop(queue);
    quit_next(app);
}

// 前端窗口处理完未保存检查后回报：proceed=false 表示用户取消，停止退出
#[tauri::command]
fn quit_window_done(app: tauri::AppHandle, proceed: bool) {
    let mut queue = QUIT_QUEUE.lock().unwrap();
    if queue.is_empty() {
        return; // 不在退出流程中，或已取消
    }
    if !proceed {
        queue.clear();
        drop(queue);
        // 取消退出后主窗口仍是后台隐藏状态，恢复挂起
        if let Some(window) = app.get_webview_window("main") {
            if !window.is_visible().unwrap_or(false) {
                webview_mem::suspend(&window);
            }
        }
        return;
    }
    queue.remove(0);
    drop(queue);
    quit_next(&app);
}

// 从上一个窗口右下错开一点；右下放不下就回到工作区左上角重新叠
fn cascade(x: i32, y: i32, width: i32, height: i32, area: (i32, i32, i32, i32)) -> (i32, i32) {
    let (left, top, right, bottom) = area;
    let (x, y) = (x + 4, y + 4);
    if x + width > right || y + height > bottom {
        (left + 4, top + 4)
    } else {
        (x, y)
    }
}

// 开一个便笺窗口；initial 是要打开的文件，空着就是新便笺
fn create_note_window(
    app: &tauri::AppHandle,
    source: Option<&tauri::WebviewWindow>,
    initial: Option<PathBuf>,
) -> Result<tauri::WebviewWindow, String> {
    static NEXT: AtomicU32 = AtomicU32::new(1);
    // 错位以上一个新建的窗口为参照；它已经关了就从来源窗口算
    static LAST: Mutex<Option<String>> = Mutex::new(None);
    let last = LAST
        .lock()
        .unwrap()
        .as_deref()
        .and_then(|label| app.get_webview_window(label));
    let current = source.cloned();
    let source = last
        .clone()
        .or_else(|| current.clone())
        .or_else(|| app.get_webview_window("main"))
        .ok_or_else(|| "找不到主窗口".to_string())?;
    let mut config = app.config().app.windows[0].clone();
    // 新窗口沿用当前窗口大小（从总览等非便笺窗口打开时用上一个便笺或主窗口的大小）
    if let Some(size_from) = current.as_ref().or(Some(&source)) {
        if let (Ok(size), Ok(scale)) = (size_from.inner_size(), size_from.scale_factor()) {
            config.width = size.width as f64 / scale;
            config.height = size.height as f64 / scale;
        }
    }
    let label = format!("note-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    config.label = label.clone();
    // 先隐藏创建，定位好再显示，免得窗口先在默认位置露一下再跳过去
    config.center = false;
    config.visible = false;
    // 页面可能在 build 返回前就开始跑，初始文件要在建窗前登记好
    if let Some(path) = initial {
        let path = path.to_string_lossy().into_owned();
        let state = app.state::<NoteWindows>();
        state
            .paths
            .lock()
            .unwrap()
            .insert(label.clone(), path.clone());
        state.initial.lock().unwrap().insert(label.clone(), path);
    }
    let created = match tauri::WebviewWindowBuilder::from_config(app, &config)
        .and_then(|builder| {
            #[cfg(windows)]
            let builder = match webview_mem::environment(app) {
                Some(env) => builder.with_environment(env.0),
                None => builder,
            };
            builder.build()
        })
    {
        Ok(created) => created,
        Err(error) => {
            let state = app.state::<NoteWindows>();
            state.paths.lock().unwrap().remove(&label);
            state.initial.lock().unwrap().remove(&label);
            return Err(error.to_string());
        }
    };

    if let (Ok(from), Ok(size)) = (source.outer_position(), created.outer_size()) {
        let area = source.current_monitor().ok().flatten().map(|monitor| {
            let area = monitor.work_area();
            (
                area.position.x,
                area.position.y,
                area.position.x + area.size.width as i32,
                area.position.y + area.size.height as i32,
            )
        });
        let (x, y) = match area {
            Some(area) => cascade(from.x, from.y, size.width as i32, size.height as i32, area),
            None => (from.x + 4, from.y + 4),
        };
        if let Err(error) = created.set_position(tauri::PhysicalPosition::new(x, y)) {
            log::error!("新窗口定位失败: {error}");
        }
    }
    if let Err(error) = created.show() {
        log::error!("新窗口显示失败: {error}");
    }
    let _ = created.set_focus();

    autoadd::note_created(&label);
    *LAST.lock().unwrap() = Some(label);
    Ok(created)
}

// 新开一个空白便笺窗口，已有的窗口都保留
// 必须 async：同步命令跑在主线程上，创建 WebView2 会等待消息循环而死锁
#[tauri::command(async)]
fn new_window(app: tauri::AppHandle, window: tauri::WebviewWindow) -> Result<(), String> {
    create_note_window(&app, Some(&window), None).map(|_| ())
}

// 总览里点一张卡片：同一个文件已经开着就聚焦，否则新开一个窗口
#[tauri::command(async)]
fn open_note_window(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    if !target.is_file() {
        return Err("便笺文件不存在".to_string());
    }

    let existing = {
        let state = app.state::<NoteWindows>();
        let mut paths = state.paths.lock().unwrap();
        let existing = paths
            .iter()
            .find(|(_, saved)| saved.eq_ignore_ascii_case(&path))
            .map(|(label, _)| label.clone());
        match existing {
            Some(label) if app.get_webview_window(&label).is_some() => Some(label),
            Some(label) => {
                paths.remove(&label);
                None
            }
            None => None,
        }
    };
    if let Some(label) = existing {
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
        return Ok(());
    }

    create_note_window(&app, None, Some(target)).map(|_| ())
}

// 便笺窗口打开、保存、改名、删除后同步路径，总览据此避免重复开窗
#[tauri::command]
fn set_window_note(app: tauri::AppHandle, window: tauri::WebviewWindow, path: Option<String>) {
    let state = app.state::<NoteWindows>();
    let mut paths = state.paths.lock().unwrap();
    match path {
        Some(path) => {
            paths.insert(window.label().to_string(), path);
        }
        None => {
            paths.remove(window.label());
        }
    }
}

// 新建的便笺窗口就绪后取自己该打开的文件
#[tauri::command(async)]
fn take_initial_note(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<Option<OpenedNote>, String> {
    let path = app
        .state::<NoteWindows>()
        .initial
        .lock()
        .unwrap()
        .remove(window.label());
    match path {
        Some(path) => opened_note(&app, PathBuf::from(path)).map(Some),
        None => Ok(None),
    }
}

#[tauri::command]
fn hide_main(app: tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
        webview_mem::suspend(&window);
    }
}

// 前端挂载完成：开机自启的主窗口挂在托盘里没显示，页面就绪后挂起以释放内存
#[tauri::command]
fn window_ready(window: tauri::WebviewWindow) {
    if window.label() == "main" && !window.is_visible().unwrap_or(false) {
        webview_mem::suspend(&window);
    }
}

fn show_overview(app: &tauri::AppHandle) -> Result<(), String> {
    // 连续触发时只建一个窗口：检查与创建放进同一把锁
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().unwrap();
    if let Some(window) = app.get_webview_window("overview") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }

    let mut config = app.config().app.windows[0].clone();
    config.label = "overview".to_string();
    config.title = "全部便笺".to_string();
    config.width = 1040.0;
    config.height = 720.0;
    config.min_width = Some(640.0);
    config.min_height = Some(480.0);
    config.center = true;
    config.visible = false;
    let created = tauri::WebviewWindowBuilder::from_config(app, &config)
        .and_then(|builder| {
            #[cfg(windows)]
            let builder = match webview_mem::environment(app) {
                Some(env) => builder.with_environment(env.0),
                None => builder,
            };
            builder.build()
        })
        .map_err(|error| error.to_string())?;
    if let Err(error) = created.show() {
        log::error!("全部便笺窗口显示失败: {error}");
    }
    let _ = created.set_focus();
    Ok(())
}

#[tauri::command(async)]
fn open_overview(app: tauri::AppHandle) -> Result<(), String> {
    show_overview(&app)
}

#[tauri::command]
fn reveal_folder(dir: String) -> Result<(), String> {
    let target = PathBuf::from(&dir);
    if !target.is_dir() {
        return Err("找不到这个文件夹".to_string());
    }
    // 直接拉起 explorer.exe；用 ShellExecute 对目录执行 open 会被系统外壳拒绝
    std::process::Command::new("explorer.exe")
        .arg(&target)
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

// 开机自启写当前用户的注册表 Run 项，不需要管理员权限
// 开发版是控制台程序且依赖 Vite 开发服务器，写进自启会弹终端、页面也打不开
#[tauri::command]
fn autostart_enabled(app: tauri::AppHandle) -> bool {
    if cfg!(debug_assertions) {
        return false;
    }
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn set_autostart(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    if cfg!(debug_assertions) {
        return Err("开发版不支持开机自启，请安装正式版后再开启".to_string());
    }
    let manager = app.autolaunch();
    if enabled {
        manager.enable()
    } else {
        manager.disable()
    }
    .map_err(|error| error.to_string())
}

#[tauri::command]
fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
fn choose_folder(window: tauri::WebviewWindow) -> Result<Option<String>, String> {
    unsafe {
        let initialized = CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_ok();
        let result = pick_folder(&window);
        if initialized {
            CoUninitialize();
        }
        result
    }
}

fn pick_folder(window: &tauri::WebviewWindow) -> Result<Option<String>, String> {
    unsafe {
        let dialog: IFileOpenDialog =
            CoCreateInstance(&FileOpenDialog, None::<&IUnknown>, CLSCTX_INPROC_SERVER)
                .map_err(|error| error.to_string())?;
        let options = dialog.GetOptions().map_err(|error| error.to_string())?;
        dialog
            .SetOptions(options | FOS_PICKFOLDERS)
            .map_err(|error| error.to_string())?;

        // 以点按钮的窗口为父窗口，弹窗不会被别的便笺窗口盖住
        let owner = window.hwnd().ok();
        // 用户点取消时 Show 也返回错误，一并当作没选
        if dialog.Show(owner).is_err() {
            return Ok(None);
        }

        let item = dialog.GetResult().map_err(|error| error.to_string())?;
        let path = item
            .GetDisplayName(SIGDN_FILESYSPATH)
            .map_err(|error| error.to_string())?;
        let text = path.to_string().map_err(|error| error.to_string());
        CoTaskMemFree(Some(path.0 as *const core::ffi::c_void));
        Ok(Some(text?))
    }
}

pub(crate) fn show_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        webview_mem::resume(&window);
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn create_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "打开便笺", true, None::<&str>)?;
    let overview = MenuItem::with_id(app, "overview", "全部便笺", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &overview, &quit])?;

    let mut tray = TrayIconBuilder::new()
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main(app),
            // 建 WebView2 不能压在主线程上等，和 new_window 一样挪到后台线程
            "overview" => {
                let app = app.clone();
                std::thread::spawn(move || {
                    if let Err(error) = show_overview(&app) {
                        log::error!("打开全部便笺失败: {error}");
                    }
                });
            }
            // 逐个窗口走关闭流程，先检查未保存内容
            "quit" => start_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // 第二个实例只把已有的便笺叫到前面；否则快捷键和剪贴板会分属不同进程
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_main(app)
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .arg("--autostart")
                .build(),
        )
        // 便笺里的图片存成 attachment://<内容键>，显示时由这里从附件缓存读出
        .register_uri_scheme_protocol("attachment", |ctx, request| {
            attachments::protocol(ctx.app_handle(), &request)
        })
        .manage(deliver::Stash::default())
        .manage(NoteWindows::default())
        // 便笺窗口关掉后不再占着路径，总览点同一个文件会重新开窗
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) && window.label().starts_with("note-")
            {
                let state = window.state::<NoteWindows>();
                state.paths.lock().unwrap().remove(window.label());
                state.initial.lock().unwrap().remove(window.label());
            }
        })
        .setup(|app| {
            app.manage(attachments::Store::load(app.handle()));
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            if let Err(error) = create_tray(app.handle()) {
                log::error!("托盘图标创建失败: {error}");
            }
            deliver::listen(app.handle().clone());
            // 开机自启带着 --autostart 启动时只驻留托盘，不弹窗口
            if !std::env::args().any(|arg| arg == "--autostart") {
                show_main(app.handle());
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            copy_selection,
            import_attachment,
            import_local_attachment,
            clipboard_file_paths,
            begin_upload,
            append_upload,
            finish_upload,
            abort_upload,
            open_attachment,
            save_note,
            rename_note,
            delete_note,
            open_note,
            delete_notes,
            reveal_note,
            list_notes,
            open_note_window,
            set_window_note,
            take_initial_note,
            open_overview,
            reveal_folder,
            hide_clipboard,
            list_stash,
            paste_stash,
            paste_payload,
            clear_stash,
            set_hotkeys,
            pause_hotkeys,
            set_auto_add,
            note_pasted,
            note_pasted_image,
            note_pasted_files,
            cache_dir,
            set_cache_dir,
            cleanup_attachments,
            quit_app,
            quit_window_done,
            focus_window,
            hide_main,
            window_ready,
            new_window,
            untitled_name,
            app_version,
            autostart_enabled,
            set_autostart,
            choose_folder,
            settings::load_settings,
            settings::save_settings
        ])
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}

#[cfg(test)]
mod tests {
    use super::{cascade, note_file_name, safe_note_name, scan_notes, untitled_name_at};

    #[test]
    fn note_name_gets_html_extension() {
        assert_eq!(note_file_name(" 笔记 "), "笔记.html");
        assert_eq!(note_file_name("a.HTML"), "a.HTML");
        assert_eq!(note_file_name("  "), "无标题便笺.html");
    }

    #[test]
    fn untitled_names_get_numbers() {
        assert_eq!(untitled_name_at(1), "无标题便笺");
        assert_eq!(untitled_name_at(2), "无标题便笺 (2)");
        assert_eq!(untitled_name_at(12), "无标题便笺 (12)");
    }

    #[test]
    fn note_title_rejects_path_characters() {
        assert!(safe_note_name("../笔记").is_err());
        assert!(safe_note_name("a:b").is_err());
        assert_eq!(safe_note_name(" 笔记 ").unwrap(), "笔记.html");
    }

    #[test]
    fn overview_lists_notes_and_skips_pages() {
        let dir = std::env::temp_dir().join(format!(
            "desknote-notes-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("旧便笺.html"), "<p>old</p>").unwrap();
        std::fs::write(dir.join("新便笺.HTM"), "<p>new</p>").unwrap();
        std::fs::write(
            dir.join("网页.html"),
            "<!doctype html><html><body>x</body></html>",
        )
        .unwrap();
        std::fs::write(dir.join("日志.txt"), "x").unwrap();
        std::fs::write(
            dir.join("长便笺.html"),
            "x".repeat(crate::PREVIEW_BYTES + 100),
        )
        .unwrap();
        std::fs::create_dir_all(dir.join("子目录.html")).unwrap();

        let notes = scan_notes(&dir).unwrap();
        let mut names: Vec<&str> = notes.iter().map(|note| note.name.as_str()).collect();
        names.sort();
        assert_eq!(names, vec!["新便笺", "旧便笺", "长便笺"]);
        assert!(notes
            .iter()
            .filter(|note| note.name != "长便笺")
            .all(|note| note.content.starts_with("<p>")));
        let long = notes.iter().find(|note| note.name == "长便笺").unwrap();
        assert_eq!(long.content.len(), crate::PREVIEW_BYTES);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn cascaded_window_stays_on_screen() {
        // 正常往右下错开
        assert_eq!(cascade(100, 100, 400, 300, (0, 0, 1920, 1080)), (104, 104));
        // 右下放不下：回到左上角
        assert_eq!(cascade(1500, 800, 400, 300, (0, 0, 1920, 1080)), (4, 4));
    }
}
