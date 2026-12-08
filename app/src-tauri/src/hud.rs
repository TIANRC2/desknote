use std::sync::atomic::{AtomicU64, Ordering};
use std::thread::sleep;
use std::time::Duration;

use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use windows::Win32::Graphics::Dwm::{
    DWM_WINDOW_CORNER_PREFERENCE, DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE,
    DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND, DwmSetWindowAttribute,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GWL_EXSTYLE, GetWindowLongPtrW, SetWindowLongPtrW, WS_EX_APPWINDOW, WS_EX_NOACTIVATE,
    WS_EX_TOOLWINDOW,
};

const LABEL: &str = "hud";
const VISIBLE_MS: u64 = 2400;

static STATUS_SEQ: AtomicU64 = AtomicU64::new(0);

// 桌面右下角一个深色圆角小条，平时隐藏，只在粘贴时冒出来
pub fn create(app: &AppHandle) {
    let result = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html".into()))
        // 与 tauri.conf.json 保持一致；同一 profile 下参数不同的窗口 WebView2 会拒绝创建
        .additional_browser_args("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --disable-component-update")
        .title("")
        .inner_size(280.0, 40.0)
        .decorations(false)
        .background_color(tauri::window::Color(24, 24, 27, 255))
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .resizable(false)
        .shadow(false)
        .visible(false)
        .build();

    match result {
        Ok(window) => {
            let _ = window.set_ignore_cursor_events(true);
            hide_from_switcher(&window);
            round_corners(&window);
            place(&window);
        }
        Err(error) => log::error!("提示窗口创建失败: {error}"),
    }
}

pub fn status(app: &AppHandle, text: &str) {
    let Some(window) = app.get_webview_window(LABEL) else {
        return;
    };

    if text.is_empty() {
        let _ = app.emit("desknote-hud", "");
        let _ = window.hide();
        return;
    }

    let _ = window.show();
    let _ = app.emit("desknote-hud", text);

    let seq = STATUS_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    std::thread::spawn(move || {
        sleep(Duration::from_millis(VISIBLE_MS));
        // 期间又发了新提示就别收
        if STATUS_SEQ.load(Ordering::SeqCst) == seq {
            let _ = window.hide();
        }
    });
}

// 不进 Alt+Tab，也不主动抢焦点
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

// 无边框窗口自己不会圆角，借 Win11 的 DWM 圆角
pub(crate) fn round_corners(window: &WebviewWindow) {
    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let preference = DWMWCP_ROUND;
    let no_border = DWMWA_COLOR_NONE;
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &preference as *const DWM_WINDOW_CORNER_PREFERENCE as *const core::ffi::c_void,
            std::mem::size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
        );
        // 不加这句，Win11 会给无边框窗口描一圈浅灰边
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            &no_border as *const u32 as *const core::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        );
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
        origin.x + area.width as i32 - size.width as i32 - 24,
        origin.y + area.height as i32 - size.height as i32 - 56,
    ));
}
