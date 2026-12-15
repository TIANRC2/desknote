use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};

use tauri::WebviewWindow;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2_19, ICoreWebView2_3, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
};
use webview2_com::TrySuspendCompletedHandler;
use windows::core::Interface;

// 记录当前该挂起的窗口标签：TrySuspend 是异步完成的，挂起过程中窗口又被显示时
// 靠它把刚挂起的 WebView 重新唤醒，避免窗口显示着却停在挂起状态。
static SHOULD_SUSPEND: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

// 隐藏窗口时挂起 WebView2 并切到低内存档位，释放渲染进程占用的内存
pub fn suspend(window: &WebviewWindow) {
    let label = window.label().to_string();
    SHOULD_SUSPEND.lock().unwrap().insert(label.clone());
    let _ = window.with_webview(move |webview| {
        let controller = webview.controller();
        let Ok(core) = (unsafe { controller.CoreWebView2() }) else {
            return;
        };
        unsafe {
            let _ = controller.SetIsVisible(false);
        }
        if let Ok(v19) = core.cast::<ICoreWebView2_19>() {
            unsafe {
                let _ = v19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW);
            }
        }
        let Ok(v3) = core.cast::<ICoreWebView2_3>() else {
            return;
        };
        if !SHOULD_SUSPEND.lock().unwrap().contains(&label) {
            return;
        }
        let resume_core = core.clone();
        let resume_v3 = v3.clone();
        let label = label.clone();
        let handler = TrySuspendCompletedHandler::create(Box::new(move |_result, suspended| {
            if !suspended {
                log::debug!("WebView 未进入挂起状态");
            } else if !SHOULD_SUSPEND.lock().unwrap().contains(&label) {
                unsafe {
                    let _ = resume_v3.Resume();
                    if let Ok(v19) = resume_core.cast::<ICoreWebView2_19>() {
                        let _ = v19.SetMemoryUsageTargetLevel(
                            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
                        );
                    }
                }
            }
            Ok(())
        }));
        if let Err(error) = unsafe { v3.TrySuspend(&handler) } {
            log::debug!("WebView 挂起调用失败: {error}");
        }
    });
}

// 显示窗口前恢复挂起的 WebView
pub fn resume(window: &WebviewWindow) {
    SHOULD_SUSPEND.lock().unwrap().remove(window.label());
    let _ = window.with_webview(|webview| {
        let controller = webview.controller();
        let Ok(core) = (unsafe { controller.CoreWebView2() }) else {
            return;
        };
        unsafe {
            if let Ok(v3) = core.cast::<ICoreWebView2_3>() {
                let _ = v3.Resume();
            }
            if let Ok(v19) = core.cast::<ICoreWebView2_19>() {
                let _ = v19.SetMemoryUsageTargetLevel(COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL);
            }
            let _ = controller.SetIsVisible(true);
        }
    });
}
