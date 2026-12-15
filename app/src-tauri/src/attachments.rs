use base64::Engine;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use tauri::http::{Request, Response, StatusCode, header};
use tauri::{AppHandle, Emitter, Manager};

const FILES_DIR: &str = "files";
const INDEX_FILE: &str = "attachments.json";
// 便笺里的图片引用：attachment://<内容键>，显示时换成自定义协议地址
pub const REF_PREFIX: &str = "attachment://";
const HASH_SEED: u64 = 0xcbf2_9ce4_8422_2325;
const LINK_PREFIX: &str = "link-";
// 每写 8 MB 报一次进度，1 GB 也只有一百多个事件
const PROGRESS_STEP: u64 = 8 * 1024 * 1024;

// 进度事件发到发起导入的窗口；token 对应前端先插入的占位卡片
pub struct ProgressSink {
    pub label: String,
    pub token: String,
}

// 正在写入缓存的占位 token；复制时据此拒绝残缺内容
static ACTIVE_TOKENS: LazyLock<Mutex<HashMap<String, Option<Instant>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
// 导入完成后留一点时间给前端回填节点，避免“刚好完成”时复制到 pending 占位
const FILL_GRACE: Duration = Duration::from_secs(2);

fn activate(token: &str) {
    let mut tokens = ACTIVE_TOKENS.lock().unwrap();
    tokens.retain(|_, done| match done {
        None => true,
        Some(at) => at.elapsed() < FILL_GRACE,
    });
    tokens.insert(token.to_string(), None);
}

fn deactivate(token: &str) {
    ACTIVE_TOKENS.lock().unwrap().remove(token);
}

fn complete(token: &str) {
    if let Some(done) = ACTIVE_TOKENS.lock().unwrap().get_mut(token) {
        *done = Some(Instant::now());
    }
}

pub fn is_importing(token: &str) -> bool {
    let mut tokens = ACTIVE_TOKENS.lock().unwrap();
    let active = match tokens.get(token) {
        Some(None) => true,
        Some(Some(at)) => at.elapsed() < FILL_GRACE,
        None => false,
    };
    if !active {
        tokens.remove(token);
    }
    active
}

// 导入期间占住 token；成功时保留宽限给前端回填，失败或中断时立即释放
struct ActiveToken {
    token: String,
    finished: bool,
}

impl ActiveToken {
    fn new(token: &str) -> Self {
        activate(token);
        Self {
            token: token.to_string(),
            finished: false,
        }
    }

    fn finish(mut self) {
        complete(&self.token);
        self.finished = true;
    }
}

impl Drop for ActiveToken {
    fn drop(&mut self) {
        if !self.finished {
            deactivate(&self.token);
        }
    }
}

// 便笺路径 -> 这篇便笺里每个附件的引用次数；全局引用数由所有便笺相加得到
#[derive(Default, Serialize, Deserialize)]
struct Index {
    notes: BTreeMap<String, BTreeMap<String, u32>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    links: BTreeMap<String, PathBuf>,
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
    // 导入中的文件写在开始时的缓存目录里，迁移会把它留在旧目录
    if !UPLOADS.lock().unwrap().is_empty() || IMPORTING.load(Ordering::Relaxed) > 0 {
        return Err("有文件正在导入，稍后再切换缓存目录".to_string());
    }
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

fn send_progress(app: &AppHandle, sink: &ProgressSink, done: u64, total: u64) {
    #[derive(Clone, Serialize)]
    struct Progress<'a> {
        token: &'a str,
        done: u64,
        total: u64,
    }
    let _ = app.emit_to(
        sink.label.as_str(),
        "desknote-attachment-progress",
        Progress {
            token: &sink.token,
            done,
            total,
        },
    );
}

// 便笺里的附件引用：内容键或 link- 原文件键；两种模式存下的文件都要能继续使用
pub fn key_from_reference(src: &str) -> Option<&str> {
    let key = src.strip_prefix(REF_PREFIX)?;
    (valid_key(key) || is_link(key)).then_some(key)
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

// 有占位卡片的一次性导入：导入期间挡住复制，成功后再留一点回填宽限
pub fn import_tracked(app: &AppHandle, data: &str, token: Option<&str>) -> Result<String, String> {
    let active = token.map(ActiveToken::new);
    let result = import(app, data);
    if let Some(active) = active {
        if result.is_ok() {
            active.finish();
        }
    }
    result
}

pub fn import_bytes(app: &AppHandle, bytes: &[u8]) -> Result<String, String> {
    // 迁移缓存时挡住导入，避免文件写进刚被切走的旧目录
    let store = app.state::<Store>();
    let guard = store.cache_dir.lock().unwrap();
    let dir = guard.clone();
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    import_in(&dir, bytes)
}

// 大文件分块导入：前端每块 8 MB，后端边收边写临时文件，不把整份读进内存
struct Upload {
    file: fs::File,
    path: PathBuf,
    hash: u64,
    len: u64,
    active: Option<ActiveToken>,
}

static UPLOADS: LazyLock<Mutex<HashMap<u64, Upload>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_UPLOAD: AtomicU64 = AtomicU64::new(1);
// 正在进行的路径导入数；和 UPLOADS 一起挡住导入期间切换缓存目录
static IMPORTING: AtomicU64 = AtomicU64::new(0);

pub fn begin_upload(app: &AppHandle, token: Option<&str>) -> Result<u64, String> {
    // 登记上传和取目录在同一把锁里，切换目录不会和这次导入交错
    let store = app.state::<Store>();
    let guard = store.cache_dir.lock().unwrap();
    let dir = guard.clone();
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let id = NEXT_UPLOAD.fetch_add(1, Ordering::Relaxed);
    // 临时文件放在缓存目录里，完成后改名不跨盘；进程异常退出留下的 .upload-* 不会被当成附件
    let path = dir.join(format!(".upload-{id}"));
    let file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|error| error.to_string())?;
    UPLOADS.lock().unwrap().insert(
        id,
        Upload {
            file,
            path,
            hash: HASH_SEED,
            len: 0,
            active: token.map(ActiveToken::new),
        },
    );
    drop(guard);
    Ok(id)
}

pub fn append_upload(id: u64, data: &str) -> Result<(), String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|error| error.to_string())?;
    let mut uploads = UPLOADS.lock().unwrap();
    let upload = uploads
        .get_mut(&id)
        .ok_or_else(|| "上传已中断".to_string())?;
    upload.hash = hash_bytes(upload.hash, &bytes);
    upload
        .file
        .write_all(&bytes)
        .map_err(|error| error.to_string())?;
    upload.len += bytes.len() as u64;
    Ok(())
}

pub fn finish_upload(app: &AppHandle, id: u64) -> Result<StoredFile, String> {
    // 归档期间仍算“导入中”，切换目录会等它结束
    let store = app.state::<Store>();
    let guard = store.cache_dir.lock().unwrap();
    let mut upload = UPLOADS
        .lock()
        .unwrap()
        .remove(&id)
        .ok_or_else(|| "上传已中断".to_string())?;
    // 先关句柄再改名，Windows 上更稳
    drop(upload.file);
    let key = match commit_temp(&guard, &upload.path, upload.hash, upload.len) {
        Ok(key) => key,
        Err(error) => {
            let _ = fs::remove_file(&upload.path);
            return Err(error);
        }
    };
    if let Some(active) = upload.active.take() {
        active.finish();
    }
    let mime = file_mime(&guard.join(&key));
    Ok(StoredFile { key, mime })
}

pub fn abort_upload(id: u64) {
    if let Some(upload) = UPLOADS.lock().unwrap().remove(&id) {
        drop(upload.file);
        let _ = fs::remove_file(upload.path);
    }
}

#[derive(Serialize)]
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

pub fn import_path(
    app: &AppHandle,
    path: &Path,
    progress: Option<&ProgressSink>,
) -> Result<StoredFile, String> {
    let active = progress.map(|sink| ActiveToken::new(&sink.token));
    let meta = fs::metadata(path).map_err(|error| error.to_string())?;
    let len = meta.len();
    let modified = meta.modified().ok();
    if let Some((key, mime)) = cached_file(app, path, len, modified) {
        if let Some(active) = active {
            active.finish();
        }
        return Ok(StoredFile { key, mime });
    }
    // 取目录和登记导入在同一把锁里，切换目录不会和这次导入交错
    let store = app.state::<Store>();
    let dir = {
        let guard = store.cache_dir.lock().unwrap();
        let dir = guard.clone();
        IMPORTING.fetch_add(1, Ordering::Relaxed);
        dir
    };
    // 边读边写临时文件，1 GB 的文件也不会整份读进内存
    let temp = dir.join(format!(
        ".import-{}",
        NEXT_UPLOAD.fetch_add(1, Ordering::Relaxed)
    ));
    let copied = fs::create_dir_all(&dir)
        .map_err(|error| error.to_string())
        .and_then(|_| {
            copy_into_cache(path, &temp, &dir, &mut |done, total| {
                if let Some(progress) = progress {
                    send_progress(app, progress, done, total);
                }
            })
        });
    IMPORTING.fetch_sub(1, Ordering::Relaxed);
    let key = match copied {
        Ok(key) => key,
        Err(error) => {
            let _ = fs::remove_file(&temp);
            return Err(error);
        }
    };
    let mime = file_mime(&dir.join(&key));
    remember_file(path, len, modified, &key, mime);
    if let Some(active) = active {
        active.finish();
    }
    Ok(StoredFile { key, mime })
}

// 边读边写临时文件，顺便算出内容哈希；完成后按内容键归档
fn copy_into_cache(
    source: &Path,
    temp: &Path,
    dir: &Path,
    progress: &mut dyn FnMut(u64, u64),
) -> Result<String, String> {
    let total = fs::metadata(source).map(|meta| meta.len()).unwrap_or(0);
    let mut source = fs::File::open(source).map_err(|error| error.to_string())?;
    let mut target = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(temp)
        .map_err(|error| error.to_string())?;
    let mut hash = HASH_SEED;
    let mut len = 0;
    let mut reported = 0;
    progress(0, total);
    let mut buffer = vec![0; 1 << 20];
    loop {
        let read = source
            .read(&mut buffer)
            .map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        hash = hash_bytes(hash, &buffer[..read]);
        target
            .write_all(&buffer[..read])
            .map_err(|error| error.to_string())?;
        len += read as u64;
        if len - reported >= PROGRESS_STEP || len == total {
            progress(len, total);
            reported = len;
        }
    }
    if len != reported {
        progress(len, total);
    }
    drop(target);
    commit_temp(dir, temp, hash, len)
}

// 把临时文件按内容键改名归档；同键同内容复用，不同内容换后缀，绝不覆盖
fn commit_temp(dir: &Path, temp: &Path, hash: u64, len: u64) -> Result<String, String> {
    let base = format!("{hash:016x}");
    let mut key = base.clone();
    let mut suffix = 1;
    loop {
        let target = dir.join(&key);
        if !target.exists() {
            fs::rename(temp, &target).map_err(|error| error.to_string())?;
            return Ok(key);
        }
        if same_file(&target, temp, len) {
            let _ = fs::remove_file(temp);
            return Ok(key);
        }
        key = format!("{base}-{suffix}");
        suffix += 1;
    }
}

// 逐块比对，重名的大文件也不会整份读进内存
fn same_file(a: &Path, b: &Path, len: u64) -> bool {
    let same_size = fs::metadata(a)
        .map(|meta| meta.is_file() && meta.len() == len)
        .unwrap_or(false);
    if !same_size {
        return false;
    }
    let (Ok(mut a), Ok(mut b)) = (fs::File::open(a), fs::File::open(b)) else {
        return false;
    };
    let mut left = vec![0; 1 << 20];
    let mut right = vec![0; 1 << 20];
    let mut offset = 0;
    while offset < len {
        let size = ((len - offset) as usize).min(left.len());
        if a.read_exact(&mut left[..size]).is_err() || b.read_exact(&mut right[..size]).is_err() {
            return false;
        }
        if left[..size] != right[..size] {
            return false;
        }
        offset += size as u64;
    }
    true
}

pub fn file_mime(path: &Path) -> &'static str {
    let mut head = [0; 1024];
    let read = fs::File::open(path)
        .and_then(|mut file| file.read(&mut head))
        .unwrap_or(0);
    image_mime(&head[..read])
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

pub fn is_link(file: &str) -> bool {
    file.strip_prefix(LINK_PREFIX).is_some_and(valid_key)
}

pub fn resolve_link(app: &AppHandle, file: &str) -> Option<PathBuf> {
    let path = app
        .state::<Store>()
        .index
        .lock()
        .unwrap()
        .links
        .get(file)?
        .clone();
    path.is_file().then_some(path)
}

pub fn link_file(app: &AppHandle, path: &Path) -> Result<StoredFile, String> {
    let store = app.state::<Store>();
    let mut index = store.index.lock().unwrap();
    let key = register_link(&mut index, &index_path(app)?, path)?;
    Ok(StoredFile {
        key,
        mime: file_mime(path),
    })
}

fn register_link(index: &mut Index, index_path: &Path, path: &Path) -> Result<String, String> {
    if !path.is_absolute() || !path.is_file() {
        return Err("找不到原文件".to_string());
    }

    let base = format!(
        "{LINK_PREFIX}{}",
        content_hash(path.as_os_str().as_encoded_bytes())
    );
    let mut key = base.clone();
    let mut suffix = 1;
    while let Some(existing) = index.links.get(&key) {
        if existing == path {
            return Ok(key);
        }
        key = format!("{base}-{suffix}");
        suffix += 1;
    }

    index.links.insert(key.clone(), path.to_path_buf());
    if let Err(error) = save_json(index_path, index) {
        index.links.remove(&key);
        return Err(error);
    }
    Ok(key)
}

// 按存储时的键取值，不受当前保存方式设置影响：缓存键查缓存目录，link- 键查原路径
pub fn resolve(app: &AppHandle, file: &str) -> Option<PathBuf> {
    if is_link(file) {
        return resolve_link(app, file);
    }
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

// FNV-1a：稳定、够短，分块计算和整份计算的结果一致；碰撞时归档会比对字节并换后缀
fn hash_bytes(mut hash: u64, bytes: &[u8]) -> u64 {
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn content_hash(bytes: &[u8]) -> String {
    format!("{:016x}", hash_bytes(HASH_SEED, bytes))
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
        if valid_key(key) || is_link(key) {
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
    fn original_path_is_persisted_without_copying_the_file() {
        let dir = temp_dir("link");
        let source = dir.join("报告.pdf");
        fs::write(&source, b"original").unwrap();
        let registry = dir.join("attachments.json");
        let mut index = Index::default();
        let key = register_link(&mut index, &registry, &source).unwrap();

        assert!(is_link(&key));
        assert!(!valid_key(&key));
        assert_eq!(register_link(&mut index, &registry, &source).unwrap(), key);
        let loaded: Index = serde_json::from_slice(&fs::read(registry).unwrap()).unwrap();
        assert_eq!(loaded.links.get(&key), Some(&source));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        assert_eq!(cleanup_in(&dir, &BTreeSet::new(), None), 0);
        assert_eq!(fs::read(&source).unwrap(), b"original");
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
        let link = "link-0123456789abcdef";
        let html = format!(
            r#"<img src="attachment://{key}"><img src="attachment://{key}"><span data-file="{key}">a</span><img src="attachment://{link}"><span data-file="{link}">b</span>"#
        );
        assert_eq!(count_refs(&html).get(key), Some(&3));
        assert_eq!(count_refs(&html).get(link), Some(&2));
    }

    #[test]
    fn attachment_reference_round_trips() {
        let key = "0123456789abcdef";
        assert_eq!(key_from_reference(&reference(key)), Some(key));
        assert_eq!(
            key_from_reference(&reference("link-0123456789abcdef-2")),
            Some("link-0123456789abcdef-2")
        );
        assert_eq!(key_from_reference("attachment://../x"), None);
        assert_eq!(key_from_reference("attachment://link-x"), None);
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
    fn chunked_hash_matches_whole_content() {
        let data = b"split me into pieces";
        let mut hash = hash_bytes(HASH_SEED, &data[..5]);
        hash = hash_bytes(hash, &data[5..11]);
        hash = hash_bytes(hash, &data[11..]);
        assert_eq!(format!("{hash:016x}"), content_hash(data));
    }

    #[test]
    fn streamed_import_keeps_bytes_and_dedupes() {
        let dir = temp_dir("stream");
        let source = dir.join("source.bin");
        fs::write(&source, b"hello stream").unwrap();

        let temp = dir.join(".import-1");
        let mut ignore = |_: u64, _: u64| {};
        let first = copy_into_cache(&source, &temp, &dir, &mut ignore).unwrap();
        assert_eq!(fs::read(dir.join(&first)).unwrap(), b"hello stream");

        let again = dir.join(".import-2");
        assert_eq!(copy_into_cache(&source, &again, &dir, &mut ignore).unwrap(), first);
        assert!(!again.exists());
        // 只有源文件和归档后的附件
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn active_token_blocks_copy_until_released() {
        assert!(!is_importing("test-active"));
        {
            let _guard = ActiveToken::new("test-active");
            assert!(is_importing("test-active"));
        }
        assert!(!is_importing("test-active"));
    }

    #[test]
    fn finished_token_keeps_a_short_fill_grace() {
        ActiveToken::new("test-grace").finish();
        assert!(is_importing("test-grace"));
    }

    #[test]
    fn streamed_import_reports_progress() {
        let dir = temp_dir("progress");
        let source = dir.join("source.bin");
        let len = PROGRESS_STEP + 1;
        fs::write(&source, vec![7u8; len as usize]).unwrap();
        let temp = dir.join(".import-1");

        let mut reports: Vec<(u64, u64)> = Vec::new();
        copy_into_cache(&source, &temp, &dir, &mut |done, total| {
            reports.push((done, total))
        })
        .unwrap();

        assert_eq!(reports.first(), Some(&(0, len)));
        assert_eq!(reports.last(), Some(&(len, len)));
        assert_eq!(reports.len(), 3);
        let _ = fs::remove_dir_all(&dir);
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
