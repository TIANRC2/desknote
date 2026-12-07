use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::Engine;
use tauri::{AppHandle, Emitter, Manager};
use windows::Win32::Foundation::HGLOBAL;
use windows::Win32::System::DataExchange::{
    GetClipboardData, GetClipboardSequenceNumber, IsClipboardFormatAvailable,
};
use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

use crate::clipboard;

const CF_DIB: u32 = 8;
const CF_DIBV5: u32 = 17;

static ENABLED: AtomicBool = AtomicBool::new(true);
static LAST_SEQ: AtomicU32 = AtomicU32::new(0);
static READY: AtomicBool = AtomicBool::new(false);
static LATEST_WINDOW: Mutex<Option<String>> = Mutex::new(None);
// 一次复制可能让剪贴板序号跳好几次，同一张图短时间内只加一遍
static LAST_IMAGE: Mutex<Option<(u64, Instant)>> = Mutex::new(None);

pub fn set_enabled(enabled: bool) {
    ENABLED.store(enabled, Ordering::Relaxed);
}

// 记录最近新建的便笺窗口；截图自动放进这个窗口
pub fn note_created(label: &str) {
    *LATEST_WINDOW.lock().unwrap() = Some(label.to_string());
}

// 主循环每 25ms 调一次：剪贴板序号变了就看看新内容是不是图片
pub fn poll(app: &AppHandle) {
    let sequence = unsafe { GetClipboardSequenceNumber() };
    let previous = LAST_SEQ.swap(sequence, Ordering::Relaxed);
    // 第一次只记住当前序号，启动前就在剪贴板里的图片不补加
    if !READY.swap(true, Ordering::Relaxed) || sequence == previous {
        return;
    }
    if !ENABLED.load(Ordering::Relaxed) {
        return;
    }
    // 有的程序只放 V5 头
    let format = if unsafe { IsClipboardFormatAvailable(CF_DIB) }.is_ok() {
        CF_DIB
    } else if unsafe { IsClipboardFormatAvailable(CF_DIBV5) }.is_ok() {
        CF_DIBV5
    } else {
        return;
    };

    let Some(dib) = read_dib(format) else { return };
    if duplicate(&dib) {
        return;
    }
    let Some((width, height, rgb)) = decode_dib(&dib) else {
        return;
    };
    let Some(png) = encode_png(width, height, &rgb) else {
        return;
    };
    let Some(label) = target(app) else { return };

    let src = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(png)
    );
    if let Err(error) = app.emit_to(label.as_str(), "desknote-screenshot", src) {
        log::error!("截图发送失败: {error}");
    }
}

fn duplicate(dib: &[u8]) -> bool {
    let mut hasher = DefaultHasher::new();
    dib.hash(&mut hasher);
    let hash = hasher.finish();

    let mut last = LAST_IMAGE.lock().unwrap();
    let now = Instant::now();
    let same = last
        .map(|(previous, at)| {
            previous == hash && now.duration_since(at) < Duration::from_secs(1)
        })
        .unwrap_or(false);
    if !same {
        *last = Some((hash, now));
    }
    same
}

// 最新新建的窗口关了就用主窗口
fn target(app: &AppHandle) -> Option<String> {
    let latest = LATEST_WINDOW.lock().unwrap().clone();
    if let Some(label) = latest {
        if app.get_webview_window(&label).is_some() {
            return Some(label);
        }
    }
    app.get_webview_window("main")
        .map(|_| "main".to_string())
}

fn read_dib(format: u32) -> Option<Vec<u8>> {
    clipboard::open_clipboard().ok()?;
    let result = (|| {
        let handle = unsafe { GetClipboardData(format) }.ok()?;
        let hglobal = HGLOBAL(handle.0);
        let pointer = unsafe { GlobalLock(hglobal) };
        if pointer.is_null() {
            return None;
        }
        let bytes =
            unsafe { std::slice::from_raw_parts(pointer.cast::<u8>(), GlobalSize(hglobal)) }
                .to_vec();
        let _ = unsafe { GlobalUnlock(hglobal) };
        Some(bytes)
    })();
    unsafe {
        use windows::Win32::System::DataExchange::CloseClipboard;
        let _ = CloseClipboard();
    }
    result
}

// 把 CF_DIB 转成 RGB；只支持截图常见的 24/32 位
fn decode_dib(dib: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    if dib.len() < 40 {
        return None;
    }
    let u16_at = |offset: usize| -> Option<u16> {
        Some(u16::from_le_bytes(
            dib.get(offset..offset + 2)?.try_into().ok()?,
        ))
    };
    let u32_at = |offset: usize| -> Option<u32> {
        Some(u32::from_le_bytes(
            dib.get(offset..offset + 4)?.try_into().ok()?,
        ))
    };
    let i32_at = |offset: usize| -> Option<i32> {
        Some(i32::from_le_bytes(
            dib.get(offset..offset + 4)?.try_into().ok()?,
        ))
    };

    let header = u32_at(0)? as usize;
    let width = i32_at(4)?;
    let raw_height = i32_at(8)?;
    let bits = u16_at(14)?;
    let compression = u32_at(16)?;
    if header < 40 || header > dib.len() || width <= 0 || raw_height == 0 {
        return None;
    }
    // 截图不会用调色板格式
    if bits != 24 && bits != 32 {
        return None;
    }

    let top_down = raw_height < 0;
    let height = raw_height.unsigned_abs();
    let width = width as u32;

    // BI_BITFIELDS：比特掩码在头里（V4/V5）或紧跟 40 字节头
    let mut start = header;
    let masks = match compression {
        0 => None,
        3 | 6 => {
            let count = if compression == 6 { 4 } else { 3 };
            let offset = if header >= 52 { 40 } else { header };
            if header == 40 {
                start += count * 4;
            }
            Some((u32_at(offset)?, u32_at(offset + 4)?, u32_at(offset + 8)?))
        }
        _ => return None,
    };

    let stride = ((width as usize * bits as usize + 31) / 32) * 4;
    let end = start.checked_add(stride.checked_mul(height as usize)?)?;
    if end > dib.len() {
        return None;
    }

    let mut rgb = vec![0u8; width as usize * height as usize * 3];
    for y in 0..height as usize {
        let source_y = if top_down { y } else { height as usize - 1 - y };
        let row = start + source_y * stride;
        for x in 0..width as usize {
            let pixel = &dib[row + x * (bits as usize / 8)..];
            let (r, g, b) = match masks {
                Some((red, green, blue)) => {
                    let value = u32::from_le_bytes(pixel[..4].try_into().ok()?);
                    (
                        channel(value, red),
                        channel(value, green),
                        channel(value, blue),
                    )
                }
                None => (pixel[2], pixel[1], pixel[0]),
            };
            let out = (y * width as usize + x) * 3;
            rgb[out] = r;
            rgb[out + 1] = g;
            rgb[out + 2] = b;
        }
    }
    Some((width, height, rgb))
}

fn channel(value: u32, mask: u32) -> u8 {
    if mask == 0 {
        return 0;
    }
    let shift = mask.trailing_zeros();
    let max = mask >> shift;
    (((value & mask) >> shift) * 255 / max) as u8
}

fn encode_png(width: u32, height: u32, rgb: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().ok()?;
        writer.write_image_data(rgb).ok()?;
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::{channel, decode_dib, encode_png};

    fn header(width: i32, height: i32, bits: u16, compression: u32) -> Vec<u8> {
        let mut out = vec![0u8; 40];
        out[0..4].copy_from_slice(&40u32.to_le_bytes());
        out[4..8].copy_from_slice(&width.to_le_bytes());
        out[8..12].copy_from_slice(&height.to_le_bytes());
        out[12..14].copy_from_slice(&1u16.to_le_bytes());
        out[14..16].copy_from_slice(&bits.to_le_bytes());
        out[16..20].copy_from_slice(&compression.to_le_bytes());
        out
    }

    #[test]
    fn bottom_up_24_bit_rows_are_flipped() {
        let mut dib = header(2, 2, 24, 0);
        // 底行：红、蓝；顶行：绿、白
        dib.extend_from_slice(&[0, 0, 255, 255, 0, 0, 0, 0]);
        dib.extend_from_slice(&[0, 255, 0, 255, 255, 255, 0, 0]);

        let (width, height, rgb) = decode_dib(&dib).unwrap();
        assert_eq!((width, height), (2, 2));
        assert_eq!(rgb, vec![0, 255, 0, 255, 255, 255, 255, 0, 0, 0, 0, 255]);
    }

    #[test]
    fn bitfield_masks_are_applied() {
        let mut dib = header(1, 1, 32, 3);
        dib.extend_from_slice(&0x00FF0000u32.to_le_bytes());
        dib.extend_from_slice(&0x0000FF00u32.to_le_bytes());
        dib.extend_from_slice(&0x000000FFu32.to_le_bytes());
        dib.extend_from_slice(&0x00123456u32.to_le_bytes());

        let (_, _, rgb) = decode_dib(&dib).unwrap();
        assert_eq!(rgb, vec![0x12, 0x34, 0x56]);
    }

    #[test]
    fn v5_header_masks_stay_in_header() {
        let mut dib = header(1, 1, 32, 3);
        dib.resize(124, 0);
        dib[0..4].copy_from_slice(&124u32.to_le_bytes());
        dib[40..44].copy_from_slice(&0x00FF0000u32.to_le_bytes());
        dib[44..48].copy_from_slice(&0x0000FF00u32.to_le_bytes());
        dib[48..52].copy_from_slice(&0x000000FFu32.to_le_bytes());
        dib.extend_from_slice(&0x00123456u32.to_le_bytes());

        let (_, _, rgb) = decode_dib(&dib).unwrap();
        assert_eq!(rgb, vec![0x12, 0x34, 0x56]);
    }

    #[test]
    fn unsupported_dib_is_skipped() {
        assert!(decode_dib(&header(1, 1, 8, 0)).is_none());
        assert!(decode_dib(&header(0, 1, 24, 0)).is_none());
    }

    #[test]
    fn png_round_trips() {
        let rgb = vec![1, 2, 3, 4, 5, 6];
        let png = encode_png(2, 1, &rgb).unwrap();
        assert_eq!(&png[1..4], b"PNG");

        let decoder = png::Decoder::new(std::io::Cursor::new(png));
        let mut reader = decoder.read_info().unwrap();
        let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut pixels).unwrap();
        assert_eq!((info.width, info.height), (2, 1));
        assert_eq!(&pixels[..6], &rgb[..]);
    }

    #[test]
    fn channel_scales_low_bit_masks() {
        assert_eq!(channel(0x03FF, 0x03FF), 255);
        assert_eq!(channel(0, 0x03FF), 0);
        assert_eq!(channel(0x00FF0000, 0x00FF0000), 255);
    }
}
