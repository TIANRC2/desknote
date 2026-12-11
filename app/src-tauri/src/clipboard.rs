use base64::Engine;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Read;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::thread::sleep;
use std::time::Duration;
use tauri::AppHandle;
use windows::Win32::Foundation::{HANDLE, HGLOBAL};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardSequenceNumber, OpenClipboard,
    RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};
use windows::core::PCWSTR;

use crate::attachments;

const CF_UNICODETEXT: u32 = 13;
const CF_HDROP: u32 = 15;

// 写入和自动添加读取互斥：本应用投出去的内容不能再被加回便笺
static IO: Mutex<()> = Mutex::new(());
static WRITTEN_SEQ: AtomicU32 = AtomicU32::new(0);

pub(crate) fn io_lock() -> MutexGuard<'static, ()> {
    IO.lock().unwrap_or_else(|error| error.into_inner())
}

pub(crate) fn written_sequence() -> u32 {
    WRITTEN_SEQ.load(Ordering::Relaxed)
}

#[repr(C)]
struct DropFiles {
    p_files: u32,
    pt_x: i32,
    pt_y: i32,
    f_nc: i32,
    f_wide: i32,
}

// 文件卡片：file 是缓存内容键或原文件引用 ID
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ClipFile {
    pub name: String,
    pub file: String,
}

pub fn copy_selection(
    app: &AppHandle,
    html: String,
    text: String,
    images: Vec<String>,
    files: Vec<ClipFile>,
) -> Result<bool, String> {
    write_clipboard(app, &html, &text, &images, &files)
}

// 返回是否把请求的图片和文件都完整写进了剪贴板；剪切据此决定能不能删原内容
pub fn write_clipboard(
    app: &AppHandle,
    html: &str,
    text: &str,
    images: &[String],
    files: &[ClipFile],
) -> Result<bool, String> {
    write_clipboard_in(app, &clip_dir(), html, text, images, files)
}

// 分步粘贴每步用独立目录：后一步不能覆盖前一步目标程序可能还在读取的临时文件
pub(crate) fn write_clipboard_in(
    app: &AppHandle,
    dir: &Path,
    html: &str,
    text: &str,
    images: &[String],
    files: &[ClipFile],
) -> Result<bool, String> {
    // 纯文字那一步不能清空目录：上一步刚投出去的文件可能还在被目标程序读取
    let needs_temp =
        !images.is_empty() || files.iter().any(|file| !attachments::is_link(&file.file));
    let prepared = if !needs_temp {
        false
    } else {
        let _ = fs::remove_dir_all(dir);
        fs::create_dir_all(dir).is_ok()
    };
    let image_paths = if prepared {
        write_images(app, images, dir)
    } else {
        vec![None; images.len()]
    };
    let file_paths = write_files(app, files, prepared.then_some(dir));

    // 缓存里的附件可能已经不在了；没写全就不能让剪切删掉原内容
    let complete = image_paths.iter().all(Option::is_some) && file_paths.len() == files.len();
    write_formats(html, text, images, &image_paths, &file_paths)?;
    Ok(complete)
}

fn write_formats(
    html: &str,
    text: &str,
    images: &[String],
    image_paths: &[Option<PathBuf>],
    file_paths: &[PathBuf],
) -> Result<(), String> {
    let _guard = io_lock();
    let text = text.replace("\r\n", "\n").replace('\n', "\r\n");
    let paths: Vec<PathBuf> = image_paths
        .iter()
        .flatten()
        .cloned()
        .chain(file_paths.iter().cloned())
        .collect();

    unsafe {
        open_clipboard()?;
        let result = (|| -> Result<(), String> {
            EmptyClipboard().map_err(|error| error.to_string())?;

            if !paths.is_empty() {
                set_bytes(CF_HDROP, &build_dropfiles(&paths))?;
            }
            if !text.is_empty() {
                set_bytes(CF_UNICODETEXT, &utf16_bytes(&text))?;
            }

            // 只投换行（分步粘贴的段间分隔）时不能挂空的 HTML，否则认 HTML 的程序会把它当整次粘贴
            if !html.trim().is_empty() {
                // 桌面程序（QQ/Word/WPS）只认 CF_HTML 里的 file:// 图片，base64 data URI 会被丢掉
                let html_payload = build_html_payload(&localize_images(html, images, image_paths));
                let format = register_format("HTML Format")?;
                set_bytes(format, html_payload.as_bytes())?;
            }
            Ok(())
        })();

        let _ = CloseClipboard();
        // 记住这次写入的序号，自动添加看到同一个序号就直接跳过
        if result.is_ok() {
            WRITTEN_SEQ.store(GetClipboardSequenceNumber(), Ordering::Relaxed);
        }
        result
    }
}

pub(crate) fn clip_dir() -> PathBuf {
    std::env::temp_dir().join("desknote-clip")
}

// 与 images 一一对应；写不出来的位置是 None
fn write_images(app: &AppHandle, images: &[String], dir: &Path) -> Vec<Option<PathBuf>> {
    images
        .iter()
        .enumerate()
        .map(|(index, src)| {
            let path = |ext: &str| dir.join(format!("{:02}.{}", index + 1, ext));
            // 便笺里的图片已经外置，直接从附件缓存复制，不必先转成 data URL
            if let Some(key) = attachments::key_from_reference(src) {
                let source = attachments::resolve(app, key)?;
                let path = path(image_ext(head_mime(&source)?));
                fs::copy(&source, &path).ok()?;
                return Some(path);
            }
            let (mime, bytes) = parse_data_url(src)?;
            let path = path(image_ext(mime));
            fs::write(&path, bytes).ok()?;
            Some(path)
        })
        .collect()
}

fn head_mime(path: &Path) -> Option<&'static str> {
    let mut file = fs::File::open(path).ok()?;
    let mut head = [0u8; 1024];
    let read = file.read(&mut head).ok()?;
    Some(attachments::image_mime(&head[..read]))
}

fn image_ext(mime: &str) -> &'static str {
    match mime {
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/bmp" => "bmp",
        "image/svg+xml" => "svg",
        "image/avif" => "avif",
        _ => "png",
    }
}

// 引用附件直接传原路径，缓存附件按原文件名生成临时副本。
fn write_files(app: &AppHandle, files: &[ClipFile], dir: Option<&Path>) -> Vec<PathBuf> {
    files
        .iter()
        .filter_map(|file| {
            if attachments::is_link(&file.file) {
                return attachments::resolve_link(app, &file.file);
            }
            let dir = dir?;
            let source = attachments::resolve(app, &file.file)?;
            let path = unique_path(dir, &file.name);
            fs::copy(source, &path).ok()?;
            Some(path)
        })
        .collect()
}

pub(crate) fn safe_file_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_control() || r#"<>:"/\|?*"#.contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    // Windows 不允许文件名以空格或点结尾
    let cleaned = cleaned.trim_matches(|c| c == ' ' || c == '.').to_string();
    if cleaned.is_empty() {
        "file".to_string()
    } else {
        cleaned
    }
}

fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let name = safe_file_name(name);
    let path = dir.join(&name);
    if !path.exists() {
        return path;
    }

    let (stem, ext) = match name.rfind('.') {
        Some(index) if index > 0 => (&name[..index], &name[index..]),
        _ => (name.as_str(), ""),
    };
    let mut number = 2;
    loop {
        let path = dir.join(format!("{stem} ({number}){ext}"));
        if !path.exists() {
            return path;
        }
        number += 1;
    }
}

// 把 CF_HTML 里的 base64 图片换成临时文件的 file:// 地址
fn localize_images(html: &str, images: &[String], paths: &[Option<PathBuf>]) -> String {
    let mut out = html.to_string();
    for (src, path) in images.iter().zip(paths) {
        if let Some(path) = path {
            out = out.replacen(src.as_str(), &file_url(path), 1);
        }
    }
    out
}

fn file_url(path: &Path) -> String {
    let mut out = String::from("file:///");
    // 临时目录可能带中文用户名或空格，按 URL 规则转义
    for byte in path.to_string_lossy().replace('\\', "/").bytes() {
        if byte == b' ' || !byte.is_ascii() {
            out.push_str(&format!("%{byte:02X}"));
        } else {
            out.push(byte as char);
        }
    }
    out
}

pub(crate) fn parse_data_url(src: &str) -> Option<(&str, Vec<u8>)> {
    let rest = src.strip_prefix("data:")?;
    let (meta, data) = rest.split_once(',')?;
    let mime = meta.strip_suffix(";base64")?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .ok()?;
    Some((mime, bytes))
}

fn build_dropfiles(paths: &[PathBuf]) -> Vec<u8> {
    let header = DropFiles {
        p_files: std::mem::size_of::<DropFiles>() as u32,
        pt_x: 0,
        pt_y: 0,
        f_nc: 0,
        f_wide: 1,
    };

    let mut wide: Vec<u16> = Vec::new();
    for path in paths {
        wide.extend(path.as_os_str().encode_wide());
        wide.push(0);
    }
    wide.push(0);

    let header_bytes = unsafe {
        std::slice::from_raw_parts(
            (&header as *const DropFiles).cast::<u8>(),
            std::mem::size_of::<DropFiles>(),
        )
    };
    let path_bytes =
        unsafe { std::slice::from_raw_parts(wide.as_ptr().cast::<u8>(), wide.len() * 2) };

    let mut out = Vec::with_capacity(header_bytes.len() + path_bytes.len());
    out.extend_from_slice(header_bytes);
    out.extend_from_slice(path_bytes);
    out
}

fn build_html_payload(fragment: &str) -> String {
    let prefix = "<html><body><!--StartFragment-->";
    let suffix = "<!--EndFragment--></body></html>";
    let header_len =
        "Version:0.9\r\nStartHTML:0000000000\r\nEndHTML:0000000000\r\nStartFragment:0000000000\r\nEndFragment:0000000000\r\n"
            .len();

    let start_html = header_len;
    let start_fragment = start_html + prefix.len();
    let end_fragment = start_fragment + fragment.len();
    let end_html = end_fragment + suffix.len();

    let header = format!(
        "Version:0.9\r\nStartHTML:{start_html:010}\r\nEndHTML:{end_html:010}\r\nStartFragment:{start_fragment:010}\r\nEndFragment:{end_fragment:010}\r\n"
    );
    debug_assert_eq!(header.len(), start_html);

    format!("{header}{prefix}{fragment}{suffix}")
}

fn utf16_bytes(value: &str) -> Vec<u8> {
    let mut wide: Vec<u16> = value.encode_utf16().collect();
    wide.push(0);
    unsafe { std::slice::from_raw_parts(wide.as_ptr().cast::<u8>(), wide.len() * 2).to_vec() }
}

fn register_format(name: &str) -> Result<u32, String> {
    let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    let format = unsafe { RegisterClipboardFormatW(PCWSTR::from_raw(wide.as_ptr())) };
    if format == 0 {
        Err("无法注册剪贴板格式".to_string())
    } else {
        Ok(format)
    }
}

pub(crate) fn open_clipboard() -> Result<(), String> {
    for _ in 0..10 {
        if unsafe { OpenClipboard(None) }.is_ok() {
            return Ok(());
        }
        sleep(Duration::from_millis(20));
    }
    Err("剪贴板正被其他程序占用".to_string())
}

unsafe fn set_bytes(format: u32, bytes: &[u8]) -> Result<(), String> {
    let handle: HGLOBAL = unsafe { GlobalAlloc(GMEM_MOVEABLE, bytes.len().max(1)) }
        .map_err(|error| error.to_string())?;
    let pointer = unsafe { GlobalLock(handle) };
    if pointer.is_null() {
        return Err("无法锁定剪贴板内存".to_string());
    }

    if !bytes.is_empty() {
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), pointer.cast::<u8>(), bytes.len()) };
    }
    let _ = unsafe { GlobalUnlock(handle) };

    unsafe { SetClipboardData(format, Some(HANDLE(handle.0))) }
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_payload_offsets_are_correct() {
        let fragment = "<p>hi <strong>there</strong></p>";
        let payload = build_html_payload(fragment);

        let offset = |name: &str| -> usize {
            payload
                .lines()
                .find(|line| line.starts_with(name))
                .unwrap()
                .split_once(':')
                .unwrap()
                .1
                .parse()
                .unwrap()
        };

        let start_fragment = offset("StartFragment");
        let end_fragment = offset("EndFragment");
        let end_html = offset("EndHTML");

        assert_eq!(&payload[start_fragment..end_fragment], fragment);
        assert!(payload[..start_fragment].ends_with("<!--StartFragment-->"));
        assert!(payload[end_fragment..end_html].starts_with("<!--EndFragment-->"));
    }

    #[test]
    fn html_images_point_at_temp_files() {
        let src = "data:image/png;base64,iVBORw0KGgo=";
        let html = format!("<p>hi</p><img src=\"{src}\">");
        let out = localize_images(
            &html,
            &[src.to_string()],
            &[Some(PathBuf::from(r"C:\Temp\a b\01.png"))],
        );
        assert_eq!(out, r#"<p>hi</p><img src="file:///C:/Temp/a%20b/01.png">"#);

        assert_eq!(
            file_url(Path::new(r"C:\Users\陈\Temp\01.png")),
            "file:///C:/Users/%E9%99%88/Temp/01.png"
        );
    }

    #[test]
    fn unwritten_image_keeps_data_uri() {
        let src = "data:image/png;base64,AA";
        let html = format!("<img src=\"{src}\">");
        assert_eq!(localize_images(&html, &[src.to_string()], &[None]), html);
    }

    #[test]
    fn temp_file_names_are_safe_and_unique() {
        let dir = std::env::temp_dir().join("desknote-clip-name-test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let first = unique_path(&dir, r"..\报告.pdf");
        assert_eq!(first.file_name().unwrap(), "报告.pdf");
        fs::write(&first, b"a").unwrap();
        let second = unique_path(&dir, "报告.pdf");
        assert_eq!(second.file_name().unwrap(), "报告 (2).pdf");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn dropfiles_marks_wide_and_terminates_paths() {
        let bytes = build_dropfiles(&[PathBuf::from(r"C:\Temp\01.png")]);
        assert_eq!(u32::from_le_bytes(bytes[0..4].try_into().unwrap()), 20);
        assert_eq!(i32::from_le_bytes(bytes[16..20].try_into().unwrap()), 1);
        assert_eq!(
            bytes.len(),
            20 + (r"C:\Temp\01.png".encode_utf16().count() + 2) * 2
        );
    }

    #[test]
    #[ignore = "writes to the real system clipboard"]
    fn clipboard_formats_are_available() {
        let png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        let dir = clip_dir();
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("01.png");
        fs::write(&path, parse_data_url(png).unwrap().1).unwrap();
        let image_paths = vec![Some(path)];
        write_formats("<p>hi</p>", "hi", &[png.to_string()], &image_paths, &[]).unwrap();

        unsafe {
            use windows::Win32::System::DataExchange::IsClipboardFormatAvailable;
            assert!(IsClipboardFormatAvailable(CF_HDROP).is_ok());
            assert!(IsClipboardFormatAvailable(CF_UNICODETEXT).is_ok());
            let format = register_format("HTML Format").unwrap();
            assert!(IsClipboardFormatAvailable(format).is_ok());
        }
    }
}
