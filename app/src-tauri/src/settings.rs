use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};
use tauri::{AppHandle, Manager};

const SETTINGS_FILE: &str = "settings.json";
const ATTACHMENT_MODE: &str = "desknote.attachmentMode";

pub fn reference_attachments(app: &AppHandle) -> bool {
    path(app)
        .and_then(|path| read(&path))
        .ok()
        .is_some_and(|settings| {
            settings.get(ATTACHMENT_MODE).and_then(Value::as_str) == Some("reference")
        })
}

// 设置以前只存 localStorage，但 WebView2 的 leveldb 在退出时会被写坏，
// 每次启动都整段丢弃；在应用数据目录再留一份 JSON 作为真正的存储。
fn path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())
        .map(|dir| dir.join(SETTINGS_FILE))
}

#[tauri::command]
pub fn load_settings(app: AppHandle) -> Option<Map<String, Value>> {
    read(&path(&app).ok()?).ok()
}

#[tauri::command]
pub fn save_settings(app: AppHandle, settings: Map<String, Value>) -> Result<(), String> {
    write(&path(&app)?, &settings)
}

fn read(path: &Path) -> Result<Map<String, Value>, String> {
    let bytes = fs::read(path).map_err(|error| error.to_string())?;
    serde_json::from_slice(&bytes).map_err(|error| error.to_string())
}

// 先写临时文件再改名，避免写到一半崩溃把设置弄坏
fn write(path: &Path, settings: &Map<String, Value>) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let temp = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(settings).map_err(|error| error.to_string())?;
    fs::write(&temp, bytes).map_err(|error| error.to_string())?;
    fs::rename(&temp, path).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::{SETTINGS_FILE, read, write};

    #[test]
    fn settings_round_trip() {
        let dir = std::env::temp_dir().join(format!("desknote-settings-{}", std::process::id()));
        let path = dir.join(SETTINGS_FILE);
        let mut settings = serde_json::Map::new();
        settings.insert(
            "desknote.saveDir".to_string(),
            serde_json::Value::String("D:\\notes".to_string()),
        );

        write(&path, &settings).unwrap();

        assert_eq!(read(&path).unwrap(), settings);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
