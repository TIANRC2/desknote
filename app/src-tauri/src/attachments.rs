use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use tauri::http::{Request, Response, StatusCode, header};
use tauri::{AppHandle, Manager};

const FILES_DIR: &str = "files";
const INDEX_FILE: &str = "attachments.json";
// 便笺里的图片引用：attachment://<内容键>，显示时换成自定义协议地址
pub const REF_PREFIX: &str = "attachment://";

// 便笺路径 -> 这篇便笺里每个附件的引用次数；全局引用数由所有便笺相加得到
#[derive(Default, Serialize, Deserialize)]
struct Index {
    notes: BTreeMap<String, BTreeMap<String, u32>>,
}

pub struct Store {
    index: Mutex<Index>,
    // 索引读不出来时不清理，避免误删仍在用的附件
    loaded: bool,
    // 索引写失败时不清理，避免引用还没落盘就把缓存删掉
    failed: AtomicBool,
    // 附件缓存目录，可在设置里改；索引始终留在应用数据目录
    cache_dir: Mutex<PathBuf>,
}

impl Store {
    pub fn load(app: &AppHandle) -> Store {
        let cache_dir = default_dir(app).unwrap_or_else(|error| {
            log::error!("附件缓存目录不可用: {error}");
            PathBuf::from(FILES_DIR)
        });
        let path = index_path(app);
        let (index, loaded) = match path.as_ref().ok().and_then(|path| fs::read(path).ok()) {
            Some(bytes) => match serde_json::from_slice(&bytes) {
                Ok(index) => (index, true),
                Err(error) => {
                    log::error!("附件索引解析失败: {error}");
                    (Index::default(), false)
                }
            },
            None => (Index::default(), false),
        };
        // 索引不存在时先落一个空文件，下次启动才能按引用清理缓存
        if !loaded {
            if let Ok(path) = &path {
                if !path.exists() {
                    let empty = Index::default();
                    if let Err(error) = save_index(app, &empty) {
                        log::error!("附件索引初始化失败: {error}");
                    }
                }
            }
        }
        Store {
            index: Mutex::new(index),
            loaded,
            failed: AtomicBool::new(false),
            cache_dir: Mutex::new(cache_dir),
        }
    }
}

// 切换缓存目录；先把已有缓存复制到新位置，成功后再切换
pub fn set_dir(app: &AppHandle, dir: Option<&str>) -> Result<String, String> {
    let target = match dir.map(str::trim).filter(|dir| !dir.is_empty()) {
        Some(dir) => PathBuf::from(dir),
        None => default_dir(app)?,
    };
    if !target.is_absolute() {
        return Err("缓存位置必须是绝对路径".to_string());
    }
    fs::create_dir_all(&target).map_err(|error| error.to_string())?;

    let store = app.state::<Store>();
    let mut current = store.cache_dir.lock().unwrap();
    if same_dir(&current, &target) {
        return Ok(target.to_string_lossy().into_owned());
    }
    migrate_in(&current, &target)?;
    *current = target.clone();
    Ok(target.to_string_lossy().into_owned())
}

// Windows 路径大小写不敏感，同一个目录换了写法不能当成迁移，否则会删掉自己的缓存
fn same_dir(a: &Path, b: &Path) -> bool {
    if let (Ok(a), Ok(b)) = (fs::canonicalize(a), fs::canonicalize(b)) {
        return a
            .to_string_lossy()
            .eq_ignore_ascii_case(&b.to_string_lossy());
    }
    a.to_string_lossy()
        .replace('/', "\\")
        .eq_ignore_ascii_case(&b.to_string_lossy().replace('/', "\\"))
}

pub fn current_dir(app: &AppHandle) -> String {
    app.state::<Store>()
        .cache_dir
        .lock()
        .unwrap()
        .to_string_lossy()
        .into_owned()
}

pub fn reference(key: &str) -> String {
    format!("{REF_PREFIX}{key}")
}

pub fn key_from_reference(src: &str) -> Option<&str> {
    let key = src.strip_prefix(REF_PREFIX)?;
    valid_key(key).then_some(key)
}

// 自定义协议：读取缓存里的附件；只按内容键取，不能越出缓存目录
pub fn protocol(app: &AppHandle, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let key = request.uri().path().trim_start_matches('/');
    let bytes = app
        .try_state::<Store>()
        .and_then(|_| resolve(app, key))
        .and_then(|path| fs::read(path).ok());
    match bytes {
        Some(bytes) => Response::builder()
            .header(header::CONTENT_TYPE, image_mime(&bytes))
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(bytes)
            .expect("valid response"),
        None => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Vec::new())
            .expect("valid response"),
    }
}

// shortcut: 只按文件头识别常见图片，少见的矢量/HEIF 可能识别不出；遇到时再在引用里带 MIME
pub fn image_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(b"\x89PNG") {
        "image/png"
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        "image/jpeg"
    } else if bytes.starts_with(b"GIF8") {
        "image/gif"
    } else if bytes.starts_with(b"RIFF") && tag(bytes, 8, b"WEBP") {
        "image/webp"
    } else if bytes.starts_with(b"BM") {
        "image/bmp"
    } else if tag(bytes, 4, b"ftyp") && (tag(bytes, 8, b"avif") || tag(bytes, 8, b"avis")) {
        "image/avif"
    } else if looks_like_svg(bytes) {
        "image/svg+xml"
    } else {
        "application/octet-stream"
    }
}

fn tag(bytes: &[u8], at: usize, value: &[u8]) -> bool {
    bytes.get(at..at + value.len()) == Some(value)
}

fn looks_like_svg(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(1024)];
    let text = String::from_utf8_lossy(head);
    let text = text.trim_start_matches('\u{feff}').trim_start();
    text.starts_with("<svg") || (text.starts_with("<?xml") && text.contains("<svg"))
}

pub fn import(app: &AppHandle, data: &str) -> Result<String, String> {
    let (_, bytes) =
        crate::clipboard::parse_data_url(data).ok_or_else(|| "无法解析文件内容".to_string())?;
    import_bytes(app, &bytes)
}

pub fn import_bytes(app: &AppHandle, bytes: &[u8]) -> Result<String, String> {
    // 迁移缓存时挡住导入，避免文件写进刚被切走的旧目录
    let store = app.state::<Store>();
    let guard = store.cache_dir.lock().unwrap();
    let dir = guard.clone();
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    import_in(&dir, bytes)
}

pub struct StoredFile {
    pub key: String,
    pub mime: &'static str,
}

struct CachedFile {
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
    key: String,
    mime: &'static str,
}

// 同一个文件（路径、大小、修改时间都没变）再次复制时直接复用缓存键，不再读一遍内容。
// shortcut: 内容变了但修改时间被原样保留时可能误判为同一份，实际几乎不会遇到
static FILES: Mutex<Vec<CachedFile>> = Mutex::new(Vec::new());
const CACHED_FILES: usize = 256;

pub fn import_path(app: &AppHandle, path: &Path) -> Result<StoredFile, String> {
    let meta = fs::metadata(path).map_err(|error| error.to_string())?;
    let len = meta.len();
    let modified = meta.modified().ok();
    if let Some((key, mime)) = cached_file(app, path, len, modified) {
        return Ok(StoredFile { key, mime });
    }
    let bytes = fs::read(path).map_err(|error| error.to_string())?;
    let key = import_bytes(app, &bytes)?;
    let mime = image_mime(&bytes[..bytes.len().min(1024)]);
    remember_file(path, len, modified, &key, mime);
    Ok(StoredFile { key, mime })
}

// 缓存可能被手动清理过，命中后仍要确认文件还在，避免给出失效的键
fn cached_file(
    app: &AppHandle,
    path: &Path,
    len: u64,
    modified: Option<SystemTime>,
) -> Option<(String, &'static str)> {
    let (key, mime) = {
        let files = FILES.lock().unwrap();
        let entry = files
            .iter()
            .find(|entry| entry.path == path && entry.len == len && entry.modified == modified)?;
        (entry.key.clone(), entry.mime)
    };
    resolve(app, &key).map(|_| (key, mime))
}

fn remember_file(
    path: &Path,
    len: u64,
    modified: Option<SystemTime>,
    key: &str,
    mime: &'static str,
) {
    let mut files = FILES.lock().unwrap();
    files.retain(|entry| entry.path != path || entry.len != len || entry.modified != modified);
    files.push(CachedFile {
        path: path.to_path_buf(),
        len,
        modified,
        key: key.to_string(),
        mime,
    });
    if files.len() > CACHED_FILES {
        files.remove(0);
    }
}

pub fn resolve(app: &AppHandle, file: &str) -> Option<PathBuf> {
    resolve_in(&files_dir(app).ok()?, file)
}

// 便笺保存/打开后，记录这篇便笺当前引用了哪些附件
pub fn sync_note(app: &AppHandle, path: &Path, html: &str) -> Result<(), String> {
    let key = note_key(path);
    let refs = count_refs(html);
    let store = app.state::<Store>();
    let mut index = store.index.lock().unwrap();
    if index.notes.get(&key) == Some(&refs) {
        return Ok(());
    }
    if refs.is_empty() {
        index.notes.remove(&key);
    } else {
        index.notes.insert(key, refs);
    }
    let result = save_index(app, &index);
    if result.is_err() {
        store.failed.store(true, Ordering::SeqCst);
    }
    result
}

// 退出时调用：先去掉已经不存在的便笺，再删除没有任何便笺引用的缓存
pub fn cleanup(app: &AppHandle) {
    let store = app.state::<Store>();
    if !store.loaded || store.failed.load(Ordering::SeqCst) {
        return;
    }
    if let Err(error) = reconcile(app) {
        log::error!("附件引用整理失败，跳过清理: {error}");
        return;
    }
    if let Ok(dir) = files_dir(app) {
        cleanup_in(&dir, &referenced(app), None);
    }
}

// 设置页的“立即清理”：保留当前编辑器里还没保存的附件和剪贴板历史
pub fn cleanup_now(app: &AppHandle, keep: &[String]) -> Result<usize, String> {
    let store = app.state::<Store>();
    if !store.loaded {
        return Err("附件索引不可用，已跳过清理".to_string());
    }
    if store.failed.load(Ordering::SeqCst) {
        return Err("附件索引写入失败，已跳过清理".to_string());
    }
    reconcile(app)?;

    let mut referenced = referenced(app);
    referenced.extend(keep.iter().cloned());
    referenced.extend(crate::deliver::stash_file_refs(app));
    let dir = files_dir(app)?;
    // 刚导入的附件可能还没插进编辑器，留 5 分钟缓冲
    Ok(cleanup_in(
        &dir,
        &referenced,
        Some(Duration::from_secs(300)),
    ))
}

// 去掉已经不存在的便笺；父目录也不在时可能只是移动硬盘没插，保留
fn reconcile(app: &AppHandle) -> Result<(), String> {
    let store = app.state::<Store>();
    let mut index = store.index.lock().unwrap();
    let gone: Vec<String> = index
        .notes
        .keys()
        .filter(|key| note_gone(key))
        .cloned()
        .collect();
    if gone.is_empty() {
        return Ok(());
    }
    for key in gone {
        index.notes.remove(&key);
    }
    let result = save_index(app, &index);
    if result.is_err() {
        store.failed.store(true, Ordering::SeqCst);
    }
    result
}

fn referenced(app: &AppHandle) -> BTreeSet<String> {
    let store = app.state::<Store>();
    let index = store.index.lock().unwrap();
    index
        .notes
        .values()
        .flat_map(|refs| refs.keys().cloned())
        .collect()
}

fn cleanup_in(dir: &Path, referenced: &BTreeSet<String>, min_age: Option<Duration>) -> usize {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let now = SystemTime::now();
    let mut deleted = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        // 只动本应用的内容哈希文件，缓存目录选在别处也不会误删用户文件
        if !valid_key(name) || referenced.contains(name) {
            continue;
        }
        if let Some(min_age) = min_age {
            let fresh = entry
                .metadata()
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|modified| now.duration_since(modified).ok())
                .map(|age| age < min_age)
                .unwrap_or(false);
            if fresh {
                continue;
            }
        }
        if fs::remove_file(&path).is_ok() {
            deleted += 1;
        }
    }
    deleted
}

fn default_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join(FILES_DIR))
}

fn files_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.state::<Store>().cache_dir.lock().unwrap().clone();
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    Ok(dir)
}

// 只搬内容哈希文件；复制全部成功后才删旧文件，失败时保留旧缓存
fn migrate_in(from: &Path, to: &Path) -> Result<(), String> {
    let Ok(entries) = fs::read_dir(from) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if !valid_key(name) {
            continue;
        }
        let dest = to.join(name);
        if dest.exists() {
            if !dest.is_file() {
                return Err(format!("缓存位置里已有同名文件夹：{name}"));
            }
            let same = fs::read(&dest)
                .ok()
                .zip(fs::read(&path).ok())
                .map(|(stored, source)| stored == source)
                .unwrap_or(false);
            if !same {
                return Err(format!("缓存位置里已有同名但内容不同的文件：{name}"));
            }
            continue;
        }
        fs::copy(&path, &dest).map_err(|error| format!("复制缓存失败：{error}"))?;
    }

    if let Ok(entries) = fs::read_dir(from) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if valid_key(name) {
                let _ = fs::remove_file(&path);
            }
        }
    }
    Ok(())
}

fn index_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join(INDEX_FILE))
}

fn save_index(app: &AppHandle, index: &Index) -> Result<(), String> {
    save_json(&index_path(app)?, index)
}

// 先写临时文件再改名，避免写到一半崩溃把索引弄坏
fn save_json(path: &Path, index: &Index) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let temp = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec(index).map_err(|error| error.to_string())?;
    fs::write(&temp, bytes).map_err(|error| error.to_string())?;
    fs::rename(&temp, path).map_err(|error| error.to_string())
}

// 相同内容只存一份；用内容哈希做文件名，粘贴时再按原文件名复制到临时目录
fn import_in(dir: &Path, bytes: &[u8]) -> Result<String, String> {
    let hash = content_hash(bytes);
    let mut key = hash.clone();
    let mut suffix = 1;
    loop {
        let path = dir.join(&key);
        if path.exists() {
            let same = path.is_file()
                && fs::metadata(&path)
                    .map(|meta| meta.len() == bytes.len() as u64)
                    .unwrap_or(false)
                && fs::read(&path)
                    .map(|stored| stored == bytes)
                    .unwrap_or(false);
            if same {
                return Ok(key);
            }
            // 哈希碰撞或同名目录：换一个后缀，绝不覆盖已有文件
            key = format!("{hash}-{suffix}");
            suffix += 1;
            continue;
        }
        fs::write(&path, bytes).map_err(|error| error.to_string())?;
        return Ok(key);
    }
}

fn resolve_in(dir: &Path, file: &str) -> Option<PathBuf> {
    if !valid_key(file) {
        return None;
    }
    let path = dir.join(file);
    path.is_file().then_some(path)
}

// 只认 "<16 位十六进制>" 或 "<16 位十六进制>-<序号>"，避免把缓存目录里的普通文件当成附件
fn valid_key(key: &str) -> bool {
    let (hash, suffix) = match key.split_once('-') {
        Some((hash, suffix)) => (hash, Some(suffix)),
        None => (key, None),
    };
    hash.len() == 16
        && hash.chars().all(|c| c.is_ascii_hexdigit())
        && suffix
            .map(|suffix| !suffix.is_empty() && suffix.chars().all(|c| c.is_ascii_digit()))
            .unwrap_or(true)
}

fn content_hash(bytes: &[u8]) -> String {
    // FNV-1a：稳定、够短；碰撞时 import_in 会比对字节并换后缀
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn note_key(path: &Path) -> String {
    path.to_string_lossy().replace('/', "\\").to_lowercase()
}

fn note_gone(key: &str) -> bool {
    let path = Path::new(key);
    if path.is_file() {
        return false;
    }
    // 父目录也找不到时可能只是移动硬盘没插，先保留引用
    path.parent().map(|parent| parent.exists()).unwrap_or(false)
}

fn count_refs(html: &str) -> BTreeMap<String, u32> {
    let mut refs = BTreeMap::new();
    count_mark(html, "data-file=\"", &mut refs);
    count_mark(html, REF_PREFIX, &mut refs);
    refs
}

fn count_mark(html: &str, mark: &str, refs: &mut BTreeMap<String, u32>) {
    let mut rest = html;
    while let Some(start) = rest.find(mark) {
        rest = &rest[start + mark.len()..];
        let end = rest
            .find(|c: char| c == '"' || c == '?' || c == ' ')
            .unwrap_or(rest.len());
        let key = &rest[..end];
        if valid_key(key) {
            *refs.entry(key.to_string()).or_insert(0) += 1;
        }
        rest = &rest[end..];
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("desknote-attachments-{tag}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn same_content_is_stored_once() {
        let dir = temp_dir("dedup");
        let first = import_in(&dir, b"same").unwrap();
        let second = import_in(&dir, b"same").unwrap();
        assert_eq!(first, second);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn different_content_gets_different_keys() {
        let dir = temp_dir("diff");
        assert_ne!(
            import_in(&dir, b"a").unwrap(),
            import_in(&dir, b"b").unwrap()
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_rejects_paths_outside_the_folder() {
        let dir = temp_dir("escape");
        let key = import_in(&dir, b"ok").unwrap();
        assert!(resolve_in(&dir, &key).is_some());
        assert!(resolve_in(&dir, "../x").is_none());
        assert!(resolve_in(&dir, r"C:\Windows\win.ini").is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refs_count_duplicates() {
        let html = format!(
            r#"<span class="note-file" data-file="{0}">a</span><span class="note-file" data-file="{0}">b</span>"#,
            "0123456789abcdef"
        );
        assert_eq!(count_refs(&html).get("0123456789abcdef"), Some(&2));
    }

    #[test]
    fn refs_count_attachment_images() {
        let key = "0123456789abcdef";
        let html = format!(
            r#"<img src="attachment://{key}"><img src="attachment://{key}"><span data-file="{key}">a</span>"#
        );
        assert_eq!(count_refs(&html).get(key), Some(&3));
    }

    #[test]
    fn attachment_reference_round_trips() {
        let key = "0123456789abcdef";
        assert_eq!(key_from_reference(&reference(key)), Some(key));
        assert_eq!(key_from_reference("attachment://../x"), None);
        assert_eq!(key_from_reference("data:image/png;base64,AA"), None);
    }

    #[test]
    fn image_mime_recognizes_common_headers() {
        assert_eq!(image_mime(b"\x89PNG\r\n"), "image/png");
        assert_eq!(image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]), "image/jpeg");
        assert_eq!(image_mime(b"GIF89a"), "image/gif");
        assert_eq!(image_mime(b"RIFF0000WEBP"), "image/webp");
        assert_eq!(image_mime(b"<?xml version=\"1.0\"?><svg>"), "image/svg+xml");
        assert_eq!(image_mime(b"hello"), "application/octet-stream");
    }

    #[test]
    fn cleanup_removes_unreferenced_blobs_but_not_user_files() {
        let dir = temp_dir("cleanup");
        let kept = import_in(&dir, b"keep").unwrap();
        let dropped = import_in(&dir, b"drop").unwrap();
        fs::write(dir.join("用户文件.txt"), b"keep me").unwrap();

        assert_eq!(cleanup_in(&dir, &BTreeSet::from([kept.clone()]), None), 1);
        assert!(dir.join(&kept).is_file());
        assert!(!dir.join(&dropped).exists());
        assert!(dir.join("用户文件.txt").is_file());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrate_moves_blobs_and_leaves_other_files() {
        let from = temp_dir("migrate-from");
        let to = temp_dir("migrate-to");
        let key = import_in(&from, b"move me").unwrap();
        fs::write(from.join("readme.txt"), b"not ours").unwrap();

        migrate_in(&from, &to).unwrap();
        assert!(to.join(&key).is_file());
        assert!(!from.join(&key).exists());
        assert!(from.join("readme.txt").is_file());
        let _ = fs::remove_dir_all(&from);
        let _ = fs::remove_dir_all(&to);
    }

    #[test]
    fn note_keys_are_case_insensitive() {
        assert_eq!(note_key(Path::new(r"D:\Notes\A.HTML")), r"d:\notes\a.html");
    }

    #[test]
    fn only_content_hash_names_are_treated_as_cache_files() {
        assert!(valid_key("0123456789abcdef"));
        assert!(valid_key("0123456789abcdef-2"));
        assert!(!valid_key("2024-01-01"));
        assert!(!valid_key("readme.txt"));
    }

    #[test]
    fn same_directory_ignores_case_and_slashes() {
        assert!(same_dir(Path::new(r"C:\Cache"), Path::new(r"c:/cache")));
        assert!(!same_dir(Path::new(r"C:\Cache"), Path::new(r"D:\Cache")));
    }

    #[test]
    fn content_hash_is_stable() {
        assert_eq!(content_hash(b""), "cbf29ce484222325");
        assert_eq!(content_hash(b"a"), "af63dc4c8601ec8c");
    }

    #[test]
    fn index_can_be_saved_twice() {
        let dir = temp_dir("index");
        let path = dir.join("attachments.json");
        let mut index = Index::default();
        index
            .notes
            .insert("a".to_string(), BTreeMap::from([("k".to_string(), 1)]));
        save_json(&path, &index).unwrap();
        index
            .notes
            .insert("b".to_string(), BTreeMap::from([("k".to_string(), 1)]));
        save_json(&path, &index).unwrap();

        let loaded: Index = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(loaded.notes.len(), 2);
        let _ = fs::remove_dir_all(&dir);
    }
}
