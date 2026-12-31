//! Lavori che sopravvivono a un riavvio del servizio: un turno nel muro (`claude -p` col suo ponte) e un cron a comando.
//!
//! Prima erano figli del servizio con `kill_on_drop`: un riavvio a metà (SIGTERM o il SIGKILL di `kickstart -k`) li
//! uccideva, e alla ripartenza il turno si rifaceva con `--resume` (strumento in corso e testo non scritto rifatti, token
//! spesi due volte) e il cron da capo (effetti collaterali doppi). Misura in `tools/riavvio/misura.py`, 08/11.
//!
//! Ora il lavoro gira sotto un sorvegliante (`jarvis-channels detach-run <cartella>`) in un gruppo di processi suo, che
//! launchd non tocca quando uccide il gruppo del servizio. Ingresso e uscita stanno su file nella cartella del giro:
//!   spec.json  cosa lanciare          in   lo stdin           out/err  stdout e stderr
//!   pid        il pid del sorvegliante (= id del gruppo)      rc       il codice d'uscita, scritto per ultimo
//!   lock       tenuto chiuso (flock) dal sorvegliante finché vive
//! Il servizio che riparte trova la cartella (dalla chiave del turno o da `cron_runs.dir`) e si riaggancia: lucchetto
//! tenuto → aspetta `rc`; `rc` scritto → consegna l'uscita; né l'uno né l'altro → il lavoro è morto a metà, e decide chi
//! chiama. Vivo lo dice il lucchetto, non il pid: dopo un riavvio del Mac lo stesso numero può essere il gruppo di un
//! altro, e lo si sarebbe aspettato fino alla scadenza e poi fermato (09/11, revisione).
use serde::{Deserialize, Serialize};

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// Un processo da lanciare: programma, argomenti, ambiente in più, cartella.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Proc {
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: Vec<(String, String)>,
    #[serde(default)]
    pub cwd: Option<String>,
    /// Secrets handed to this process as variables: `(VARIABLE, service, account)`, references only. They are
    /// resolved (`secrets::resolve`) right before the spawn, so spec.json never holds a value.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secret_env: Vec<(String, String, String)>,
    /// Solo l'ambiente di `env`, niente di quello del servizio: il claude murato e i suoi figli non devono ricevere token
    /// né l'identità del proprietario (14/12, `CLAUDE_CODE_MESSAGING_TOKEN` e `GIT_AUTHOR_*` arrivavano nel Bash).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub env_clear: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Spec {
    pub main: Proc,
    /// Il ponte del muro: vive quanto il principale (gli si tiene aperto stdin), e la prima riga che stampa (il suo
    /// indirizzo) prende il posto di `BRIDGE_URL` negli argomenti del principale.
    #[serde(default)]
    pub bridge: Option<Proc>,
    /// Un percorso che solo i profili di sandbox di questo giro ammettono: a giro finito si fermano tutti i processi che
    /// girano in quei profili (`reap_sandboxed`), anche quelli staccati con `nohup` o `setsid`, che il SIGHUP al gruppo
    /// non prende (14/12: un `nohup` del muro restava vivo, figlio di launchd).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reap_mark: Option<String>,
}

pub const BRIDGE_URL: &str = "@@BRIDGE_URL@@";
/// La seconda parola della riga del ponte: l'indirizzo del proxy verso fuori per il processo principale.
pub const BRIDGE_PROXY: &str = "@@BRIDGE_PROXY@@";

// A servizio che si ferma un giro ancora in volo non si uccide: lo riprende il servizio nuovo. Fuori da lì (scadenza
// del turno, del cron) il giro abbandonato va fermato, come faceva `kill_on_drop`.
static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

pub fn set_shutting_down() {
    SHUTTING_DOWN.store(true, Ordering::SeqCst);
}

pub fn shutting_down() -> bool {
    SHUTTING_DOWN.load(Ordering::SeqCst)
}

/// Il binario da lanciare come sorvegliante: noi stessi. Nei test `current_exe` è il binario dei test (in
/// `target/<profilo>/deps/`), che non sa fare `detach-run`: si usa quello del servizio accanto, o `JARVIS_CHANNELS_SELF`.
fn self_exe() -> PathBuf {
    if let Ok(p) = crate::envvar::var("JARVIS_CHANNELS_SELF") {
        return PathBuf::from(p);
    }
    self_exe_of(std::env::current_exe().unwrap_or_else(|_| "jarvis-channels".into()))
}

/// Il binario del sorvegliante dato quello in esecuzione (`current_exe`).
pub fn self_exe_of(exe: PathBuf) -> PathBuf {
    // come `compat::exe`: `current_exe` su macOS è il percorso con cui siamo stati lanciati, e dietro il collegamento
    // `openclaw` il sorvegliante partirebbe con quel nome e `main` lo manderebbe in `compat::main`
    let exe = std::fs::canonicalize(&exe).unwrap_or(exe);
    // a test binary lives in `target/<profile>/deps/` or, with a separate cargo build-dir, in
    // `<build-dir>/<profile>/build/<pkg>/<hash>/out/`: in both cases the service binary sits in a parent directory
    let in_cargo_dir = exe.components().any(|c| matches!(c.as_os_str().to_str(), Some("deps" | "build")));
    // only a test binary is looked up: the service binary itself is used as it is, wherever it lives
    let is_service = exe.file_name().is_some_and(|n| n == "jarvis-channels");
    if in_cargo_dir && !is_service {
        if let Some(bin) = exe.ancestors().skip(1).map(|d| d.join("jarvis-channels")).find(|b| b.is_file()) {
            return bin;
        }
    }
    exe
}

/// Il sorvegliante del giro è vivo: tiene il lucchetto della cartella. Un lucchetto si scioglie da solo quando il
/// processo muore (anche di SIGKILL, anche a un riavvio del Mac), e un pid riusato non lo tiene.
pub fn alive(dir: &Path) -> bool {
    let Ok(f) = std::fs::OpenOptions::new().read(true).write(true).open(dir.join("lock")) else { return false };
    matches!(f.try_lock(), Err(std::fs::TryLockError::WouldBlock))
}

/// Ferma il gruppo di un giro: SIGTERM a tutti, e SIGKILL a chi resta dopo 5 s (un `trap '' TERM` non lo trattiene, e
/// nessuno lo seguirebbe più: la cartella si cancella). Su Windows tutto l'albero del sorvegliante.
fn stop_group(pgid: i64) {
    if pgid <= 1 {
        return;
    }
    #[cfg(unix)]
    {
        let g = -(pgid as libc::pid_t);
        // SAFETY: segnali a un gruppo creato da noi (process_group(0) sul sorvegliante), che chi chiama sa ancora nostro
        unsafe {
            libc::kill(g, libc::SIGTERM);
        }
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(5));
            // finché un membro c'è il numero del gruppo non si riusa: se non c'è più nessuno, kill non trova niente
            unsafe {
                if libc::kill(g, 0) == 0 {
                    libc::kill(g, libc::SIGKILL);
                }
            }
        });
    }
    #[cfg(not(unix))]
    {
        let _ = std::process::Command::new("taskkill").args(["/T", "/F", "/PID", &pgid.to_string()]).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
}

/// Il pid scritto dal sorvegliante appena partito; None se non è mai partito.
pub fn pid_of(dir: &Path) -> Option<i64> {
    std::fs::read_to_string(dir.join("pid")).ok()?.trim().parse().ok()
}

/// Il codice d'uscita, se il principale ha finito.
pub fn exit_code(dir: &Path) -> Option<i32> {
    std::fs::read_to_string(dir.join("rc")).ok()?.trim().parse().ok()
}

/// Il giro c'è ancora da qualche parte: finito con l'uscita su file, o ancora in volo.
pub fn adoptable(dir: &Path) -> bool {
    exit_code(dir).is_some() || alive(dir)
}

#[derive(Debug, Default)]
pub struct Outcome {
    /// None: il gruppo è sparito senza scrivere il codice (ucciso a metà).
    pub code: Option<i32>,
    pub out: Vec<u8>,
    pub err: Vec<u8>,
}

/// Un giro in volo. Lasciato cadere prima della fine (scadenza) ferma il suo gruppo, tranne a servizio che si ferma.
pub struct Run {
    pub dir: PathBuf,
    pgid: i64,
    child: Option<tokio::process::Child>,
    armed: bool,
}

impl Run {
    /// Lancia il sorvegliante in un gruppo suo. `stdin` va nel file `in`.
    pub fn start(dir: &Path, spec: &Spec, stdin: Option<&[u8]>) -> Result<Run, String> {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        if let Some(s) = stdin {
            std::fs::write(dir.join("in"), s).map_err(|e| format!("in: {e}"))?;
        }
        std::fs::write(dir.join("spec.json"), serde_json::to_vec(spec).unwrap()).map_err(|e| format!("spec: {e}"))?;
        let mut cmd = tokio::process::Command::new(self_exe());
        cmd.arg("detach-run").arg(dir).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(false);
        // un gruppo suo: launchd, che alla morte del servizio uccide il gruppo del servizio, non lo tocca
        #[cfg(unix)]
        cmd.process_group(0);
        let child = cmd.spawn().map_err(|e| format!("sorvegliante: {e}"))?;
        let pgid = child.id().map_or(0, i64::from);
        Ok(Run { dir: dir.to_path_buf(), pgid, child: Some(child), armed: true })
    }

    /// Ci si riaggancia a un giro lanciato da un processo di prima.
    pub fn adopt(dir: &Path) -> Run {
        Run { dir: dir.to_path_buf(), pgid: pid_of(dir).unwrap_or(0), child: None, armed: true }
    }

    /// Aspetta che il principale finisca (o che il gruppo sparisca) e legge l'uscita.
    pub async fn wait(&mut self) -> Outcome {
        loop {
            if exit_code(&self.dir).is_some() {
                break;
            }
            // il nostro figlio va raccolto, o resterebbe zombie e il gruppo sembrerebbe vivo per sempre
            if let Some(c) = self.child.as_mut()
                && matches!(c.try_wait(), Ok(Some(_)) | Err(_))
            {
                self.child = None;
            }
            if self.pgid == 0 {
                self.pgid = pid_of(&self.dir).unwrap_or(0);
            }
            if self.child.is_none() && !alive(&self.dir) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        self.armed = false;
        let read = |n: &str| std::fs::read(self.dir.join(n)).unwrap_or_default();
        Outcome { code: exit_code(&self.dir), out: read("out"), err: read("err") }
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        // un giro adottato si ferma solo se il suo sorvegliante è ancora quello che tiene il lucchetto: il numero del
        // gruppo, letto da file, potrebbe non essere più nostro
        if self.armed && !shutting_down() && (self.child.is_some() || alive(&self.dir)) {
            stop_group(self.pgid);
        }
    }
}

/// Toglie la cartella di un giro chiuso. Prima ferma ciò che gira ancora nei profili del giro: se il sorvegliante è morto
/// male (SIGKILL), la sua pulizia di fine giro non c'è stata, e un `nohup` dell'ospite resterebbe vivo.
pub fn forget(dir: &Path) {
    let mark = std::fs::read(dir.join("spec.json")).ok().and_then(|b| serde_json::from_slice::<Spec>(&b).ok()).and_then(|s| s.reap_mark);
    let _ = std::fs::remove_dir_all(dir);
    // il segno sta fuori dalla cartella del giro: questa è già via, e la pulizia lo usa ancora
    if let Some(mark) = mark {
        reap_sandboxed(Path::new(&mark));
        remove_mark(Path::new(&mark));
    }
}

/// Il sorvegliante: `jarvis-channels detach-run <cartella>`. Gira nel suo gruppo, staccato dal servizio.
pub fn supervise(dir: &Path) -> i32 {
    // capo del proprio gruppo anche se lanciato a mano (il servizio lo lancia già così): l'ultimo passo manda un segnale
    // al gruppo, che non deve essere quello di chi l'ha lanciato
    #[cfg(unix)]
    unsafe {
        if libc::getpgrp() != libc::getpid() {
            libc::setpgid(0, 0);
        }
    }
    // il lucchetto prima di tutto: da qui chi guarda la cartella sa che il giro vive. Il descrittore non passa ai figli
    // (Rust apre con O_CLOEXEC): un lavoro lanciato in background dall'agente non tiene vivo il giro per ore
    let lock = std::fs::File::create(dir.join("lock"));
    let _held = lock.as_ref().ok().map(std::fs::File::lock);
    let _ = std::fs::write(dir.join("pid"), std::process::id().to_string());
    let spec: Spec = match std::fs::read(dir.join("spec.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()) {
        Some(s) => s,
        None => return finish(dir, 127),
    };
    // il segno del giro deve esistere: il sandbox risponde sui percorsi che ci sono (vedi `sandboxed_with`)
    if let Some(mark) = &spec.reap_mark {
        let mark = Path::new(mark);
        if let Some(p) = mark.parent() {
            let _ = std::fs::create_dir_all(p);
        }
        let _ = std::fs::write(mark, "");
        let _ = std::fs::write(decoy_of(mark), "");
    }
    let mut main = spec.main;
    let mut bridge = None;
    if let Some(b) = spec.bridge {
        let mut cmd = std::process::Command::new(&b.program);
        cmd.args(&b.args);
        for k in crate::secrets::env_names() {
            cmd.env_remove(k);
        }
        cmd.envs(b.env.iter().map(|(k, v)| (k, v))).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        if let Some(d) = &b.cwd {
            cmd.current_dir(d);
        }
        let Ok(mut p) = cmd.spawn() else {
            let _ = std::fs::write(dir.join("err"), "ponte non avviato");
            return finish(dir, 126);
        };
        let mut url = String::new();
        if let Some(so) = p.stdout.as_mut() {
            let _ = read_line_raw(so, &mut url);
        }
        // «<indirizzo> [<proxy>]» su una riga: un ponte che stampa solo l'indirizzo lascia il proxy vuoto
        let mut words = url.split_whitespace();
        let (url, proxy) = (words.next().unwrap_or("").to_string(), words.next().unwrap_or("").to_string());
        // un ponte morto all'avvio non stampa niente: il comando non parte senza il suo ponte (in CI su Linux il ponte
        // cadeva e claude murato partiva con l'indirizzo vuoto)
        if url.is_empty() {
            let _ = p.kill();
            let _ = p.wait();
            let _ = std::fs::write(dir.join("err"), "ponte senza indirizzo: il giro non parte");
            if let Some(mark) = &spec.reap_mark {
                remove_mark(Path::new(mark));
            }
            return finish(dir, 126);
        }
        for a in main.args.iter_mut().chain(main.env.iter_mut().map(|(_, v)| v)) {
            *a = a.replace(BRIDGE_URL, &url).replace(BRIDGE_PROXY, &proxy);
        }
        bridge = Some(p);
    }
    let file = |n: &str| std::fs::File::create(dir.join(n)).map(Stdio::from).unwrap_or_else(|_| Stdio::null());
    let stdin = std::fs::File::open(dir.join("in")).map(Stdio::from).unwrap_or_else(|_| Stdio::null());
    let mut cmd = std::process::Command::new(&main.program);
    cmd.args(&main.args);
    if main.env_clear {
        cmd.env_clear();
    }
    for k in crate::secrets::env_names() {
        cmd.env_remove(k);
    }
    cmd.envs(main.env.iter().map(|(k, v)| (k, v))).stdin(stdin).stdout(file("out")).stderr(file("err"));
    cmd.envs(crate::secrets::resolve(&main.secret_env));
    if let Some(d) = main.cwd.take() {
        cmd.current_dir(d);
    }
    let code = match cmd.spawn() {
        Ok(mut c) => c.wait().map(|s| s.code().unwrap_or(-1)).unwrap_or(-1),
        Err(e) => {
            let _ = std::fs::write(dir.join("err"), format!("{}: {e}", main.program));
            127
        }
    };
    // prima dell'esito: chi lo legge sa che del giro non gira più niente, nemmeno ciò che l'ospite ha staccato
    if let Some(mark) = &spec.reap_mark {
        reap_sandboxed(Path::new(mark));
    }
    let code = finish(dir, code);
    // il ponte si chiude chiudendogli stdin; 10 s per finire, poi basta
    if let Some(mut p) = bridge {
        drop(p.stdin.take());
        for _ in 0..100 {
            if !matches!(p.try_wait(), Ok(None)) {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        if matches!(p.try_wait(), Ok(None)) {
            let _ = p.kill();
            let _ = p.wait();
        }
    }
    // di nuovo dopo il ponte: un comando partito dal ponte mentre si chiudeva. Poi il segno non serve più
    if let Some(mark) = &spec.reap_mark {
        reap_sandboxed(Path::new(mark));
        remove_mark(Path::new(mark));
    }
    hang_up_group();
    code
}

/// Una riga dal ponte, un byte alla volta: un BufReader si porterebbe via anche la riga dopo.
fn read_line_raw(r: &mut impl std::io::Read, out: &mut String) -> std::io::Result<()> {
    let mut b = [0u8; 1];
    let mut bytes = Vec::new();
    while r.read(&mut b)? == 1 && b[0] != b'\n' {
        bytes.push(b[0]);
        if bytes.len() > 4096 {
            break;
        }
    }
    out.push_str(&String::from_utf8_lossy(&bytes));
    Ok(())
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    // libsandbox (libSystem): 0 = l'operazione è ammessa per quel processo, 1 = negata
    fn sandbox_check(pid: libc::pid_t, operation: *const libc::c_char, kind: libc::c_int, ...) -> libc::c_int;
}

/// The second file of a run's mark, in the same folder, that no profile names (see `sandboxed_with`).
fn decoy_of(mark: &Path) -> PathBuf {
    let mut p = mark.as_os_str().to_owned();
    p.push(".decoy");
    p.into()
}

/// Removes the two files of a run. The decoy first: whoever sees the mark gone knows both are.
fn remove_mark(mark: &Path) {
    let _ = std::fs::remove_file(decoy_of(mark));
    let _ = std::fs::remove_file(mark);
}

/// I processi dell'utente che girano in un profilo di questo giro: quelli per cui il sandbox ammette la lettura di `mark`
/// (che solo i profili del giro nominano) e nega quella del file accanto (`decoy_of`, che nessun profilo nomina) e di un
/// file di sistema che fuori da un sandbox si legge sempre. Il file accanto lascia fuori i programmi col sandbox loro che
/// leggono l'intera cartella del segno: servizi di macOS e app come Beeper e Discord rispondevano come un processo del
/// giro e venivano uccisi a ogni fine turno di un ospite (31/12). Un processo non può uscire dal suo sandbox, né quindi
/// nascondersi: `nohup`, `setsid`, un doppio fork non lo tolgono dall'elenco.
#[cfg(target_os = "macos")]
pub fn sandboxed_with(mark: &Path) -> Vec<i32> {
    use std::ffi::CString;
    const FILTER_PATH: libc::c_int = 1;
    const NO_REPORT: libc::c_int = 0x4000_0000;
    // the sandbox answers «denied» for a missing path: without both files a folder reader would look like the turn's
    let decoy = decoy_of(mark);
    if !mark.is_file() || (!decoy.is_file() && std::fs::write(&decoy, "").is_err()) {
        return Vec::new();
    }
    let (Ok(mark), Ok(decoy), Ok(probe), Ok(data)) = (CString::new(mark.as_os_str().as_encoded_bytes()), CString::new(decoy.as_os_str().as_encoded_bytes()), CString::new("/private/etc/shells"), CString::new("file-read-data"))
    else { return Vec::new() };
    let me = std::process::id() as i32;
    let uid = unsafe { libc::getuid() };
    let mut pids = vec![0i32; 8192];
    let n = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), (pids.len() * std::mem::size_of::<i32>()) as libc::c_int) };
    pids.truncate(n.max(0) as usize);
    pids.into_iter().filter(|&pid| pid > 1 && pid != me).filter(|&pid| {
        let mut info: libc::proc_bsdshortinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdshortinfo>() as libc::c_int;
        let got = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDT_SHORTBSDINFO, 0, (&mut info as *mut libc::proc_bsdshortinfo).cast(), size) };
        got == size && info.pbsi_uid == uid
    }).filter(|&pid| unsafe {
        sandbox_check(pid, data.as_ptr(), FILTER_PATH | NO_REPORT, mark.as_ptr()) == 0
            && sandbox_check(pid, data.as_ptr(), FILTER_PATH | NO_REPORT, decoy.as_ptr()) == 1
            && sandbox_check(pid, data.as_ptr(), FILTER_PATH | NO_REPORT, probe.as_ptr()) == 1
    }).collect()
}

#[cfg(not(target_os = "macos"))]
pub fn sandboxed_with(_mark: &Path) -> Vec<i32> {
    Vec::new()
}

/// Ferma tutto ciò che gira nei profili del giro: prima li si ferma (SIGSTOP, così un ciclo di fork non ne fa altri), poi
/// SIGKILL, finché ne resta qualcuno (al più 20 giri).
pub fn reap_sandboxed(mark: &Path) -> usize {
    let mut killed = 0;
    for _ in 0..20 {
        let pids = sandboxed_with(mark);
        if pids.is_empty() {
            break;
        }
        for &p in &pids {
            unsafe { libc::kill(p, libc::SIGSTOP) };
        }
        for &p in &pids {
            unsafe { libc::kill(p, libc::SIGKILL) };
        }
        killed += pids.len();
        std::thread::sleep(Duration::from_millis(100));
    }
    killed
}

/// Finito il principale, SIGHUP al gruppo del giro, come fa un terminale che si chiude: ciò che il comando ha lasciato in
/// background con un `&` nudo se ne va, ciò che ha staccato apposta (`nohup`, `setsid`: muse-resume, il login di
/// Cloudflare) resta. Prima il gruppo, fuori dal job di launchd, restava vivo per sempre e scriveva ancora nel file
/// `out` già cancellato (09/11, revisione); un tempo lo toglieva il SIGKILL di launchd al riavvio dopo.
/// Prima si aspetta che chi è appena partito con `nohup` (o `setsid`) abbia fatto in tempo a ignorare il segnale: fino al
/// 16/12 si aspettava un secondo, e a Mac carico un `nohup` lanciato subito prima della fine del comando non ci arrivava
/// (moriva col gruppo: il test di riavvio rosso una volta su due nella suite intera). Ora si aspetta l'evento: nessun
/// processo del gruppo ancora a metà partenza (`starting_in_group`). Un processo che non esegue mai un programma (una
/// subshell in background) resta «a metà» per sempre: per lui il segnale parte comunque dopo `SETTLE_MAX`.
const SETTLE_MAX: Duration = Duration::from_secs(10);

fn hang_up_group() {
    #[cfg(unix)]
    unsafe {
        if libc::getpgrp() == libc::getpid() {
            let end = std::time::Instant::now() + SETTLE_MAX;
            while starting_in_group(libc::getpgrp(), libc::getpid()) > 0 && std::time::Instant::now() < end {
                std::thread::sleep(Duration::from_millis(20));
            }
            libc::signal(libc::SIGHUP, libc::SIG_IGN);
            libc::kill(-libc::getpgrp(), libc::SIGHUP);
        }
    }
}

/// The processes of group `pgid` (but `me`) still starting: forked and not yet running a program of their own (the
/// kernel's «exec» flag: P_EXEC on macOS, no PF_FORKNOEXEC on Linux), or still `nohup`/`setsid`, which ignore the SIGHUP
/// (or leave the group) and then run the command. A zombie or a process on its way out does not count.
#[cfg(target_os = "macos")]
fn starting_in_group(pgid: i32, me: i32) -> usize {
    const PROC_FLAG_EXEC: u32 = 0x4000;
    const PROC_FLAG_INEXIT: u32 = 0x4;
    let mut pids = vec![0i32; 8192];
    let n = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), (pids.len() * std::mem::size_of::<i32>()) as libc::c_int) };
    pids.truncate(n.max(0) as usize);
    pids.into_iter()
        .filter(|&pid| pid > 1 && pid != me)
        .filter(|&pid| {
            let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
            let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
            let got = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size) };
            if got != size || info.pbi_pgid as i32 != pgid || info.pbi_flags & PROC_FLAG_INEXIT != 0 {
                return false;
            }
            let comm: Vec<u8> = info.pbi_comm.iter().take_while(|&&c| c != 0).map(|&c| c as u8).collect();
            info.pbi_flags & PROC_FLAG_EXEC == 0 || comm == b"nohup" || comm == b"setsid"
        })
        .count()
}

#[cfg(target_os = "linux")]
fn starting_in_group(pgid: i32, me: i32) -> usize {
    const PF_FORKNOEXEC: u64 = 0x40;
    let Ok(dir) = std::fs::read_dir("/proc") else { return 0 };
    dir.flatten()
        .filter_map(|e| e.file_name().to_str()?.parse::<i32>().ok())
        .filter(|&pid| pid != me)
        .filter(|&pid| {
            let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else { return false };
            // «pid (comm) state ppid pgrp session tty tpgid flags …»: comm may hold spaces and parentheses
            let (Some(open), Some(close)) = (stat.find('('), stat.rfind(')')) else { return false };
            let comm = &stat[open + 1..close];
            let f: Vec<&str> = stat[close + 1..].split_whitespace().collect();
            let (Some(state), Some(pgrp), Some(flags)) = (f.first(), f.get(2).and_then(|v| v.parse::<i32>().ok()), f.get(6).and_then(|v| v.parse::<u64>().ok())) else { return false };
            pgrp == pgid && *state != "Z" && *state != "X" && (flags & PF_FORKNOEXEC != 0 || comm == "nohup" || comm == "setsid")
        })
        .count()
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn starting_in_group(_pgid: i32, _me: i32) -> usize {
    0
}

/// `rc` si scrive per ultimo e per rinomina: chi lo trova ha l'uscita intera su file.
fn finish(dir: &Path, code: i32) -> i32 {
    let tmp = dir.join("rc.tmp");
    if std::fs::write(&tmp, code.to_string()).is_ok() {
        let _ = std::fs::rename(&tmp, dir.join("rc"));
    }
    code
}

/// Il segnale di un ritorno a un binario di prima (`jarvis-channels staccati`): finché c'è (e per al più mezz'ora) i turni
/// e i cron nuovi non lanciano il loro giro staccato. Un binario di prima non sa riagganciarsi a un giro staccato: lo
/// rifarebbe accanto a quello vivo. I giri in più (passi dopo un turno chiuso, giri dei lavori in background) invece
/// passano e si aspettano: un binario di prima non li conosce, fermati restavano a metà e poi partivano fuori tempo col
/// binario nuovo (09/11, revisione). Quando non resta niente in volo il segnale diventa «tutto»: da lì si ferma ogni giro.
pub const HOLD: &str = ".ferma";
const HOLD_MAX: Duration = Duration::from_secs(1800);
const HOLD_ALL: &str = "tutto";

fn hold_state(runs: &Path) -> Option<bool> {
    let p = runs.join(HOLD);
    let fresh = std::fs::metadata(&p).and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().unwrap_or_default() < HOLD_MAX);
    fresh.then(|| std::fs::read_to_string(&p).is_ok_and(|c| c.trim() == HOLD_ALL))
}

fn held(runs: &Path) -> bool {
    hold_state(runs).is_some()
}

/// Ferma anche i giri in più: il ritorno indietro ha già visto tutto fermo.
pub fn held_all(runs: &Path) -> bool {
    hold_state(runs) == Some(true)
}

/// Prima di lanciare un giro staccato: la cartella prima, il segnale dopo. Chi passa il controllo ha già la sua cartella,
/// e `staccati`, che scrive il segnale e poi guarda le cartelle, lo vede sempre; prima un giro che aveva passato il
/// controllo ma non ancora creato la cartella (6-23 ms) sfuggiva, e il binario di prima lo rifaceva accanto (09/11).
/// `primary` (turno, cron): aspetta finché il segnale c'è, e il lavoro resta in coda per chi riparte, qualunque binario
/// sia; un giro in più aspetta solo il segnale «tutto».
pub async fn claim(runs: &Path, dir: &Path, primary: bool) {
    loop {
        let _ = std::fs::create_dir_all(dir);
        let stop = if primary { held(runs) } else { held_all(runs) };
        if !stop {
            return;
        }
        // vuota: nessun giro qui, solo il posto preso
        let _ = std::fs::remove_dir(dir);
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// Un giro in più che non passa da una cartella (turno su Topics): aspetta solo il segnale «tutto».
pub async fn wait_hold_all(runs: &Path) {
    while held_all(runs) {
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// Le cartelle dei giri con il sorvegliante ancora vivo.
pub fn live(runs: &Path) -> Vec<PathBuf> {
    subdirs(runs).into_iter().filter(|d| alive(d)).collect()
}

/// Le cartelle di un lavoro non ancora finito: giro vivo, uscita scritta e non ancora consegnata, o posto appena preso
/// (`claim`) da un giro che sta partendo. Una cartella morta senza uscita e vecchia è di un giro che nessuno riprende.
fn busy_dirs(runs: &Path) -> Vec<PathBuf> {
    subdirs(runs)
        .into_iter()
        .filter(|d| {
            let starting = pid_of(d).is_none() && std::fs::metadata(d).and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().unwrap_or_default() < Duration::from_secs(60));
            alive(d) || exit_code(d).is_some() || starting
        })
        .collect()
}

fn subdirs(runs: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(runs).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect()
}

/// All'avvio: le cartelle che nessuno riprenderà più (giro finito o morto, e `keep` dice che non serve) si tolgono.
/// Un giro ancora vivo resta, anche se nessuno lo aspetta: lo si toglie al prossimo avvio, quando avrà finito.
pub fn sweep(runs: &Path, keep: impl Fn(&Path) -> bool) -> usize {
    let mut n = 0;
    for d in subdirs(runs) {
        if !keep(&d) && !alive(&d) {
            forget(&d);
            n += 1;
        }
    }
    n
}

/// Ciò che un binario di prima perderebbe o rifarebbe: giri staccati non finiti, passi dopo un turno chiuso, giri in più
/// dei lavori, turni che stanno consegnando (risposta già in coda, riga ancora aperta: il binario di prima la rimanderebbe).
fn in_flight(home: &Path) -> Vec<String> {
    let mut left: Vec<String> = busy_dirs(&home.join("runs")).iter().map(|d| format!("giro {}", d.display())).collect();
    if let Ok(c) = rusqlite::Connection::open_with_flags(home.join("channels.sqlite"), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY) {
        let _ = c.busy_timeout(Duration::from_secs(5));
        for (what, q) in [
            ("passi dopo un turno chiuso", "SELECT COUNT(*) FROM turn_after"),
            ("giri in più dei lavori in background", "SELECT COUNT(*) FROM bg_rounds"),
            ("turni a metà consegna", "SELECT COUNT(*) FROM turns t WHERE t.status = 'pending' AND EXISTS (SELECT 1 FROM outbox o WHERE o.origin = 'turno:' || t.id)"),
        ] {
            let n: i64 = c.query_row(q, [], |r| r.get(0)).unwrap_or(0);
            if n > 0 {
                left.push(format!("{what}: {n}"));
            }
        }
    }
    left
}

/// `jarvis-channels staccati [--aspetta S] [--libera]`: prima di rimettere un binario di prima. Ferma la partenza di turni
/// e cron nuovi e aspetta, al più S secondi, che ciò che è in volo finisca e si consegni (`in_flight`). Esce 0 quando non
/// resta niente per due letture di fila a 1,5 s, e il segnale diventa «tutto» (lo toglie il prossimo avvio, o `--libera`);
/// 1 se qualcosa è ancora in volo (e il segnale si toglie: il servizio riprende normale).
pub fn hold_cli(home: &Path, args: &[String]) -> i32 {
    let runs = home.join("runs");
    if args.iter().any(|a| a == "--libera") {
        let _ = std::fs::remove_file(runs.join(HOLD));
        return 0;
    }
    // Ctrl-C (o un kill) mentre aspetta: il segnale `.ferma` si toglie, altrimenti turni e cron nuovi restano fermi fino a
    // mezz'ora. Il gestore alza solo un flag; il giro di attesa lo guarda ogni 100 ms
    #[cfg(unix)]
    unsafe {
        libc::signal(libc::SIGINT, on_interrupt as *const () as libc::sighandler_t);
        libc::signal(libc::SIGTERM, on_interrupt as *const () as libc::sighandler_t);
    }
    let wait = args.iter().position(|a| a == "--aspetta").and_then(|i| args.get(i + 1)).and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let _ = std::fs::create_dir_all(&runs);
    if std::fs::write(runs.join(HOLD), "").is_err() {
        eprintln!("non riesco a scrivere {}", runs.join(HOLD).display());
        return 2;
    }
    let end = std::time::Instant::now() + Duration::from_secs(wait);
    let mut quiet = 0;
    loop {
        let left = in_flight(home);
        quiet = if left.is_empty() { quiet + 1 } else { 0 };
        if quiet == 2 {
            // da qui nessun giro parte più, nemmeno quelli in più; e un ultimo sguardo per ciò che è nato fra le letture
            let _ = std::fs::write(runs.join(HOLD), HOLD_ALL);
            let last = in_flight(home);
            if last.is_empty() {
                println!("niente in volo: si può cambiare binario");
                return 0;
            }
            let _ = std::fs::write(runs.join(HOLD), "");
            quiet = 0;
        }
        if std::time::Instant::now() >= end {
            let _ = std::fs::remove_file(runs.join(HOLD));
            for d in &left {
                println!("in volo: {d}");
            }
            return 1;
        }
        for _ in 0..15 {
            if INTERRUPTED.load(Ordering::SeqCst) {
                let _ = std::fs::remove_file(runs.join(HOLD));
                println!("interrotto: il segnale è tolto, il servizio riprende normale");
                return 130;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

static INTERRUPTED: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn on_interrupt(_: libc::c_int) {
    INTERRUPTED.store(true, Ordering::SeqCst);
}

/// Ciò che un binario che non stacca i giri perderebbe o rifarebbe al riavvio e che i cron aperti e i figli del gruppo non
/// mostrano: un turno in corso (il suo `claude` è un figlio, ma passa dal muro o da Topics), la risposta di un turno ancora
/// in coda, un invio a metà (il nuovo lo rimanda), un avviso di avanzamento aperto.
fn undelivered(c: &rusqlite::Connection) -> Vec<String> {
    let mut left = vec![];
    for (what, q) in [
        ("turni in corso", "SELECT COUNT(*) FROM turns WHERE status = 'pending'"),
        ("risposte di un turno ancora in coda", "SELECT COUNT(*) FROM outbox WHERE status = 'pending' AND origin LIKE 'turno:%'"),
        ("invii a metà", "SELECT COUNT(*) FROM outbox WHERE status = 'sending'"),
        ("avvisi di avanzamento aperti", "SELECT COUNT(*) FROM outbox WHERE status = 'avanzamento'"),
    ] {
        let n: i64 = c.query_row(q, [], |r| r.get(0)).unwrap_or(0);
        if n > 0 {
            left.push(format!("{what}: {n}"));
        }
    }
    left
}

/// `jarvis-channels quieto --aspetta S [--gruppo PID]`: prima di mettere in servizio questo binario al posto di uno che
/// non stacca i giri (prima di `detach-run`). Quello uccide al riavvio i figli che ha nel suo gruppo (cron a comando,
/// turni nel muro), e il binario nuovo li rifarebbe da capo: si aspetta, al più S secondi, un momento senza cron aperti,
/// senza figli nel gruppo del servizio e senza turni in corso o messaggi a metà consegna (`undelivered`). Esce 0 a
/// momento trovato, 1 se non arriva (e non si cambia niente).
pub fn quiet_cli(home: &Path, args: &[String]) -> i32 {
    let arg = |k: &str| args.iter().position(|a| a == k).and_then(|i| args.get(i + 1)).and_then(|s| s.parse::<u64>().ok());
    let (wait, group) = (arg("--aspetta").unwrap_or(0), arg("--gruppo"));
    let end = std::time::Instant::now() + Duration::from_secs(wait);
    loop {
        let mut left = vec![];
        if let Ok(c) = rusqlite::Connection::open_with_flags(home.join("channels.sqlite"), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY) {
            let _ = c.busy_timeout(Duration::from_secs(5));
            let open: Vec<String> = c
                .prepare("SELECT job FROM cron_runs WHERE end IS NULL")
                .and_then(|mut q| q.query_map([], |r| r.get(0)).map(|m| m.flatten().collect()))
                .unwrap_or_default();
            left.extend(open.into_iter().map(|j| format!("cron aperto: {j}")));
            left.extend(undelivered(&c));
        }
        if let Some(g) = group {
            left.extend(group_members(g).into_iter().map(|p| format!("figlio del servizio: {p}")));
        }
        if left.is_empty() {
            println!("momento quieto: si può riavviare");
            return 0;
        }
        if std::time::Instant::now() >= end {
            for l in &left {
                println!("in volo: {l}");
            }
            return 1;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

/// I processi del gruppo `pgid` tranne il capo (`ps`, che c'è su macOS e Linux). Un `ps` che non parte dice «qualcuno»:
/// meglio non riavviare che riavviare alla cieca.
fn group_members(pgid: u64) -> Vec<String> {
    let Ok(out) = std::process::Command::new("ps").args(["-A", "-o", "pid=,pgid=,comm="]).output() else { return vec!["ps non parte".into()] };
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| {
            let mut f = l.split_whitespace();
            let (pid, pg) = (f.next()?.parse::<u64>().ok()?, f.next()?.parse::<u64>().ok()?);
            (pg == pgid && pid != pgid).then(|| format!("{pid} {}", f.collect::<Vec<_>>().join(" ")))
        })
        .collect()
}

/// La cartella dei giri accanto al database (`<home>/runs`); senza file (database in memoria) una temporanea.
pub fn runs_dir(db_path: Option<&str>) -> PathBuf {
    match db_path.filter(|p| !p.is_empty()) {
        Some(p) => Path::new(p).parent().unwrap_or(Path::new(".")).join("runs"),
        None => std::env::temp_dir().join(format!("jc-runs-{}", std::process::id())),
    }
}

/// Un'impronta che non cambia fra un processo e l'altro né con la versione di Rust (FNV-1a a 64 bit): serve a chiavi
/// che devono restare uguali dopo un riavvio (giri in più, id di consegna).
pub fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf29ce484222325u64, |h, b| (h ^ u64::from(*b)).wrapping_mul(0x100000001b3))
}
