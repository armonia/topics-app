//! The size of a clip, read from its header (`server/lib/clip-shape.ts`): no
//! decoder. The extension does not say what a `.webm` is (a screen recording and a
//! voice note carry the same one); the list of tracks does, and it sits next to
//! the size: `(0, 0)` is sound with no picture, `None` is "could not tell".

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

const NO_PICTURE: (f64, f64) = (0.0, 0.0);
/// Enough for the tracks of a WebM, which come before its frames.
const WEBM_HEAD: usize = 64 * 1024;
/// Boxes looked at in one MP4 file: a real one has a dozen before the answer.
const MAX_BOXES: u32 = 400;

const EBML: u64 = 0x1a45_dfa3;
const SEGMENT: u64 = 0x1853_8067;
const TRACKS: u64 = 0x1654_ae6b;
const TRACK_ENTRY: u64 = 0xae;
const VIDEO: u64 = 0xe0;
const PIXEL_WIDTH: u64 = 0xb0;
const PIXEL_HEIGHT: u64 = 0xba;

fn read_at(file: &mut File, at: u64, length: usize) -> Option<Vec<u8>> {
    file.seek(SeekFrom::Start(at)).ok()?;
    let mut bytes = Vec::new();
    file.take(length as u64).read_to_end(&mut bytes).ok()?;
    Some(bytes)
}

fn number(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0, |all, b| (all << 8) | u64::from(*b))
}

pub fn clip_size(path: &str) -> Option<(f64, f64)> {
    let mut file = File::open(path).ok()?;
    let magic = read_at(&mut file, 0, 4)?;
    if magic.len() == 4 && number(&magic) == EBML {
        webm_size(&read_at(&mut file, 0, WEBM_HEAD)?)
    } else {
        mp4_size(&mut file)
    }
}

/// The elements of `b` between `from` and `to`: id, and where the content starts and ends.
fn elements(b: &[u8], from: usize, to: usize) -> Vec<(u64, usize, usize)> {
    let mut found = Vec::new();
    let (mut at, to) = (from, to.min(b.len()));
    while at < to {
        let id_length = b[at].leading_zeros() as usize + 1;
        if id_length > 4 || at + id_length >= to {
            break;
        }
        let id = number(&b[at..at + id_length]);
        at += id_length;
        let size_length = b[at].leading_zeros() as usize + 1;
        if size_length > 8 || at + size_length > to {
            break;
        }
        let mask = 0xffu8.checked_shr(size_length as u32).unwrap_or(0);
        let mut size = u64::from(b[at] & mask);
        let mut unknown = size == u64::from(mask);
        for byte in &b[at + 1..at + size_length] {
            size = (size << 8) | u64::from(*byte);
            unknown &= *byte == 0xff;
        }
        at += size_length;
        // A live recording does not know the size of its segment: it runs to the end.
        let end = if unknown { to } else { at.saturating_add(size.min(u64::from(u32::MAX)) as usize) };
        found.push((id, at, end));
        at = end;
    }
    found
}

fn webm_size(b: &[u8]) -> Option<(f64, f64)> {
    let of = |id: u64, from: usize, to: usize| elements(b, from, to).into_iter().filter(move |e| e.0 == id);
    for segment in of(SEGMENT, 0, b.len()) {
        if let Some(tracks) = of(TRACKS, segment.1, segment.2).next() {
            if tracks.2 > b.len() {
                return None;
            }
            for track in of(TRACK_ENTRY, tracks.1, tracks.2) {
                if let Some(video) = of(VIDEO, track.1, track.2).next() {
                    let side = |id: u64| of(id, video.1, video.2).next().filter(|e| e.2 <= b.len() && e.2 - e.1 <= 8).map(|e| number(&b[e.1..e.2])).filter(|n| *n > 0);
                    return Some((side(PIXEL_WIDTH)? as f64, side(PIXEL_HEIGHT)? as f64));
                }
            }
            return Some(NO_PICTURE);
        }
    }
    None
}

/// The boxes are walked by position and never loaded: a clip written in one pass
/// has its index after the frames, tens of megabytes in.
fn boxes(file: &mut File, from: u64, to: u64, left: &mut u32) -> Vec<([u8; 4], u64, u64)> {
    let mut found = Vec::new();
    let mut at = from;
    while at < to && *left > 0 {
        *left -= 1;
        let Some(head) = read_at(file, at, 16).filter(|h| h.len() >= 8) else { break };
        let short = number(&head[..4]);
        let wide = short == 1 && head.len() == 16;
        let size = match (wide, short) {
            (true, _) => number(&head[8..16]),
            (false, 0) => to - at,
            (false, n) => n,
        };
        if size < 8 {
            break;
        }
        let kind = [head[4], head[5], head[6], head[7]];
        let end = at.saturating_add(size);
        found.push((kind, at + if wide { 16 } else { 8 }, end));
        at = end;
    }
    found
}

fn mp4_size(file: &mut File) -> Option<(f64, f64)> {
    let mut left = MAX_BOXES;
    let length = file.metadata().ok()?.len();
    let moov = boxes(file, 0, length, &mut left).into_iter().find(|b| &b.0 == b"moov")?;
    let mut tracks = 0;
    for track in boxes(file, moov.1, moov.2, &mut left).into_iter().filter(|b| &b.0 == b"trak") {
        let Some(header) = boxes(file, track.1, track.2, &mut left).into_iter().find(|b| &b.0 == b"tkhd") else { continue };
        tracks += 1;
        let head = read_at(file, header.1, 96)?;
        // Version 1 writes its times and duration in 64 bits.
        let matrix = if head.first() == Some(&1) { 52 } else { 40 };
        let word = |at: usize| head.get(at..at + 4).map(number);
        let (width, height) = (word(matrix + 36)? >> 16, word(matrix + 40)? >> 16);
        if width == 0 || height == 0 {
            continue;
        }
        // Turned by a quarter: a phone films upright and stores it lying down.
        let turned = word(matrix)? == 0 && word(matrix + 16)? == 0;
        let (width, height) = (width as f64, height as f64);
        return Some(if turned { (height, width) } else { (width, height) });
    }
    (tracks > 0).then_some(NO_PICTURE)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// @covers MEDIA-06
    #[test]
    fn the_clips_of_the_repository_measure_as_bun_measures_them() {
        let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/e2e/fixtures/video");
        let of = |name: &str| clip_size(&fixtures.join(name).to_string_lossy());
        assert_eq!(of("clip.webm"), Some((96.0, 64.0)));
        assert_eq!(of("clip-vp9.mp4"), Some((320.0, 180.0)));
        assert_eq!(of("clip-h264.mp4"), Some((320.0, 180.0)));
        assert_eq!(of("voice.webm"), Some((0.0, 0.0)));
        assert_eq!(of("missing.mp4"), None);
        let cut = std::env::temp_dir().join(format!("clip-cut-{}", std::process::id()));
        let whole = std::fs::read(fixtures.join("clip.webm")).expect("fixture");
        std::fs::write(&cut, &whole[..120]).expect("written");
        assert_eq!(clip_size(&cut.to_string_lossy()), None);
        std::fs::write(&cut, vec![0u8; 4096]).expect("written");
        assert_eq!(clip_size(&cut.to_string_lossy()), None, "a box of zero bytes does not hold the walk");
        std::fs::remove_file(cut).expect("removed");
    }
}
