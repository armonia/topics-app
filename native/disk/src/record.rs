//! What a round leaves on disk of each folder, so the next one reads only what
//! changed: one file per root, folders in the order they are walked.
//!
//! Both rounds walk in the same order (children by name), so the earlier file is
//! read once, front to back, beside the new one being written: no folder is ever
//! held in memory for longer than it takes to weigh it.

use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};

use crate::{Listing, Shared, Sub};

const MAGIC: &[u8] = b"topics-disk-folders-1\n";
/// No name or count of one folder comes close: past this the file is damaged.
const MOST: u64 = 1 << 26;

/// Where the folders of `root` are kept under `dir`.
pub(crate) fn file_of(dir: &Path, root: &Path) -> PathBuf {
    // FNV-1a: the same on every build, unlike the standard hasher.
    let hash = encode(root.as_os_str())
        .iter()
        .fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3));
    dir.join(format!("{hash:016x}.folders"))
}

#[cfg(unix)]
pub(crate) fn encode(name: &OsStr) -> Vec<u8> {
    std::os::unix::ffi::OsStrExt::as_bytes(name).to_vec()
}

#[cfg(unix)]
pub(crate) fn decode(bytes: Vec<u8>) -> OsString {
    std::os::unix::ffi::OsStringExt::from_vec(bytes)
}

/// UTF-16 as Windows gives it, which is not always valid Unicode.
#[cfg(windows)]
pub(crate) fn encode(name: &OsStr) -> Vec<u8> {
    std::os::windows::ffi::OsStrExt::encode_wide(name).flat_map(u16::to_le_bytes).collect()
}

#[cfg(windows)]
pub(crate) fn decode(bytes: Vec<u8>) -> OsString {
    let wide: Vec<u16> = bytes.chunks_exact(2).map(|p| u16::from_le_bytes([p[0], p[1]])).collect();
    std::os::windows::ffi::OsStringExt::from_wide(&wide)
}

pub(crate) fn put(out: &mut impl Write, mut n: u64) -> io::Result<()> {
    loop {
        let byte = (n & 0x7f) as u8;
        n >>= 7;
        if n == 0 {
            return out.write_all(&[byte]);
        }
        out.write_all(&[byte | 0x80])?;
    }
}

pub(crate) fn get(from: &mut impl Read) -> io::Result<u64> {
    let mut n = 0u64;
    for shift in (0..64).step_by(7) {
        let mut byte = [0u8];
        from.read_exact(&mut byte)?;
        n |= u64::from(byte[0] & 0x7f) << shift;
        if byte[0] < 0x80 {
            return Ok(n);
        }
    }
    Err(damaged())
}

fn damaged() -> io::Error {
    io::Error::from(io::ErrorKind::InvalidData)
}

pub(crate) fn put_name(out: &mut impl Write, name: &OsStr) -> io::Result<()> {
    let bytes = encode(name);
    put(out, bytes.len() as u64)?;
    out.write_all(&bytes)
}

pub(crate) fn get_name(from: &mut impl Read) -> io::Result<OsString> {
    let length = get_count(from)?;
    let mut bytes = vec![0u8; length];
    from.read_exact(&mut bytes)?;
    Ok(decode(bytes))
}

fn get_count(from: &mut impl Read) -> io::Result<usize> {
    match get(from)? {
        n if n <= MOST => Ok(n as usize),
        _ => Err(damaged()),
    }
}

/// The new file, beside the earlier one until the whole root is walked.
pub(crate) struct Writer {
    out: Option<BufWriter<File>>,
    part: PathBuf,
    done: PathBuf,
}

impl Writer {
    pub(crate) fn create(dir: &Path, root: &Path) -> Option<Writer> {
        std::fs::create_dir_all(dir).ok()?;
        let done = file_of(dir, root);
        let part = done.with_extension("part");
        let mut out = BufWriter::new(File::create(&part).ok()?);
        out.write_all(MAGIC).ok()?;
        put_name(&mut out, root.as_os_str()).ok()?;
        Some(Writer { out: Some(out), part, done })
    }

    /// A file that cannot be written whole is given up: the next round reads the disk.
    pub(crate) fn folder(&mut self, level: usize, name: &OsStr, listing: &Listing) {
        let failed = self.out.as_mut().is_some_and(|out| write_folder(out, level, name, listing).is_err());
        if failed {
            self.out = None;
        }
    }

    pub(crate) fn finish(mut self) {
        let whole = self.out.take().is_some_and(|mut out| out.flush().is_ok());
        // What stayed in place would be older than the marks this round uses up.
        if !whole || std::fs::rename(&self.part, &self.done).is_err() {
            let _ = std::fs::remove_file(&self.done);
        }
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        self.out = None;
        // Gone already when the walk finished.
        let _ = std::fs::remove_file(&self.part);
    }
}

fn write_folder(out: &mut impl Write, level: usize, name: &OsStr, listing: &Listing) -> io::Result<()> {
    put(out, level as u64)?;
    put_name(out, name)?;
    for n in [listing.bytes, listing.reclaim, listing.files, listing.named as u64] {
        put(out, n)?;
    }
    put(out, listing.heaviest.len() as u64)?;
    for (name, bytes, reclaim) in &listing.heaviest {
        put_name(out, name)?;
        put(out, *bytes)?;
        put(out, *reclaim)?;
    }
    put(out, listing.shared.len() as u64)?;
    for file in &listing.shared {
        // An empty name is no name: no file has one.
        put_name(out, file.name.as_deref().unwrap_or_default())?;
        for n in [file.id.0, file.id.1, file.bytes, file.reclaim, file.own, file.links] {
            put(out, n)?;
        }
    }
    put(out, listing.dirs.len() as u64)?;
    for sub in &listing.dirs {
        put_name(out, &sub.name)?;
        put(out, sub.bytes)?;
        put(out, sub.reclaim)?;
    }
    Ok(())
}

fn read_folder(from: &mut impl Read) -> io::Result<Listing> {
    let mut listing = Listing { bytes: get(from)?, reclaim: get(from)?, files: get(from)?, named: get_count(from)?, ..Listing::default() };
    for _ in 0..get_count(from)? {
        listing.heaviest.push((get_name(from)?, get(from)?, get(from)?));
    }
    for _ in 0..get_count(from)? {
        let name = get_name(from)?;
        listing.shared.push(Shared {
            name: (!name.is_empty()).then_some(name),
            id: (get(from)?, get(from)?),
            bytes: get(from)?,
            reclaim: get(from)?,
            own: get(from)?,
            links: get(from)?,
        });
    }
    for _ in 0..get_count(from)? {
        listing.dirs.push(Sub { name: get_name(from)?, bytes: get(from)?, reclaim: get(from)? });
    }
    Ok(listing)
}

/// The earlier file, one folder ahead.
pub(crate) struct Reader {
    from: BufReader<File>,
    next: Option<(usize, OsString, Listing)>,
}

impl Reader {
    pub(crate) fn open(dir: &Path, root: &Path) -> Option<Reader> {
        let mut from = BufReader::new(File::open(file_of(dir, root)).ok()?);
        let mut magic = [0u8; MAGIC.len()];
        from.read_exact(&mut magic).ok()?;
        if magic != MAGIC || get_name(&mut from).ok()? != root.as_os_str() {
            return None;
        }
        let mut reader = Reader { from, next: None };
        reader.advance();
        Some(reader)
    }

    /// The end of the file, or a damaged one: nothing more is known.
    fn advance(&mut self) {
        let from = &mut self.from;
        let mut record = || -> io::Result<_> { Ok((get_count(from)?, get_name(from)?, read_folder(from)?)) };
        self.next = record().ok();
    }

    /// What `name`, at `level` under the folder being walked, held. Asked in walk
    /// order; what the walk has passed by is dropped.
    pub(crate) fn take(&mut self, level: usize, name: &OsStr) -> Option<Listing> {
        while self.next.as_ref().is_some_and(|(at, known, _)| *at > level || (*at == level && known.as_os_str() < name)) {
            self.advance();
        }
        if !self.next.as_ref().is_some_and(|(at, known, _)| *at == level && known == name) {
            return None;
        }
        let (_, _, listing) = self.next.take()?;
        self.advance();
        Some(listing)
    }
}
