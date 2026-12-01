use base64::Engine;
use std::fs;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::thread::sleep;
use std::time::Duration;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{HANDLE, HGLOBAL};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

const CF_UNICODETEXT: u32 = 13;
const CF_HDROP: u32 = 15;

#[repr(C)]
struct DropFiles {
    p_files: u32,
    pt_x: i32,
    pt_y: i32,
    f_nc: i32,
    f_wide: i32,
}

#[tauri::command]
pub fn copy_selection(html: String, text: String, images: Vec<String>) -> Result<(), String> {
    write_clipboard(&html, &text, &images)
}

pub fn write_clipboard(html: &str, text: &str, images: &[String]) -> Result<(), String> {
    let files = write_images(images);
    // 桌面程序（QQ/Word/WPS）只认 CF_HTML 里的 file:// 图片，base64 data URI 会被丢掉
    let html_payload = build_html_payload(&localize_images(html, images, &files));
    let text = text.replace("\r\n", "\n").replace('\n', "\r\n");
    let paths: Vec<PathBuf> = files.iter().flatten().cloned().collect();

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

            let format = register_format("HTML Format")?;
            set_bytes(format, html_payload.as_bytes())?;
            Ok(())
        })();

        let _ = CloseClipboard();
        result
    }
}

fn clip_dir() -> PathBuf {
    std::env::temp_dir().join("desknote-clip")
}

// 与 images 一一对应；写不出来的位置是 None
fn write_images(images: &[String]) -> Vec<Option<PathBuf>> {
    if images.is_empty() {
        return Vec::new();
    }

    let dir = clip_dir();
    let _ = fs::remove_dir_all(&dir);
    if fs::create_dir_all(&dir).is_err() {
        return vec![None; images.len()];
    }

    images
        .iter()
        .enumerate()
        .map(|(index, src)| {
            let (mime, bytes) = parse_data_url(src)?;
            let ext = match mime {
                "image/jpeg" => "jpg",
                "image/webp" => "webp",
                "image/gif" => "gif",
                _ => "png",
            };
            let path = dir.join(format!("{:02}.{}", index + 1, ext));
            fs::write(&path, bytes).ok()?;
            Some(path)
        })
        .collect()
}

// 把 CF_HTML 里的 base64 图片换成临时文件的 file:// 地址
fn localize_images(html: &str, images: &[String], files: &[Option<PathBuf>]) -> String {
    let mut out = html.to_string();
    for (src, path) in images.iter().zip(files) {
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

fn parse_data_url(src: &str) -> Option<(&str, Vec<u8>)> {
    let rest = src.strip_prefix("data:")?;
    let (meta, data) = rest.split_once(',')?;
    let mime = meta.strip_suffix(";base64")?;
    if !mime.starts_with("image/") {
        return None;
    }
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

fn open_clipboard() -> Result<(), String> {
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
        unsafe {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), pointer.cast::<u8>(), bytes.len())
        };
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
    fn dropfiles_marks_wide_and_terminates_paths() {
        let bytes = build_dropfiles(&[PathBuf::from(r"C:\Temp\01.png")]);
        assert_eq!(u32::from_le_bytes(bytes[0..4].try_into().unwrap()), 20);
        assert_eq!(i32::from_le_bytes(bytes[16..20].try_into().unwrap()), 1);
        assert_eq!(bytes.len(), 20 + (r"C:\Temp\01.png".encode_utf16().count() + 2) * 2);
    }

    #[test]
    #[ignore = "writes to the real system clipboard"]
    fn clipboard_formats_are_available() {
        let png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        write_clipboard("<p>hi</p>", "hi", &[png.to_string()]).unwrap();

        unsafe {
            use windows::Win32::System::DataExchange::IsClipboardFormatAvailable;
            assert!(IsClipboardFormatAvailable(CF_HDROP).is_ok());
            assert!(IsClipboardFormatAvailable(CF_UNICODETEXT).is_ok());
            let format = register_format("HTML Format").unwrap();
            assert!(IsClipboardFormatAvailable(format).is_ok());
        }
    }
}
