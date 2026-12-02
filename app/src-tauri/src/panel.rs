use std::sync::Mutex;

use tauri::{
    utils::config::WindowEffectsConfig, utils::WindowEffect, AppHandle, Emitter, Manager,
    PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowLongPtrW, GetWindowThreadProcessId, SetForegroundWindow,
    SetWindowLongPtrW, GWL_EXSTYLE, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
};

use crate::hud;

const LABEL: &str = "clipboard";

// 弹出面板前焦点所在的窗口；点条目时把内容投递给它
static TARGET: Mutex<Option<(isize, u32)>> = Mutex::new(None);
// 最近一个别的程序的焦点窗口：从便笺菜单打开面板时，焦点已经在自身上了
static LAST_FOREIGN: Mutex<Option<(isize, u32)>> = Mutex::new(None);

pub fn create(app: &AppHandle) {
    let result = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html".into()))
        .title("剪贴板")
        .inner_size(408.0, 560.0)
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
        .resizable(true)
        .min_inner_size(320.0, 360.0)
        .shadow(true)
        .visible(false)
        .build();

    match result {
        Ok(window) => {
            hide_from_switcher(&window);
            hud::round_corners(&window);
            place(&window);
        }
        Err(error) => log::error!("剪贴板窗口创建失败: {error}"),
    }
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
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };

    let foreground = unsafe { GetForegroundWindow() };
    let mut pid = 0u32;
    if !foreground.0.is_null() {
        unsafe {
            GetWindowThreadProcessId(foreground, Some(&mut pid as *mut u32));
        }
    }
    // 焦点在自己身上（从便笺菜单打开）时，投递给上一个别的程序
    *TARGET.lock().unwrap() = if pid == std::process::id() {
        *LAST_FOREIGN.lock().unwrap()
    } else if pid != 0 {
        Some((foreground.0 as isize, pid))
    } else {
        None
    };

    // 位置只在创建时摆一次：用户拖过之后再打开，还留在原处
    let _ = window.show();
    let _ = window.set_focus();
    let _ = app.emit("desknote-stash", ());
}

pub fn hide(app: &AppHandle) {
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };
    let _ = window.hide();

    if let Some((hwnd, _)) = *TARGET.lock().unwrap() {
        unsafe {
            let _ = SetForegroundWindow(HWND(hwnd as *mut core::ffi::c_void));
        }
    }
}

pub fn take_target() -> Option<(isize, u32)> {
    TARGET.lock().unwrap().take()
}

// 不占 Alt+Tab，但可以正常点按
fn hide_from_switcher(window: &WebviewWindow) {
    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    unsafe {
        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let next = (style & !(WS_EX_APPWINDOW.0 as isize)) | WS_EX_TOOLWINDOW.0 as isize;
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
    }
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
