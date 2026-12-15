use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread::sleep;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::attachments;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, HOT_KEY_MODIFIERS, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBD_EVENT_FLAGS,
    KEYBDINPUT, KEYEVENTF_KEYUP, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT, MOD_WIN,
    RegisterHotKey, SendInput, UnregisterHotKey, VIRTUAL_KEY, VK_C, VK_CONTROL, VK_LWIN, VK_MENU,
    VK_RWIN, VK_SHIFT, VK_SNAPSHOT, VK_V,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GetForegroundWindow, GetMessageW, GetWindowThreadProcessId,
    IsWindow, KBDLLHOOKSTRUCT, LLKHF_INJECTED, MSG, PM_REMOVE, PeekMessageW, SetForegroundWindow,
    SetWindowsHookExW, TranslateMessage, WH_KEYBOARD_LL, WM_HOTKEY, WM_KEYDOWN, WM_KEYUP,
    WM_SYSKEYDOWN, WM_SYSKEYUP,
};

use crate::clipboard::{ClipFile, clip_dir, write_clipboard, write_clipboard_in};
use crate::hud;
use crate::panel;

const COPY_ID: i32 = 0x0D5C;
const PASTE_ID: i32 = 0x0D5D;
const OPEN_ID: i32 = 0x0D5E;
const SHOW_ID: i32 = 0x0D5F;
const DEFAULT_COPY: &str = "Ctrl+Alt+Shift+C";
const DEFAULT_PASTE: &str = "Ctrl+Alt+Shift+V";
const DEFAULT_OPEN: &str = "Ctrl+Alt+Shift+B";
const DEFAULT_SHOW: &str = "Ctrl+Alt+Shift+N";
const LIMIT: usize = 5;
// 分步粘贴的节奏：写完剪贴板到发 Ctrl+V 的间隔，以及目标程序处理上一步的时间
const PASTE_SETTLE: Duration = Duration::from_millis(15);
const STEP_GAP: Duration = Duration::from_millis(150);

static BUSY: AtomicBool = AtomicBool::new(false);
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
static PAUSED: AtomicBool = AtomicBool::new(false);
// 全局钩子只置标志，真正的剪贴板核对留给主循环，回调里不能做重活
static PASTE_PENDING: AtomicBool = AtomicBool::new(false);
static V_DOWN: AtomicBool = AtomicBool::new(false);
// 最近一次按 Win+V 的时间；历史面板里的粘贴没有 Ctrl+V，靠它区分
static HISTORY_AT: AtomicU64 = AtomicU64::new(0);
static DESIRED: Mutex<Option<(String, String, String, String)>> = Mutex::new(None);
// 从便笺复制出去的内容：对方粘贴后要删掉便笺里的原文。
// 只保留最近一次复制，payload 用来确认粘贴的确实是这次复制的内容
static PENDING_DELETE: Mutex<Option<PendingDelete>> = Mutex::new(None);

struct PendingDelete {
    payload: u64,
    label: String,
    sequence: u32,
}

// 一次粘贴里同类连续的一段内容，由前端按文档顺序切好；end 表示后面要换行
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Segment {
    pub html: String,
    pub text: String,
    pub images: Vec<String>,
    pub files: Vec<ClipFile>,
    pub end: bool,
}

#[derive(Clone, Default, PartialEq, Serialize)]
pub struct Payload {
    pub html: String,
    pub text: String,
    pub preview: String,
    pub images: Vec<String>,
    pub files: Vec<ClipFile>,
    pub segments: Vec<Segment>,
    pub id: u64,
    pub at: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashItem {
    pub id: u64,
    pub text: String,
    pub images: usize,
    pub files: usize,
    pub thumb: Option<String>,
    pub at: u64,
}

#[derive(Default)]
pub struct Stash(Mutex<Vec<Payload>>);

pub fn remember(app: &AppHandle, mut payload: Payload) -> u64 {
    payload.id = NEXT_ID.fetch_add(1, Ordering::SeqCst);
    payload.at = now_ms();
    let id = payload.id;

    {
        let state = app.state::<Stash>();
        let mut list = state.0.lock().unwrap();
        // 重复复制同一段内容时只把它挪到最前面
        list.retain(|item| {
            item.html != payload.html
                || item.text != payload.text
                || item.images != payload.images
                || item.files != payload.files
        });
        list.insert(0, payload);
        list.truncate(LIMIT);
    }

    let _ = app.emit("desknote-stash", ());
    id
}

// 复制成功后登记；下一次复制总会覆盖它，关掉开关或没写全就清空
pub fn set_pending_delete(enabled: bool, payload: u64, label: String) {
    *PENDING_DELETE.lock().unwrap() = enabled.then(|| PendingDelete {
        payload,
        label,
        sequence: crate::clipboard::written_sequence(),
    });
}

// 在别的应用里 Ctrl+V：剪贴板还是复制时那次写入，才认为粘的是便笺里的内容
fn consume_copied_on_paste(app: &AppHandle) {
    let sequence = unsafe { GetClipboardSequenceNumber() };
    let record = {
        let mut pending = PENDING_DELETE.lock().unwrap();
        match pending.as_ref() {
            Some(record) if record.sequence != 0 && record.sequence == sequence => pending.take(),
            _ => None,
        }
    };
    if let Some(record) = record {
        cut_note(app, &record);
    }
}

// 用便笺自己的粘贴键或剪贴栏粘贴：粘贴的正好是这次复制的内容才删
fn consume_copied(app: &AppHandle, payload: u64) {
    let record = {
        let mut pending = PENDING_DELETE.lock().unwrap();
        match pending.as_ref() {
            Some(record) if record.payload == payload => pending.take(),
            _ => None,
        }
    };
    if let Some(record) = record {
        cut_note(app, &record);
    }
}

fn cut_note(app: &AppHandle, record: &PendingDelete) {
    if app.get_webview_window(&record.label).is_some() {
        let _ = app.emit_to(record.label.as_str(), "desknote-cut", ());
    }
}

pub fn list(app: &AppHandle) -> Vec<StashItem> {
    app.state::<Stash>()
        .0
        .lock()
        .unwrap()
        .iter()
        .map(|payload| StashItem {
            id: payload.id,
            text: payload.preview.clone(),
            images: payload.images.len(),
            files: payload.files.len(),
            thumb: payload.images.first().cloned(),
            at: payload.at,
        })
        .collect()
}

pub fn clear(app: &AppHandle) {
    app.state::<Stash>().0.lock().unwrap().clear();
    let _ = app.emit("desknote-stash", ());
}

// 剪贴板历史里还引用着的附件，手动清理时要保留
pub fn stash_file_refs(app: &AppHandle) -> Vec<String> {
    app.state::<Stash>()
        .0
        .lock()
        .unwrap()
        .iter()
        .flat_map(|payload| {
            payload.files.iter().map(|file| file.file.clone()).chain(
                payload
                    .images
                    .iter()
                    .filter_map(|src| attachments::key_from_reference(src))
                    .map(str::to_string),
            )
        })
        .collect()
}

fn latest(app: &AppHandle) -> Option<Payload> {
    app.state::<Stash>().0.lock().unwrap().first().cloned()
}

// 系统剪贴板仍是本应用最后写入的内容：便笺内部粘贴时据此换回带附件引用的原始 HTML
pub fn own_payload(app: &AppHandle) -> Option<Payload> {
    let sequence = unsafe { GetClipboardSequenceNumber() };
    if sequence == 0 || sequence != crate::clipboard::written_sequence() {
        return None;
    }
    latest(app)
}

fn find(app: &AppHandle, id: u64) -> Option<Payload> {
    app.state::<Stash>()
        .0
        .lock()
        .unwrap()
        .iter()
        .find(|payload| payload.id == id)
        .cloned()
}

// 剪贴板面板里点一项：直接粘贴到呼出前的窗口，面板本身不抢焦点
pub fn paste_from_stash(app: &AppHandle, id: u64) -> Result<(), String> {
    let Some(payload) = find(app, id) else {
        return Err("内容已不存在".to_string());
    };
    if BUSY.swap(true, Ordering::SeqCst) {
        return Ok(());
    }

    let result = (|| -> Result<(), String> {
        panel::hide(app);
        let target = panel::take_target();

        if let Some((hwnd, pid)) = target {
            // 目标是便笺自己：直接交给编辑器插到光标处，比模拟 Ctrl+V 可靠
            if pid == std::process::id() {
                let _ = app.emit("desknote-paste", payload);
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.set_focus();
                }
                return Ok(());
            }

            let hwnd = HWND(hwnd as *mut core::ffi::c_void);
            if unsafe { IsWindow(Some(hwnd)) }.as_bool() {
                // 面板不抢焦点时原窗口仍是前台，直接粘贴；从便笺菜单打开才需要切
                if foreground_pid() != pid {
                    unsafe {
                        let _ = SetForegroundWindow(hwnd);
                    }
                    sleep(Duration::from_millis(140));
                }
                if foreground_pid() == pid && deliver(app, payload.clone(), pid) {
                    consume_copied(app, payload.id);
                    return Ok(());
                }
            }
        }

        // 找不到原窗口就至少放进系统剪贴板，让用户自己 Ctrl+V
        let complete = write_clipboard(
            app,
            &payload.html,
            &payload.text,
            &payload.images,
            &payload.files,
        )?;
        if !complete {
            let error = "有附件不可用，未完整复制";
            hud::status(app, error);
            return Err(error.to_string());
        }
        hud::status(app, "已复制到剪贴板");
        Ok(())
    })();

    BUSY.store(false, Ordering::SeqCst);
    result
}

pub fn set_hotkeys(copy: String, paste: String, open: String, show: String) -> Result<(), String> {
    let values = [
        copy.trim().to_string(),
        paste.trim().to_string(),
        open.trim().to_string(),
        show.trim().to_string(),
    ];

    for value in &values {
        if parse_hotkey(value).is_none() {
            return Err(format!("无法识别快捷键：{value}"));
        }
    }
    for i in 0..values.len() {
        for j in i + 1..values.len() {
            if values[i].eq_ignore_ascii_case(&values[j]) {
                return Err("快捷键不能重复".to_string());
            }
        }
    }

    *DESIRED.lock().unwrap() = Some((
        values[0].clone(),
        values[1].clone(),
        values[2].clone(),
        values[3].clone(),
    ));
    Ok(())
}

// 设置里录制快捷键时暂停全局热键，否则按下的组合会直接触发对应动作
pub fn set_paused(paused: bool) {
    PAUSED.store(paused, Ordering::SeqCst);
}

pub fn listen(app: AppHandle) {
    *DESIRED.lock().unwrap() = Some((
        DEFAULT_COPY.to_string(),
        DEFAULT_PASTE.to_string(),
        DEFAULT_OPEN.to_string(),
        DEFAULT_SHOW.to_string(),
    ));

    install_paste_hook();

    std::thread::spawn(move || {
        let mut registered: Option<(String, String, String, String)> = None;

        loop {
            panel::observe_foreground();
            panel::poll_dismiss(&app);
            crate::autoadd::poll(&app);
            if PASTE_PENDING.swap(false, Ordering::SeqCst) {
                // 先按剪贴板序号核对，再去读剪贴板内容（读取可能触发延迟渲染、改变序号）
                if foreground_pid() != std::process::id() {
                    consume_copied_on_paste(&app);
                }
                // 自动添加的条目粘贴到哪里都算消费，粘贴回便笺自己也一样
                crate::autoadd::consume_on_paste(&app);
            }

            let desired = if PAUSED.load(Ordering::SeqCst) {
                None
            } else {
                DESIRED.lock().unwrap().clone()
            };

            if registered != desired {
                unsafe {
                    let _ = UnregisterHotKey(None, COPY_ID);
                    let _ = UnregisterHotKey(None, PASTE_ID);
                    let _ = UnregisterHotKey(None, OPEN_ID);
                    let _ = UnregisterHotKey(None, SHOW_ID);
                }
                registered = None;

                if let Some(desired) = desired {
                    let copy_ok = register_hotkey(&desired.0, COPY_ID);
                    let paste_ok = register_hotkey(&desired.1, PASTE_ID);
                    let open_ok = register_hotkey(&desired.2, OPEN_ID);
                    let show_ok = register_hotkey(&desired.3, SHOW_ID);
                    if !copy_ok {
                        log::error!("复制快捷键 {} 注册失败，可能已被占用", desired.0);
                        hud::status(&app, &format!("复制快捷键 {} 注册失败", desired.0));
                    } else if !paste_ok {
                        log::error!("粘贴快捷键 {} 注册失败，可能已被占用", desired.1);
                        hud::status(&app, &format!("粘贴快捷键 {} 注册失败", desired.1));
                    } else if !open_ok {
                        log::error!("打开剪贴栏快捷键 {} 注册失败，可能已被占用", desired.2);
                        hud::status(&app, &format!("打开剪贴栏快捷键 {} 注册失败", desired.2));
                    } else if !show_ok {
                        log::error!("显示便笺快捷键 {} 注册失败，可能已被占用", desired.3);
                        hud::status(&app, &format!("显示便笺快捷键 {} 注册失败", desired.3));
                    } else {
                        log::info!(
                            "快捷键已更新：{} / {} / {} / {}",
                            desired.0,
                            desired.1,
                            desired.2,
                            desired.3
                        );
                    }
                    registered = Some(desired);
                }
            }

            let mut msg = MSG::default();
            unsafe {
                while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                    if msg.message != WM_HOTKEY || PAUSED.load(Ordering::SeqCst) {
                        continue;
                    }
                    if msg.wParam.0 == COPY_ID as usize {
                        on_copy(&app);
                    } else if msg.wParam.0 == PASTE_ID as usize {
                        on_paste(&app);
                    } else if msg.wParam.0 == OPEN_ID as usize {
                        on_open(&app);
                    } else if msg.wParam.0 == SHOW_ID as usize {
                        crate::show_main(&app);
                    }
                }
            }

            sleep(Duration::from_millis(25));
        }
    });
}

// 全局低级键盘钩子单独开一个线程，避免 25ms 的轮询循环拖慢系统按键
fn install_paste_hook() {
    std::thread::spawn(|| {
        let hook = unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(paste_hook), None, 0) };
        if let Err(error) = &hook {
            log::error!("粘贴检测启动失败: {error}");
            return;
        }
        let mut msg = MSG::default();
        loop {
            let result = unsafe { GetMessageW(&mut msg, None, 0, 0) };
            if result.0 <= 0 {
                break;
            }
            let _ = unsafe { TranslateMessage(&msg) };
            let _ = unsafe { DispatchMessageW(&msg) };
        }
    });
}

unsafe extern "system" fn paste_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0 {
        let message = wparam.0 as u32;
        let info = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
        let down = message == WM_KEYDOWN || message == WM_SYSKEYDOWN;
        let up = message == WM_KEYUP || message == WM_SYSKEYUP;
        let vk = info.vkCode;

        if vk == VK_V.0 as u32 {
            if down {
                let injected = info.flags.0 & LLKHF_INJECTED.0 != 0;
                let first = !V_DOWN.swap(true, Ordering::SeqCst);
                let ctrl = key_down(VK_CONTROL);
                let alt = key_down(VK_MENU);
                let win = key_down(VK_LWIN) || key_down(VK_RWIN);
                if !injected {
                    // Win+V 打开剪贴板历史：之后的历史粘贴没有 Ctrl+V
                    if win && !ctrl && !alt {
                        HISTORY_AT.store(now_ms(), Ordering::Relaxed);
                    }
                    // 长按只算一次；本应用 SendInput 出来的 Ctrl+V 不算
                    if first && ctrl && !key_down(VK_SHIFT) && !alt && !win {
                        PASTE_PENDING.store(true, Ordering::SeqCst);
                    }
                }
            } else if up {
                V_DOWN.store(false, Ordering::SeqCst);
            }
        }

        // 打开 Win+V 又取消后紧接着复制/截图：这次变化是新内容，不是历史粘贴
        if down && (vk == VK_C.0 as u32 || vk == VK_SNAPSHOT.0 as u32) {
            let injected = info.flags.0 & LLKHF_INJECTED.0 != 0;
            let ctrl = key_down(VK_CONTROL);
            let alt = key_down(VK_MENU);
            let win = key_down(VK_LWIN) || key_down(VK_RWIN);
            if !injected && (vk == VK_SNAPSHOT.0 as u32 || (ctrl && !alt && !win)) {
                HISTORY_AT.store(0, Ordering::Relaxed);
            }
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

fn key_down(key: VIRTUAL_KEY) -> bool {
    unsafe { GetAsyncKeyState(key.0 as i32) < 0 }
}

fn register_hotkey(value: &str, id: i32) -> bool {
    let Some((modifiers, key)) = parse_hotkey(value) else {
        return false;
    };
    unsafe { RegisterHotKey(None, id, modifiers, key).is_ok() }
}

fn on_copy(app: &AppHandle) {
    if foreground_pid() != std::process::id() {
        hud::status(app, "在便笺里选中内容，再按复制键");
        return;
    }
    // 只让当前便笺复制；广播的话每个窗口都会拿自己的选区写一遍剪贴板
    match foreground_window_label(app) {
        Some(label) => {
            let _ = app.emit_to(label.as_str(), "desknote-copy", ());
        }
        None => {
            let _ = app.emit("desknote-copy", ());
        }
    }
    hud::status(app, "已复制，去目标窗口按粘贴键");
}

fn foreground_window_label(app: &AppHandle) -> Option<String> {
    let foreground = unsafe { GetForegroundWindow() };
    app.webview_windows()
        .into_iter()
        .find_map(|(label, window)| (window.hwnd().ok()? == foreground).then_some(label))
}

fn on_open(app: &AppHandle) {
    if panel::is_shown() {
        panel::hide(app);
    } else {
        panel::show(app);
    }
}

fn on_paste(app: &AppHandle) {
    let target = foreground_pid();
    if target == 0 {
        hud::status(app, "切到要粘贴的窗口，再按粘贴键");
        return;
    }

    if BUSY.swap(true, Ordering::SeqCst) {
        return;
    }

    let Some(payload) = latest(app) else {
        BUSY.store(false, Ordering::SeqCst);
        hud::status(app, "没有可粘贴的内容");
        return;
    };

    // 目标是便笺自己：直接交给编辑器插到光标处，比模拟 Ctrl+V 可靠
    if target == std::process::id() {
        match foreground_window_label(app) {
            Some(label) => {
                let id = payload.id;
                let _ = app.emit_to(label.as_str(), "desknote-paste", payload);
                consume_copied(app, id);
            }
            None => hud::status(app, "切到要粘贴的窗口，再按粘贴键"),
        }
        BUSY.store(false, Ordering::SeqCst);
        return;
    }

    let app = app.clone();
    std::thread::spawn(move || {
        let id = payload.id;
        if deliver(&app, payload, target) {
            consume_copied(&app, id);
        }
        BUSY.store(false, Ordering::SeqCst);
    });
}

// 按复制时切好的片段依次粘贴：图片、文字、文件、文字……
// 没有片段的内容（比如单独复制一张图）退回“先图片文件、再文字”两步
fn steps(payload: &Payload) -> Vec<Segment> {
    let steps = if payload.segments.is_empty() {
        vec![
            Segment {
                html: format!(
                    "{}{}",
                    images_only_html(&payload.images),
                    files_html(&payload.files)
                ),
                images: payload.images.clone(),
                files: payload.files.clone(),
                end: true,
                ..Default::default()
            },
            Segment {
                html: strip_media(&payload.html),
                text: payload.text.clone(),
                end: true,
                ..Default::default()
            },
        ]
    } else {
        payload.segments.clone()
    };

    let steps: Vec<Segment> = steps
        .into_iter()
        .filter(|step| !step.html.trim().is_empty() || !step.text.trim().is_empty())
        .collect();

    line_breaks(steps)
}

// 换行正好落在切分点上，任何一段都不带它，目标程序也不会替我们补：
// 行尾的文字段在结尾带上换行；图片/文件段按文件列表投放，只能再单独粘一个换行
fn line_breaks(steps: Vec<Segment>) -> Vec<Segment> {
    let last = steps.len().saturating_sub(1);
    let mut planned = Vec::with_capacity(steps.len() * 2);

    for (index, mut step) in steps.into_iter().enumerate() {
        let media = !step.images.is_empty() || !step.files.is_empty();
        if index < last && step.end {
            if media {
                planned.push(step);
                planned.push(Segment {
                    text: "\n".to_string(),
                    ..Default::default()
                });
                continue;
            }
            step.text.push('\n');
        }
        planned.push(step);
    }

    planned
}

fn deliver(app: &AppHandle, payload: Payload, target: u32) -> bool {
    let steps = steps(&payload);
    if steps.is_empty() {
        return false;
    }
    let total = steps.len();

    hud::status(app, "正在粘贴…");

    // 快捷键还按着的时候发 Ctrl+V，会被拼成带快捷键的组合
    if !wait_for_modifier_release() {
        hud::status(app, "粘贴已取消");
        return false;
    }

    if target == 0 || foreground_pid() != target {
        hud::status(app, "粘贴已取消");
        return false;
    }

    for (index, step) in steps.iter().enumerate() {
        // 留出时间让目标程序处理上一步；中途切走了窗口就不再往别的程序里打字
        if index > 0 {
            sleep(STEP_GAP);
            if foreground_pid() != target {
                hud::status(app, "粘贴已取消");
                return false;
            }
        }
        if total > 1 {
            hud::status(app, &format!("正在粘贴 {}/{}…", index + 1, total));
        }

        let dir = clip_dir().join(format!("step{}", index + 1));
        match write_clipboard_in(app, &dir, &step.html, &step.text, &step.images, &step.files) {
            Ok(true) => {}
            Ok(false) => {
                hud::status(app, "粘贴失败：有附件不可用");
                return false;
            }
            Err(_) => {
                hud::status(app, "粘贴失败：剪贴板被占用");
                return false;
            }
        }
        // 剪贴板可能还被目标程序占着，写入时已经重试过；这里只留一点缓冲
        sleep(PASTE_SETTLE);
        send_paste();
    }

    hud::status(app, "粘贴完成");
    true
}

fn wait_for_modifier_release() -> bool {
    for _ in 0..100 {
        if modifiers_released() {
            return true;
        }
        sleep(Duration::from_millis(20));
    }
    false
}

fn modifiers_released() -> bool {
    [VK_CONTROL, VK_MENU, VK_SHIFT]
        .iter()
        .all(|key| unsafe { GetAsyncKeyState(key.0 as i32) } >= 0)
}

// 取走“刚打开过 Win+V”的标记：只对紧接着的一次剪贴板变化生效
pub(crate) fn take_history() -> bool {
    let now = now_ms();
    let at = HISTORY_AT.swap(0, Ordering::Relaxed);
    at != 0 && now.saturating_sub(at) < 30_000
}

pub(crate) fn foreground_pid() -> u32 {
    unsafe {
        let window = GetForegroundWindow();
        if window.0.is_null() {
            return 0;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(window, Some(&mut pid as *mut u32));
        pid
    }
}

fn send_paste() {
    let inputs = [
        key_input(VK_CONTROL, false),
        key_input(VK_V, false),
        key_input(VK_V, true),
        key_input(VK_CONTROL, true),
    ];
    unsafe {
        SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

fn key_input(key: VIRTUAL_KEY, up: bool) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: key,
                wScan: 0,
                dwFlags: if up {
                    KEYEVENTF_KEYUP
                } else {
                    KEYBD_EVENT_FLAGS(0)
                },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn images_only_html(images: &[String]) -> String {
    images
        .iter()
        .map(|src| format!("<p><img src=\"{src}\"></p>"))
        .collect()
}

fn files_html(files: &[ClipFile]) -> String {
    files
        .iter()
        .map(|file| {
            format!(
                "<p><span class=\"note-file\">{}</span></p>",
                escape_html(&file.name)
            )
        })
        .collect()
}

fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

// 文字那一步不要再带图片和文件，否则又会被粘一遍
fn strip_media(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut rest = html;

    loop {
        let next = [("<img", ">"), ("<span class=\"note-file\"", "</span>")]
            .iter()
            .filter_map(|(open, close)| rest.find(open).map(|start| (start, *close)))
            .min_by_key(|(start, _)| *start);

        let Some((start, close)) = next else { break };
        out.push_str(&rest[..start]);
        match rest[start..].find(close) {
            Some(end) => rest = &rest[start + end + close.len()..],
            None => return out,
        }
    }

    out.push_str(rest);
    out
}

fn parse_hotkey(value: &str) -> Option<(HOT_KEY_MODIFIERS, u32)> {
    let mut modifiers = 0u32;
    let mut key = None;

    for part in value
        .split('+')
        .map(str::trim)
        .filter(|part| !part.is_empty())
    {
        let lower = part.to_ascii_lowercase();
        match lower.as_str() {
            "ctrl" | "control" => modifiers |= MOD_CONTROL.0,
            "alt" => modifiers |= MOD_ALT.0,
            "shift" => modifiers |= MOD_SHIFT.0,
            "win" | "meta" | "super" => modifiers |= MOD_WIN.0,
            _ => {
                if key.is_some() {
                    return None;
                }
                key = Some(key_code(&lower)?);
            }
        }
    }

    if modifiers == 0 {
        return None;
    }
    Some((HOT_KEY_MODIFIERS(modifiers | MOD_NOREPEAT.0), key?))
}

fn key_code(name: &str) -> Option<u32> {
    let mut chars = name.chars();
    if let (Some(single), None) = (chars.next(), chars.next()) {
        let upper = single.to_ascii_uppercase();
        if upper.is_ascii_alphanumeric() {
            return Some(upper as u32);
        }
    }

    if let Some(number) = name
        .strip_prefix('f')
        .and_then(|rest| rest.parse::<u32>().ok())
    {
        if (1..=24).contains(&number) {
            return Some(0x70 + number - 1);
        }
    }

    Some(match name {
        "space" => 0x20,
        "enter" | "return" => 0x0D,
        "tab" => 0x09,
        "backspace" => 0x08,
        "delete" | "del" => 0x2E,
        "escape" | "esc" => 0x1B,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" => 0x21,
        "pagedown" => 0x22,
        "up" => 0x26,
        "down" => 0x28,
        "left" => 0x25,
        "right" => 0x27,
        _ => return None,
    })
}

pub fn stash_preview(text: &str) -> String {
    preview(text, 160)
}

fn preview(text: &str, max: usize) -> String {
    let mut chars = text.split_whitespace().enumerate().flat_map(|(i, word)| {
        (i > 0).then_some(' ').into_iter().chain(word.chars())
    });
    let mut result: String = chars.by_ref().take(max).collect();
    if chars.next().is_some() {
        result.push('…');
    }
    result
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_step_drops_images_and_files() {
        let html = "<p>Hello</p><p><img src=\"data:image/png;base64,AA\"></p><p><span class=\"note-file\" data-src=\"data:application/pdf;base64,AA==\">报告.pdf</span></p><p>Bye</p>";
        assert_eq!(strip_media(html), "<p>Hello</p><p></p><p></p><p>Bye</p>");
    }

    #[test]
    fn segments_are_pasted_in_their_order() {
        let payload = Payload {
            text: "全部文字".to_string(),
            segments: vec![
                Segment {
                    html: "<p><img src=\"a\"></p>".to_string(),
                    images: vec!["a".to_string()],
                    end: true,
                    ..Default::default()
                },
                Segment {
                    html: "<p>第一段</p>".to_string(),
                    text: "第一段".to_string(),
                    end: true,
                    ..Default::default()
                },
                Segment {
                    html: "<p>第二段</p>".to_string(),
                    text: "第二段".to_string(),
                    end: true,
                    ..Default::default()
                },
            ],
            ..Default::default()
        };

        // 图片段后面单独粘一个换行，文字段自己带结尾换行，最后一段不带
        let steps = steps(&payload);
        assert_eq!(steps.len(), 4);
        assert_eq!(steps[0].images, ["a"]);
        assert!(steps[1].images.is_empty() && steps[1].text.trim().is_empty());
        assert_eq!(steps[2].text, "第一段\n");
        assert_eq!(steps[3].text, "第二段");
    }

    #[test]
    fn same_line_content_gets_no_break() {
        let payload = Payload {
            segments: vec![
                Segment {
                    html: "<img src=\"a\">".to_string(),
                    images: vec!["a".to_string()],
                    ..Default::default()
                },
                Segment {
                    html: "321321".to_string(),
                    text: "321321".to_string(),
                    end: true,
                    ..Default::default()
                },
            ],
            ..Default::default()
        };

        // 同一行里的图片和文字接着粘，中间不插换行
        let steps = steps(&payload);
        assert_eq!(steps.len(), 2);
        assert_eq!(steps[0].images, ["a"]);
        assert_eq!(steps[1].text, "321321");
    }

    #[test]
    fn last_step_has_no_trailing_break() {
        let payload = Payload {
            segments: vec![
                Segment {
                    html: "<p>甲</p>".to_string(),
                    text: "甲".to_string(),
                    end: true,
                    ..Default::default()
                },
                Segment {
                    html: "<p><img src=\"a\"></p>".to_string(),
                    images: vec!["a".to_string()],
                    end: true,
                    ..Default::default()
                },
            ],
            ..Default::default()
        };

        let steps = steps(&payload);
        assert_eq!(steps.len(), 2);
        assert_eq!(steps[0].text, "甲\n");
        assert_eq!(steps[1].images, ["a"]);
    }

    #[test]
    fn empty_segments_are_skipped() {
        let payload = Payload {
            segments: vec![
                Segment::default(),
                Segment {
                    html: "  ".to_string(),
                    text: "\n".to_string(),
                    ..Default::default()
                },
            ],
            ..Default::default()
        };
        assert!(steps(&payload).is_empty());
    }

    #[test]
    fn payload_without_segments_falls_back_to_media_then_text() {
        let payload = Payload {
            html: "<p>hi<img src=\"a\"></p>".to_string(),
            text: "hi".to_string(),
            images: vec!["a".to_string()],
            ..Default::default()
        };

        // 两步之间补一个换行，最后一段不带结尾换行
        let steps = steps(&payload);
        assert_eq!(steps.len(), 3);
        assert_eq!(steps[0].images, ["a"]);
        assert!(steps[1].text.trim().is_empty());
        assert_eq!(steps[2].text, "hi");
    }

    #[test]
    fn image_step_is_images_only() {
        let html = images_only_html(&["data:image/png;base64,AA".to_string()]);
        assert_eq!(html, "<p><img src=\"data:image/png;base64,AA\"></p>");
    }

    #[test]
    fn file_step_keeps_the_file_name() {
        let html = files_html(&[ClipFile {
            name: "a<b>.pdf".to_string(),
            file: "1/a.pdf".to_string(),
        }]);
        assert_eq!(
            html,
            "<p><span class=\"note-file\">a&lt;b&gt;.pdf</span></p>"
        );
    }

    #[test]
    fn default_hotkeys_parse() {
        let (modifiers, key) = parse_hotkey("Ctrl+Alt+Shift+V").unwrap();
        assert_eq!(
            modifiers.0 & !MOD_NOREPEAT.0,
            MOD_CONTROL.0 | MOD_ALT.0 | MOD_SHIFT.0
        );
        assert_eq!(key, 'V' as u32);

        assert_eq!(parse_hotkey(DEFAULT_SHOW).unwrap().1, 'N' as u32);
        assert_eq!(parse_hotkey("Ctrl+Shift+F12").unwrap().1, 0x7B);
        assert_eq!(parse_hotkey("Win+Space").unwrap().1, 0x20);
        assert!(parse_hotkey("V").is_none());
        assert!(parse_hotkey("Ctrl+C+V").is_none());
        assert!(parse_hotkey("Ctrl+Shift").is_none());
    }

    #[test]
    fn preview_collapses_whitespace() {
        assert_eq!(preview("one\n two\tthree", 20), "one two three");
        assert_eq!(preview("一二三四", 3), "一二三…");
    }
}
