use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use base64::Engine;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use windows::Win32::Foundation::HGLOBAL;
use windows::Win32::System::DataExchange::{
    CloseClipboard, GetClipboardData, GetClipboardSequenceNumber, IsClipboardFormatAvailable,
};
use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

use crate::attachments;
use crate::clipboard;

const CF_DIB: u32 = 8;
const CF_DIBV5: u32 = 17;
const CF_UNICODETEXT: u32 = 13;

static ENABLED_IMAGE: AtomicBool = AtomicBool::new(true);
static ENABLED_TEXT: AtomicBool = AtomicBool::new(true);
static LAST_SEQ: AtomicU32 = AtomicU32::new(0);
static READY: AtomicBool = AtomicBool::new(false);
static LATEST_WINDOW: Mutex<Option<String>> = Mutex::new(None);
// 同一个便笺里连续复制相同内容只加一遍；换到别的便笺则照常添加
static LAST_CONTENT: Mutex<Option<(String, u64)>> = Mutex::new(None);
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
// 自动添加出去、还没被粘贴消费的条目；只留最近几条
static RECORDS: Mutex<Vec<Record>> = Mutex::new(Vec::new());
// 同一份剪贴板只消费一次：复制一次后连续粘贴多次，只移除一条
static LAST_CONSUMED_SEQ: AtomicU32 = AtomicU32::new(0);
// 刚消费过的内容短时间内不再添加：防止延迟渲染的第二次剪贴板通知把它加回来
static JUST_CONSUMED: Mutex<Option<(u64, Instant)>> = Mutex::new(None);
const RECORD_LIMIT: usize = 20;

#[derive(Clone, Serialize)]
struct AutoAdd {
    id: u64,
    kind: &'static str,
    value: String,
}

#[derive(Clone, Serialize)]
struct Consume {
    id: u64,
}

struct Record {
    id: u64,
    hash: u64,
    label: String,
    // 添加时的剪贴板序号：序号没变就能直接确认还是这条内容
    sequence: u32,
}

enum Content {
    Image(Vec<u8>),
    Text(String),
}

pub fn set_enabled(image: bool, text: bool) {
    ENABLED_IMAGE.store(image, Ordering::Relaxed);
    ENABLED_TEXT.store(text, Ordering::Relaxed);
}

// 记录最近新建的便笺窗口；自动添加的内容都放进这个窗口
pub fn note_created(label: &str) {
    *LATEST_WINDOW.lock().unwrap() = Some(label.to_string());
}

// 主循环每 25ms 调一次：剪贴板序号变了就看看新内容是不是图片或文字
pub fn poll(app: &AppHandle) {
    let Some((content, sequence)) = take_new_content() else {
        return;
    };
    // 这次剪贴板变化是不是刚从 Win+V 历史里选出来的
    let history = crate::deliver::take_history();
    let Some(label) = target(app) else { return };

    let (kind, value, hash) = match content {
        Content::Image(dib) => {
            if !ENABLED_IMAGE.load(Ordering::Relaxed) {
                return;
            }
            let Some((width, height, rgb)) = decode_dib(&dib) else {
                return;
            };
            let hash = image_fingerprint(width, height, &rgb);
            if just_consumed(hash) {
                return;
            }
            if let Some(record) = take_matching(hash) {
                // 只有最近打开过 Win+V 才当作历史粘贴消费；
                // 截图/再次复制命中旧记录时先保留，等真正的 Ctrl+V 再删
                if history {
                    consume_record(app, record, sequence);
                } else {
                    put_back(record, sequence);
                }
                return;
            }
            // Win+V 里选中的是“粘贴”，不是新复制；内容不该再进便笺
            if history {
                return;
            }
            if duplicate(&label, hash) {
                return;
            }
            let Some(png) = encode_png(width, height, &rgb) else {
                return;
            };
            let data = format!(
                "data:image/png;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(png)
            );
            // 截图同样进附件缓存，便笺里只留内容键
            let stored = match attachments::import(app, &data) {
                Ok(key) => attachments::reference(&key),
                Err(error) => {
                    log::error!("自动添加图片保存失败: {error}");
                    return;
                }
            };
            ("image", stored, hash)
        }
        Content::Text(text) => {
            // 在便笺窗口里复制的文字不自动添加；截图（图片）不受影响
            if !ENABLED_TEXT.load(Ordering::Relaxed)
                || text.trim().is_empty()
                || crate::deliver::foreground_pid() == std::process::id()
            {
                return;
            }
            let hash = text_fingerprint(&text);
            if just_consumed(hash) {
                return;
            }
            if let Some(record) = take_matching(hash) {
                // 只有最近打开过 Win+V 才当作历史粘贴消费；
                // 截图/再次复制命中旧记录时先保留，等真正的 Ctrl+V 再删
                if history {
                    consume_record(app, record, sequence);
                } else {
                    put_back(record, sequence);
                }
                return;
            }
            // Win+V 里选中的是“粘贴”，不是新复制；内容不该再进便笺
            if history {
                return;
            }
            if duplicate(&label, hash) {
                return;
            }
            ("text", text, hash)
        }
    };

    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    if let Err(error) = app.emit_to(
        label.as_str(),
        "desknote-autoadd",
        AutoAdd { id, kind, value },
    ) {
        log::error!("自动添加发送失败: {error}");
        return;
    }
    remember(id, hash, sequence, label);
}

// 按 Ctrl+V 粘贴后（便笺里或其他应用都算），把便笺里对应的自动添加条目删掉
pub fn consume_on_paste(app: &AppHandle) {
    if RECORDS.lock().unwrap().is_empty() {
        return;
    }
    let sequence = unsafe { GetClipboardSequenceNumber() };
    if sequence != 0 && sequence == LAST_CONSUMED_SEQ.load(Ordering::Relaxed) {
        return;
    }
    // 快速路径：剪贴板序号还是添加时那个，直接找最近的条目，不必读大图
    let quick = {
        let records = RECORDS.lock().unwrap();
        records
            .iter()
            .rposition(|record| record.sequence == sequence)
    };
    let index = match quick {
        Some(index) => Some(index),
        None => {
            let Some(content) = clipboard_content() else {
                return;
            };
            let hash = match &content {
                Content::Image(dib) => decode_dib(dib)
                    .map(|(width, height, rgb)| image_fingerprint(width, height, &rgb))
                    .unwrap_or_else(|| fingerprint(dib)),
                Content::Text(text) => text_fingerprint(text),
            };
            let records = RECORDS.lock().unwrap();
            records.iter().rposition(|record| record.hash == hash)
        }
    };
    let Some(index) = index else { return };

    let record = {
        let mut records = RECORDS.lock().unwrap();
        if index >= records.len() {
            return;
        }
        records.remove(index)
    };
    consume_record(app, record, sequence);
}

fn take_by_hash(hash: u64) -> Option<Record> {
    let mut records = RECORDS.lock().unwrap();
    let index = records.iter().rposition(|record| record.hash == hash)?;
    Some(records.remove(index))
}

// 便笺自己的粘贴事件：前端直接给出粘贴的文字，不依赖键盘钩子和剪贴板读取
pub fn consume_on_note_paste(app: &AppHandle, text: &str) {
    if text.trim().is_empty() {
        return;
    }
    if let Some(record) = take_by_hash(text_fingerprint(text)) {
        consume_record(app, record, 0);
    }
}

// 便笺自己的粘贴事件里贴进来的是图片：按解码后的像素和自动添加的记录匹配
pub fn consume_on_note_paste_image(app: &AppHandle, data: &str) {
    if let Some(("image/png", bytes)) = crate::clipboard::parse_data_url(data) {
        if let Some((width, height, rgb)) = decode_png(&bytes) {
            if let Some(record) = take_by_hash(image_fingerprint(width, height, &rgb)) {
                consume_record(app, record, 0);
                return;
            }
        }
    }
    // 重编码后的像素对不上时，退回按当前剪贴板里的图片匹配
    let Some(Content::Image(dib)) = clipboard_content() else {
        return;
    };
    let hash = decode_dib(&dib)
        .map(|(width, height, rgb)| image_fingerprint(width, height, &rgb))
        .unwrap_or_else(|| fingerprint(&dib));
    if let Some(record) = take_by_hash(hash) {
        consume_record(app, record, 0);
    }
}

// 剪贴板里的图片经 WebView2 转成 PNG；解码成 RGB 后和 CF_DIB 的指纹一致
fn decode_png(bytes: &[u8]) -> Option<(u32, u32, Vec<u8>)> {
    let decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    let mut reader = decoder.read_info().ok()?;
    let mut buffer = vec![0; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buffer).ok()?;
    let pixels = &buffer[..info.buffer_size()];
    let rgb = match info.color_type {
        png::ColorType::Rgb => pixels.to_vec(),
        png::ColorType::Rgba => pixels
            .chunks_exact(4)
            .flat_map(|pixel| [pixel[0], pixel[1], pixel[2]])
            .collect(),
        png::ColorType::Grayscale => pixels.iter().flat_map(|&gray| [gray; 3]).collect(),
        png::ColorType::GrayscaleAlpha => pixels
            .chunks_exact(2)
            .flat_map(|pixel| [pixel[0]; 3])
            .collect(),
        png::ColorType::Indexed => return None,
    };
    Some((info.width, info.height, rgb))
}

fn consume_record(app: &AppHandle, record: Record, sequence: u32) {
    log::info!("自动添加条目已消费: id={}", record.id);
    *JUST_CONSUMED.lock().unwrap() = Some((record.hash, Instant::now()));
    if sequence != 0 {
        LAST_CONSUMED_SEQ.store(sequence, Ordering::Relaxed);
    }

    // 同一条内容之前被去重拦住，移走后要允许再次添加
    {
        let mut last = LAST_CONTENT.lock().unwrap();
        if last
            .as_ref()
            .is_some_and(|(label, previous)| *previous == record.hash && *label == record.label)
        {
            *last = None;
        }
    }

    if app.get_webview_window(&record.label).is_some() {
        let _ = app.emit_to(
            record.label.as_str(),
            "desknote-consume",
            Consume { id: record.id },
        );
    }
}

// 和本应用的剪贴板写入互斥，避免把自己投出去的内容又加回便笺
fn take_new_content() -> Option<(Content, u32)> {
    let _guard = clipboard::io_lock();
    let sequence = unsafe { GetClipboardSequenceNumber() };
    let previous = LAST_SEQ.swap(sequence, Ordering::Relaxed);
    // 第一次只记住当前序号，启动前就在剪贴板里的内容不补加
    if !READY.swap(true, Ordering::Relaxed)
        || sequence == previous
        || sequence == clipboard::written_sequence()
    {
        return None;
    }
    if !ENABLED_IMAGE.load(Ordering::Relaxed) && !ENABLED_TEXT.load(Ordering::Relaxed) {
        return None;
    }
    let content = read_content()?;
    // 读取可能触发延迟渲染并让序号变化，吞掉这次变化，免得同一内容被再加一遍
    let current = unsafe { GetClipboardSequenceNumber() };
    LAST_SEQ.store(current, Ordering::Relaxed);
    Some((content, current))
}

fn clipboard_content() -> Option<Content> {
    let _guard = clipboard::io_lock();
    read_content()
}

fn read_content() -> Option<Content> {
    clipboard::open_clipboard().ok()?;
    let result = (|| {
        // 图片优先：带图片的复制不把附带文字也加一遍
        let image = if unsafe { IsClipboardFormatAvailable(CF_DIB) }.is_ok() {
            Some(CF_DIB)
        } else if unsafe { IsClipboardFormatAvailable(CF_DIBV5) }.is_ok() {
            Some(CF_DIBV5)
        } else {
            None
        };
        if let Some(format) = image {
            return read_handle(format).map(Content::Image);
        }
        if unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT) }.is_ok() {
            return read_handle(CF_UNICODETEXT).map(|bytes| Content::Text(decode_text(&bytes)));
        }
        None
    })();
    let _ = unsafe { CloseClipboard() };
    result
}

fn read_handle(format: u32) -> Option<Vec<u8>> {
    let handle = unsafe { GetClipboardData(format) }.ok()?;
    let hglobal = HGLOBAL(handle.0);
    let pointer = unsafe { GlobalLock(hglobal) };
    if pointer.is_null() {
        return None;
    }
    let bytes =
        unsafe { std::slice::from_raw_parts(pointer.cast::<u8>(), GlobalSize(hglobal)) }.to_vec();
    let _ = unsafe { GlobalUnlock(hglobal) };
    Some(bytes)
}

fn decode_text(bytes: &[u8]) -> String {
    let wide: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .take_while(|&unit| unit != 0)
        .collect();
    String::from_utf16_lossy(&wide)
}

fn just_consumed(hash: u64) -> bool {
    let guard = JUST_CONSUMED.lock().unwrap();
    guard
        .as_ref()
        .is_some_and(|(previous, at)| *previous == hash && at.elapsed() < Duration::from_secs(3))
}

fn fingerprint(bytes: &[u8]) -> u64 {
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    hasher.finish()
}

// 图片按解码后的像素算，剪贴板历史重新投递时 DIB 头可能不同
fn image_fingerprint(width: u32, height: u32, rgb: &[u8]) -> u64 {
    let mut hasher = DefaultHasher::new();
    width.hash(&mut hasher);
    height.hash(&mut hasher);
    rgb.hash(&mut hasher);
    hasher.finish()
}

// 只把换行符统一，历史里的文本可能被换成 CRLF
fn text_fingerprint(text: &str) -> u64 {
    fingerprint(text.replace("\r\n", "\n").replace('\r', "\n").as_bytes())
}

// Win+V 选中历史项会直接粘贴，没有 Ctrl+V 可等；
// 剪贴板变成某条已自动添加过的内容时，直接当作这条被使用了
fn take_matching(hash: u64) -> Option<Record> {
    let mut records = RECORDS.lock().unwrap();
    let index = records.iter().rposition(|record| record.hash == hash)?;
    Some(records.remove(index))
}

// 不是历史粘贴（新截图、再次复制）：记录原样放回，不删除也不重复添加
fn put_back(mut record: Record, sequence: u32) {
    log::info!("保留自动添加条目: id={}", record.id);
    record.sequence = sequence;
    let mut records = RECORDS.lock().unwrap();
    records.push(record);
    if records.len() > RECORD_LIMIT {
        records.remove(0);
    }
}

fn duplicate(label: &str, hash: u64) -> bool {
    let mut last = LAST_CONTENT.lock().unwrap();
    let same = last
        .as_ref()
        .is_some_and(|(previous, previous_hash)| previous == label && *previous_hash == hash);
    if !same {
        *last = Some((label.to_string(), hash));
    }
    same
}

fn remember(id: u64, hash: u64, sequence: u32, label: String) {
    let mut records = RECORDS.lock().unwrap();
    records.push(Record {
        id,
        hash,
        label,
        sequence,
    });
    if records.len() > RECORD_LIMIT {
        records.remove(0);
    }
}

// 最新新建的窗口关了就用主窗口
fn target(app: &AppHandle) -> Option<String> {
    let latest = LATEST_WINDOW.lock().unwrap().clone();
    if let Some(label) = latest {
        if app.get_webview_window(&label).is_some() {
            return Some(label);
        }
    }
    app.get_webview_window("main").map(|_| "main".to_string())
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
    use super::{
        channel, decode_dib, decode_png, decode_text, encode_png, image_fingerprint,
        text_fingerprint,
    };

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
    fn png_pixels_match_dib_fingerprint() {
        // 同一张图：剪贴板里是 CF_DIB，粘贴事件里是 PNG，指纹必须一致
        let mut dib = header(2, 2, 24, 0);
        dib.extend_from_slice(&[0, 0, 255, 255, 0, 0, 0, 0]);
        dib.extend_from_slice(&[0, 255, 0, 255, 255, 255, 0, 0]);
        let (dib_width, dib_height, dib_rgb) = decode_dib(&dib).unwrap();

        let png = encode_png(dib_width, dib_height, &dib_rgb).unwrap();
        let (png_width, png_height, png_rgb) = decode_png(&png).unwrap();

        assert_eq!((png_width, png_height), (dib_width, dib_height));
        assert_eq!(png_rgb, dib_rgb);
        assert_eq!(
            image_fingerprint(png_width, png_height, &png_rgb),
            image_fingerprint(dib_width, dib_height, &dib_rgb)
        );
    }

    #[test]
    fn rgba_png_drops_alpha() {
        let mut out = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut out, 1, 1);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header().unwrap();
            writer.write_image_data(&[10, 20, 30, 40]).unwrap();
        }
        assert_eq!(decode_png(&out), Some((1, 1, vec![10, 20, 30])));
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

    #[test]
    fn image_fingerprint_ignores_encoding() {
        // 同一个红点：24 位自下而上 和 32 位自上而下
        let mut a = header(1, 1, 24, 0);
        a.extend_from_slice(&[0, 0, 255, 0]);
        let mut b = header(1, -1, 32, 0);
        b.extend_from_slice(&[0, 0, 255, 0]);

        let (wa, ha, pa) = decode_dib(&a).unwrap();
        let (wb, hb, pb) = decode_dib(&b).unwrap();
        assert_eq!(
            image_fingerprint(wa, ha, &pa),
            image_fingerprint(wb, hb, &pb)
        );
    }

    #[test]
    fn text_fingerprint_normalizes_line_endings() {
        assert_eq!(text_fingerprint("a\r\nb\rc"), text_fingerprint("a\nb\nc"));
    }

    #[test]
    fn utf16_text_stops_at_nul() {
        let bytes = "文字ab\0extra"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<u8>>();
        assert_eq!(decode_text(&bytes), "文字ab");
        assert_eq!(decode_text(&[]), "");
    }
}
