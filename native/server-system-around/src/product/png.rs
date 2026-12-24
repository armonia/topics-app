//! Minimal PNG reader and writer (`server/lib/png-pixels.ts`): 8-bit gray,
//! gray+alpha, RGB and RGBA, not interlaced.

use std::io::{Read, Write};

#[derive(Debug, PartialEq)]
pub struct Raster {
    pub width: u32,
    pub height: u32,
    /// RGBA, 4 bytes per pixel, row-major.
    pub data: Vec<u8>,
}

const SIGNATURE: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/// A screenshot is far below this; a header asking for more is refused instead
/// of being allocated.
const MAX_PIXEL_BYTES: u64 = 512 * 1024 * 1024;

fn be32(b: &[u8], at: usize) -> Result<u32, String> {
    b.get(at..at + 4)
        .and_then(|s| s.try_into().ok())
        .map(u32::from_be_bytes)
        .ok_or_else(|| "truncated PNG chunk".to_string())
}

pub fn decode_png(buf: &[u8]) -> Result<Raster, String> {
    if buf.len() < 8 || buf[..8] != SIGNATURE {
        return Err("not a PNG".into());
    }
    let (mut pos, mut width, mut height, mut color) = (8usize, 0u32, 0u32, None::<u8>);
    let mut idat = Vec::new();
    while pos + 8 <= buf.len() {
        let len = be32(buf, pos)? as usize;
        let kind = &buf[pos + 4..pos + 8];
        let body = &buf[pos + 8..buf.len().min(pos.saturating_add(8).saturating_add(len))];
        if kind == b"IHDR" {
            width = be32(body, 0)?;
            height = be32(body, 4)?;
            if body.get(8) != Some(&8) {
                return Err("only 8-bit PNG is supported".into());
            }
            color = body.get(9).copied();
            if body.get(12) != Some(&0) {
                return Err("interlaced PNG is not supported".into());
            }
        } else if kind == b"IDAT" {
            idat.extend_from_slice(body);
        } else if kind == b"IEND" {
            break;
        }
        pos = pos.saturating_add(12).saturating_add(len);
    }
    let channels = match color {
        Some(0) => 1usize,
        Some(2) => 3,
        Some(4) => 2,
        Some(6) => 4,
        _ => return Err("unsupported PNG".into()),
    };
    if width == 0 || height == 0 {
        return Err("unsupported PNG".into());
    }
    let bytes = u64::from(width).checked_mul(u64::from(height)).and_then(|p| p.checked_mul(4));
    if bytes.is_none_or(|b| b > MAX_PIXEL_BYTES) {
        return Err("PNG too large".into());
    }
    let (w, h) = (width as usize, height as usize);
    let stride = w * channels;
    let mut raw = Vec::new();
    // Only what the picture needs is inflated; the rest of a bomb is left alone.
    flate2::read::ZlibDecoder::new(idat.as_slice())
        .take(((stride + 1) * h) as u64)
        .read_to_end(&mut raw)
        .map_err(|e| e.to_string())?;
    let at = |i: usize| raw.get(i).copied().unwrap_or(0);
    let mut out = vec![0u8; w * h * 4];
    let mut prev = vec![0u8; stride];
    let mut cur = vec![0u8; stride];
    for y in 0..h {
        let base = y * (stride + 1);
        let filter = at(base);
        for i in 0..stride {
            let x = u32::from(at(base + 1 + i));
            let a = if i >= channels { u32::from(cur[i - channels]) } else { 0 };
            let b = u32::from(prev[i]);
            let c = if i >= channels { u32::from(prev[i - channels]) } else { 0 };
            let v = match filter {
                0 => x,
                1 => x + a,
                2 => x + b,
                3 => x + ((a + b) >> 1),
                _ => {
                    let p = a as i32 + b as i32 - c as i32;
                    let (pa, pb, pc) = ((p - a as i32).abs(), (p - b as i32).abs(), (p - c as i32).abs());
                    x + if pa <= pb && pa <= pc { a } else if pb <= pc { b } else { c }
                }
            };
            cur[i] = v as u8;
        }
        for px in 0..w {
            let o = (y * w + px) * 4;
            let s = px * channels;
            let pixel = if channels < 3 {
                [cur[s], cur[s], cur[s], if channels == 2 { cur[s + 1] } else { 255 }]
            } else {
                [cur[s], cur[s + 1], cur[s + 2], if channels == 4 { cur[s + 3] } else { 255 }]
            };
            out[o..o + 4].copy_from_slice(&pixel);
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    Ok(Raster { width, height, data: out })
}

fn chunk(out: &mut Vec<u8>, kind: &[u8; 4], body: &[u8]) {
    out.extend_from_slice(&(body.len() as u32).to_be_bytes());
    let mut crc = flate2::Crc::new();
    crc.update(kind);
    crc.update(body);
    out.extend_from_slice(kind);
    out.extend_from_slice(body);
    out.extend_from_slice(&crc.sum().to_be_bytes());
}

pub fn encode_png(r: &Raster) -> Result<Vec<u8>, String> {
    let stride = r.width as usize * 4;
    if stride.checked_mul(r.height as usize) != Some(r.data.len()) {
        return Err("raster size does not match its dimensions".into());
    }
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&r.width.to_be_bytes());
    ihdr.extend_from_slice(&r.height.to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
    let mut zlib = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    for y in 0..r.height as usize {
        zlib.write_all(&[0]).map_err(|e| e.to_string())?;
        zlib.write_all(&r.data[y * stride..(y + 1) * stride]).map_err(|e| e.to_string())?;
    }
    let compressed = zlib.finish().map_err(|e| e.to_string())?;
    let mut out = SIGNATURE.to_vec();
    chunk(&mut out, b"IHDR", &ihdr);
    chunk(&mut out, b"IDAT", &compressed);
    chunk(&mut out, b"IEND", &[]);
    Ok(out)
}
