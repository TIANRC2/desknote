use std::sync::{LazyLock, Mutex, mpsc};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, Ordering};
use std::time::{Duration, Instant};

use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    utils::WindowEffect, utils::config::WindowEffectsConfig,
};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::ClientToScreen;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON};
use windows::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    GUITHREADINFO, GWL_EXSTYLE, GetCursorPos, GetForegroundWindow, GetGUIThreadInfo,
    GetWindowLongPtrW, GetWindowRect, GetWindowThreadProcessId, MA_NOACTIVATE, SetWindowLongPtrW,
    WM_MOUSEACTIVATE, WS_EX_APPWINDOW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
};

use crate::hud;

const LABEL: &str = "clipboard";
// 面板隐藏超过这个时间就销毁 WebView，避免常驻保留挂起 renderer 的私有内存
const IDLE_DESTROY: Duration = Duration::from_secs(60);

static PANEL_LOCK: Mutex<()> = Mutex::new(());
static IDLE_SENDER: LazyLock<mpsc::Sender<(AppHandle, bool)>> = LazyLock::new(|| {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || idle_reaper(rx));
    tx
});

fn idle_reaper(rx: mpsc::Receiver<(AppHandle, bool)>) {
    let mut deadline: Option<Instant> = None;
    let mut app: Option<AppHandle> = None;
    loop {
        let msg = match deadline {
            Some(at) => match rx.recv_timeout(at.saturating_duration_since(Instant::now())) {
                Ok(message) => Some(message),
                Err(mpsc::RecvTimeoutError::Timeout) => None,
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            },
            None => match rx.recv() {
                Ok(message) => Some(message),
                Err(_) => return,
            },
        };
        match msg {
            Some((handle, active)) => {
                app = Some(handle);
                deadline = if active {
                    None
                } else {
                    Some(Instant::now() + IDLE_DESTROY)
                };
            }
            None => {
                deadline = None;
                if let Some(handle) = app.take() {
                    let _guard = PANEL_LOCK.lock().unwrap();
                    if !SHOWN.load(Ordering::Relaxed) {
                        if let Some(window) = handle.get_webview_window(LABEL) {
                            let _ = window.destroy();
                        }
                        HWND_VALUE.store(0, Ordering::Relaxed);
                    }
                }
            }
        }
    }
}

// 弹出面板前焦点所在的窗口；点条目时把内容投递给它
static TARGET: Mutex<Option<(isize, u32)>> = Mutex::new(None);
// 最近一个别的程序的焦点窗口：从便笺菜单打开面板时，焦点已经在自身上了
static LAST_FOREIGN: Mutex<Option<(isize, u32)>> = Mutex::new(None);

static HWND_VALUE: AtomicIsize = AtomicIsize::new(0);
static SHOWN: AtomicBool = AtomicBool::new(false);
static MOUSE_DOWN: AtomicBool = AtomicBool::new(false);
// 呼出时前台窗口的进程；它变了就说明用户去了别处
static ANCHOR_PID: AtomicU32 = AtomicU32::new(0);

fn create(app: &AppHandle) -> Option<WebviewWindow> {
    let args = app.config().app.windows[0]
        .additional_browser_args
        .clone()
        .unwrap_or_default();
    let mut builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html".into()))
        .additional_browser_args(&args)
        .title("剪贴板")
        .inner_size(240.0, 360.0)
        .decorations(false)
        .transparent(true)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .effects(WindowEffectsConfig {
            effects: vec![WindowEffect::Acrylic],
            ..Default::default()
        })
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        // 创建时就是不可激活窗口；事后补 WS_EX_NOACTIVATE 不会重新注册激活行为
        .focusable(false)
        .resizable(true)
        .min_inner_size(240.0, 360.0)
        .shadow(true)
        .visible(false);
    #[cfg(windows)]
    if let Some(env) = crate::webview_mem::environment(app) {
        builder = builder.with_environment(env.0);
    }
    let result = builder.build();

    match result {
        Ok(window) => {
            hide_from_switcher(&window);
            hud::round_corners(&window);
            if let Ok(hwnd) = window.hwnd() {
                HWND_VALUE.store(hwnd.0 as isize, Ordering::Relaxed);
                unsafe {
                    let _ = SetWindowSubclass(hwnd, Some(no_activate), 1, 0);
                }
            }
            place(&window);
            Some(window)
        }
        Err(error) => {
            log::error!("剪贴板窗口创建失败: {error}");
            None
        }
    }
}

// 鼠标点击只落到面板上，不激活窗口、不把键盘焦点从原来的应用抢走
unsafe extern "system" fn no_activate(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    _data: usize,
) -> LRESULT {
    if msg == WM_MOUSEACTIVATE {
        return LRESULT(MA_NOACTIVATE as isize);
    }
    unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
}

// 在后台循环里一直记着最近的焦点窗口，供从便笺菜单打开面板时投递
pub fn observe_foreground() {
    let foreground = unsafe { GetForegroundWindow() };
    if foreground.0.is_null() {
        return;
    }
    let mut pid = 0u32;
    unsafe {
        GetWindowThreadProcessId(foreground, Some(&mut pid as *mut u32));
    }
    let own = std::process::id();
    if pid == 0 || pid == own {
        return;
    }
    let mut last = LAST_FOREIGN.lock().unwrap();
    if *last != Some((foreground.0 as isize, pid)) {
        *last = Some((foreground.0 as isize, pid));
    }
}

pub fn show(app: &AppHandle) {
    let foreground = unsafe { GetForegroundWindow() };
    let mut pid = 0u32;
    let mut thread = 0u32;
    if !foreground.0.is_null() {
        thread = unsafe { GetWindowThreadProcessId(foreground, Some(&mut pid as *mut u32)) };
    }
    // 焦点在自己身上（从便笺菜单打开）时，投递给上一个别的程序
    *TARGET.lock().unwrap() = if pid == std::process::id() {
        *LAST_FOREIGN.lock().unwrap()
    } else if pid != 0 {
        Some((foreground.0 as isize, pid))
    } else {
        None
    };
    ANCHOR_PID.store(pid, Ordering::Relaxed);

    // 贴着输入光标弹出；拿不到光标（浏览器/UWP 自绘光标）就退到鼠标位置
    let anchor = caret_point(thread).or_else(cursor_point);
    let _guard = PANEL_LOCK.lock().unwrap();
    // 仅由快捷键后台线程调用，首次呼出或闲置销毁后重新创建 WebView。
    let Some(window) = app.get_webview_window(LABEL).or_else(|| create(app)) else {
        return;
    };
    if let Some(anchor) = anchor {
        place_at(&window, anchor);
    }

    // 不 set_focus：面板浮在其他窗口上，当前应用的输入和选中保持不变
    crate::webview_mem::resume(&window);
    let _ = window.show();
    SHOWN.store(true, Ordering::Relaxed);
    MOUSE_DOWN.store(false, Ordering::Relaxed);
    let _ = IDLE_SENDER.send((app.clone(), true));
    let _ = app.emit("desknote-stash", ());
}

pub fn hide(app: &AppHandle) {
    let _guard = PANEL_LOCK.lock().unwrap();
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    // 先挂起释放渲染进程占用；闲置 60 秒后再销毁，重新打开时重建
    SHOWN.store(false, Ordering::Relaxed);
    let _ = window.hide();
    crate::webview_mem::suspend(&window);
    let _ = IDLE_SENDER.send((app.clone(), false));
}

pub fn is_shown() -> bool {
    SHOWN.load(Ordering::Relaxed)
}

// 面板可见时，点面板外或前台窗口变了就收起（Win+V 的行为）
pub fn poll_dismiss(app: &AppHandle) {
    if !SHOWN.load(Ordering::Relaxed) {
        MOUSE_DOWN.store(false, Ordering::Relaxed);
        return;
    }

    let anchor = ANCHOR_PID.load(Ordering::Relaxed);
    let foreground = crate::deliver::foreground_pid();
    if anchor != 0 && foreground != 0 && foreground != std::process::id() && foreground != anchor {
        hide(app);
        return;
    }

    let down = unsafe {
        GetAsyncKeyState(VK_LBUTTON.0 as i32) < 0 || GetAsyncKeyState(VK_RBUTTON.0 as i32) < 0
    };
    if !MOUSE_DOWN.swap(down, Ordering::Relaxed) && down {
        let hwnd = HWND(HWND_VALUE.load(Ordering::Relaxed) as *mut core::ffi::c_void);
        if hwnd.0.is_null() {
            return;
        }
        let mut point = POINT::default();
        let mut rect = RECT::default();
        unsafe {
            let _ = GetCursorPos(&mut point);
            let _ = GetWindowRect(hwnd, &mut rect);
        }
        if outside(rect, point) {
            hide(app);
        }
    }
}

fn outside(rect: RECT, point: POINT) -> bool {
    point.x < rect.left || point.x >= rect.right || point.y < rect.top || point.y >= rect.bottom
}

pub fn take_target() -> Option<(isize, u32)> {
    TARGET.lock().unwrap().take()
}

// 不占 Alt+Tab，也不抢其他应用的焦点；点按和拖动照常可用
fn hide_from_switcher(window: &WebviewWindow) {
    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    unsafe {
        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let next = (style & !(WS_EX_APPWINDOW.0 as isize))
            | (WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0) as isize;
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
    }
}

// 前台线程的标准 Win32 光标：rcCaret 是窗口客户区坐标，转成屏幕坐标
fn caret_point(thread: u32) -> Option<POINT> {
    if thread == 0 {
        return None;
    }
    let mut info = GUITHREADINFO {
        cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    if unsafe { GetGUIThreadInfo(thread, &mut info) }.is_err()
        || info.hwndCaret.0.is_null()
        || (info.rcCaret.right == 0 && info.rcCaret.bottom == 0)
    {
        return None;
    }
    let mut point = POINT {
        x: info.rcCaret.right,
        y: info.rcCaret.bottom,
    };
    unsafe { ClientToScreen(info.hwndCaret, &mut point) }
        .as_bool()
        .then_some(point)
}

fn cursor_point() -> Option<POINT> {
    let mut point = POINT::default();
    unsafe { GetCursorPos(&mut point) }.is_ok().then_some(point)
}

// 光标下方放不下就翻到上方，再夹进当前显示器的工作区
fn place_at(window: &WebviewWindow, point: POINT) {
    let Ok(size) = window.outer_size() else {
        return;
    };
    let Ok(Some(monitor)) = window.monitor_from_point(point.x as f64, point.y as f64) else {
        return;
    };
    let area = monitor.work_area();
    let (left, top) = anchored(
        point,
        size.width as i32,
        size.height as i32,
        area.position.x,
        area.position.y,
        area.position.x + area.size.width as i32,
        area.position.y + area.size.height as i32,
    );
    let _ = window.set_position(PhysicalPosition::new(left, top));
}

fn anchored(
    point: POINT,
    width: i32,
    height: i32,
    left_bound: i32,
    top_bound: i32,
    right_bound: i32,
    bottom_bound: i32,
) -> (i32, i32) {
    let gap = 8;
    let mut top = point.y + gap;
    if top + height > bottom_bound {
        top = point.y - height - gap;
    }
    let left = point.x.min(right_bound - width).max(left_bound);
    let top = top.min(bottom_bound - height).max(top_bound);
    (left, top)
}

fn place(window: &WebviewWindow) {
    let Ok(Some(monitor)) = window.primary_monitor() else {
        return;
    };
    let Ok(size) = window.outer_size() else {
        return;
    };
    let area = monitor.size();
    let origin = monitor.position();
    let _ = window.set_position(PhysicalPosition::new(
        origin.x + area.width as i32 - size.width as i32 - 48,
        origin.y + (area.height as i32 - size.height as i32) / 2,
    ));
}

#[cfg(test)]
mod tests {
    use super::{anchored, outside};
    use windows::Win32::Foundation::{POINT, RECT};

    #[test]
    fn point_outside_panel_is_dismissed() {
        let rect = RECT {
            left: 10,
            top: 20,
            right: 110,
            bottom: 220,
        };
        assert!(!outside(rect, POINT { x: 10, y: 20 }));
        assert!(!outside(rect, POINT { x: 109, y: 219 }));
        assert!(outside(rect, POINT { x: 9, y: 20 }));
        assert!(outside(rect, POINT { x: 110, y: 20 }));
        assert!(outside(rect, POINT { x: 10, y: 220 }));
    }

    #[test]
    fn caret_panel_flips_and_clamps() {
        // 光标下方放得下：贴着光标往下弹
        assert_eq!(
            anchored(POINT { x: 100, y: 100 }, 240, 360, 0, 0, 1920, 1080),
            (100, 108)
        );
        // 下方放不下：翻到光标上方
        assert_eq!(
            anchored(POINT { x: 100, y: 900 }, 240, 360, 0, 0, 1920, 1080),
            (100, 532)
        );
        // 右侧放不下：往左夹回工作区
        assert_eq!(
            anchored(POINT { x: 1900, y: 100 }, 240, 360, 0, 0, 1920, 1080),
            (1680, 108)
        );
        // 左上角越界：夹到工作区原点
        assert_eq!(
            anchored(POINT { x: -10, y: -10 }, 320, 360, 0, 0, 1920, 1080),
            (0, 0)
        );
    }
}
