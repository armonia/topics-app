//! Saving a text so that no failure leaves half of it (`server/lib/home-files-save.ts`):
//! the document holds the old text whole or the new one whole.
//!
//! Two ways. On macOS the new text is written in a clone of the file and the two
//! change places in one step of the kernel. Elsewhere the file is written in
//! place, after the old and the new text are both safe on the disk. If the
//! process dies in between, the next opening finds them: the save is finished
//! only when the file is certainly that save cut in half; in any doubt the file
//! stays as it is and the person is told the texts are there to be seen.
//!
//! The caller runs saves and what finishes them one after the other: a save still
//! going on is never taken for one that died.

use std::fs::{self, File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use super::disk::{born_ms, changed_ms, clone_file, exchange_names, identity, mtime_ms, private_dir, random_hex, restrict, version_of, write_private, Home};
use super::{HomeError, Result};
use crate::paths;

const STALE_MS: f64 = 24.0 * 60.0 * 60_000.0;
/// A save writes for a moment: a file changed later than this after it began was changed by somebody else.
const SAVE_MS: f64 = 10_000.0;

fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64() * 1000.0)
}

fn kept_folder(home: &Path) -> Result<PathBuf> {
    Ok(paths::real(home)?.join(".topics").join("unfinished-saves").join(".topics-secrets"))
}

fn number_of(file: &File, real: &Path) -> Result<String> {
    let (dev, ino) = identity(&file.metadata()?, real);
    Ok(format!("{dev}-{ino}"))
}

/// The whole text, on the disk and not only on its way there.
fn put_whole(file: &mut File, bytes: &[u8]) -> std::io::Result<()> {
    file.seek(SeekFrom::Start(0))?;
    file.write_all(bytes)?;
    file.set_len(bytes.len() as u64)?;
    file.sync_all()
}

fn create_private(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    restrict(&mut options, 0o600);
    options.open(path)
}

/// By the exchange. `None` when this file or this disk cannot: nothing has been touched.
fn save_by_exchange(folder: &Path, real: &Path, file: &File, bytes: &[u8]) -> Result<Option<String>> {
    let before = file.metadata()?;
    let aside = folder.join(format!("new-{}", random_hex(8)));
    if super::disk::links(&before) != 1 || !clone_file(real, &aside) {
        return Ok(None);
    }
    let ours = identity(&fs::symlink_metadata(&aside)?, &aside);
    let version = version_of(&before, real);
    let done = (|| {
        let mut options = OpenOptions::new();
        options.read(true).write(true);
        super::disk::no_follow(&mut options);
        let mut clone = options.open(&aside)?;
        // A clone belongs to whoever makes it: a file of somebody else would change hands.
        if !super::disk::same_owner(&clone.metadata()?, &before) {
            return Ok(None);
        }
        put_whole(&mut clone, bytes)?;
        let saved = version_of(&clone.metadata()?, &aside);
        if !exchange_names(&aside, real) {
            return Ok(None);
        }
        // Looked at after the exchange, when nobody can slip in between.
        if version_of(&fs::symlink_metadata(&aside)?, real) != version {
            exchange_names(&aside, real);
            return Err(HomeError::new("changed_on_disk"));
        }
        Ok(Some(saved))
    })();
    // Only our own copy or the very text that was replaced; anything else is somebody's, and stays.
    if let Ok(left) = fs::symlink_metadata(&aside) {
        if identity(&left, &aside) == ours || version_of(&left, real) == version {
            let _ = fs::remove_file(&aside);
        }
    }
    done
}

/// In place, with both texts kept until the new one is whole.
fn save_in_place(kept: &Path, real: &Path, born: f64, file: &mut File, bytes: &[u8]) -> Result<()> {
    private_dir(kept, false)?;
    let ready = (|| -> Result<()> {
        write_private(&kept.join("about.json"), json!({ "path": real, "at": now_ms() as i64, "born": born }).to_string().as_bytes())?;
        put_whole(&mut create_private(&kept.join("after"))?, bytes)?;
        put_whole(&mut create_private(&kept.join("before.part"))?, &fs::read(real)?)?;
        // This name says that both are whole: without it nothing has been touched yet.
        Ok(fs::rename(kept.join("before.part"), kept.join("before"))?)
    })();
    if let Err(error) = ready {
        let _ = fs::remove_dir_all(kept);
        return Err(error);
    }
    if let Err(error) = put_whole(file, bytes) {
        // Refused half way: the old text goes back. If that fails too, both stay kept.
        let back = fs::read(kept.join("before")).and_then(|before| put_whole(file, &before));
        back.map_err(|_| HomeError::new("unfinished_save"))?;
        let _ = fs::remove_dir_all(kept);
        return Err(error.into());
    }
    let _ = fs::remove_dir_all(kept);
    Ok(())
}

/// Copies left by a process that died before its exchange, or right after it.
fn sweep(folder: &Path) {
    let Ok(entries) = fs::read_dir(folder) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if !entry.file_name().to_string_lossy().starts_with("new-") {
            continue;
        }
        if fs::symlink_metadata(&path).is_ok_and(|m| now_ms() - changed_ms(&m).max(mtime_ms(&m)) > STALE_MS) {
            let _ = fs::remove_file(&path);
        }
    }
}

struct Kept {
    dir: PathBuf,
    /// Set when the person has to look at it: the save will not finish by itself.
    aside: Option<String>,
    /// Kept for the very file that is there now, not for one that had its name.
    same: bool,
    at: f64,
}

/// `<dev>-<ino>` and, once put aside, `-aside-<8 hex>`.
fn kept_name(name: &str) -> Option<(&str, Option<&str>)> {
    let (owner, aside) = match name.split_once("-aside-") {
        Some((owner, aside)) if aside.len() == 8 && aside.bytes().all(|b| b.is_ascii_hexdigit()) => (owner, Some(aside)),
        Some(_) => return None,
        None => (name, None),
    };
    let (dev, ino) = owner.split_once('-')?;
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    (digits(dev) && digits(ino)).then_some((owner, aside))
}

/// What is kept for this file, the latest first.
fn kept_of(home: &Path, real: &Path) -> Result<Vec<Kept>> {
    let folder = kept_folder(home)?;
    let Ok(entries) = fs::read_dir(&folder) else { return Ok(Vec::new()) };
    let names: Vec<String> = entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let now = fs::metadata(real)?;
    let (dev, ino) = identity(&now, real);
    let mine = format!("{dev}-{ino}");
    let mut out = Vec::new();
    for name in names {
        let Some((owner, aside)) = kept_name(&name) else { continue };
        let dir = folder.join(&name);
        let about = fs::read(dir.join("about.json")).ok().and_then(|raw| serde_json::from_slice::<Value>(&raw).ok()).unwrap_or_default();
        // Not «equal»: giving a file an older date can move its birth back, never forward.
        let same = owner == mine && !about["born"].as_f64().is_some_and(|born| born_ms(&now) > born);
        if same || about["path"].as_str() == Some(&*real.to_string_lossy()) {
            out.push(Kept { aside: aside.map(str::to_owned), dir, same, at: about["at"].as_f64().unwrap_or(0.0) });
        }
    }
    out.sort_by(|a, b| b.at.total_cmp(&a.at));
    Ok(out)
}

/// Before a file is read: a save of it that did not end must be looked at first.
pub(super) fn refuse_unfinished(home: &Path, real: &Path) -> Result<()> {
    match kept_of(home, real)?.iter().any(|kept| kept.aside.is_none()) {
        true => Err(HomeError::new("unfinished_save")),
        false => Ok(()),
    }
}

/// Is this what our own write leaves when it stops? A piece of the new, the rest
/// of the old, and never shorter than the old.
pub(super) fn is_half_saved(now: &[u8], before: &[u8], after: &[u8]) -> bool {
    if now.len() < before.len() {
        return false;
    }
    let from = before.iter().zip(now).take_while(|(a, b)| a == b).count();
    let mut to = now.len();
    if now.len() == before.len() {
        while to > from && now[to - 1] == before[to - 1] {
            to -= 1;
        }
    }
    to > from && to <= after.len() && now[from..to] == after[from..to]
}

/// Finishes the save when it is certainly ours. False: the file has not been touched.
fn finish_ours(real: &Path, dir: &Path, before: &[u8], after: &[u8]) -> Result<bool> {
    let seen = fs::symlink_metadata(real)?;
    // The name `before` was given right before the first byte was written.
    let since = mtime_ms(&seen) - changed_ms(&fs::metadata(dir.join("before"))?);
    if !(0.0..=SAVE_MS).contains(&since) || !is_half_saved(&fs::read(real)?, before, after) {
        return Ok(false);
    }
    let mut options = OpenOptions::new();
    options.read(true).write(true);
    super::disk::no_follow(&mut options);
    let Ok(mut file) = options.open(real) else { return Ok(false) };
    if version_of(&file.metadata()?, real) != version_of(&seen, real) {
        return Ok(false);
    }
    if put_whole(&mut file, after).is_ok() {
        return Ok(true);
    }
    // No room for the new text: the old one goes back, and the new one stays to be seen.
    put_whole(&mut file, before).map_err(|_| HomeError::new("unfinished_save"))?;
    Ok(false)
}

/// Settles what a dead process left of a save: finished, or put aside for the person.
pub(super) fn finish_save(home: &Path, real: &Path) -> Result<()> {
    for kept in kept_of(home, real)? {
        // Without this name the document was not touched, and the new text may not be whole.
        let texts = match fs::symlink_metadata(kept.dir.join("before")) {
            Ok(_) => Some((fs::read(kept.dir.join("before"))?, fs::read(kept.dir.join("after"))?)),
            Err(_) => None,
        };
        let settled = match &texts {
            None => true,
            Some((before, after)) => fs::read(real)? == *after || (kept.aside.is_none() && kept.same && finish_ours(real, &kept.dir, before, after)?),
        };
        if settled {
            fs::remove_dir_all(&kept.dir)?;
        } else if kept.aside.is_none() {
            let mut aside = kept.dir.clone().into_os_string();
            aside.push(format!("-aside-{}", random_hex(4)));
            fs::rename(&kept.dir, aside)?;
        }
    }
    Ok(())
}

/// The save the person has to be told about: `{id, at}`.
pub(super) fn aside_of(home: &Path, real: &Path) -> Result<Option<Value>> {
    Ok(kept_of(home, real)?.into_iter().find_map(|k| Some(json!({ "id": k.aside?, "at": k.at as i64 }))))
}

fn aside_by_id(home: &Path, real: &Path, id: &str) -> Result<PathBuf> {
    let found = kept_of(home, real)?.into_iter().find(|k| k.aside.as_deref() == Some(id));
    found.map(|k| k.dir).ok_or_else(|| HomeError::new("not_found"))
}

/// The two texts of a save that was put aside.
pub(super) fn read_aside(home: &Path, real: &Path, id: &str) -> Result<(Vec<u8>, Vec<u8>)> {
    let dir = aside_by_id(home, real, id)?;
    Ok((fs::read(dir.join("before"))?, fs::read(dir.join("after"))?))
}

/// The person has seen them and does not need them.
pub(super) fn drop_aside(home: &Path, real: &Path, id: &str) -> Result<()> {
    Ok(fs::remove_dir_all(aside_by_id(home, real, id)?)?)
}

/// Saves over the version that was read, and answers the new one.
pub(super) fn write_text(home: &Home, input: &str, real: &Path, text: &str, version: &str) -> Result<String> {
    finish_save(&home.root, real)?;
    let (mut file, meta) = home.open_checked(input, real, true)?;
    if version_of(&meta, real) != version {
        return Err(HomeError::new("changed_on_disk"));
    }
    let folder = kept_folder(&home.root)?;
    private_dir(&folder, true)?;
    // One that was there already keeps the permissions it had.
    for own in [folder.parent(), Some(folder.as_path())].into_iter().flatten() {
        super::disk::set_mode(own, 0o700)?;
    }
    sweep(&folder);
    let bytes = text.as_bytes();
    let saved = match save_by_exchange(&folder, real, &file, bytes)? {
        Some(saved) => saved,
        None => {
            let kept = folder.join(number_of(&file, real)?);
            save_in_place(&kept, real, born_ms(&meta), &mut file, bytes)?;
            version_of(&file.metadata()?, real)
        }
    };
    // The text just saved may be the very one that was put aside.
    finish_save(&home.root, real)?;
    Ok(saved)
}
