use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::thread::sleep;
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, RegisterHotKey, SendInput, HOT_KEY_MODIFIERS, INPUT, INPUT_0, INPUT_KEYBOARD,
    KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT,
    VIRTUAL_KEY, VK_CONTROL, VK_MENU, VK_SHIFT, VK_V,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetMessageW, GetWindowThreadProcessId, MSG, WM_HOTKEY,
};

use crate::clipboard::write_clipboard;
use crate::hud;

const HOTKEY_ID: i32 = 0x0D5C;

static BUSY: AtomicBool = AtomicBool::new(false);

const HOTKEY_MODIFIERS: HOT_KEY_MODIFIERS =
    HOT_KEY_MODIFIERS(MOD_CONTROL.0 | MOD_ALT.0 | MOD_SHIFT.0 | MOD_NOREPEAT.0);

#[derive(Clone, Default)]
pub struct Payload {
    pub html: String,
    pub text: String,
    pub images: Vec<String>,
}

#[derive(Default)]
pub struct Stash(Mutex<Option<Payload>>);

pub fn remember(app: &AppHandle, payload: Payload) {
    *app.state::<Stash>().0.lock().unwrap() = Some(payload);
}

// Ctrl+Alt+Shift+V：常见的系统/软件默认快捷键都不占这个组合
pub fn listen(app: AppHandle) {
    std::thread::spawn(move || unsafe {
        if RegisterHotKey(None, HOTKEY_ID, HOTKEY_MODIFIERS, VK_V.0 as u32).is_err() {
            log::error!("快捷键 Ctrl+Alt+Shift+V 注册失败，可能已被别的程序占用");
            return;
        }

        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            if msg.message == WM_HOTKEY && msg.wParam.0 == HOTKEY_ID as usize {
                on_hotkey(&app);
            }
        }
    });
}

fn on_hotkey(app: &AppHandle) {
    // 焦点还在便笺里：当成复制当前选区，供之后再按快捷键投放
    if foreground_pid() == std::process::id() {
        let _ = app.emit("desknote-copy", ());
        hud::status(app, "已复制，去目标窗口再按一次");
        return;
    }

    if BUSY.swap(true, Ordering::SeqCst) {
        return;
    }

    let payload = app.state::<Stash>().0.lock().unwrap().clone();
    let Some(payload) = payload else {
        BUSY.store(false, Ordering::SeqCst);
        hud::status(app, "没有可粘贴的内容");
        return;
    };

    let app = app.clone();
    std::thread::spawn(move || {
        deliver(&app, payload);
        BUSY.store(false, Ordering::SeqCst);
    });
}

// 先粘全部图片（一次文件列表），再粘文字
fn deliver(app: &AppHandle, payload: Payload) {
    if payload.images.is_empty() && payload.text.trim().is_empty() {
        return;
    }

    hud::status(app, "正在粘贴…");

    // 快捷键还按着的时候发 Ctrl+V，会被拼成 Ctrl+Alt+Shift+V
    if !wait_for_modifier_release() {
        hud::status(app, "粘贴已取消");
        return;
    }

    let target = foreground_pid();
    if target == 0 || target == std::process::id() {
        return;
    }

    if !payload.images.is_empty() {
        hud::status(app, "正在粘贴图片…");
        if write_clipboard(&images_only_html(&payload.images), "", &payload.images).is_err() {
            hud::status(app, "粘贴失败：剪贴板被占用");
            return;
        }
        sleep(Duration::from_millis(30));
        send_paste();
        sleep(Duration::from_millis(300));

        // 中途切走了窗口就不再往别的程序里打字
        if foreground_pid() != target {
            hud::status(app, "粘贴已取消");
            return;
        }
    }

    if !payload.text.is_empty()
        && write_clipboard(&strip_images(&payload.html), &payload.text, &[]).is_ok()
    {
        hud::status(app, "正在粘贴文字…");
        sleep(Duration::from_millis(30));
        send_paste();
    }

    hud::status(app, "粘贴完成");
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

fn foreground_pid() -> u32 {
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
                dwFlags: if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) },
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

// 文字那一步不要再带图，否则又会被粘一遍
fn strip_images(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut rest = html;
    while let Some(start) = rest.find("<img") {
        out.push_str(&rest[..start]);
        match rest[start..].find('>') {
            Some(end) => rest = &rest[start + end + 1..],
            None => return out,
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_step_drops_images() {
        let html = "<p>Hello</p><p><img src=\"data:image/png;base64,AA\"></p><p>Bye</p>";
        assert_eq!(strip_images(html), "<p>Hello</p><p></p><p>Bye</p>");
    }

    #[test]
    fn image_step_is_images_only() {
        let html = images_only_html(&["data:image/png;base64,AA".to_string()]);
        assert_eq!(html, "<p><img src=\"data:image/png;base64,AA\"></p>");
    }
}
