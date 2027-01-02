//! The files of a deleted chat in Topics' own Trash (CHAT-DELETE-01), for the systems that
//! have none. One entry for each chat, and only a person empties it.
//!
//!   {ms}-{rand}/entry.json   whose chat it was, and in `contents` where each file was
//!   {ms}-{rand}/folder       the files side by side, each under a name of its own
//!   {ms}-{rand}/incoming     a file copied from another disk, not whole yet
//!
//! The card names a file before the file moves: a name with nothing behind it is a move
//! that never was, and is dropped; a file nobody can place cannot happen.

use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use topics_server_core::js;

use super::disk::{names_in, surely_absent};
use super::own_trash::{own_trash_entries, own_trash_turn, private_dir, real_directory, same_disk, OwnTrashEntry, CARD_VERSION};
use super::slim::directory_size_bytes;
use crate::lifecycle::random;

/// How many files a refusal names: the others wait in the entry all the same.
const NAMED: usize = 5;

/// One file, or one folder, of a deleted chat.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HeldPath {
    /// In `folder`.
    pub name: String,
    /// The full path it had.
    pub from: String,
}

/// `path` goes in the one entry of the chat `chat`, or stays whole where it is with the
/// reason. The entry is found by the chat, so that a deletion tried again, or cut short by a
/// server that died, goes on in the same one.
pub fn move_to_chat_entry(path: &Path, dir: &Path, chat: &str, title: &str, now_ms: i64) -> Result<(), String> {
    // A restore empties and removes the same entry.
    let _turn = own_trash_turn();
    take_in(path, dir, chat, title, now_ms).map_err(|why| format!("{} non è andato nel cestino di Topics: {why}", path.display()))
}

fn take_in(path: &Path, dir: &Path, chat: &str, title: &str, now_ms: i64) -> Result<(), String> {
    let path = std::path::absolute(path).map_err(told)?;
    // Written down any other way, it would go back to another place.
    let from = path.to_str().ok_or("il suo percorso non è testo leggibile")?.to_owned();
    let wanted = path.file_name().and_then(|name| name.to_str()).ok_or("non ha un nome")?;
    let meta = fs::symlink_metadata(&path).map_err(told)?;
    private_dir(dir).map_err(told)?;
    if !real_directory(dir) {
        return Err(format!("{} non è una cartella vera", dir.display()));
    }
    let known = own_trash_entries(dir).into_iter().map(|(_, entry)| entry).find(|entry| entry.chat.as_deref() == Some(chat));
    let mut entry = known.unwrap_or_else(|| new_entry(chat, title, now_ms));
    let at = dir.join(&entry.id);
    let folder = at.join("folder");
    fs::create_dir_all(&folder).map_err(told)?;
    entry.contents.retain(|held| !surely_absent(&folder.join(&held.name)));
    let weight = if meta.is_dir() { directory_size_bytes(&path) } else { meta.len() };
    let moved = (|| {
        let name = free_name(&folder, &entry.contents, wanted).ok_or("troppi file con lo stesso nome")?;
        let to = folder.join(&name);
        entry.contents.push(HeldPath { name, from });
        entry.bytes += weight;
        write_card(&at, &entry).map_err(told)?;
        carry(&path, &to, &at.join("incoming"))
    })();
    if moved.is_err() {
        entry.contents.retain(|held| !surely_absent(&folder.join(&held.name)));
        entry.bytes = entry.bytes.saturating_sub(weight);
        if !(entry.contents.is_empty() && clear(&at)) {
            // Left as it was, the card only names one file too many.
            let _ = write_card(&at, &entry);
        }
    }
    moved
}

fn told(error: io::Error) -> String {
    error.to_string()
}

fn new_entry(chat: &str, title: &str, now_ms: i64) -> OwnTrashEntry {
    OwnTrashEntry {
        version: CARD_VERSION,
        id: format!("{now_ms:013}-{:06x}", random() & 0xff_ffff),
        // Many places, in `contents`. Empty is no full path: a build that does not know a
        // chat refuses to put the entry back instead of renaming it somewhere.
        from: String::new(),
        name: title.to_owned(),
        repo: None,
        branch: None,
        head: None,
        task: None,
        title: Some(title.to_owned()).filter(|title| !title.trim().is_empty()),
        files: false,
        chat: Some(chat.to_owned()),
        contents: Vec::new(),
        // What keeps it from every round, whatever its age and however short the disk.
        only_here: Some("i file di una chat eliminata: li elimina solo una persona".into()),
        looked_ms: None,
        held_files: None,
        at: js::iso_time(now_ms),
        bytes: 0,
    }
}

/// Whole or not at all, and on the disk before a file moves: half a card would take the
/// entry out of the list, with everything in it.
fn write_card(at: &Path, entry: &OwnTrashEntry) -> io::Result<()> {
    let draft = at.join("entry.json.tmp");
    let mut file = File::create(&draft)?;
    file.write_all(&serde_json::to_vec_pretty(entry)?)?;
    file.sync_all()?;
    drop(file);
    fs::rename(&draft, at.join("entry.json"))
}

/// The name it had, or with a number. Case does not tell two names apart on every disk.
fn free_name(folder: &Path, held: &[HeldPath], wanted: &str) -> Option<String> {
    let free = |name: &String| {
        let low = name.to_lowercase();
        surely_absent(&folder.join(name)) && !held.iter().any(|held| held.name.to_lowercase() == low)
    };
    let (stem, ext) = wanted.rfind('.').filter(|dot| *dot > 0).map_or((wanted, ""), |dot| wanted.split_at(dot));
    std::iter::once(wanted.to_owned()).chain((2..10_000).map(|n| format!("{stem} {n}{ext}"))).find(free)
}

/// Moves one file, folder or link. `Err`: `from` is whole where it was. On another disk a
/// file is copied beside (`spare`), compared, and only then leaves; a folder is refused.
fn carry(from: &Path, to: &Path, spare: &Path) -> Result<(), String> {
    // Of the folders they are in: asked of a link, the answer would be about its target.
    if from.parent().zip(to.parent()).is_some_and(|(a, b)| same_disk(a, b)) {
        return fs::rename(from, to).map_err(told);
    }
    let meta = fs::symlink_metadata(from).map_err(told)?;
    if meta.is_dir() {
        return Err("è una cartella su un altro disco".into());
    }
    // What a server that died left of a copy.
    let _ = fs::remove_file(spare);
    if let Err(error) = copy_whole(from, &meta, spare).and_then(|()| fs::rename(spare, to)) {
        let _ = fs::remove_file(spare);
        return Err(told(error));
    }
    match fs::remove_file(from) {
        Err(error) if !surely_absent(from) => {
            let _ = fs::remove_file(to);
            Err(told(error))
        }
        _ => Ok(()),
    }
}

fn copy_whole(from: &Path, meta: &fs::Metadata, to: &Path) -> io::Result<()> {
    if meta.is_symlink() {
        return copy_link(from, to);
    }
    // A pipe would never end.
    if !meta.is_file() {
        return Err(io::Error::other("non è un file"));
    }
    let mut copy = File::create_new(to)?;
    io::copy(&mut File::open(from)?, &mut copy)?;
    copy.sync_all()?;
    if !same_content(from, to)? {
        return Err(io::Error::other("la copia non è uguale all'originale"));
    }
    if let Ok(written) = meta.modified() {
        let _ = copy.set_modified(written);
    }
    fs::set_permissions(to, meta.permissions())
}

fn same_content(a: &Path, b: &Path) -> io::Result<bool> {
    let (mut a, mut b) = (BufReader::new(File::open(a)?), BufReader::new(File::open(b)?));
    loop {
        let (x, y) = (a.fill_buf()?, b.fill_buf()?);
        let read = x.len().min(y.len());
        if x[..read] != y[..read] {
            return Ok(false);
        }
        if read == 0 {
            // One of the two is over: equal only if the other is too.
            return Ok(x.len() == y.len());
        }
        a.consume(read);
        b.consume(read);
    }
}

#[cfg(unix)]
fn copy_link(from: &Path, to: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(fs::read_link(from)?, to)
}

#[cfg(windows)]
fn copy_link(from: &Path, to: &Path) -> io::Result<()> {
    let target = fs::read_link(from)?;
    if fs::metadata(from).is_ok_and(|found| found.is_dir()) {
        return std::os::windows::fs::symlink_dir(target, to);
    }
    std::os::windows::fs::symlink_file(target, to)
}

/// Takes an entry with nothing left in it away. False, and the entry as it is, while there is
/// anything in its folder, known to the card or not.
fn clear(at: &Path) -> bool {
    if fs::remove_dir(at.join("folder")).is_err() {
        return false;
    }
    for name in ["entry.json", "entry.json.tmp", "incoming"] {
        let _ = fs::remove_file(at.join(name));
    }
    let _ = fs::remove_dir(at);
    true
}

/// Every file back where it was. One whose place is taken stays in the entry and is named in
/// the refusal; the entry goes with its last file. Whoever calls holds `own_trash_turn`.
pub(super) fn restore_chat(dir: &Path, mut entry: OwnTrashEntry) -> Result<(), String> {
    let at = dir.join(&entry.id);
    let folder = at.join("folder");
    let (mut back, mut left, mut why) = (0, Vec::new(), Vec::new());
    for held in std::mem::take(&mut entry.contents) {
        match put_back(&folder, &held) {
            Ok(there) => back += usize::from(there),
            Err(reason) => {
                why.push(reason);
                left.push(held);
            }
        }
    }
    if left.is_empty() && clear(&at) {
        println!("[topics-trash] {}: {back} file(s) of a deleted chat are back", entry.id);
        return Ok(());
    }
    entry.contents = left;
    entry.bytes = directory_size_bytes(&folder);
    // As it was, the card names files that are back: the next restore passes over them.
    if let Err(error) = write_card(&at, &entry) {
        eprintln!("[topics-trash] the card of {} could not be written: {error}", entry.id);
    }
    // Put in there by hand, or by a copy whose card was lost: nobody knows where it goes.
    for name in names_in(&folder).unwrap_or_default() {
        if !entry.contents.iter().any(|held| held.name == name) {
            why.push(format!("non si sa dov'era {}", folder.join(name).display()));
        }
    }
    // All back, and only the empty folder would not go: nothing of the person's is in there.
    if why.is_empty() {
        return Ok(());
    }
    let gone_back = match back {
        0 => "nessun file è tornato".to_owned(),
        1 => "un file è tornato al suo posto".to_owned(),
        n => format!("{n} file sono tornati al loro posto"),
    };
    let more = why.len().saturating_sub(NAMED);
    why.truncate(NAMED);
    let more = if more > 0 { format!("; e altri {more}") } else { String::new() };
    Err(format!("{gone_back}, il resto è ancora nel cestino di Topics: {}{more}", why.join("; ")))
}

/// `Ok(false)`: it is not in the entry, so it never left or is back already.
fn put_back(folder: &Path, held: &HeldPath) -> Result<bool, String> {
    let from = PathBuf::from(&held.from);
    // A card somebody changed must not lead out of its entry.
    if Path::new(&held.name).file_name() != Some(OsStr::new(&held.name)) || !from.is_absolute() {
        return Err(format!("{}: la scheda non dice un posto vero", held.name));
    }
    let file = folder.join(&held.name);
    if surely_absent(&file) {
        return Ok(false);
    }
    if !surely_absent(&from) {
        return Err(format!("{} esiste già: spostalo e riprova", held.from));
    }
    let parent = from.parent().ok_or_else(|| format!("{} non è il posto di un file", held.from))?;
    fs::create_dir_all(parent).map_err(|error| format!("{}: {error}", held.from))?;
    carry(&file, &from, &parent.join(format!(".{}.topics-back", held.name))).map_err(|error| format!("{}: {error}", held.from))?;
    Ok(true)
}
