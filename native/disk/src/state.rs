//! What each folder of a root held, on disk, so that no round keeps it in memory.
//!
//! One file per root, the folders depth first: a folder is `ENTER`, its name, its
//! listing, then its sub folders in the order the walk takes them, then `LEAVE`.
//! Numbers are LEB128. A file that does not read as that is treated as absent.

use crate::{Item, Listing, Shared};
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

const MAGIC: &[u8; 4] = b"tdr1";
const ENTER: u8 = 1;
const LEAVE: u8 = 0;
/// No name is longer, on any system.
const LONGEST_NAME: u64 = 64 * 1024;

/// FNV-1a: the same number for the same path in every process and every run.
/// By component, so a trailing separator in an event changes nothing.
pub(crate) fn hash(path: &Path) -> u64 {
    path.components()
        .flat_map(|part| part.as_os_str().as_encoded_bytes().iter().copied().chain([0]))
        .fold(0xcbf2_9ce4_8422_2325, |h, b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3))
}

/// Removes a root's state that no longer says what is on disk: the next round reads it whole.
pub(crate) fn lost(dir: &Path, root: &Path, error: &io::Error) {
    eprintln!("disk state not saved: {error}");
    let _ = std::fs::remove_file(file_of(dir, root));
}

fn file_of(dir: &Path, root: &Path) -> PathBuf {
    dir.join(format!("{:016x}.folders", hash(root)))
}

/// Puts what a round that began at `since` and was cut had read of a root in place
/// of its state. False when that round never reached it.
pub(crate) fn resume(dir: &Path, root: &Path, since: SystemTime) -> bool {
    let done = file_of(dir, root);
    let writing = done.with_extension("writing");
    let length = |file: &Path| std::fs::metadata(file).ok().filter(|m| m.modified().is_ok_and(|at| at >= since)).map(|m| m.len());
    let (kept, cut) = (length(&done), length(&writing));
    // Cut again while it went over what was already read, a round leaves less than it was given.
    (cut > kept && std::fs::rename(&writing, &done).is_ok()) || kept.is_some()
}

/// Drops the files of roots that are no longer weighed, and what a stopped round left.
pub(crate) fn prune<'a>(dir: &Path, roots: impl Iterator<Item = &'a Path>) {
    let kept: Vec<PathBuf> = roots.map(|r| file_of(dir, r)).collect();
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for path in entries.flatten().map(|e| e.path()) {
        let ours = path.extension().is_some_and(|x| x == "folders" || x == "writing");
        if ours && !kept.contains(&path) {
            let _ = std::fs::remove_file(path);
        }
    }
}

#[cfg(unix)]
fn name_bytes(name: &OsStr) -> Vec<u8> {
    use std::os::unix::ffi::OsStrExt;
    name.as_bytes().to_vec()
}

#[cfg(unix)]
fn name_from(bytes: Vec<u8>) -> OsString {
    use std::os::unix::ffi::OsStringExt;
    OsString::from_vec(bytes)
}

#[cfg(windows)]
fn name_bytes(name: &OsStr) -> Vec<u8> {
    use std::os::windows::ffi::OsStrExt;
    name.encode_wide().flat_map(u16::to_le_bytes).collect()
}

#[cfg(windows)]
fn name_from(bytes: Vec<u8>) -> OsString {
    use std::os::windows::ffi::OsStringExt;
    let wide: Vec<u16> = bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    OsString::from_wide(&wide)
}

pub(crate) struct Writer {
    out: BufWriter<File>,
    writing: PathBuf,
    done: PathBuf,
}

impl Writer {
    pub(crate) fn create(dir: &Path, root: &Path) -> io::Result<Self> {
        std::fs::create_dir_all(dir)?;
        let done = file_of(dir, root);
        let writing = done.with_extension("writing");
        let mut out = BufWriter::new(File::create(&writing)?);
        out.write_all(MAGIC)?;
        Ok(Writer { out, writing, done })
    }

    fn number(&mut self, mut n: u64) -> io::Result<()> {
        let mut bytes = [0u8; 10];
        let mut length = 0;
        loop {
            bytes[length] = (n & 0x7f) as u8 | if n > 0x7f { 0x80 } else { 0 };
            length += 1;
            n >>= 7;
            if n == 0 {
                return self.out.write_all(&bytes[..length]);
            }
        }
    }

    fn name(&mut self, name: &OsStr) -> io::Result<()> {
        let bytes = name_bytes(name);
        self.number(bytes.len() as u64)?;
        self.out.write_all(&bytes)
    }

    fn items(&mut self, items: &[Item]) -> io::Result<()> {
        self.number(items.len() as u64)?;
        for item in items {
            self.name(&item.name)?;
            self.number(item.bytes)?;
            self.number(item.reclaim)?;
        }
        Ok(())
    }

    pub(crate) fn enter(&mut self, name: &OsStr, listing: &Listing) -> io::Result<()> {
        self.out.write_all(&[ENTER])?;
        self.name(name)?;
        for n in [listing.named as u64, listing.bytes, listing.reclaim, listing.files] {
            self.number(n)?;
        }
        self.items(&listing.heaviest)?;
        self.number(listing.shared.len() as u64)?;
        for file in &listing.shared {
            self.number(u64::from(file.name.is_some()))?;
            if let Some(name) = &file.name {
                self.name(name)?;
            }
            for n in [file.id.0, file.id.1, file.bytes, file.reclaim, file.own, file.links] {
                self.number(n)?;
            }
        }
        self.items(&listing.dirs)
    }

    pub(crate) fn leave(&mut self) -> io::Result<()> {
        self.out.write_all(&[LEAVE])
    }

    /// The root was walked whole: this takes the place of the earlier state.
    pub(crate) fn commit(mut self) -> io::Result<()> {
        self.out.flush()?;
        std::fs::rename(&self.writing, &self.done)
    }
}

pub(crate) struct Reader {
    input: BufReader<File>,
    /// A record looked at and not yet taken: `None` is the end of the folder.
    peeked: Option<Option<OsString>>,
}

impl Reader {
    pub(crate) fn open(dir: &Path, root: &Path) -> Option<Self> {
        let mut input = BufReader::new(File::open(file_of(dir, root)).ok()?);
        let mut magic = [0u8; 4];
        input.read_exact(&mut magic).ok()?;
        (&magic == MAGIC).then_some(Reader { input, peeked: None })
    }

    fn byte(&mut self) -> Option<u8> {
        let mut one = [0u8];
        self.input.read_exact(&mut one).ok()?;
        Some(one[0])
    }

    fn number(&mut self) -> Option<u64> {
        let mut n = 0u64;
        for shift in (0..64).step_by(7) {
            let byte = self.byte()?;
            n |= u64::from(byte & 0x7f) << shift;
            if byte & 0x80 == 0 {
                return Some(n);
            }
        }
        None
    }

    fn name(&mut self) -> Option<OsString> {
        let length = self.number().filter(|n| *n <= LONGEST_NAME)?;
        let mut bytes = vec![0; length as usize];
        self.input.read_exact(&mut bytes).ok()?;
        Some(name_from(bytes))
    }

    fn peek(&mut self) -> Option<&Option<OsString>> {
        if self.peeked.is_none() {
            self.peeked = Some(match self.byte()? {
                ENTER => Some(self.name()?),
                LEAVE => None,
                _ => return None,
            });
        }
        self.peeked.as_ref()
    }

    /// Takes the head of the root's record.
    pub(crate) fn enter_root(&mut self) -> bool {
        let found = matches!(self.peek(), Some(Some(_)));
        self.peeked = None;
        found
    }

    /// Among the sub folders of the current one, takes the head of `name`'s record.
    /// Those before it are gone, and are passed over.
    pub(crate) fn child(&mut self, name: &OsStr) -> bool {
        loop {
            match self.peek() {
                Some(Some(found)) if found.as_os_str() < name => {
                    self.peeked = None;
                    if self.listing().is_none() || !self.leave() {
                        return false;
                    }
                }
                Some(Some(found)) if found.as_os_str() == name => {
                    self.peeked = None;
                    return true;
                }
                _ => return false,
            }
        }
    }

    fn items(&mut self) -> Option<Vec<Item>> {
        let mut items = Vec::new();
        for _ in 0..self.number()? {
            items.push(Item { name: self.name()?, bytes: self.number()?, reclaim: self.number()? });
        }
        Some(items)
    }

    /// What follows the head of a record.
    pub(crate) fn listing(&mut self) -> Option<Listing> {
        let named = self.number()? as usize;
        let (bytes, reclaim, files) = (self.number()?, self.number()?, self.number()?);
        let heaviest = self.items()?;
        let mut shared = Vec::new();
        for _ in 0..self.number()? {
            let name = match self.number()? {
                0 => None,
                _ => Some(self.name()?),
            };
            let id = (self.number()?, self.number()?);
            shared.push(Shared { name, id, bytes: self.number()?, reclaim: self.number()?, own: self.number()?, links: self.number()? });
        }
        let dirs = self.items()?;
        Some(Listing { bytes, reclaim, files, heaviest, named, shared, dirs })
    }

    /// Passes over the sub folders left, and the end of the current folder.
    pub(crate) fn leave(&mut self) -> bool {
        let mut depth = 0usize;
        loop {
            let Some(head) = self.peek().map(Option::is_some) else { return false };
            self.peeked = None;
            if head {
                if self.listing().is_none() {
                    return false;
                }
                depth += 1;
            } else if depth == 0 {
                return true;
            } else {
                depth -= 1;
            }
        }
    }
}
