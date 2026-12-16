use std::sync::{LazyLock, Mutex, OnceLock, mpsc};
use std::time::Duration;

use tauri::{AppHandle, PhysicalPosition, WebviewWindow, Window, WindowBuilder};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, SIZE, WPARAM};
use windows::Win32::Graphics::Dwm::{
    DWM_WINDOW_CORNER_PREFERENCE, DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE,
    DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND, DwmSetWindowAttribute,
};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, CreateFontW, CreateSolidBrush,
    DEFAULT_CHARSET, DRAW_TEXT_FORMAT, DT_END_ELLIPSIS, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER,
    DeleteObject, DrawTextW, Ellipse, EndPaint, FF_DONTCARE, FW_NORMAL, FillRect, GetDeviceCaps,
    GetStockObject, GetTextExtentPoint32W, InvalidateRect, LOGPIXELSY, NULL_PEN, OUT_DEFAULT_PRECIS,
    PAINTSTRUCT, SelectObject, SetBkMode, SetTextColor, TRANSPARENT, UpdateWindow,
};
use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    GWL_EXSTYLE, GetClientRect, GetWindowLongPtrW, SetWindowLongPtrW, WM_ERASEBKGND, WM_NCDESTROY,
    WM_PAINT, WS_EX_APPWINDOW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
};
use windows::core::w;

const LABEL: &str = "hud";
const VISIBLE_MS: u64 = 2400;

enum Message {
    Status(String),
}

static SENDER: OnceLock<mpsc::Sender<Message>> = OnceLock::new();
static TEXT: LazyLock<Mutex<String>> = LazyLock::new(|| Mutex::new(String::new()));

const fn rgb(r: u8, g: u8, b: u8) -> COLORREF {
    COLORREF(r as u32 | (g as u32) << 8 | (b as u32) << 16)
}

// 桌面右下角一个深色圆角小条，平时隐藏，只在粘贴时冒出来。
// 直接用一个原生窗口绘制，不创建 WebView2 进程。
fn create(app: &AppHandle) -> Option<Window> {
    let result = WindowBuilder::new(app, LABEL)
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
            if let Ok(hwnd) = window.hwnd() {
                hide_from_switcher(hwnd);
                round_corners_hwnd(hwnd);
                // 子类化必须在窗口所属线程安装，否则可能静默失败、窗口只剩白底
                let (tx, rx) = mpsc::channel();
                let raw = hwnd.0 as isize;
                let _ = window.run_on_main_thread(move || {
                    let ok = unsafe { SetWindowSubclass(HWND(raw as *mut _), Some(hud_proc), 1, 0) };
                    if !ok.as_bool() {
                        log::error!("提示窗口绘制挂接失败");
                    }
                    let _ = tx.send(());
                });
                let _ = rx.recv_timeout(Duration::from_secs(1));
            }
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
        std::thread::spawn(move || run(app, rx));
        tx
    });
    let _ = sender.send(Message::Status(text.to_owned()));
}

// 单个后台线程串行管理创建、提示和超时，连续粘贴不会为每一步创建计时线程。
// 原生窗口开销很小，隐藏后保留窗口，避免闲置后重建。
fn run(app: AppHandle, rx: mpsc::Receiver<Message>) {
    let mut window: Option<Window> = None;
    let mut text = String::new();
    loop {
        let message = if window.is_none() || text.is_empty() {
            rx.recv().ok()
        } else {
            match rx.recv_timeout(Duration::from_millis(VISIBLE_MS)) {
                Ok(message) => Some(message),
                Err(mpsc::RecvTimeoutError::Disconnected) => None,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    text.clear();
                    if let Some(win) = &window {
                        let _ = win.hide();
                    }
                    continue;
                }
            }
        };
        match message {
            None => break,
            Some(Message::Status(value)) => {
                text = value;
                if window.is_none() && !text.is_empty() {
                    window = create(&app);
                }
            }
        }
        if let Some(win) = &window {
            if text.is_empty() {
                let _ = win.hide();
            } else {
                *TEXT.lock().unwrap() = text.clone();
                let _ = win.show();
                if let Ok(hwnd) = win.hwnd() {
                    unsafe {
                        let _ = InvalidateRect(Some(hwnd), None, false);
                        let _ = UpdateWindow(hwnd);
                    }
                }
            }
        }
    }
}

unsafe extern "system" fn hud_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    _data: usize,
) -> LRESULT {
    match msg {
        WM_ERASEBKGND => LRESULT(1),
        WM_PAINT => {
            unsafe { paint(hwnd) };
            LRESULT(0)
        }
        WM_NCDESTROY => {
            unsafe {
                let _ = RemoveWindowSubclass(hwnd, Some(hud_proc), 1);
                DefSubclassProc(hwnd, msg, wparam, lparam)
            }
        }
        _ => unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) },
    }
}

unsafe fn paint(hwnd: HWND) {
    unsafe {
        let mut ps = PAINTSTRUCT::default();
        let hdc = BeginPaint(hwnd, &mut ps);
        let mut rect = RECT::default();
        let _ = GetClientRect(hwnd, &mut rect);

        let background = CreateSolidBrush(rgb(24, 24, 27));
        FillRect(hdc, &rect, background);
        let _ = DeleteObject(background.into());

        let scale = GetDeviceCaps(Some(hdc), LOGPIXELSY) as f32 / 96.0;
        let font_height = -((12.0 * scale).round() as i32);
        let font = CreateFontW(
            font_height,
            0,
            0,
            0,
            FW_NORMAL.0 as i32,
            0,
            0,
            0,
            DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS,
            CLIP_DEFAULT_PRECIS,
            CLEARTYPE_QUALITY,
            FF_DONTCARE.0 as u32,
            w!("Microsoft YaHei UI"),
        );
        let old_font = SelectObject(hdc, font.into());
        SetBkMode(hdc, TRANSPARENT);
        SetTextColor(hdc, rgb(255, 255, 255));

        let text = TEXT.lock().unwrap().clone();
        let mut wide: Vec<u16> = text.encode_utf16().collect();
        let dot = ((6.0 * scale).round() as i32).max(1);
        let gap = (8.0 * scale).round() as i32;
        let pad = (12.0 * scale).round() as i32;
        let mut text_size = SIZE::default();
        if !wide.is_empty() {
            let _ = GetTextExtentPoint32W(hdc, &wide, &mut text_size);
        }
        let width = rect.right - rect.left;
        let available = (width - pad * 2).max(0);
        let total = (dot + gap + text_size.cx).min(available);
        let start = rect.left + ((width - total) / 2).max(pad);
        let dot_y = rect.top + (rect.bottom - rect.top - dot) / 2;

        let dot_brush = CreateSolidBrush(rgb(52, 211, 153));
        let old_pen = SelectObject(hdc, GetStockObject(NULL_PEN));
        let old_brush = SelectObject(hdc, dot_brush.into());
        let _ = Ellipse(hdc, start, dot_y, start + dot, dot_y + dot);
        SelectObject(hdc, old_brush);
        SelectObject(hdc, old_pen);
        let _ = DeleteObject(dot_brush.into());

        let mut text_rect = RECT {
            left: start + dot + gap,
            top: rect.top,
            right: rect.right - pad,
            bottom: rect.bottom,
        };
        if !wide.is_empty() && text_rect.right > text_rect.left {
            let flags = DRAW_TEXT_FORMAT(
                DT_SINGLELINE.0 | DT_VCENTER.0 | DT_END_ELLIPSIS.0 | DT_NOPREFIX.0,
            );
            DrawTextW(hdc, &mut wide, &mut text_rect, flags);
        }

        SelectObject(hdc, old_font);
        let _ = DeleteObject(font.into());
        let _ = EndPaint(hwnd, &ps);
    }
}

// 不进 Alt+Tab，也不主动抢焦点
fn hide_from_switcher(hwnd: HWND) {
    unsafe {
        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let next = (style & !(WS_EX_APPWINDOW.0 as isize))
            | (WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0) as isize;
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
    }
}

// 无边框窗口自己不会圆角，借 Win11 的 DWM 圆角
pub(crate) fn round_corners(window: &WebviewWindow) {
    if let Ok(hwnd) = window.hwnd() {
        round_corners_hwnd(hwnd);
    }
}

fn round_corners_hwnd(hwnd: HWND) {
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

fn place(window: &Window) {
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
