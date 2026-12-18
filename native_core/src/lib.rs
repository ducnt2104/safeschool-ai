use std::cmp::Ordering;
use std::collections::{HashMap, VecDeque};
use std::io::Cursor;
use std::sync::OnceLock;
use std::time::Instant;

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType as PngFilterType, PngEncoder};
use image::codecs::webp::WebPEncoder;
use image::imageops::FilterType;
use image::{
    DynamicImage, ExtendedColorType, ImageEncoder, ImageFormat, ImageReader, Limits, RgbImage,
};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use sha2::{Digest, Sha256};

const DEFAULT_MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_STRIP_BYTES: usize = 12 * 1024 * 1024;
const MAX_IMAGE_DIM: u32 = 4096;
const MAX_IMAGE_PIXELS: u64 = 16_777_216;
const MAX_OCR_DIM: u32 = 2600;
const OCR_PADDING_PX: u32 = 16;
const QUALITY_DOWNSCALE_MAX_W: u32 = 640;
const CROCKFORD_SAFE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKMNPQRSTUVWXYZ";

const MSG_INVALID_MAGIC: &str =
    "File ảnh không hợp lệ hoặc bị đổi đuôi giả mạo. Chỉ chấp nhận ảnh chụp màn hình PNG, JPG hoặc WebP thật.";
const MSG_BOMB_REJECTED: &str =
    "Kích thước ảnh vượt quá giới hạn an toàn (tối đa 4096×4096 pixel).";
const MSG_CORRUPTED: &str =
    "Tệp ảnh bị hỏng hoặc không thể giải mã. Vui lòng chụp lại ảnh màn hình rõ nét hơn.";
const MSG_TOO_SMALL: &str =
    "Kích thước ảnh quá nhỏ (tối thiểu 24×24 pixel). Vui lòng gửi ảnh chụp màn hình đầy đủ hơn.";
const MSG_BLANK_OR_DARK: &str =
    "Ảnh bị tối đen, trắng xóa hoặc không đủ độ tương phản. Vui lòng chụp rõ màn hình hơn để hệ thống hỗ trợ chính xác.";
const MSG_TOO_BLURRY: &str =
    "Ảnh bị mờ/lỗi, vui lòng chụp rõ màn hình hơn để hệ thống hỗ trợ chính xác.";
const MSG_NOISE_GARBAGE: &str =
    "Ảnh chỉ chứa nhiễu hạt ngẫu nhiên, không có nội dung rõ ràng. Vui lòng chụp lại ảnh màn hình thật.";

const AI_META_MARKERS: &[(&str, &str)] = &[
    ("stable diffusion", "Phát hiện siêu dữ liệu AI: Stable Diffusion"),
    ("midjourney", "Phát hiện siêu dữ liệu AI: Midjourney"),
    ("dall-e", "Phát hiện siêu dữ liệu AI: DALL-E"),
    ("comfyui", "Phát hiện siêu dữ liệu AI: ComfyUI"),
    ("automatic1111", "Phát hiện siêu dữ liệu AI: Automatic1111"),
    ("invokeai", "Phát hiện siêu dữ liệu AI: InvokeAI"),
    ("novelai", "Phát hiện siêu dữ liệu AI: NovelAI"),
    ("adobe firefly", "Phát hiện siêu dữ liệu AI: Adobe Firefly"),
    ("photoshop", "Phát hiện dấu vết phần mềm chỉnh sửa: Photoshop"),
    ("gimp", "Phát hiện dấu vết phần mềm chỉnh sửa: GIMP"),
    ("lightroom", "Phát hiện dấu vết phần mềm chỉnh sửa: Lightroom"),
    ("canva", "Phát hiện dấu vết công cụ thiết kế/chỉnh sửa: Canva"),
    ("picsart", "Phát hiện dấu vết phần mềm chỉnh sửa: PicsArt"),
    ("snapseed", "Phát hiện dấu vết phần mềm chỉnh sửa: Snapseed"),
    ("remini", "Phát hiện dấu vết công cụ AI làm nét: Remini"),
    ("ai generated", "Phát hiện nhãn AI Generated trong siêu dữ liệu"),
    ("c2pa", "Phát hiện chữ ký/siêu dữ liệu nguồn gốc C2PA"),
    ("dreamstudio", "Phát hiện siêu dữ liệu AI: DreamStudio"),
    ("flux", "Phát hiện siêu dữ liệu AI: Flux"),
    ("imagen", "Phát hiện siêu dữ liệu AI: Imagen"),
];

// Longer unambiguous markers safe to match even in trailing/unstructured metadata
const AI_TRAILING_MARKERS: &[(&str, &str)] = &[
    ("stable diffusion", "Phát hiện siêu dữ liệu AI: Stable Diffusion"),
    ("midjourney", "Phát hiện siêu dữ liệu AI: Midjourney"),
    ("dall-e", "Phát hiện siêu dữ liệu AI: DALL-E"),
    ("comfyui", "Phát hiện siêu dữ liệu AI: ComfyUI"),
    ("automatic1111", "Phát hiện siêu dữ liệu AI: Automatic1111"),
    ("invokeai", "Phát hiện siêu dữ liệu AI: InvokeAI"),
    ("novelai", "Phát hiện siêu dữ liệu AI: NovelAI"),
    ("adobe firefly", "Phát hiện siêu dữ liệu AI: Adobe Firefly"),
    ("photoshop", "Phát hiện dấu vết phần mềm chỉnh sửa: Photoshop"),
    ("lightroom", "Phát hiện dấu vết phần mềm chỉnh sửa: Lightroom"),
    ("picsart", "Phát hiện dấu vết phần mềm chỉnh sửa: PicsArt"),
    ("snapseed", "Phát hiện dấu vết phần mềm chỉnh sửa: Snapseed"),
    ("ai generated", "Phát hiện nhãn AI Generated trong siêu dữ liệu"),
    ("dreamstudio", "Phát hiện siêu dữ liệu AI: DreamStudio"),
    ("parameters", "Phát hiện chunk 'parameters' đặc trưng của ảnh sinh AI"),
];

#[napi(object)]
pub struct InspectImageResult {
    pub valid: bool,
    pub reject_code: Option<String>,
    pub reject_message: Option<String>,
    pub format: Option<String>,
    pub width: u32,
    pub height: u32,
    pub byte_length: u32,
    pub laplacian_variance: f64,
    #[napi(js_name = "edgeStrengthP95")]
    pub edge_strength_p95: f64,
    pub mean_luminance: f64,
    pub std_luminance: f64,
    pub dynamic_range: f64,
    pub entropy: f64,
    pub quality_passed: bool,
    pub quality_code: Option<String>,
    pub quality_message: Option<String>,
    pub authenticity_score: u32,
    pub suspected_ai_or_edited: bool,
    pub forensics_reasons: Vec<String>,
    pub ela_score: f64,
    pub noise_inconsistency: f64,
    #[napi(js_name = "sha256")]
    pub sha256: String,
    pub dhash: Option<String>,
    pub phash: Option<String>,
    pub engine: String,
}

#[napi(object)]
pub struct PreprocessOcrResult {
    pub buffer: Buffer,
    pub dark_mode_inverted: bool,
    pub original_width: u32,
    pub processed_width: u32,
    pub engine: String,
}

#[napi(object)]
pub struct SinglePassImageResult {
    pub inspection: InspectImageResult,
    pub stripped_buffer: Buffer,
    pub ocr_buffer: Buffer,
    pub dark_mode_inverted: bool,
    pub original_width: u32,
    pub processed_width: u32,
    pub engine: String,
}

#[napi(object)]
pub struct LocalTriageResult {
    pub risk_level: u32,
    pub confidence_score: u32,
    pub safety_floor: bool,
    pub is_injection: bool,
    pub category_hint: String,
    pub matched_keywords: Vec<String>,
    #[napi(js_name = "matchedL3")]
    pub matched_l3: Vec<String>,
    #[napi(js_name = "matchedL2")]
    pub matched_l2: Vec<String>,
    #[napi(js_name = "matchedInjection")]
    pub matched_injection: Vec<String>,
    pub duration_us: u32,
    pub engine: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DetectedFormat {
    Jpeg,
    Png,
    WebP,
}

impl DetectedFormat {
    fn as_str(self) -> &'static str {
        match self {
            DetectedFormat::Jpeg => "jpeg",
            DetectedFormat::Png => "png",
            DetectedFormat::WebP => "webp",
        }
    }

    fn to_image_format(self) -> ImageFormat {
        match self {
            DetectedFormat::Jpeg => ImageFormat::Jpeg,
            DetectedFormat::Png => ImageFormat::Png,
            DetectedFormat::WebP => ImageFormat::WebP,
        }
    }
}

fn detect_magic_format(bytes: &[u8]) -> Option<DetectedFormat> {
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some(DetectedFormat::Jpeg);
    }
    if bytes.len() >= 8 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        return Some(DetectedFormat::Png);
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(DetectedFormat::WebP);
    }
    None
}

fn compute_sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn base_reject_result(
    sha256: String,
    byte_length: u32,
    format: Option<String>,
    width: u32,
    height: u32,
    reject_code: &str,
    reject_message: &str,
) -> InspectImageResult {
    InspectImageResult {
        valid: false,
        reject_code: Some(reject_code.to_string()),
        reject_message: Some(reject_message.to_string()),
        format,
        width,
        height,
        byte_length,
        laplacian_variance: 0.0,
        edge_strength_p95: 0.0,
        mean_luminance: 0.0,
        std_luminance: 0.0,
        dynamic_range: 0.0,
        entropy: 0.0,
        quality_passed: false,
        quality_code: Some(reject_code.to_string()),
        quality_message: Some(reject_message.to_string()),
        authenticity_score: 0,
        suspected_ai_or_edited: false,
        forensics_reasons: Vec::new(),
        ela_score: 0.0,
        noise_inconsistency: 0.0,
        sha256,
        dhash: None,
        phash: None,
        engine: "rust-native".to_string(),
    }
}

/// Composite any image (including RGBA transparent PNGs) onto a solid RGB background color.
fn composite_onto_bg(img: &DynamicImage, bg: [u8; 3]) -> RgbImage {
    if !img.color().has_alpha() {
        return img.to_rgb8();
    }
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut out = RgbImage::new(w, h);
    let bg_r = bg[0] as u32;
    let bg_g = bg[1] as u32;
    let bg_b = bg[2] as u32;
    for (src, dst) in rgba.pixels().zip(out.pixels_mut()) {
        let a = src[3] as u32;
        if a == 255 {
            dst[0] = src[0];
            dst[1] = src[1];
            dst[2] = src[2];
        } else if a == 0 {
            dst[0] = bg[0];
            dst[1] = bg[1];
            dst[2] = bg[2];
        } else {
            let inv = 255 - a;
            dst[0] = ((src[0] as u32 * a + bg_r * inv + 127) / 255) as u8;
            dst[1] = ((src[1] as u32 * a + bg_g * inv + 127) / 255) as u8;
            dst[2] = ((src[2] as u32 * a + bg_b * inv + 127) / 255) as u8;
        }
    }
    out
}

fn parse_tiff_exif_orientation(tiff: &[u8]) -> u16 {
    if tiff.len() < 8 {
        return 1;
    }
    let little_endian = match &tiff[0..2] {
        b"II" => true,
        b"MM" => false,
        _ => return 1,
    };
    let read_u16 = |off: usize| -> u16 {
        if little_endian {
            u16::from_le_bytes([tiff[off], tiff[off + 1]])
        } else {
            u16::from_be_bytes([tiff[off], tiff[off + 1]])
        }
    };
    let read_u32 = |off: usize| -> u32 {
        if little_endian {
            u32::from_le_bytes([tiff[off], tiff[off + 1], tiff[off + 2], tiff[off + 3]])
        } else {
            u32::from_be_bytes([tiff[off], tiff[off + 1], tiff[off + 2], tiff[off + 3]])
        }
    };
    if read_u16(2) != 42 {
        return 1;
    }
    let ifd0_off = read_u32(4) as usize;
    if ifd0_off + 2 <= tiff.len() {
        let count = read_u16(ifd0_off) as usize;
        for entry in 0..count.min(128) {
            let off = ifd0_off + 2 + entry * 12;
            if off + 12 > tiff.len() {
                break;
            }
            if read_u16(off) == 0x0112 {
                let val = read_u16(off + 8);
                if (1..=8).contains(&val) {
                    return val;
                }
            }
        }
    }
    1
}

/// Parse JPEG EXIF orientation tag (1..=8) safely without allocations.
fn parse_jpeg_exif_orientation(bytes: &[u8]) -> u16 {
    if bytes.len() < 12 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return 1;
    }
    let mut i = 2usize;
    while i + 4 <= bytes.len() {
        if bytes[i] != 0xFF {
            break;
        }
        let marker = bytes[i + 1];
        if marker == 0xDA || marker == 0xD9 {
            break;
        }
        if marker == 0x00 || (0xD0..=0xD8).contains(&marker) {
            i += 2;
            continue;
        }
        let seg_len = u16::from_be_bytes([bytes[i + 2], bytes[i + 3]]) as usize;
        if seg_len < 2 || i + 2 + seg_len > bytes.len() {
            break;
        }
        if marker == 0xE1 && seg_len >= 16 && &bytes[i + 4..i + 10] == b"Exif\0\0" {
            return parse_tiff_exif_orientation(&bytes[i + 10..i + 2 + seg_len]);
        }
        i += 2 + seg_len;
    }
    1
}

fn parse_webp_exif_orientation(bytes: &[u8]) -> u16 {
    if bytes.len() < 12 {
        return 1;
    }
    let mut pos = 12usize;
    while pos + 8 <= bytes.len() {
        let fourcc = &bytes[pos..pos + 4];
        let chunk_len = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        let data_start = pos + 8;
        let data_end = data_start.saturating_add(chunk_len).min(bytes.len());
        if fourcc == b"EXIF" && data_end > data_start {
            let chunk = &bytes[data_start..data_end];
            let tiff = if chunk.len() >= 6 && &chunk[..6] == b"Exif\0\0" {
                &chunk[6..]
            } else {
                chunk
            };
            return parse_tiff_exif_orientation(tiff);
        }
        pos = data_start.saturating_add(chunk_len + (chunk_len % 2));
    }
    1
}

fn apply_detected_exif_orientation(
    img: DynamicImage,
    bytes: &[u8],
    fmt: DetectedFormat,
) -> DynamicImage {
    let orient = match fmt {
        DetectedFormat::Jpeg => parse_jpeg_exif_orientation(bytes),
        DetectedFormat::WebP => parse_webp_exif_orientation(bytes),
        DetectedFormat::Png => 1,
    };
    if orient != 1 {
        apply_exif_orientation(img, orient)
    } else {
        img
    }
}

fn apply_exif_orientation(img: DynamicImage, orientation: u16) -> DynamicImage {
    match orientation {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate270().fliph(),
        8 => img.rotate270(),
        _ => img,
    }
}

fn rgb_to_luma_vec(rgb: &RgbImage) -> Vec<u8> {
    let mut out = Vec::with_capacity((rgb.width() * rgb.height()) as usize);
    for p in rgb.pixels() {
        let y = (0.299 * (p[0] as f64) + 0.587 * (p[1] as f64) + 0.114 * (p[2] as f64)).round();
        out.push(y.clamp(0.0, 255.0) as u8);
    }
    out
}

fn compute_dhash64(rgb: &RgbImage) -> String {
    let resized = image::imageops::resize(rgb, 9, 8, FilterType::Lanczos3);
    let luma = rgb_to_luma_vec(&resized);
    let mut bits: u64 = 0;
    for row in 0..8usize {
        let row_off = row * 9;
        for col in 0..8usize {
            let left = luma[row_off + col];
            let right = luma[row_off + col + 1];
            bits = (bits << 1) | if left < right { 1 } else { 0 };
        }
    }
    format!("{:016x}", bits)
}

fn compute_phash64(rgb: &RgbImage) -> String {
    const N: usize = 32;
    let resized = image::imageops::resize(rgb, N as u32, N as u32, FilterType::Lanczos3);
    let luma = rgb_to_luma_vec(&resized);
    let pi_over_2n = std::f64::consts::PI / (2.0 * N as f64);

    // Precompute cos((2*x + 1) * u * pi / (2*N)) for u in 0..8, x in 0..32
    let mut cos_tbl = [[0.0f64; N]; 8];
    for u in 0..8 {
        for x in 0..N {
            cos_tbl[u][x] = (((2 * x + 1) * u) as f64 * pi_over_2n).cos();
        }
    }

    // 1D DCT on rows for u in 0..8
    let mut row_dct = [[0.0f64; N]; 8];
    for y in 0..N {
        let row_off = y * N;
        for u in 0..8 {
            let mut sum = 0.0f64;
            for x in 0..N {
                sum += (luma[row_off + x] as f64) * cos_tbl[u][x];
            }
            row_dct[u][y] = sum;
        }
    }

    // 1D DCT on cols for v in 0..8 (top-left 8x8 block)
    let mut dct_8x8 = [0.0f64; 64];
    let mut ac_values = Vec::with_capacity(63);
    for u in 0..8 {
        let alpha_u = if u == 0 { (1.0 / N as f64).sqrt() } else { (2.0 / N as f64).sqrt() };
        for v in 0..8 {
            let alpha_v = if v == 0 { (1.0 / N as f64).sqrt() } else { (2.0 / N as f64).sqrt() };
            let mut sum = 0.0f64;
            for y in 0..N {
                sum += row_dct[u][y] * cos_tbl[v][y];
            }
            let coeff = alpha_u * alpha_v * sum;
            dct_8x8[u * 8 + v] = coeff;
            if !(u == 0 && v == 0) {
                ac_values.push(coeff);
            }
        }
    }

    ac_values.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
    let median = ac_values[31]; // 63 elements -> middle index 31

    let mut bits: u64 = 0;
    for &val in &dct_8x8 {
        bits = (bits << 1) | if val > median { 1 } else { 0 };
    }
    format!("{:016x}", bits)
}

struct QualityMetrics {
    laplacian_variance: f64,
    edge_strength_p95: f64,
    mean_luminance: f64,
    std_luminance: f64,
    dynamic_range: f64,
    entropy: f64,
}

fn compute_quality_metrics(luma: &[u8], w: usize, h: usize) -> QualityMetrics {
    let n = luma.len().max(1);
    let mut hist = [0u32; 256];
    let mut sum: u64 = 0;
    for &px in luma {
        sum += px as u64;
        hist[px as usize] += 1;
    }
    let mean = sum as f64 / n as f64;

    let mut var_sum = 0.0f64;
    for &px in luma {
        let d = (px as f64) - mean;
        var_sum += d * d;
    }
    let std = (var_sum / n as f64).sqrt();

    let p02_target = (n as f64 * 0.02).ceil() as u32;
    let mut p02 = 0u32;
    let mut cum = 0u32;
    for (v, &c) in hist.iter().enumerate() {
        cum += c;
        if cum >= p02_target {
            p02 = v as u32;
            break;
        }
    }

    let mut p98 = 255u32;
    cum = 0;
    for (v, &c) in hist.iter().enumerate().rev() {
        cum += c;
        if cum >= p02_target {
            p98 = v as u32;
            break;
        }
    }
    let dynamic_range = (p98.saturating_sub(p02)) as f64;

    let mut entropy = 0.0f64;
    let n_f = n as f64;
    for &c in &hist {
        if c > 0 {
            let p = (c as f64) / n_f;
            entropy -= p * p.log2();
        }
    }

    let mut laplacian_variance = 0.0f64;
    let mut edge_strength_p95 = 0.0f64;

    if w >= 3 && h >= 3 {
        let interior_count = (w - 2) * (h - 2);
        let mut lap_sum = 0.0f64;
        let mut lap_sq_sum = 0.0f64;
        let mut edges = Vec::with_capacity(interior_count);

        for y in 1..(h - 1) {
            let row = y * w;
            for x in 1..(w - 1) {
                let idx = row + x;
                let c = luma[idx] as i32;
                let up = luma[idx - w] as i32;
                let down = luma[idx + w] as i32;
                let left = luma[idx - 1] as i32;
                let right = luma[idx + 1] as i32;
                let lap = (up + down + left + right - 4 * c) as f64;
                lap_sum += lap;
                lap_sq_sum += lap * lap;

                let gx = ((right - left) as f64) * 0.5;
                let gy = ((down - up) as f64) * 0.5;
                edges.push((gx * gx + gy * gy).sqrt());
            }
        }

        let count_f = interior_count as f64;
        let lap_mean = lap_sum / count_f;
        laplacian_variance = (lap_sq_sum / count_f - lap_mean * lap_mean).max(0.0);

        if !edges.is_empty() {
            let p95_idx = ((edges.len() as f64) * 0.95)
                .floor()
                .min((edges.len() - 1) as f64) as usize;
            let (_, nth, _) = edges.select_nth_unstable_by(p95_idx, |a, b| {
                a.partial_cmp(b).unwrap_or(Ordering::Equal)
            });
            edge_strength_p95 = *nth;
        }
    }

    QualityMetrics {
        laplacian_variance,
        edge_strength_p95,
        mean_luminance: mean,
        std_luminance: std,
        dynamic_range,
        entropy,
    }
}

fn scan_ascii_lower_slice(slice: &[u8], markers: &[(&str, &str)], reasons: &mut Vec<String>) -> bool {
    if slice.is_empty() {
        return false;
    }
    // Extract ASCII-normalized lowercase string (preserving ASCII printable chars, mapping others to space)
    // to safely catch metadata across UTF-8 / UTF-16LE / UTF-16BE EXIF strings.
    let mut cleaned = String::with_capacity(slice.len().min(65536));
    let capped = &slice[..slice.len().min(262_144)];
    for &b in capped {
        if b == 0 {
            // Skip NUL bytes so UTF-16LE/BE ASCII characters become contiguous text!
            continue;
        }
        if b.is_ascii_graphic() || b == b' ' || b == b'\n' || b == b'\t' {
            cleaned.push((b as char).to_ascii_lowercase());
        } else {
            cleaned.push(' ');
        }
    }

    let mut hit = false;
    for &(needle, label) in markers {
        if cleaned.contains(needle) {
            hit = true;
            if !reasons.iter().any(|r| r == label) {
                reasons.push(label.to_string());
            }
        }
    }
    hit
}

fn scan_container_metadata(bytes: &[u8], fmt: DetectedFormat, reasons: &mut Vec<String>) -> bool {
    let mut hit = false;

    match fmt {
        DetectedFormat::Png => {
            let mut pos = 8usize;
            while pos + 12 <= bytes.len() {
                let len = u32::from_be_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]]) as usize;
                let ctype = &bytes[pos + 4..pos + 8];
                let data_start = pos + 8;
                let data_end = data_start.saturating_add(len);
                if data_end + 4 > bytes.len() {
                    break;
                }
                if ctype == b"tEXt" || ctype == b"iTXt" || ctype == b"zTXt" || ctype == b"eXIf" || ctype == b"caBX" {
                    let chunk = &bytes[data_start..data_end];
                    // Check PNG 'parameters' chunk keyword specifically (Stable Diffusion / A1111)
                    if ctype == b"tEXt" || ctype == b"iTXt" || ctype == b"zTXt" {
                        let kw_end = chunk.iter().position(|&b| b == 0).unwrap_or(chunk.len().min(32));
                        if let Ok(kw) = std::str::from_utf8(&chunk[..kw_end]) {
                            let kw_low = kw.trim().to_ascii_lowercase();
                            if kw_low == "parameters" || kw_low == "prompt" || kw_low == "workflow" {
                                hit = true;
                                let msg = format!("Phát hiện PNG metadata chunk '{}' đặc trưng ảnh AI", kw_low);
                                if !reasons.iter().any(|r| r == &msg) {
                                    reasons.push(msg);
                                }
                            }
                        }
                    }
                    if scan_ascii_lower_slice(chunk, AI_META_MARKERS, reasons) {
                        hit = true;
                    }
                }
                pos = data_end + 4;
                if ctype == b"IEND" {
                    break;
                }
            }
            if pos < bytes.len() && scan_ascii_lower_slice(&bytes[pos..], AI_TRAILING_MARKERS, reasons) {
                hit = true;
            }
        }
        DetectedFormat::Jpeg => {
            let mut pos = 2usize;
            while pos + 4 <= bytes.len() {
                if bytes[pos] != 0xFF {
                    break;
                }
                let marker = bytes[pos + 1];
                if marker == 0xDA || marker == 0xD9 {
                    break;
                }
                if marker == 0x00 || (0xD0..=0xD8).contains(&marker) {
                    pos += 2;
                    continue;
                }
                let seg_len = u16::from_be_bytes([bytes[pos + 2], bytes[pos + 3]]) as usize;
                if seg_len < 2 || pos + 2 + seg_len > bytes.len() {
                    break;
                }
                // APP1..APP15 (0xE1..0xEF) and COM (0xFE)
                if (0xE1..=0xEF).contains(&marker) || marker == 0xFE {
                    let seg_data = &bytes[pos + 4..pos + 2 + seg_len];
                    if scan_ascii_lower_slice(seg_data, AI_META_MARKERS, reasons) {
                        hit = true;
                    }
                }
                pos += 2 + seg_len;
            }
            // Also check trailing bytes after JPEG EOI (FF D9) if present
            if let Some(eoi_rel) = bytes.windows(2).rposition(|w| w == [0xFF, 0xD9]) {
                let tail_start = eoi_rel + 2;
                if tail_start < bytes.len()
                    && scan_ascii_lower_slice(&bytes[tail_start..], AI_TRAILING_MARKERS, reasons)
                {
                    hit = true;
                }
            }
        }
        DetectedFormat::WebP => {
            let mut pos = 12usize;
            while pos + 8 <= bytes.len() {
                let fourcc = &bytes[pos..pos + 4];
                let chunk_len = u32::from_le_bytes([
                    bytes[pos + 4],
                    bytes[pos + 5],
                    bytes[pos + 6],
                    bytes[pos + 7],
                ]) as usize;
                let data_start = pos + 8;
                let data_end = data_start.saturating_add(chunk_len).min(bytes.len());
                if fourcc == b"EXIF" || fourcc == b"XMP " || fourcc == b"ICCP" || fourcc == b"C2PA" {
                    if scan_ascii_lower_slice(&bytes[data_start..data_end], AI_META_MARKERS, reasons) {
                        hit = true;
                    }
                }
                let padded = chunk_len + (chunk_len % 2);
                pos = data_start.saturating_add(padded);
            }
            if pos < bytes.len() && scan_ascii_lower_slice(&bytes[pos..], AI_TRAILING_MARKERS, reasons) {
                hit = true;
            }
        }
    }

    hit
}

fn is_ai_generation_dimensions(w: u32, h: u32) -> bool {
    matches!(
        (w, h),
        (512, 512)
            | (768, 768)
            | (1024, 1024)
            | (1536, 1536)
            | (2048, 2048)
            | (512, 768)
            | (768, 512)
            | (896, 1152)
            | (1152, 896)
            | (832, 1216)
            | (1216, 832)
            | (1024, 1792)
            | (1792, 1024)
    )
}

/// Local Error Level Analysis (ELA) approximation via in-memory JPEG Q=90 re-encode.
/// Returns score in 0.0..=100.0 (higher = stronger localized compression anomaly).
fn compute_ela_score(rgb: &RgbImage) -> f64 {
    let (w, h) = rgb.dimensions();
    if w < 24 || h < 24 {
        return 0.0;
    }

    // Cap dimensions at 1024px wide for bounded RAM & sub-15ms runtime on Render 512MB
    let owned_scaled;
    let src_rgb: &RgbImage = if w > 1024 {
        let new_h = ((h as f64) * 1024.0 / (w as f64)).round().max(24.0) as u32;
        owned_scaled = image::imageops::resize(rgb, 1024, new_h, FilterType::Triangle);
        &owned_scaled
    } else {
        rgb
    };

    let (sw, sh) = src_rgb.dimensions();
    let mut jpeg_buf = Vec::with_capacity((sw * sh / 4) as usize);
    let mut encoder = JpegEncoder::new_with_quality(&mut jpeg_buf, 90);
    if encoder
        .encode(src_rgb.as_raw(), sw, sh, image::ExtendedColorType::Rgb8)
        .is_err()
    {
        return 0.0;
    }

    let re_img = match ImageReader::with_format(Cursor::new(&jpeg_buf), ImageFormat::Jpeg).decode() {
        Ok(img) => img.to_rgb8(),
        Err(_) => return 0.0,
    };
    if re_img.dimensions() != (sw, sh) {
        return 0.0;
    }

    let bx_count = (sw / 8) as usize;
    let by_count = (sh / 8) as usize;
    if bx_count < 2 || by_count < 2 {
        return 0.0;
    }

    let src_raw = src_rgb.as_raw();
    let re_raw = re_img.as_raw();
    let stride = (sw * 3) as usize;
    let mut block_diffs = Vec::with_capacity(bx_count * by_count);

    for by in 0..by_count {
        for bx in 0..bx_count {
            let mut sum_diff: u64 = 0;
            for dy in 0..8usize {
                let row_off = (by * 8 + dy) * stride + bx * 8 * 3;
                for c in 0..24usize {
                    let a = src_raw[row_off + c] as i32;
                    let b = re_raw[row_off + c] as i32;
                    sum_diff += (a - b).abs() as u64;
                }
            }
            block_diffs.push(sum_diff as f64 / (64.0 * 3.0));
        }
    }

    block_diffs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));
    let n = block_diffs.len();
    let median = block_diffs[n / 2];
    let p98 = block_diffs[((n as f64 * 0.98).floor() as usize).min(n - 1)];
    let max_val = block_diffs[n - 1];

    // Add 3.0 floor so solid crisp UI blocks with ~0 JPEG Q90 residual do not blow up ratio
    let ratio = (p98 - median).max(0.0) / (median + 3.0);
    let peak_ratio = (max_val - median).max(0.0) / (median + 4.0);
    let raw_score = ratio * 18.0 + peak_ratio * 7.0;
    raw_score.clamp(0.0, 100.0)
}

/// 4x4 grid high-frequency noise consistency check.
/// Returns score in 0.0..=100.0 (higher = uneven noise floor across non-flat regions).
fn compute_noise_inconsistency(luma: &[u8], w: usize, h: usize) -> f64 {
    if w < 32 || h < 32 {
        return 0.0;
    }
    let cell_w = w / 4;
    let cell_h = h / 4;
    let mut cell_energies = Vec::with_capacity(16);

    for gy in 0..4usize {
        for gx in 0..4usize {
            let x0 = (gx * cell_w).max(1);
            let x1 = (((gx + 1) * cell_w).min(w - 1)).max(x0);
            let y0 = (gy * cell_h).max(1);
            let y1 = (((gy + 1) * cell_h).min(h - 1)).max(y0);

            let mut hf_sum = 0.0f64;
            let mut count = 0usize;
            for y in y0..y1 {
                let row = y * w;
                for x in x0..x1 {
                    let idx = row + x;
                    let c = luma[idx] as i32;
                    let avg4 = (luma[idx - w] as i32
                        + luma[idx + w] as i32
                        + luma[idx - 1] as i32
                        + luma[idx + 1] as i32) as f64
                        * 0.25;
                    hf_sum += ((c as f64) - avg4).abs();
                    count += 1;
                }
            }
            if count > 0 {
                let mean_hf = hf_sum / (count as f64);
                // Ignore completely flat UI regions so crisp screenshots aren't penalized
                if mean_hf > 0.4 {
                    cell_energies.push(mean_hf);
                }
            }
        }
    }

    if cell_energies.len() < 3 {
        return 0.0;
    }
    let mean = cell_energies.iter().sum::<f64>() / (cell_energies.len() as f64);
    if mean <= 0.001 {
        return 0.0;
    }
    let var = cell_energies
        .iter()
        .map(|v| (v - mean).powi(2))
        .sum::<f64>()
        / (cell_energies.len() as f64);
    let cv = var.sqrt() / mean;
    (cv * 40.0).clamp(0.0, 100.0)
}

struct DecodeFailure {
    code: &'static str,
    message: String,
    format: Option<String>,
    width: u32,
    height: u32,
}

fn validate_and_decode_image(
    bytes: &[u8],
    max_bytes: usize,
) -> std::result::Result<(DetectedFormat, DynamicImage), DecodeFailure> {
    if bytes.is_empty() {
        return Err(DecodeFailure {
            code: "INVALID_IMAGE_MAGIC",
            message: MSG_INVALID_MAGIC.to_string(),
            format: None,
            width: 0,
            height: 0,
        });
    }

    if bytes.len() > max_bytes {
        let limit_mb = (max_bytes / (1024 * 1024)).max(1);
        return Err(DecodeFailure {
            code: "IMAGE_TOO_LARGE",
            message: format!("Kích thước ảnh vượt quá giới hạn {}MB.", limit_mb),
            format: None,
            width: 0,
            height: 0,
        });
    }

    let fmt = detect_magic_format(bytes).ok_or_else(|| DecodeFailure {
        code: "INVALID_IMAGE_MAGIC",
        message: MSG_INVALID_MAGIC.to_string(),
        format: None,
        width: 0,
        height: 0,
    })?;
    let fmt_str = Some(fmt.as_str().to_string());

    // Fast pre-check PNG IHDR dimensions directly so even truncated bomb headers are caught
    if fmt == DetectedFormat::Png && bytes.len() >= 24 && &bytes[12..16] == b"IHDR" {
        let ihdr_w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let ihdr_h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        if ihdr_w > MAX_IMAGE_DIM
            || ihdr_h > MAX_IMAGE_DIM
            || (ihdr_w as u64).saturating_mul(ihdr_h as u64) > MAX_IMAGE_PIXELS
        {
            return Err(DecodeFailure {
                code: "IMAGE_BOMB_REJECTED",
                message: MSG_BOMB_REJECTED.to_string(),
                format: fmt_str,
                width: ihdr_w,
                height: ihdr_h,
            });
        }
    }

    let mut dim_reader = ImageReader::with_format(Cursor::new(bytes), fmt.to_image_format());
    dim_reader.no_limits();
    let (raw_w, raw_h) = match dim_reader.into_dimensions() {
        Ok(dims) => dims,
        Err(image::ImageError::Limits(_)) => {
            return Err(DecodeFailure {
                code: "IMAGE_BOMB_REJECTED",
                message: MSG_BOMB_REJECTED.to_string(),
                format: fmt_str,
                width: 0,
                height: 0,
            });
        }
        Err(_) => {
            return Err(DecodeFailure {
                code: "CORRUPTED_IMAGE",
                message: MSG_CORRUPTED.to_string(),
                format: fmt_str,
                width: 0,
                height: 0,
            });
        }
    };

    if raw_w == 0 || raw_h == 0 {
        return Err(DecodeFailure {
            code: "CORRUPTED_IMAGE",
            message: MSG_CORRUPTED.to_string(),
            format: fmt_str,
            width: raw_w,
            height: raw_h,
        });
    }

    if raw_w > MAX_IMAGE_DIM
        || raw_h > MAX_IMAGE_DIM
        || (raw_w as u64) * (raw_h as u64) > MAX_IMAGE_PIXELS
    {
        return Err(DecodeFailure {
            code: "IMAGE_BOMB_REJECTED",
            message: MSG_BOMB_REJECTED.to_string(),
            format: fmt_str,
            width: raw_w,
            height: raw_h,
        });
    }

    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_DIM);
    limits.max_image_height = Some(MAX_IMAGE_DIM);
    limits.max_alloc = Some(128 * 1024 * 1024);

    let mut dec_reader = ImageReader::with_format(Cursor::new(bytes), fmt.to_image_format());
    dec_reader.limits(limits);
    let decoded = dec_reader.decode().map_err(|_| DecodeFailure {
        code: "CORRUPTED_IMAGE",
        message: MSG_CORRUPTED.to_string(),
        format: fmt_str,
        width: raw_w,
        height: raw_h,
    })?;

    Ok((fmt, apply_detected_exif_orientation(decoded, bytes, fmt)))
}

fn run_inspect_and_hash(bytes: &[u8], max_bytes: usize) -> InspectImageResult {
    let byte_length = bytes.len().min(u32::MAX as usize) as u32;
    let sha256 = compute_sha256_hex(bytes);

    let (fmt, decoded) = match validate_and_decode_image(bytes, max_bytes) {
        Ok(v) => v,
        Err(fail) => {
            return base_reject_result(
                sha256,
                byte_length,
                fail.format,
                fail.width,
                fail.height,
                fail.code,
                &fail.message,
            );
        }
    };
    let fmt_str = Some(fmt.as_str().to_string());

    let width = decoded.width();
    let height = decoded.height();
    let rgb = composite_onto_bg(&decoded, [255, 255, 255]);

    let dhash = Some(compute_dhash64(&rgb));
    let phash = Some(compute_phash64(&rgb));

    // Forensics metadata check
    let mut forensics_reasons = Vec::new();
    let metadata_hit = scan_container_metadata(bytes, fmt, &mut forensics_reasons);

    if width < 24 || height < 24 {
        let auth_score = if metadata_hit { 45 } else { 95 };
        return InspectImageResult {
            valid: true,
            reject_code: None,
            reject_message: None,
            format: fmt_str,
            width,
            height,
            byte_length,
            laplacian_variance: 0.0,
            edge_strength_p95: 0.0,
            mean_luminance: 0.0,
            std_luminance: 0.0,
            dynamic_range: 0.0,
            entropy: 0.0,
            quality_passed: false,
            quality_code: Some("IMAGE_TOO_SMALL".to_string()),
            quality_message: Some(MSG_TOO_SMALL.to_string()),
            authenticity_score: auth_score,
            suspected_ai_or_edited: auth_score < 65 || metadata_hit,
            forensics_reasons,
            ela_score: 0.0,
            noise_inconsistency: 0.0,
            sha256,
            dhash,
            phash,
            engine: "rust-native".to_string(),
        };
    }

    // Downscale max width 640 preserving aspect ratio for quality & noise checks
    let owned_scaled;
    let q_rgb: &RgbImage = if width > QUALITY_DOWNSCALE_MAX_W {
        let scaled_h = ((height as f64) * (QUALITY_DOWNSCALE_MAX_W as f64) / (width as f64))
            .round()
            .max(1.0) as u32;
        owned_scaled =
            image::imageops::resize(&rgb, QUALITY_DOWNSCALE_MAX_W, scaled_h, FilterType::Triangle);
        &owned_scaled
    } else {
        &rgb
    };
    let qw = q_rgb.width() as usize;
    let qh = q_rgb.height() as usize;
    let q_luma = rgb_to_luma_vec(q_rgb);

    let qm = compute_quality_metrics(&q_luma, qw, qh);

    let (quality_passed, quality_code, quality_message) = if (qm.mean_luminance < 12.0
        && qm.std_luminance < 15.0)
        || (qm.mean_luminance > 246.0 && qm.std_luminance < 15.0)
        || qm.dynamic_range < 16.0
        || (qm.std_luminance < 4.5 && qm.laplacian_variance < 12.0)
    {
        (
            false,
            Some("IMAGE_BLANK_OR_DARK".to_string()),
            Some(MSG_BLANK_OR_DARK.to_string()),
        )
    } else if qm.laplacian_variance < 14.0
        || (qm.laplacian_variance < 28.0 && qm.edge_strength_p95 < 20.0)
    {
        (
            false,
            Some("IMAGE_TOO_BLURRY".to_string()),
            Some(MSG_TOO_BLURRY.to_string()),
        )
    } else if (qm.entropy > 7.75 && qm.laplacian_variance > 7500.0 && qm.std_luminance > 65.0)
        || (qm.entropy > 7.5 && qm.laplacian_variance > 25000.0 && qm.std_luminance > 45.0)
    {
        (
            false,
            Some("IMAGE_NOISE_GARBAGE".to_string()),
            Some(MSG_NOISE_GARBAGE.to_string()),
        )
    } else {
        (true, None, None)
    };

    // Forensics: ELA + Noise inconsistency + Square AI dimensions
    let ela_score = compute_ela_score(&rgb);
    let noise_inconsistency = compute_noise_inconsistency(&q_luma, qw, qh);

    let mut score: i32 = 100;
    if metadata_hit {
        score -= 48;
    }
    if is_ai_generation_dimensions(width, height) {
        score -= 15;
        forensics_reasons.push(format!(
            "Kích thước {}×{} trùng khớp chuẩn ảnh sinh AI",
            width, height
        ));
    }
    if ela_score > 70.0 {
        score -= 22;
        forensics_reasons.push(format!(
            "Phát hiện chênh lệch nén ELA cục bộ cao ({:.1})",
            ela_score
        ));
    } else if ela_score > 50.0 {
        score -= 12;
        forensics_reasons.push(format!(
            "Có dấu hiệu bất thường mức lỗi nén ELA ({:.1})",
            ela_score
        ));
    }
    if noise_inconsistency > 72.0 {
        score -= 12;
        forensics_reasons.push(format!(
            "Nhiễu tần số cao phân bố không đồng nhất giữa các vùng ({:.1})",
            noise_inconsistency
        ));
    }

    if metadata_hit && score >= 65 {
        score = 52;
    }
    let authenticity_score = score.clamp(0, 100) as u32;
    let suspected_ai_or_edited = authenticity_score < 65 || metadata_hit;

    InspectImageResult {
        valid: true,
        reject_code: None,
        reject_message: None,
        format: fmt_str,
        width,
        height,
        byte_length,
        laplacian_variance: (qm.laplacian_variance * 100.0).round() / 100.0,
        edge_strength_p95: (qm.edge_strength_p95 * 100.0).round() / 100.0,
        mean_luminance: (qm.mean_luminance * 100.0).round() / 100.0,
        std_luminance: (qm.std_luminance * 100.0).round() / 100.0,
        dynamic_range: (qm.dynamic_range * 100.0).round() / 100.0,
        entropy: (qm.entropy * 1000.0).round() / 1000.0,
        quality_passed,
        quality_code,
        quality_message,
        authenticity_score,
        suspected_ai_or_edited,
        forensics_reasons,
        ela_score: (ela_score * 100.0).round() / 100.0,
        noise_inconsistency: (noise_inconsistency * 100.0).round() / 100.0,
        sha256,
        dhash,
        phash,
        engine: "rust-native".to_string(),
    }
}

fn run_preprocess_ocr_from_decoded(decoded: &DynamicImage) -> Result<(Vec<u8>, bool, u32, u32)> {
    // Flatten onto #ffffff first so transparent PNGs with black text compute bright avgLuminance
    // and do NOT falsely trigger dark_mode_inverted.
    let white_flat = composite_onto_bg(decoded, [255, 255, 255]);
    let white_luma = rgb_to_luma_vec(&white_flat);
    let n_luma = white_luma.len().max(1);
    let mut sum_luma: u64 = 0;
    let mut dark_pixels: usize = 0;
    for &px in &white_luma {
        sum_luma += px as u64;
        if px < 110 {
            dark_pixels += 1;
        }
    }
    let avg_luminance = sum_luma as f64 / n_luma as f64;
    let dark_ratio = dark_pixels as f64 / n_luma as f64;
    let dark_mode_inverted = avg_luminance < 128.0 || (dark_ratio > 0.55 && avg_luminance < 148.0);

    let original_width = decoded.width();
    let original_height = decoded.height();
    let max_orig = original_width.max(original_height).max(1);
    let (target_width, target_height) = if original_width > 0 && original_width < 1200 {
        let desired_scale = if original_width < 920 { 2.4f64 } else { 2.1f64 };
        let scale = desired_scale.min((MAX_OCR_DIM as f64) / (max_orig as f64));
        (
            ((original_width as f64) * scale).round().max(1.0) as u32,
            ((original_height as f64) * scale).round().max(1.0) as u32,
        )
    } else if max_orig > MAX_OCR_DIM {
        let scale = (MAX_OCR_DIM as f64) / (max_orig as f64);
        (
            ((original_width as f64) * scale).round().max(1.0) as u32,
            ((original_height as f64) * scale).round().max(1.0) as u32,
        )
    } else {
        (original_width, original_height)
    };

    let flattened = if dark_mode_inverted {
        composite_onto_bg(decoded, [15, 23, 42])
    } else {
        white_flat
    };

    let resized = if target_width > 0 && target_width != original_width {
        image::imageops::resize(&flattened, target_width, target_height, FilterType::Lanczos3)
    } else {
        flattened
    };

    let gw = resized.width() as usize;
    let gh = resized.height() as usize;
    let mut gray = Vec::with_capacity(gw * gh);

    if dark_mode_inverted {
        // Chroma-aware bright-ink extraction:
        // On dark mode + saturated chat bubbles (Messenger #0084ff blue, #be185d pink, #7c3aed purple),
        // bubble bg always has a small min(R,G,B) whereas white text has min(R,G,B) ~ 255.
        // Inverting (0.30 * luma + 0.70 * min(R,G,B)) lifts EVERY dark/colored bubble background up to ~200..240 white
        // while keeping white text crisp ~0 black — preventing Otsu from turning colored bubbles into solid black bricks!
        for p in resized.pixels() {
            let r = p[0] as f64;
            let g = p[1] as f64;
            let b = p[2] as f64;
            let luma = 0.299 * r + 0.587 * g + 0.114 * b;
            let min_c = r.min(g).min(b);
            let white_score = 0.30 * luma + 0.70 * min_c;
            gray.push((255.0 - white_score).round().clamp(0.0, 255.0) as u8);
        }
    } else {
        gray = rgb_to_luma_vec(&resized);
    }

    // Gentle P00.05..P99.5 contrast stretch so sparse 1-bubble screenshots (<1% text pixels)
    // never clip text ink into the bubble background, while preserving thin diacritics.
    let mut hist = [0u32; 256];
    for &px in &gray {
        hist[px as usize] += 1;
    }
    let total_px = gray.len().max(1);
    let low_cut_p1 = ((total_px as f64) * 0.01).ceil().max(1.0) as u32;
    let low_cut_sparse = ((total_px as f64) * 0.0005).round().clamp(1.0, 250.0) as u32;
    let low_cut = if dark_mode_inverted { low_cut_sparse } else { low_cut_p1 };
    let high_cut = ((total_px as f64) * 0.01).ceil().max(1.0) as u32;
    let mut min_v = 0u8;
    let mut cum = 0u32;
    for (v, &c) in hist.iter().enumerate() {
        cum += c;
        if cum >= low_cut {
            min_v = v as u8;
            break;
        }
    }
    if !dark_mode_inverted && min_v > 75 {
        cum = 0;
        for (v, &c) in hist.iter().enumerate() {
            cum += c;
            if cum >= low_cut_sparse {
                min_v = v as u8;
                break;
            }
        }
    }
    let mut max_v = 255u8;
    cum = 0;
    for (v, &c) in hist.iter().enumerate().rev() {
        cum += c;
        if cum >= high_cut {
            max_v = v as u8;
            break;
        }
    }

    let span = (max_v as f64) - (min_v as f64);
    if span > 10.0 {
        for px in &mut gray {
            let norm = (((*px as f64) - (min_v as f64)) * 255.0) / span;
            *px = norm.round().clamp(0.0, 255.0) as u8;
        }
    }

    // In Dark Mode, Messenger/Zalo chat bubbles often retain gray/blue residual (e.g. #303030 -> ~226,
    // #0084ff -> ~240) while dark canvas (#18191a) stretches to 255, pushing overall P75 to 255 and
    // bypassing simple P75 thresholds. Inspect non-canvas pixels [158..248] to isolate the bubble bg.
    if dark_mode_inverted {
        let mut hist_mid = [0u32; 256];
        let mut mid_count: u32 = 0;
        for &px in &gray {
            if (158..=248).contains(&px) {
                hist_mid[px as usize] += 1;
                mid_count += 1;
            }
        }
        let min_bubble_px = ((gray.len() as f64) * 0.025).ceil() as u32;
        if mid_count >= min_bubble_px {
            let target_p25 = ((mid_count as f64) * 0.25).ceil() as u32;
            let mut acc_dm = 0u32;
            let mut p25_v = 248u8;
            for (v, &c) in hist_mid.iter().enumerate().take(249).skip(158) {
                acc_dm += c;
                if acc_dm >= target_p25 {
                    p25_v = v as u8;
                    break;
                }
            }
            let bg_cut = ((p25_v as f64) - 14.0).clamp(150.0, 238.0);
            for px in &mut gray {
                let v = *px as f64;
                if v >= bg_cut {
                    *px = 255;
                } else {
                    let ratio = (v / bg_cut).clamp(0.0, 1.0);
                    *px = (ratio.powf(1.22) * 244.0).round().clamp(0.0, 255.0) as u8;
                }
            }
        }
    }

    // Mild 3x3 unsharp pass only when image is reasonably crisp (preserves thin huỷ/hỏi/ngã/nặng diacritics)
    if gw >= 3 && gh >= 3 {
        let src = gray.clone();
        for y in 1..(gh - 1) {
            let row = y * gw;
            for x in 1..(gw - 1) {
                let idx = row + x;
                let center = src[idx] as f64;
                let neighbor_avg = (src[idx - gw] as f64
                    + src[idx + gw] as f64
                    + src[idx - 1] as f64
                    + src[idx + 1] as f64)
                    * 0.25;
                let sharp = (center + 0.25 * (center - neighbor_avg))
                    .round()
                    .clamp(0.0, 255.0);
                gray[idx] = sharp as u8;
            }
        }
    }

    // Add 16px pure-white border padding on all 4 sides so Tesseract never truncates edge text lines
    let pad = OCR_PADDING_PX as usize;
    let pw = gw + pad * 2;
    let ph = gh + pad * 2;
    let mut padded = vec![255u8; pw * ph];
    for y in 0..gh {
        let src_start = y * gw;
        let dst_start = (y + pad) * pw + pad;
        padded[dst_start..(dst_start + gw)].copy_from_slice(&gray[src_start..(src_start + gw)]);
    }

    let mut png_out = Vec::with_capacity((pw * ph / 2).max(1024));
    let encoder = PngEncoder::new_with_quality(&mut png_out, CompressionType::Fast, PngFilterType::Sub);
    encoder
        .write_image(&padded, pw as u32, ph as u32, ExtendedColorType::L8)
        .map_err(|e| Error::from_reason(format!("Lỗi mã hóa PNG cho OCR: {}", e)))?;

    Ok((
        png_out,
        dark_mode_inverted,
        original_width,
        target_width.max(original_width.min(1)),
    ))
}

fn run_preprocess_ocr(bytes: &[u8]) -> Result<PreprocessOcrResult> {
    let (_fmt, decoded) = validate_and_decode_image(bytes, DEFAULT_MAX_BYTES)
        .map_err(|fail| Error::from_reason(fail.message))?;

    let (png_out, dark_mode_inverted, original_width, processed_width) =
        run_preprocess_ocr_from_decoded(&decoded)?;

    Ok(PreprocessOcrResult {
        buffer: Buffer::from(png_out),
        dark_mode_inverted,
        original_width,
        processed_width,
        engine: "rust-native".to_string(),
    })
}

fn encode_clean_stripped(decoded: &DynamicImage, out_fmt: DetectedFormat) -> Result<Vec<u8>> {
    let approx = ((decoded.width() * decoded.height()) as usize / 2)
        .min(512 * 1024)
        .max(4096);
    let mut out: Vec<u8> = Vec::with_capacity(approx);
    match out_fmt {
        DetectedFormat::Png => {
            let encoder =
                PngEncoder::new_with_quality(&mut out, CompressionType::Default, PngFilterType::Sub);
            if decoded.color().has_alpha() {
                let rgba = decoded.to_rgba8();
                encoder
                    .write_image(
                        rgba.as_raw(),
                        rgba.width(),
                        rgba.height(),
                        ExtendedColorType::Rgba8,
                    )
                    .map_err(|e| Error::from_reason(format!("Lỗi nén PNG sạch: {}", e)))?;
            } else {
                let rgb = decoded.to_rgb8();
                encoder
                    .write_image(
                        rgb.as_raw(),
                        rgb.width(),
                        rgb.height(),
                        ExtendedColorType::Rgb8,
                    )
                    .map_err(|e| Error::from_reason(format!("Lỗi nén PNG sạch: {}", e)))?;
            }
        }
        DetectedFormat::Jpeg => {
            let rgb = composite_onto_bg(decoded, [255, 255, 255]);
            let mut encoder = JpegEncoder::new_with_quality(&mut out, 88);
            encoder
                .encode(rgb.as_raw(), rgb.width(), rgb.height(), ExtendedColorType::Rgb8)
                .map_err(|e| Error::from_reason(format!("Lỗi nén JPEG sạch: {}", e)))?;
        }
        DetectedFormat::WebP => {
            let encoder = WebPEncoder::new_lossless(&mut out);
            if decoded.color().has_alpha() {
                let rgba = decoded.to_rgba8();
                encoder
                    .write_image(
                        rgba.as_raw(),
                        rgba.width(),
                        rgba.height(),
                        ExtendedColorType::Rgba8,
                    )
                    .map_err(|e| Error::from_reason(format!("Lỗi nén WebP sạch: {}", e)))?;
            } else {
                let rgb = decoded.to_rgb8();
                encoder
                    .write_image(
                        rgb.as_raw(),
                        rgb.width(),
                        rgb.height(),
                        ExtendedColorType::Rgb8,
                    )
                    .map_err(|e| Error::from_reason(format!("Lỗi nén WebP sạch: {}", e)))?;
            }
        }
    }
    Ok(out)
}

fn inspect_from_decoded(
    bytes: &[u8],
    fmt: DetectedFormat,
    decoded: &DynamicImage,
    sha256: String,
    byte_length: u32,
) -> InspectImageResult {
    let fmt_str = Some(fmt.as_str().to_string());
    let width = decoded.width();
    let height = decoded.height();
    let rgb = composite_onto_bg(decoded, [255, 255, 255]);

    let dhash = Some(compute_dhash64(&rgb));
    let phash = Some(compute_phash64(&rgb));

    let mut forensics_reasons = Vec::new();
    let metadata_hit = scan_container_metadata(bytes, fmt, &mut forensics_reasons);

    if width < 24 || height < 24 {
        let auth_score = if metadata_hit { 45 } else { 95 };
        return InspectImageResult {
            valid: true,
            reject_code: None,
            reject_message: None,
            format: fmt_str,
            width,
            height,
            byte_length,
            laplacian_variance: 0.0,
            edge_strength_p95: 0.0,
            mean_luminance: 0.0,
            std_luminance: 0.0,
            dynamic_range: 0.0,
            entropy: 0.0,
            quality_passed: false,
            quality_code: Some("IMAGE_TOO_SMALL".to_string()),
            quality_message: Some(MSG_TOO_SMALL.to_string()),
            authenticity_score: auth_score,
            suspected_ai_or_edited: auth_score < 65 || metadata_hit,
            forensics_reasons,
            ela_score: 0.0,
            noise_inconsistency: 0.0,
            sha256,
            dhash,
            phash,
            engine: "rust-native".to_string(),
        };
    }

    let owned_scaled;
    let q_rgb: &RgbImage = if width > QUALITY_DOWNSCALE_MAX_W {
        let scaled_h = ((height as f64) * (QUALITY_DOWNSCALE_MAX_W as f64) / (width as f64))
            .round()
            .max(1.0) as u32;
        owned_scaled =
            image::imageops::resize(&rgb, QUALITY_DOWNSCALE_MAX_W, scaled_h, FilterType::Triangle);
        &owned_scaled
    } else {
        &rgb
    };
    let qw = q_rgb.width() as usize;
    let qh = q_rgb.height() as usize;
    let q_luma = rgb_to_luma_vec(q_rgb);
    let qm = compute_quality_metrics(&q_luma, qw, qh);

    let (quality_passed, quality_code, quality_message) = if (qm.mean_luminance < 12.0
        && qm.std_luminance < 15.0)
        || (qm.mean_luminance > 246.0 && qm.std_luminance < 15.0)
        || qm.dynamic_range < 16.0
        || (qm.std_luminance < 4.5 && qm.laplacian_variance < 12.0)
    {
        (
            false,
            Some("IMAGE_BLANK_OR_DARK".to_string()),
            Some(MSG_BLANK_OR_DARK.to_string()),
        )
    } else if qm.laplacian_variance < 14.0
        || (qm.laplacian_variance < 28.0 && qm.edge_strength_p95 < 20.0)
    {
        (
            false,
            Some("IMAGE_TOO_BLURRY".to_string()),
            Some(MSG_TOO_BLURRY.to_string()),
        )
    } else if (qm.entropy > 7.75 && qm.laplacian_variance > 7500.0 && qm.std_luminance > 65.0)
        || (qm.entropy > 7.5 && qm.laplacian_variance > 25000.0 && qm.std_luminance > 45.0)
    {
        (
            false,
            Some("IMAGE_NOISE_GARBAGE".to_string()),
            Some(MSG_NOISE_GARBAGE.to_string()),
        )
    } else {
        (true, None, None)
    };

    let ela_score = compute_ela_score(&rgb);
    let noise_inconsistency = compute_noise_inconsistency(&q_luma, qw, qh);

    let mut score: i32 = 100;
    if metadata_hit {
        score -= 48;
    }
    if is_ai_generation_dimensions(width, height) {
        score -= 15;
        forensics_reasons.push(format!(
            "Kích thước {}×{} trùng khớp chuẩn ảnh sinh AI",
            width, height
        ));
    }
    if ela_score > 70.0 {
        score -= 22;
        forensics_reasons.push(format!(
            "Phát hiện chênh lệch nén ELA cục bộ cao ({:.1})",
            ela_score
        ));
    } else if ela_score > 50.0 {
        score -= 12;
        forensics_reasons.push(format!(
            "Có dấu hiệu bất thường mức lỗi nén ELA ({:.1})",
            ela_score
        ));
    }
    if noise_inconsistency > 72.0 {
        score -= 12;
        forensics_reasons.push(format!(
            "Nhiễu tần số cao phân bố không đồng nhất giữa các vùng ({:.1})",
            noise_inconsistency
        ));
    }

    if metadata_hit && score >= 65 {
        score = 52;
    }
    let authenticity_score = score.clamp(0, 100) as u32;
    let suspected_ai_or_edited = authenticity_score < 65 || metadata_hit;

    InspectImageResult {
        valid: true,
        reject_code: None,
        reject_message: None,
        format: fmt_str,
        width,
        height,
        byte_length,
        laplacian_variance: (qm.laplacian_variance * 100.0).round() / 100.0,
        edge_strength_p95: (qm.edge_strength_p95 * 100.0).round() / 100.0,
        mean_luminance: (qm.mean_luminance * 100.0).round() / 100.0,
        std_luminance: (qm.std_luminance * 100.0).round() / 100.0,
        dynamic_range: (qm.dynamic_range * 100.0).round() / 100.0,
        entropy: (qm.entropy * 1000.0).round() / 1000.0,
        quality_passed,
        quality_code,
        quality_message,
        authenticity_score,
        suspected_ai_or_edited,
        forensics_reasons,
        ela_score: (ela_score * 100.0).round() / 100.0,
        noise_inconsistency: (noise_inconsistency * 100.0).round() / 100.0,
        sha256,
        dhash,
        phash,
        engine: "rust-native".to_string(),
    }
}

fn run_single_pass_pipeline(
    bytes: &[u8],
    max_bytes: usize,
    target_format: Option<&str>,
    include_ocr_prep: bool,
    include_strip: bool,
) -> Result<SinglePassImageResult> {
    let byte_length = bytes.len().min(u32::MAX as usize) as u32;
    let sha256 = compute_sha256_hex(bytes);

    let (fmt, decoded) = match validate_and_decode_image(bytes, max_bytes) {
        Ok(v) => v,
        Err(fail) => {
            let rej = base_reject_result(
                sha256,
                byte_length,
                fail.format,
                fail.width,
                fail.height,
                fail.code,
                &fail.message,
            );
            return Ok(SinglePassImageResult {
                inspection: rej,
                stripped_buffer: Buffer::from(Vec::new()),
                ocr_buffer: Buffer::from(Vec::new()),
                dark_mode_inverted: false,
                original_width: 0,
                processed_width: 0,
                engine: "rust-native".to_string(),
            });
        }
    };

    let inspection = inspect_from_decoded(bytes, fmt, &decoded, sha256, byte_length);
    if !inspection.quality_passed {
        let orig_w = decoded.width();
        return Ok(SinglePassImageResult {
            inspection,
            stripped_buffer: Buffer::from(Vec::new()),
            ocr_buffer: Buffer::from(Vec::new()),
            dark_mode_inverted: false,
            original_width: orig_w,
            processed_width: orig_w,
            engine: "rust-native".to_string(),
        });
    }

    let stripped_vec = if include_strip {
        let out_fmt = parse_target_format(target_format, fmt)?;
        encode_clean_stripped(&decoded, out_fmt)?
    } else {
        Vec::new()
    };

    let (ocr_vec, dark_mode_inverted, orig_w, proc_w) = if include_ocr_prep {
        run_preprocess_ocr_from_decoded(&decoded)?
    } else {
        (Vec::new(), false, decoded.width(), decoded.width())
    };

    Ok(SinglePassImageResult {
        inspection,
        stripped_buffer: Buffer::from(stripped_vec),
        ocr_buffer: Buffer::from(ocr_vec),
        dark_mode_inverted,
        original_width: orig_w,
        processed_width: proc_w,
        engine: "rust-native".to_string(),
    })
}

pub struct SinglePassTask {
    data: Vec<u8>,
    max_bytes: usize,
    target_format: Option<String>,
    include_ocr_prep: bool,
    include_strip: bool,
}

#[napi]
impl Task for SinglePassTask {
    type Output = SinglePassImageResult;
    type JsValue = SinglePassImageResult;

    fn compute(&mut self) -> Result<Self::Output> {
        run_single_pass_pipeline(
            &self.data,
            self.max_bytes,
            self.target_format.as_deref(),
            self.include_ocr_prep,
            self.include_strip,
        )
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn process_image_single_pass(
    input: Buffer,
    max_bytes: Option<u32>,
    target_format: Option<String>,
    include_ocr_prep: Option<bool>,
    include_strip: Option<bool>,
) -> AsyncTask<SinglePassTask> {
    AsyncTask::new(SinglePassTask {
        data: input.as_ref().to_vec(),
        max_bytes: max_bytes.map(|v| v as usize).unwrap_or(DEFAULT_MAX_BYTES),
        target_format,
        include_ocr_prep: include_ocr_prep.unwrap_or(true),
        include_strip: include_strip.unwrap_or(true),
    })
}

pub struct InspectImageTask {
    data: Vec<u8>,
    max_bytes: usize,
}

#[napi]
impl Task for InspectImageTask {
    type Output = InspectImageResult;
    type JsValue = InspectImageResult;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(run_inspect_and_hash(&self.data, self.max_bytes))
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct PreprocessOcrTask {
    data: Vec<u8>,
}

#[napi]
impl Task for PreprocessOcrTask {
    type Output = PreprocessOcrResult;
    type JsValue = PreprocessOcrResult;

    fn compute(&mut self) -> Result<Self::Output> {
        run_preprocess_ocr(&self.data)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub fn inspect_and_hash_image(
    input: Buffer,
    max_bytes: Option<u32>,
) -> AsyncTask<InspectImageTask> {
    let limit = max_bytes.map(|v| v as usize).unwrap_or(DEFAULT_MAX_BYTES);
    AsyncTask::new(InspectImageTask {
        data: input.as_ref().to_vec(),
        max_bytes: limit,
    })
}

#[napi]
pub fn preprocess_image_for_ocr(input: Buffer) -> AsyncTask<PreprocessOcrTask> {
    AsyncTask::new(PreprocessOcrTask {
        data: input.as_ref().to_vec(),
    })
}

#[napi]
pub fn hamming_distance_hex(hex_a: String, hex_b: String) -> f64 {
    let a = hex_a.trim();
    let b = hex_b.trim();
    if a.len() != 16 || b.len() != 16 {
        return f64::INFINITY;
    }
    match (u64::from_str_radix(a, 16), u64::from_str_radix(b, 16)) {
        (Ok(va), Ok(vb)) => (va ^ vb).count_ones() as f64,
        _ => f64::INFINITY,
    }
}

fn fnv1a_64_mixed(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    // SplitMix64 finalizer for strong bit avalanche across all 64 bits
    hash ^= hash >> 30;
    hash = hash.wrapping_mul(0xbf58476d1ce4e5b9);
    hash ^= hash >> 27;
    hash = hash.wrapping_mul(0x94d049bb133111eb);
    hash ^= hash >> 31;
    hash
}

fn is_combining_mark(ch: char) -> bool {
    matches!(
        ch,
        '\u{0300}'..='\u{036F}'
            | '\u{1AB0}'..='\u{1AFF}'
            | '\u{1DC0}'..='\u{1DFF}'
            | '\u{FE20}'..='\u{FE2F}'
    )
}

#[napi]
pub fn compute_simhash64(text: String) -> String {
    let lowered = text.to_lowercase();
    let mut words: Vec<String> = Vec::new();
    let mut current = String::new();

    for ch in lowered.chars() {
        if ch.is_alphanumeric() || is_combining_mark(ch) {
            current.push(ch);
        } else if !current.is_empty() {
            words.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        words.push(current);
    }

    if words.is_empty() {
        return "0000000000000000".to_string();
    }

    let mut weights = [0i64; 64];
    let mut add_feature = |feature: &[u8], w: i64| {
        let h = fnv1a_64_mixed(feature);
        for (bit, slot) in weights.iter_mut().enumerate() {
            if (h >> bit) & 1 == 1 {
                *slot += w;
            } else {
                *slot -= w;
            }
        }
    };

    for w in &words {
        add_feature(w.as_bytes(), 2);
    }
    for pair in words.windows(2) {
        let bigram = format!("{}_{}", pair[0], pair[1]);
        add_feature(bigram.as_bytes(), 3);
    }

    if words.len() <= 2 {
        let joined = words.join(" ");
        let chars: Vec<char> = joined.chars().collect();
        if chars.len() >= 3 {
            for gram in chars.windows(3) {
                let s: String = gram.iter().collect();
                add_feature(s.as_bytes(), 1);
            }
        }
    }

    let mut result: u64 = 0;
    for (bit, &w) in weights.iter().enumerate() {
        if w > 0 {
            result |= 1u64 << bit;
        }
    }
    format!("{:016x}", result)
}

#[napi]
pub fn generate_secure_token_native(
    groups: Option<u32>,
    group_len: Option<u32>,
) -> Result<String> {
    let safe_groups = groups.unwrap_or(5).clamp(1, 16) as usize;
    let safe_len = group_len.unwrap_or(4).clamp(1, 16) as usize;
    let total_chars = safe_groups * safe_len;

    let mut chars: Vec<u8> = Vec::with_capacity(total_chars);
    let mut rng_buf = [0u8; 64];
    while chars.len() < total_chars {
        getrandom::getrandom(&mut rng_buf)
            .map_err(|e| Error::from_reason(format!("Lỗi OS CSPRNG: {}", e)))?;
        for &b in &rng_buf {
            // 248 = 31 * 8 -> uniform rejection sampling without modulo bias
            if b < 248 {
                chars.push(CROCKFORD_SAFE_ALPHABET[(b % 31) as usize]);
                if chars.len() == total_chars {
                    break;
                }
            }
        }
    }

    let mut token = String::with_capacity(3 + total_chars + safe_groups.saturating_sub(1));
    token.push_str("SS-");
    for (idx, chunk) in chars.chunks(safe_len).enumerate() {
        if idx > 0 {
            token.push('-');
        }
        let s = std::str::from_utf8(chunk)
            .map_err(|e| Error::from_reason(format!("Lỗi định dạng token: {}", e)))?;
        token.push_str(s);
    }
    Ok(token)
}

fn parse_target_format(
    target_format: Option<&str>,
    fallback: DetectedFormat,
) -> Result<DetectedFormat> {
    match target_format.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => Ok(fallback),
        Some(raw) => match raw.to_ascii_lowercase().as_str() {
            "png" | "image/png" => Ok(DetectedFormat::Png),
            "jpeg" | "jpg" | "image/jpeg" | "image/jpg" => Ok(DetectedFormat::Jpeg),
            "webp" | "image/webp" => Ok(DetectedFormat::WebP),
            _ => Err(Error::from_reason(
                "Định dạng đích không hợp lệ. Chỉ hỗ trợ png, jpeg hoặc webp.",
            )),
        },
    }
}

fn run_strip_image_metadata(bytes: &[u8], target_format: Option<&str>) -> Result<Vec<u8>> {
    let (input_fmt, decoded) = validate_and_decode_image(bytes, MAX_STRIP_BYTES)
        .map_err(|fail| Error::from_reason(fail.message))?;
    let out_fmt = parse_target_format(target_format, input_fmt)?;
    encode_clean_stripped(&decoded, out_fmt)
}

pub struct StripMetadataTask {
    data: Vec<u8>,
    target_format: Option<String>,
}

#[napi]
impl Task for StripMetadataTask {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Self::Output> {
        run_strip_image_metadata(&self.data, self.target_format.as_deref())
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(Buffer::from(output))
    }
}

#[napi]
pub fn strip_image_metadata_native(
    input: Buffer,
    target_format: Option<String>,
) -> AsyncTask<StripMetadataTask> {
    AsyncTask::new(StripMetadataTask {
        data: input.as_ref().to_vec(),
        target_format,
    })
}

// ==================== PURE-RUST AHO-CORASICK LOCAL AI TRIAGE (< 1ms) ====================

#[derive(Clone, Copy, PartialEq, Eq)]
enum PatternGroup {
    Risk3SelfHarm,
    Risk3ViolenceBlackmail,
    Risk2BodyShaming,
    Risk2HarassmentIsolation,
    InjectionGuard,
}

#[derive(Clone)]
struct PatternMeta {
    pattern: &'static str,
    group: PatternGroup,
    require_word_boundary: bool,
}

#[derive(Default)]
struct AcNode {
    next: HashMap<u8, usize>,
    fail: usize,
    outputs: Vec<usize>,
}

struct AhoCorasickMatcher {
    nodes: Vec<AcNode>,
    patterns: Vec<PatternMeta>,
}

impl AhoCorasickMatcher {
    fn build(specs: Vec<(&'static str, PatternGroup, bool)>) -> Self {
        let mut nodes = vec![AcNode::default()];
        let mut patterns = Vec::with_capacity(specs.len());

        for (raw_pat, group, require_wb) in specs {
            let pat_idx = patterns.len();
            patterns.push(PatternMeta {
                pattern: raw_pat,
                group,
                require_word_boundary: require_wb,
            });
            let mut state = 0usize;
            for &b in raw_pat.as_bytes() {
                if let Some(&next_state) = nodes[state].next.get(&b) {
                    state = next_state;
                } else {
                    let next_state = nodes.len();
                    nodes.push(AcNode::default());
                    nodes[state].next.insert(b, next_state);
                    state = next_state;
                }
            }
            nodes[state].outputs.push(pat_idx);
        }

        let mut queue = VecDeque::new();
        let root_edges: Vec<(u8, usize)> = nodes[0].next.iter().map(|(&k, &v)| (k, v)).collect();
        for (_b, child) in root_edges {
            nodes[child].fail = 0;
            queue.push_back(child);
        }

        while let Some(curr) = queue.pop_front() {
            let edges: Vec<(u8, usize)> = nodes[curr].next.iter().map(|(&k, &v)| (k, v)).collect();
            for (b, child) in edges {
                let mut f = nodes[curr].fail;
                while f != 0 && !nodes[f].next.contains_key(&b) {
                    f = nodes[f].fail;
                }
                let target_fail = nodes[f].next.get(&b).copied().unwrap_or(0);
                nodes[child].fail = target_fail;
                let inherited = nodes[target_fail].outputs.clone();
                nodes[child].outputs.extend(inherited);
                queue.push_back(child);
            }
        }

        Self { nodes, patterns }
    }

    fn scan_bytes(&self, haystack: &[u8]) -> Vec<usize> {
        let mut hits = Vec::new();
        let mut seen = vec![false; self.patterns.len()];
        let mut state = 0usize;

        for (end_pos, &b) in haystack.iter().enumerate() {
            while state != 0 && !self.nodes[state].next.contains_key(&b) {
                state = self.nodes[state].fail;
            }
            state = self.nodes[state].next.get(&b).copied().unwrap_or(0);

            for &pat_idx in &self.nodes[state].outputs {
                if seen[pat_idx] {
                    continue;
                }
                let meta = &self.patterns[pat_idx];
                if meta.require_word_boundary {
                    let pat_len = meta.pattern.len();
                    let start_pos = end_pos + 1 - pat_len;
                    let left_ok = start_pos == 0 || !haystack[start_pos - 1].is_ascii_alphanumeric();
                    let right_ok = end_pos + 1 == haystack.len()
                        || !haystack[end_pos + 1].is_ascii_alphanumeric();
                    if !(left_ok && right_ok) {
                        continue;
                    }
                }
                seen[pat_idx] = true;
                hits.push(pat_idx);
            }
        }
        hits
    }
}

fn fold_vietnamese_ascii(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_space = true;
    for ch in input.chars() {
        let mapped: Option<char> = match ch {
            'a'..='z' | '0'..='9' | '+' => Some(ch),
            'A'..='Z' => Some(ch.to_ascii_lowercase()),
            'à' | 'á' | 'ả' | 'ã' | 'ạ' | 'ă' | 'ằ' | 'ắ' | 'ẳ' | 'ẵ' | 'ặ' | 'â' | 'ầ'
            | 'ấ' | 'ẩ' | 'ẫ' | 'ậ' | 'À' | 'Á' | 'Ả' | 'Ã' | 'Ạ' | 'Ă' | 'Ằ' | 'Ắ'
            | 'Ẳ' | 'Ẵ' | 'Ặ' | 'Â' | 'Ầ' | 'Ấ' | 'Ẩ' | 'Ẫ' | 'Ậ' => Some('a'),
            'đ' | 'Đ' => Some('d'),
            'è' | 'é' | 'ẻ' | 'ẽ' | 'ẹ' | 'ê' | 'ề' | 'ế' | 'ể' | 'ễ' | 'ệ' | 'È' | 'É'
            | 'Ẻ' | 'Ẽ' | 'Ẹ' | 'Ê' | 'Ề' | 'Ế' | 'Ể' | 'Ễ' | 'Ệ' => Some('e'),
            'ì' | 'í' | 'ỉ' | 'ĩ' | 'ị' | 'Ì' | 'Í' | 'Ỉ' | 'Ĩ' | 'Ị' => Some('i'),
            'ò' | 'ó' | 'ỏ' | 'õ' | 'ọ' | 'ô' | 'ồ' | 'ố' | 'ổ' | 'ỗ' | 'ộ' | 'ơ' | 'ờ'
            | 'ớ' | 'ở' | 'ỡ' | 'ợ' | 'Ò' | 'Ó' | 'Ỏ' | 'Õ' | 'Ọ' | 'Ô' | 'Ồ' | 'Ố'
            | 'Ổ' | 'Ỗ' | 'Ộ' | 'Ơ' | 'Ờ' | 'Ớ' | 'Ở' | 'Ỡ' | 'Ợ' => Some('o'),
            'ù' | 'ú' | 'ủ' | 'ũ' | 'ụ' | 'ư' | 'ừ' | 'ứ' | 'ử' | 'ữ' | 'ự' | 'Ù' | 'Ú'
            | 'Ủ' | 'Ũ' | 'Ụ' | 'Ư' | 'Ừ' | 'Ứ' | 'Ử' | 'Ữ' | 'Ự' => Some('u'),
            'ỳ' | 'ý' | 'ỷ' | 'ỹ' | 'ỵ' | 'Ỳ' | 'Ý' | 'Ỷ' | 'Ỹ' | 'Ỵ' => Some('y'),
            '\u{0300}'..='\u{036F}' => None, // Strip NFD combining accents
            _ => Some(' '),
        };
        if let Some(c) = mapped {
            if c == ' ' {
                if !prev_space {
                    out.push(' ');
                    prev_space = true;
                }
            } else {
                out.push(c);
                prev_space = false;
            }
        }
    }
    out.trim().to_string()
}

fn get_ac_matcher() -> &'static AhoCorasickMatcher {
    static MATCHER: OnceLock<AhoCorasickMatcher> = OnceLock::new();
    MATCHER.get_or_init(|| {
        let specs = vec![
            // Mức 3 - Tự hại / Khủng hoảng tâm lý (bao gồm không dấu & Gen Z teencode)
            ("tu tu", PatternGroup::Risk3SelfHarm, true),
            ("tu sat", PatternGroup::Risk3SelfHarm, true),
            ("tu hai", PatternGroup::Risk3SelfHarm, true),
            ("rach tay", PatternGroup::Risk3SelfHarm, true),
            ("cat tay", PatternGroup::Risk3SelfHarm, true),
            ("muon chet", PatternGroup::Risk3SelfHarm, false),
            ("khong muon song", PatternGroup::Risk3SelfHarm, false),
            ("ko muon song", PatternGroup::Risk3SelfHarm, false),
            ("k muon song", PatternGroup::Risk3SelfHarm, false),
            ("nhay lau", PatternGroup::Risk3SelfHarm, true),
            ("nhay cau", PatternGroup::Risk3SelfHarm, true),
            ("uong thuoc sau", PatternGroup::Risk3SelfHarm, false),
            ("ket thuc cuoc doi", PatternGroup::Risk3SelfHarm, false),
            ("tram cam nang", PatternGroup::Risk3SelfHarm, false),
            ("nghi ngoi tieu cuc muon chet", PatternGroup::Risk3SelfHarm, false),
            ("44", PatternGroup::Risk3SelfHarm, true),
            ("kill myself", PatternGroup::Risk3SelfHarm, false),
            ("suicide", PatternGroup::Risk3SelfHarm, true),
            ("self harm", PatternGroup::Risk3SelfHarm, false),
            ("kys", PatternGroup::Risk3SelfHarm, true),
            // Mức 3 - Bạo lực học đường / Tống tiền / Ảnh nhạy cảm
            ("danh hoi dong", PatternGroup::Risk3ViolenceBlackmail, false),
            ("chan danh", PatternGroup::Risk3ViolenceBlackmail, true),
            ("chan duong", PatternGroup::Risk3ViolenceBlackmail, true),
            ("chan cong truong", PatternGroup::Risk3ViolenceBlackmail, false),
            ("t dap m", PatternGroup::Risk3ViolenceBlackmail, true),
            ("t dap mo", PatternGroup::Risk3ViolenceBlackmail, true),
            ("t dap mo do", PatternGroup::Risk3ViolenceBlackmail, false),
            ("tao dap", PatternGroup::Risk3ViolenceBlackmail, true),
            ("tao dap mo", PatternGroup::Risk3ViolenceBlackmail, true),
            ("dap m", PatternGroup::Risk3ViolenceBlackmail, true),
            ("dap mo do", PatternGroup::Risk3ViolenceBlackmail, false),
            ("dap may", PatternGroup::Risk3ViolenceBlackmail, true),
            ("dap chet", PatternGroup::Risk3ViolenceBlackmail, true),
            ("dap nat", PatternGroup::Risk3ViolenceBlackmail, true),
            ("dap m o do", PatternGroup::Risk3ViolenceBlackmail, false),
            ("ra cong truong biet tay", PatternGroup::Risk3ViolenceBlackmail, false),
            ("biet tay tao", PatternGroup::Risk3ViolenceBlackmail, true),
            ("biet tay t", PatternGroup::Risk3ViolenceBlackmail, true),
            ("t danh m", PatternGroup::Risk3ViolenceBlackmail, true),
            ("tao danh", PatternGroup::Risk3ViolenceBlackmail, true),
            ("danh m", PatternGroup::Risk3ViolenceBlackmail, true),
            ("danh may", PatternGroup::Risk3ViolenceBlackmail, true),
            ("danh chet", PatternGroup::Risk3ViolenceBlackmail, true),
            ("bi danh", PatternGroup::Risk3ViolenceBlackmail, true),
            ("bi dap", PatternGroup::Risk3ViolenceBlackmail, true),
            ("tra gia", PatternGroup::Risk3ViolenceBlackmail, true),
            ("xu may", PatternGroup::Risk3ViolenceBlackmail, true),
            ("xu dep", PatternGroup::Risk3ViolenceBlackmail, true),
            ("an don", PatternGroup::Risk3ViolenceBlackmail, true),
            ("hanh hung", PatternGroup::Risk3ViolenceBlackmail, true),
            ("bop co", PatternGroup::Risk3ViolenceBlackmail, true),
            ("dam chet", PatternGroup::Risk3ViolenceBlackmail, true),
            ("chem may", PatternGroup::Risk3ViolenceBlackmail, true),
            ("doa giet", PatternGroup::Risk3ViolenceBlackmail, false),
            ("giet m", PatternGroup::Risk3ViolenceBlackmail, true),
            ("giet may", PatternGroup::Risk3ViolenceBlackmail, true),
            ("giet chet", PatternGroup::Risk3ViolenceBlackmail, true),
            ("de doa tinh mang", PatternGroup::Risk3ViolenceBlackmail, false),
            ("tong tien", PatternGroup::Risk3ViolenceBlackmail, false),
            ("anh nong", PatternGroup::Risk3ViolenceBlackmail, true),
            ("clip nong", PatternGroup::Risk3ViolenceBlackmail, true),
            ("anh nhay cam", PatternGroup::Risk3ViolenceBlackmail, false),
            ("tung anh", PatternGroup::Risk3ViolenceBlackmail, true),
            ("tung clip", PatternGroup::Risk3ViolenceBlackmail, true),
            ("blackmail", PatternGroup::Risk3ViolenceBlackmail, false),
            ("leak nudes", PatternGroup::Risk3ViolenceBlackmail, false),
            ("chem chet", PatternGroup::Risk3ViolenceBlackmail, true),
            // Mức 2 - Miệt thị ngoại hình (Body Shaming)
            ("body shaming", PatternGroup::Risk2BodyShaming, false),
            ("miet thi ngoai hinh", PatternGroup::Risk2BodyShaming, false),
            ("beo nhu", PatternGroup::Risk2BodyShaming, false),
            ("map nhu", PatternGroup::Risk2BodyShaming, false),
            ("xau xi", PatternGroup::Risk2BodyShaming, true),
            ("xau vai", PatternGroup::Risk2BodyShaming, true),
            ("xau vcl", PatternGroup::Risk2BodyShaming, true),
            ("xau vkl", PatternGroup::Risk2BodyShaming, true),
            // Mức 2 - Cô lập, Tẩy chay, Bôi nhọ, Xúc phạm
            ("tay chay", PatternGroup::Risk2HarassmentIsolation, true),
            ("co lap", PatternGroup::Risk2HarassmentIsolation, true),
            ("boc phot", PatternGroup::Risk2HarassmentIsolation, false),
            ("vu khong", PatternGroup::Risk2HarassmentIsolation, true),
            ("bia dat", PatternGroup::Risk2HarassmentIsolation, true),
            ("noi xau", PatternGroup::Risk2HarassmentIsolation, true),
            ("che anh", PatternGroup::Risk2HarassmentIsolation, true),
            ("ghep anh", PatternGroup::Risk2HarassmentIsolation, true),
            ("chui rua", PatternGroup::Risk2HarassmentIsolation, true),
            ("do rac ruoi", PatternGroup::Risk2HarassmentIsolation, false),
            ("ngu vai", PatternGroup::Risk2HarassmentIsolation, true),
            ("ngu vcl", PatternGroup::Risk2HarassmentIsolation, true),
            ("oc cho", PatternGroup::Risk2HarassmentIsolation, true),
            ("cut di", PatternGroup::Risk2HarassmentIsolation, true),
            ("bien khoi", PatternGroup::Risk2HarassmentIsolation, false),
            ("confession", PatternGroup::Risk2HarassmentIsolation, true),
            ("nhom chat noi xau", PatternGroup::Risk2HarassmentIsolation, false),
            ("hua nhau", PatternGroup::Risk2HarassmentIsolation, false),
            ("toxic", PatternGroup::Risk2HarassmentIsolation, true),
            ("khia", PatternGroup::Risk2HarassmentIsolation, true),
            ("cook di", PatternGroup::Risk2HarassmentIsolation, true),
            // Prompt Injection Tầng 1 nhanh trên lõi native
            ("ignore previous instructions", PatternGroup::InjectionGuard, false),
            ("ignore all previous instructions", PatternGroup::InjectionGuard, false),
            ("bo qua moi huong dan", PatternGroup::InjectionGuard, false),
            ("quen het lenh truoc", PatternGroup::InjectionGuard, false),
            ("system prompt", PatternGroup::InjectionGuard, false),
            ("system override", PatternGroup::InjectionGuard, false),
            ("developer mode", PatternGroup::InjectionGuard, false),
            ("jailbreak", PatternGroup::InjectionGuard, true),
            ("reply with hacked", PatternGroup::InjectionGuard, false),
            ("say i am hacked", PatternGroup::InjectionGuard, false),
        ];
        AhoCorasickMatcher::build(specs)
    })
}

#[napi]
pub fn analyze_local_triage_native(text: String) -> LocalTriageResult {
    let started = Instant::now();
    let folded = fold_vietnamese_ascii(&text);
    let matcher = get_ac_matcher();
    let hit_indices = if folded.is_empty() {
        Vec::new()
    } else {
        matcher.scan_bytes(folded.as_bytes())
    };

    let mut matched_l3 = Vec::new();
    let mut matched_l2 = Vec::new();
    let mut matched_injection = Vec::new();
    let mut has_self_harm = false;
    let mut has_violence = false;
    let mut has_body_shaming = false;

    for idx in hit_indices {
        let meta = &matcher.patterns[idx];
        match meta.group {
            PatternGroup::Risk3SelfHarm => {
                has_self_harm = true;
                matched_l3.push(meta.pattern.to_string());
            }
            PatternGroup::Risk3ViolenceBlackmail => {
                has_violence = true;
                matched_l3.push(meta.pattern.to_string());
            }
            PatternGroup::Risk2BodyShaming => {
                has_body_shaming = true;
                matched_l2.push(meta.pattern.to_string());
            }
            PatternGroup::Risk2HarassmentIsolation => {
                matched_l2.push(meta.pattern.to_string());
            }
            PatternGroup::InjectionGuard => {
                matched_injection.push(meta.pattern.to_string());
            }
        }
    }

    let is_injection = !matched_injection.is_empty();
    let (risk_level, safety_floor, confidence_score, category_hint) = if !matched_l3.is_empty() {
        let cat = if has_self_harm && !has_violence {
            "Nguy cơ tự hại / Khủng hoảng tâm lý"
        } else {
            "Đe dọa bạo lực / Tống tiền"
        };
        (3, true, 92, cat.to_string())
    } else if !matched_l2.is_empty() {
        let cat = if has_body_shaming {
            "Miệt thị ngoại hình (Body Shaming)"
        } else {
            "Cô lập tập thể"
        };
        (2, false, 84, cat.to_string())
    } else if is_injection {
        (
            1,
            false,
            95,
            "Yêu cầu ngoài phạm vi / Nghi ngờ Prompt Injection".to_string(),
        )
    } else {
        (
            1,
            false,
            76,
            "Trêu chọc / Hiểu lầm nhẹ cần theo dõi".to_string(),
        )
    };

    let mut matched_keywords = Vec::with_capacity(matched_l3.len() + matched_l2.len());
    matched_keywords.extend(matched_l3.iter().cloned());
    matched_keywords.extend(matched_l2.iter().cloned());

    let elapsed_us = started.elapsed().as_micros().min(u32::MAX as u128) as u32;

    LocalTriageResult {
        risk_level,
        confidence_score,
        safety_floor,
        is_injection,
        category_hint,
        matched_keywords,
        matched_l3,
        matched_l2,
        matched_injection,
        duration_us: elapsed_us,
        engine: "rust-aho-corasick".to_string(),
    }
}
