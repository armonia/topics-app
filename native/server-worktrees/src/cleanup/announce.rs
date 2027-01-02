//! `server/services/cleanup-announce.ts`: the first round only says what it would
//! do. Once per installation, before the cleanup removes anything by itself, a
//! row in the app's notices: how many folders, how much space, how to switch it
//! off. 24 hours later it acts. The row first, the mark that starts the 24 hours
//! after, and only for a row that was written.

use std::path::Path;
use std::time::Duration;

use serde::Serialize;

use super::gc_mode::mark_announced;
use super::slim::weigh_folders;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Notice {
    pub key: &'static str,
    pub cycle: &'static str,
    pub title: String,
    pub body: String,
}

fn text(folders: usize, bytes: u64, dir: &Path, english: bool, own: bool) -> (String, String) {
    let gb = format!("{:.1}", bytes as f64 / 1e9);
    let dir = dir.display();
    if english {
        let what = if folders == 0 {
            "Right now there is nothing to move.".to_owned()
        } else {
            let how_many = if folders == 1 { "1 folder goes".to_owned() } else { format!("{folders} folders go") };
            let to = if own { "Topics' own Trash" } else { "the Trash" };
            let end = if own { "it deletes them for good after 7 days, sooner if the disk runs short but never before 24 hours" } else { "Topics never empties the Trash" };
            format!("At least 24 hours from now, {how_many} to {to} (up to {gb} GB; {end}).")
        };
        // The way back, by the names the Settings page gives.
        let back = if own { " A removed folder can be taken back from Settings › Models and accounts › Working copies, under Removed folders." } else { "" };
        return (
            "Finished work folders are now cleaned up by themselves".into(),
            format!("Only folders whose work is already saved in full, and that nobody is using. {what}{back} To switch it off, ask an agent to set worktreeGcMode to list, or create the file {dir}/disabled"),
        );
    }
    let what = if folders == 0 {
        "Adesso non c'è niente da spostare.".to_owned()
    } else {
        let how_many = if folders == 1 { "1 cartella va".to_owned() } else { format!("{folders} cartelle vanno") };
        let to = if own { "cestino di Topics" } else { "Cestino" };
        let end = if own { "dopo 7 giorni le elimina davvero, prima se il disco è quasi pieno ma mai prima di 24 ore" } else { "Topics non svuota mai il Cestino" };
        format!("Fra almeno 24 ore {how_many} nel {to} (fino a {} GB; {end}).", gb.replace('.', ","))
    };
    let back = if own { " Una cartella tolta si riprende da Impostazioni › Modelli e account › Copie di lavoro, alla voce Cartelle tolte." } else { "" };
    (
        "Le cartelle dei lavori finiti ora si puliscono da sole".into(),
        format!("Solo quelle con il lavoro già salvato per intero e che nessuno sta usando. {what}{back} Per spegnerla chiedi a un agente di impostare worktreeGcMode su list, oppure crea il file {dir}/disabled"),
    )
}

pub struct Announce<'a> {
    pub dir: &'a Path,
    pub language: Option<&'a str>,
    /// The folders go to Topics' own Trash, which empties itself: this system has none.
    pub own_trash: bool,
    /// False when the row was not written.
    pub notify: &'a dyn Fn(&Notice) -> bool,
    pub now_ms: i64,
}

/// True when the person has been told and the 24 hours have started.
pub fn announce_cleanup(paths: &[String], a: &Announce) -> bool {
    let english = a.language.is_some_and(|l| l.get(..2).is_some_and(|p| p.eq_ignore_ascii_case("en")));
    let bytes = weigh_folders(paths, Duration::from_secs(60), 6).into_iter().flatten().sum();
    let (title, body) = text(paths.len(), bytes, a.dir, english, a.own_trash);
    // One cycle for ever: a second call rewrites the same row, it never adds one.
    let told = (a.notify)(&Notice { key: "worktree-cleanup", cycle: "first-round", title, body });
    let marked = told && mark_announced(a.dir, paths.len(), bytes, a.now_ms).is_ok();
    if !marked {
        eprintln!("[worktree-gc] the first round could not be announced, nothing will be removed");
    }
    marked
}

/// The words of the notice, for the parity with Bun.
pub fn announcement_text(folders: usize, bytes: u64, dir: &Path, english: bool, own: bool) -> (String, String) {
    text(folders, bytes, dir, english, own)
}
