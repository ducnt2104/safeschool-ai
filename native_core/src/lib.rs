use std::cmp::Ordering;
use std::io::Cursor;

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

fn run_preprocess_ocr(bytes: &[u8]) -> Result<PreprocessOcrResult> {
    let (_fmt, decoded) = validate_and_decode_image(bytes, DEFAULT_MAX_BYTES)
        .map_err(|fail| Error::from_reason(fail.message))?;

    // Flatten onto #ffffff first so transparent PNGs with black text compute bright avgLuminance
    // and do NOT falsely trigger darkModeInverted.
    let white_flat = composite_onto_bg(&decoded, [255, 255, 255]);
    let white_luma = rgb_to_luma_vec(&white_flat);
    let avg_luminance = if white_luma.is_empty() {
        255.0
    } else {
        white_luma.iter().map(|&v| v as u64).sum::<u64>() as f64 / white_luma.len() as f64
    };
    let dark_mode_inverted = avg_luminance < 115.0;

    let original_width = decoded.width();
    let original_height = decoded.height();
    let target_width = if original_width > 0 && original_width < 1000 {
        (original_width * 2).min(2000)
    } else if original_width > 2000 {
        2000
    } else {
        original_width
    };
    let target_height = if target_width != original_width && original_width > 0 {
        ((original_height as f64) * (target_width as f64) / (original_width as f64))
            .round()
            .max(1.0) as u32
    } else {
        original_height
    };

    let flattened = if dark_mode_inverted {
        composite_onto_bg(&decoded, [15, 23, 42])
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
    let mut gray = rgb_to_luma_vec(&resized);

    if dark_mode_inverted {
        for px in &mut gray {
            *px = 255 - *px;
        }
    }

    // Normalize contrast (percentile/min-max stretch) + linear(1.18, -12)
    let mut min_v = 255u8;
    let mut max_v = 0u8;
    for &px in &gray {
        if px < min_v {
            min_v = px;
        }
        if px > max_v {
            max_v = px;
        }
    }
    let span = (max_v as f64) - (min_v as f64);
    for px in &mut gray {
        let norm = if span > 1.0 {
            ((*px as f64 - min_v as f64) * 255.0) / span
        } else {
            *px as f64
        };
        let boosted = (norm * 1.18 - 12.0).round().clamp(0.0, 255.0);
        *px = boosted as u8;
    }

    // Light 3x3 unsharp pass for sharper Vietnamese diacritics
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
                let sharp = (center + 0.35 * (center - neighbor_avg))
                    .round()
                    .clamp(0.0, 255.0);
                gray[idx] = sharp as u8;
            }
        }
    }

    let luma_img: image::GrayImage = image::ImageBuffer::from_raw(gw as u32, gh as u32, gray)
        .ok_or_else(|| Error::from_reason("Không thể tạo buffer ảnh xám cho OCR."))?;

    let mut png_out = Vec::with_capacity((gw * gh / 2).max(1024));
    let encoder = PngEncoder::new_with_quality(&mut png_out, CompressionType::Fast, PngFilterType::Sub);
    encoder
        .write_image(
            luma_img.as_raw(),
            gw as u32,
            gh as u32,
            image::ExtendedColorType::L8,
        )
        .map_err(|e| Error::from_reason(format!("Lỗi mã hóa PNG cho OCR: {}", e)))?;

    Ok(PreprocessOcrResult {
        buffer: Buffer::from(png_out),
        dark_mode_inverted,
        original_width,
        processed_width: if target_width > 0 { target_width } else { original_width },
        engine: "rust-native".to_string(),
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

    let mut out: Vec<u8> = Vec::with_capacity(bytes.len().min(512 * 1024).max(4096));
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
            let rgb = composite_onto_bg(&decoded, [255, 255, 255]);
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
