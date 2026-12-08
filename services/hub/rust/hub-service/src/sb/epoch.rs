//! Epoca del nodo principale. Quando il ruolo di hub passa da una macchina a un'altra, per un po' due hub vedono gli
//! stessi account: un refresh token che ruota si può spendere una volta sola, e se lo spendono in due uno dei due
//! resta con un token morto. Quindi il rinnovo passa da un file con l'epoca (`accounts/.refresh-epoch`):
//! - un hub con epoca più bassa di quella scritta nel file non rinnova mai (il suo posto è già stato preso);
//! - un hub con epoca più alta la scrive e da lì in poi comanda lui;
//! - il file è sotto `flock`, tenuto per tutta la durata del rinnovo: due hub non rinnovano mai insieme.
//! Un hub senza epoca (`--epoch` non dato) non crea nulla, ma si ferma se trova un file con un'epoca sopra lo zero.
//! Il passaggio della cartella è `handoff_accounts`: copia verso la destinazione, segna la nuova epoca e sposta la
//! sorgente in `accounts.passato-<epoca>`, così il vecchio hub non trova più niente da rinnovare.
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

pub const EPOCH_FILE: &str = ".refresh-epoch";

#[derive(Debug, PartialEq)]
pub enum LeaseError {
    /// Un hub con epoca più alta ha già preso il posto.
    Superseded { mine: u64, current: u64 },
    /// Un altro hub sta rinnovando in questo momento.
    Busy,
    Io(String),
}

impl std::fmt::Display for LeaseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LeaseError::Superseded { mine, current } => write!(f, "epoca {mine} superata dall'epoca {current}: questo hub non rinnova"),
            LeaseError::Busy => write!(f, "un altro hub sta rinnovando"),
            LeaseError::Io(e) => write!(f, "lock dell'epoca illeggibile: {e}"),
        }
    }
}

/// Il lock tenuto durante un rinnovo: si rilascia chiudendo il file (drop).
#[derive(Debug)]
pub struct Lease {
    _file: Option<File>,
}

/// L'epoca scritta nella cartella degli account, se c'è.
pub fn read_epoch(accounts: &Path) -> Option<u64> {
    std::fs::read_to_string(accounts.join(EPOCH_FILE)).ok()?.trim().parse().ok()
}

/// Un lock preso da un altro hub vero dura quanto un rinnovo (secondi). Un fork di un altro thread di questo processo
/// tiene però per un istante una copia del descrittore (finché non fa exec) e il lock sembra occupato: si riprova per
/// 100 ms prima di dire «occupato».
fn flock_nb(f: &File) -> Result<(), LeaseError> {
    use std::os::fd::AsRawFd;
    for attempt in 0..20 {
        // SAFETY: flock(2) su un descrittore valido tenuto da `f`; nessun puntatore in gioco.
        if unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Ok(());
        }
        let e = std::io::Error::last_os_error();
        if e.kind() != std::io::ErrorKind::WouldBlock {
            return Err(LeaseError::Io(e.to_string()));
        }
        if attempt < 19 {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }
    Err(LeaseError::Busy)
}

/// Prende il diritto di rinnovare. `mine = None`: hub senza epoca, nessun lock, ma rifiuta se il file ha un'epoca > 0.
pub fn acquire(accounts: &Path, mine: Option<u64>) -> Result<Lease, LeaseError> {
    let Some(mine) = mine else {
        return match read_epoch(accounts) {
            Some(current) if current > 0 => Err(LeaseError::Superseded { mine: 0, current }),
            _ => Ok(Lease { _file: None }),
        };
    };
    let path = accounts.join(EPOCH_FILE);
    let mut f = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(&path).map_err(|e| LeaseError::Io(e.to_string()))?;
    flock_nb(&f)?;
    let mut raw = String::new();
    f.read_to_string(&mut raw).map_err(|e| LeaseError::Io(e.to_string()))?;
    let current = raw.trim().parse::<u64>().ok();
    match current {
        Some(c) if c > mine => return Err(LeaseError::Superseded { mine, current: c }),
        Some(c) if c == mine => {}
        _ => {
            // epoca più alta (o file nuovo): da qui comanda questo hub. Sul posto, sotto flock: un rename cambierebbe inode.
            let w = f.set_len(0).and_then(|_| f.seek(SeekFrom::Start(0))).and_then(|_| f.write_all(mine.to_string().as_bytes())).and_then(|_| f.sync_all());
            w.map_err(|e| LeaseError::Io(e.to_string()))?;
        }
    }
    Ok(Lease { _file: Some(f) })
}

fn copy_tree(from: &Path, to: &Path) -> std::io::Result<u64> {
    std::fs::create_dir_all(to)?;
    let mut n = 0;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        let (src, dst) = (e.path(), to.join(e.file_name()));
        if e.file_type()?.is_dir() {
            n += copy_tree(&src, &dst)?;
        } else {
            // fs::copy tiene i permessi (0600 dei token)
            let len = std::fs::copy(&src, &dst)?;
            if len != e.metadata()?.len() {
                return Err(std::io::Error::other(format!("copia incompleta di {}", src.display())));
            }
            n += 1;
        }
    }
    Ok(n)
}

/// Passa la cartella `accounts/` di `state` a `dest` con l'epoca `epoch`: copia, segna l'epoca nella copia, poi
/// rinomina la sorgente in `accounts.passato-<epoca>`. Restituisce il nuovo percorso della sorgente. La sorgente
/// resta intatta finché la copia non è completa; `dest` deve essere nuova o vuota; l'epoca deve superare quella scritta.
pub fn handoff_accounts(state: &Path, dest: &Path, epoch: u64) -> Result<PathBuf, String> {
    let src = state.join("accounts");
    if !src.is_dir() {
        return Err(format!("{} non esiste", src.display()));
    }
    let past = state.join(format!("accounts.passato-{epoch}"));
    if past.exists() {
        return Err(format!("{} esiste già", past.display()));
    }
    if dest.exists() && dest.read_dir().map_err(|e| e.to_string())?.next().is_some() {
        return Err(format!("la destinazione {} non è vuota", dest.display()));
    }
    if dest.starts_with(&src) {
        return Err("la destinazione sta dentro la sorgente".into());
    }
    // Il lock sulla sorgente: se un rinnovo è in corso si aspetta il prossimo giro; scrive anche l'epoca nella
    // sorgente, così un hub vecchio che la riaprisse la troverebbe già superata.
    let lease = acquire(&src, Some(epoch)).map_err(|e| e.to_string())?;
    let copied = copy_tree(&src, dest);
    if let Err(e) = copied {
        let _ = std::fs::remove_dir_all(dest);
        return Err(format!("copia fallita: {e}"));
    }
    std::fs::rename(&src, &past).map_err(|e| format!("rinomina della sorgente fallita: {e}"))?;
    drop(lease);
    Ok(past)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("sb-epoch-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn lower_epoch_never_renews_after_a_higher_one_claimed() {
        let d = tmp("lower");
        drop(acquire(&d, Some(2)).unwrap());
        assert_eq!(read_epoch(&d), Some(2));
        assert_eq!(acquire(&d, Some(1)).unwrap_err(), LeaseError::Superseded { mine: 1, current: 2 });
        assert_eq!(read_epoch(&d), Some(2), "il rifiuto non riscrive il file");
        assert!(acquire(&d, Some(2)).is_ok(), "stessa epoca: rinnova");
        assert!(acquire(&d, Some(3)).is_ok());
        assert_eq!(read_epoch(&d), Some(3));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn two_hubs_never_renew_together() {
        let d = tmp("busy");
        let held = acquire(&d, Some(1)).unwrap();
        assert_eq!(acquire(&d, Some(2)).unwrap_err(), LeaseError::Busy, "l'epoca più alta aspetta il rinnovo in corso");
        assert_eq!(read_epoch(&d), Some(1), "e non scrive finché non ha il lock");
        drop(held);
        assert!(acquire(&d, Some(2)).is_ok());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn hub_without_epoch_stops_only_in_front_of_a_claimed_directory() {
        let d = tmp("none");
        assert!(acquire(&d, None).is_ok());
        assert!(!d.join(EPOCH_FILE).exists(), "senza epoca non si crea niente");
        drop(acquire(&d, Some(1)).unwrap());
        assert_eq!(acquire(&d, None).unwrap_err(), LeaseError::Superseded { mine: 0, current: 1 });
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn handoff_copies_then_renames_the_source() {
        let st = tmp("handoff-src");
        let to = tmp("handoff-dst").join("accounts");
        std::fs::create_dir_all(st.join("accounts")).unwrap();
        std::fs::write(st.join("accounts/acct-a.json"), r#"{"claudeAiOauth":{"accessToken":"t-a"}}"#).unwrap();
        std::fs::write(st.join("accounts/acct-a.label"), "acct-a").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(st.join("accounts/acct-a.json"), std::fs::Permissions::from_mode(0o600)).unwrap();
        let past = handoff_accounts(&st, &to, 2).unwrap();
        assert_eq!(past, st.join("accounts.passato-2"));
        assert!(!st.join("accounts").exists(), "il vecchio hub non trova più la cartella");
        assert_eq!(std::fs::read_to_string(to.join("acct-a.json")).unwrap(), r#"{"claudeAiOauth":{"accessToken":"t-a"}}"#);
        assert_eq!(std::fs::read_to_string(to.join("acct-a.label")).unwrap(), "acct-a");
        assert_eq!(read_epoch(&to), Some(2), "la copia porta l'epoca nuova");
        assert_eq!(acquire(&to, Some(1)).unwrap_err(), LeaseError::Superseded { mine: 1, current: 2 });
        assert_eq!(read_epoch(&past), Some(2), "anche la sorgente spostata è segnata");
        assert_eq!(std::fs::metadata(to.join("acct-a.json")).unwrap().permissions().mode() & 0o777, 0o600, "i permessi dei token restano");
        let _ = std::fs::remove_dir_all(&st);
        let _ = std::fs::remove_dir_all(to.parent().unwrap());
    }

    #[test]
    fn handoff_refuses_what_would_lose_data() {
        let st = tmp("handoff-refuse");
        std::fs::create_dir_all(st.join("accounts")).unwrap();
        std::fs::write(st.join("accounts/acct-a.json"), "{}").unwrap();
        let full = tmp("handoff-full");
        std::fs::write(full.join("x"), "1").unwrap();
        assert!(handoff_accounts(&st, &full, 2).unwrap_err().contains("non è vuota"));
        assert!(st.join("accounts/acct-a.json").exists(), "la sorgente non si tocca se il passaggio è rifiutato");
        // epoca non superiore: rifiutata
        let ok = tmp("handoff-ok").join("a");
        handoff_accounts(&st, &ok, 5).unwrap();
        std::fs::rename(st.join("accounts.passato-5"), st.join("accounts")).unwrap();
        let again = tmp("handoff-again").join("a");
        let e = handoff_accounts(&st, &again, 4).unwrap_err();
        assert!(e.contains("superata"), "{e}");
        assert!(st.join("accounts").exists());
        for p in [&st, &full] {
            let _ = std::fs::remove_dir_all(p);
        }
    }
}
