use std::sync::{OnceLock, mpsc};
use std::time::Duration;

use tauri::{
    AppHandle, Emitter, Listener, PhysicalPosition, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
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

enum Message {
    Status(String),
    Ready,
}

static SENDER: OnceLock<mpsc::Sender<Message>> = OnceLock::new();

// 桌面右下角一个深色圆角小条，平时隐藏，只在粘贴时冒出来
fn create(app: &AppHandle) -> Option<WebviewWindow> {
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
            Some(window)
        }
        Err(error) => {
            log::error!("提示窗口创建失败: {error}");
            None
        }
    }
}

pub fn status(app: &AppHandle, text: &str) {
    let sender = SENDER.get_or_init(|| {
        let (tx, rx) = mpsc::channel();
        let app = app.clone();
        let ready = tx.clone();
        app.listen("desknote-hud-ready", move |_| {
            let _ = ready.send(Message::Ready);
        });
        std::thread::spawn(move || run(app, rx));
        tx
    });
    let _ = sender.send(Message::Status(text.to_owned()));
}

// 单个后台线程串行管理创建、提示和超时，连续粘贴不会为每一步创建计时线程。
fn run(app: AppHandle, rx: mpsc::Receiver<Message>) {
    let mut window: Option<WebviewWindow> = None;
    let mut ready = false;
    let mut text = String::new();
    loop {
        let message = if window.is_none() {
            rx.recv().ok()
        } else {
            let visible = ready && !text.is_empty();
            let timeout = if visible {
                Duration::from_millis(VISIBLE_MS)
            } else {
                Duration::from_secs(60)
            };
            match rx.recv_timeout(timeout) {
                Ok(message) => Some(message),
                Err(mpsc::RecvTimeoutError::Disconnected) => None,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if visible {
                        text.clear();
                        if let Some(win) = &window {
                            let _ = win.hide();
                            crate::webview_mem::suspend(win);
                        }
                    } else if let Some(win) = window.take() {
                        let _ = win.destroy();
                        ready = false;
                        text.clear();
                    }
                    continue;
                }
            }
        };
        match message {
            None => break,
            Some(Message::Ready) => ready = window.is_some(),
            Some(Message::Status(value)) => {
                text = value;
                if window.is_none() && !text.is_empty() {
                    window = create(&app);
                }
            }
        }
        // 首次加载等前端订阅完成，只显示加载期间最新的进度。
        if let Some(win) = &window {
            if text.is_empty() {
                let _ = win.hide();
            } else if ready {
                crate::webview_mem::resume(win);
                let _ = win.emit_to(LABEL, "desknote-hud", &text);
                let _ = win.show();
            }
        }
    }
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
