//! What a person with only the app does with Topics' own Trash (WORKTREE-09): see
//! what is in there, and put a folder back where it was, registered in git again.
//! What was put back is written down: the cleanup leaves it alone for 7 days.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use topics_server_core::js;

use super::disk::{canonical_text, DAY_MS};
use super::own_trash::{own_trash_entries, own_trash_turn, trash_ref, OwnTrashEntry, OwnTrashHold, OwnTrashKeptBy, KEEP_MS};
use super::own_trash_chat::restore_chat;
use super::own_trash_clock::OwnTrashClock;
use crate::api::{git, run_git, LONG};
use crate::lifecycle::worktree_admin_dir;

/// Not the name of an entry: the list passes over it.
const GIVEN_BACK: &str = "given-back.json";
const GIVEN_BACK_VERSION: u8 = 1;

#[derive(Serialize, Deserialize)]
struct GivenBack {
    version: u8,
    folders: Vec<Taken>,
}

#[derive(Serialize, Deserialize)]
struct Taken {
    path: String,
    at: i64,
}

/// What was put back in the last 7 days. A note nobody can read says nothing: the
/// folder then goes to Topics' own Trash again, from where nothing is lost.
fn taken_back(dir: &Path, now_ms: i64) -> Vec<Taken> {
    let note = fs::read(dir.join(GIVEN_BACK)).ok().and_then(|text| serde_json::from_slice::<GivenBack>(&text).ok());
    let folders = note.filter(|note| note.version == GIVEN_BACK_VERSION).map(|note| note.folders);
    folders.unwrap_or_default().into_iter().filter(|taken| now_ms.saturating_sub(taken.at) < KEEP_MS).collect()
}

/// Why the cleanup leaves `path` alone, when a person took it back from `dir` in the last 7 days.
pub fn given_back(dir: &Path, path: &Path, now_ms: i64) -> Option<String> {
    let wanted = canonical_text(&path.to_string_lossy());
    let taken = taken_back(dir, now_ms).into_iter().find(|taken| canonical_text(&taken.path) == wanted)?;
    let day: String = js::iso_time(taken.at).chars().take(10).collect();
    Some(format!("l'ha ripresa una persona il {day}: per 7 giorni la pulizia non la tocca"))
}

/// Whole or not at all, and only what still holds.
fn note_given_back(dir: &Path, path: &str, now_ms: i64) -> std::io::Result<()> {
    let mut folders = taken_back(dir, now_ms);
    folders.retain(|taken| taken.path != path);
    folders.push(Taken { path: path.to_owned(), at: now_ms });
    let draft = dir.join(format!("{GIVEN_BACK}.tmp"));
    fs::write(&draft, serde_json::to_vec(&GivenBack { version: GIVEN_BACK_VERSION, folders })?)?;
    fs::rename(&draft, dir.join(GIVEN_BACK))
}

/// One folder in there, as it is shown.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnTrashListed {
    pub id: String,
    pub name: String,
    pub from: String,
    pub card: Option<String>,
    /// The title of that card, else the name of its chat, taken as the folder went in.
    pub title: Option<String>,
    /// An evidence folder (screenshots and test files), not a working copy.
    pub files: bool,
    /// The files of a deleted chat, each from a place of its own: `from` is empty.
    pub chat: bool,
    pub at: String,
    pub bytes: u64,
    /// When the rounds may delete it (sooner on a full disk); `None` while something keeps it.
    pub deleted_at: Option<String>,
    pub kept_because: Option<String>,
    pub kept_by: Option<OwnTrashKeptBy>,
    /// With a hold of the clock: how long Topics still has to be on, rounded up.
    pub hold_hours: Option<i64>,
}

/// What is in there, the oldest first. `off`: why the rounds delete nothing at all;
/// `kept`: why one entry stays, as the round itself asks. A hold of the clock is
/// said only of an entry whose time is over: the others still have theirs.
pub fn list_own_trash(
    dir: &Path,
    clock: &OwnTrashClock,
    now_ms: i64,
    off: Option<String>,
    kept: &dyn Fn(&OwnTrashEntry) -> Option<OwnTrashHold>,
) -> Vec<OwnTrashListed> {
    const HOUR_MS: i64 = DAY_MS / 24;
    let off = off.map(|why| (OwnTrashHold { by: OwnTrashKeptBy::Off, why }, None));
    // A hold opens on a new installation and after a day with the computer off too, not
    // only when its clock was changed: the sentence says all three.
    let hold = clock.hold_left(dir, now_ms).map(|left| {
        let hours = (left + HOUR_MS - 1) / HOUR_MS;
        let why = format!("Topics non elimina niente finché non è rimasto acceso altre {hours} ore: è appena partito, è stato spento a lungo, o l'orologio del computer è cambiato");
        (OwnTrashHold { by: OwnTrashKeptBy::Clock, why }, Some(hours))
    });
    let shown = |(since, entry): (i64, OwnTrashEntry)| {
        // The reason of the entry first: it outlives a hold of everything.
        let due = now_ms - since >= KEEP_MS;
        let held = kept(&entry).map(|own| (own, None)).or_else(|| off.clone()).or_else(|| hold.clone().filter(|_| due));
        let (kept_by, kept_because, hold_hours) = match held {
            Some((held, hours)) => (Some(held.by), Some(held.why), hours),
            None => (None, None, None),
        };
        OwnTrashListed {
            deleted_at: kept_by.is_none().then(|| js::iso_time(since + KEEP_MS)),
            kept_because,
            kept_by,
            hold_hours,
            id: entry.id,
            name: entry.name,
            from: entry.from,
            card: entry.task,
            title: entry.title,
            files: entry.files,
            chat: entry.chat.is_some(),
            at: entry.at,
            bytes: entry.bytes,
        }
    };
    own_trash_entries(dir).into_iter().map(shown).collect()
}

/// Puts the folder of the entry `id` back where it was. `Ok(None)`: there is no such
/// entry. `Err`: why it is not back; the entry is then still there, whole. Of a deleted
/// chat, which had many places, the path is empty and the entry keeps what could not go back.
pub fn restore_own_trash(dir: &Path, id: &str, now_ms: i64) -> Result<Option<PathBuf>, String> {
    // Not while a round is deleting it.
    let _turn = own_trash_turn();
    let Some((_, entry)) = own_trash_entries(dir).into_iter().find(|(_, entry)| entry.id == id) else { return Ok(None) };
    if entry.chat.is_some() {
        return restore_chat(dir, entry).map(|()| Some(PathBuf::new()));
    }
    let (at, from) = (dir.join(&entry.id), PathBuf::from(&entry.from));
    if !from.is_absolute() {
        return Err(format!("{} non è un percorso completo", entry.from));
    }
    match fs::symlink_metadata(&from) {
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(format!("{} non si legge: {error}", entry.from)),
        Ok(_) => return Err(format!("{} esiste già: spostalo e riprova", entry.from)),
    }
    if let Some(parent) = from.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("la cartella che la conteneva non si può ricreare: {error}"))?;
    }
    // Written before the folder is there: a round must not find it in between.
    if let Err(error) = note_given_back(dir, &entry.from, now_ms) {
        eprintln!("[topics-trash] {} is not written down as given back, the cleanup may take it again: {error}", entry.from);
    }
    let folder = at.join("folder");
    match (&entry.repo, &entry.head) {
        // A project moved or deleted: nothing to register in, and the files are still the person's.
        (Some(repo), Some(head)) if Path::new(repo).is_dir() => {
            register_again(Path::new(repo), head, entry.branch.as_deref(), &folder, &from)?;
            // The checkout holds its commit again.
            git(Path::new(repo), &["update-ref", "-d", &trash_ref(&entry.id)]);
        }
        _ => fs::rename(&folder, &from).map_err(|error| format!("la cartella non si è spostata, è ancora nel cestino di Topics: {error}"))?,
    }
    // Without its folder this is no entry any more: a card that stays is not listed.
    let _ = fs::remove_file(at.join("entry.json"));
    let _ = fs::remove_dir(&at);
    println!("[topics-trash] {} is back in {}", entry.id, entry.from);
    Ok(Some(from))
}

/// Git registers an empty checkout where the folder was; its pointer goes under the old
/// files, which then take its place. A step that fails undoes the ones before.
fn register_again(repo: &Path, head: &str, branch: Option<&str>, folder: &Path, from: &Path) -> Result<(), String> {
    let path = from.to_string_lossy();
    // A registration left over at this path stops the new one. Only that one, and
    // there is nothing at its path: the caller has just looked.
    git(repo, &["worktree", "remove", &path]);
    // On its branch only if that still is where the folder left it.
    let branch = branch.filter(|branch| {
        let tip = git(repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")]);
        tip.ok() && tip.stdout.trim() == head
    });
    // Git refuses a branch another checkout holds, as that of a card opened again: the
    // commit is enough then.
    let on_branch = branch.is_some_and(|branch| run_git(repo, &["worktree", "add", "--no-checkout", &*path, branch], Vec::new(), LONG).ok());
    if !on_branch {
        let added = run_git(repo, &["worktree", "add", "--no-checkout", "--detach", &*path, head], Vec::new(), LONG);
        if !added.ok() {
            return Err(format!("git non ha registrato di nuovo la cartella, è ancora nel cestino di Topics: {}", added.stderr.trim()));
        }
    }
    let admin = worktree_admin_dir(from);
    let pointer = folder.join(".git");
    // The pointer of the registration the folder had: put back if a step fails.
    let former = fs::read(&pointer).ok();
    let done = (|| -> Result<(), String> {
        // Removed and renamed, never written over: on Windows git hides the file, and a
        // hidden file refuses to be written over.
        if former.is_some() {
            fs::remove_file(&pointer).map_err(|error| error.to_string())?;
        }
        fs::rename(from.join(".git"), &pointer).map_err(|error| error.to_string())?;
        // Fails when somebody has put something there meanwhile.
        fs::remove_dir(from).map_err(|error| error.to_string())?;
        fs::rename(folder, from).map_err(|error| error.to_string())?;
        // The index from the commit; no file of the folder is touched.
        let reset = run_git(from, &["reset", "-q"], Vec::new(), LONG);
        if reset.ok() { Ok(()) } else { Err(reset.stderr.trim().to_owned()) }
    })();
    done.map_err(|why| {
        // The files are at `from` only once the last rename is done.
        if !folder.exists() {
            if let Err(error) = fs::rename(from, folder) {
                return format!("la cartella è in {path}, ma git non la legge: {why}; non si è potuta riportare nel cestino: {error}");
            }
        } else {
            // Our own empty checkout: a folder with anything else in it is not removed.
            let _ = fs::remove_file(from.join(".git"));
            let _ = fs::remove_dir(from);
        }
        if let Some(former) = &former {
            let _ = fs::remove_file(&pointer);
            let _ = fs::write(&pointer, former);
        }
        // The registration made above, and no other.
        if let Some(admin) = admin.filter(|admin| admin.parent().and_then(Path::file_name).is_some_and(|name| name == "worktrees")) {
            let _ = fs::remove_dir_all(admin);
        }
        format!("la cartella non è tornata, è ancora intera nel cestino di Topics: {why}")
    })
}
