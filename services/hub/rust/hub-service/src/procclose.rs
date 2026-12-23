//! Chiusura sicura di un processo per la tray e il ponte (traccia R3). Chi chiude indica il pid e l'istante di nascita
//! che ha visto: se il pid nel frattempo è di un altro processo (riusato) non si tocca. SIGTERM, poi SIGKILL dopo una
//! tregua. Mai il sistema: pid 1, questo servizio, processi di altri utenti, binari di macOS.
use std::process::Command;
use std::time::{Duration, Instant};

unsafe extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
}
const SIGTERM: i32 = 15;
const SIGKILL: i32 = 9;

#[derive(Debug, Clone, PartialEq)]
pub struct Proc {
    pub stat: String,
    /// Come lo stampa `ps -o lstart` con LC_ALL=C: «Mon Nov  9 10:00:00 2026», al secondo.
    pub started: String,
    pub user: String,
    pub command: String,
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    /// Il processo non c'era più (o era già uno zombie): niente da fare.
    Gone,
    Terminated,
    Killed,
}

#[derive(Debug, PartialEq)]
pub enum Refusal {
    NotFound,
    /// L'istante di nascita non è quello visto da chi chiede: il pid è stato riusato.
    Reused { now: String },
    System(&'static str),
    Failed(String),
}

/// Il mondo che serve alla chiusura: ps e i segnali. Nei test lo sostituisce un finto.
pub trait Sys {
    fn read(&self, pid: u32) -> Option<Proc>;
    fn signal(&self, pid: u32, sig: i32) -> bool;
    fn me(&self) -> u32;
    /// Il supervisore, quando c'è: chiuderlo spegne le porte e taglia le risposte in corso.
    fn parent(&self) -> u32;
}

pub struct RealSys;

impl Sys for RealSys {
    fn read(&self, pid: u32) -> Option<Proc> {
        let o = Command::new("ps").env("LC_ALL", "C").args(["-o", "stat=,lstart=,user=,command=", "-p", &pid.to_string()]).output().ok()?;
        parse_ps_line(String::from_utf8_lossy(&o.stdout).lines().next()?)
    }
    fn signal(&self, pid: u32, sig: i32) -> bool {
        // SAFETY: kill(2) con un pid positivo e un segnale noto; nessun puntatore in gioco.
        unsafe { kill(pid as i32, sig) == 0 }
    }
    fn me(&self) -> u32 {
        std::process::id()
    }
    fn parent(&self) -> u32 {
        std::os::unix::process::parent_id()
    }
}

/// `stat lstart(5 token) user command...`
pub fn parse_ps_line(line: &str) -> Option<Proc> {
    let mut it = line.split_whitespace();
    let stat = it.next()?.to_string();
    let started = (0..5).map(|_| it.next()).collect::<Option<Vec<_>>>()?.join(" ");
    let user = it.next()?.to_string();
    let command = it.collect::<Vec<_>>().join(" ");
    Some(Proc { stat, started, user, command })
}

/// Percorsi di macOS e dei suoi demoni: mai chiusi da qui, nemmeno col pid giusto.
const SYSTEM_PREFIXES: [&str; 7] = ["/System/", "/usr/libexec/", "/usr/sbin/", "/sbin/", "/usr/bin/", "/Library/Apple/", "/bin/"];

fn is_gone(p: &Proc) -> bool {
    p.stat.starts_with('Z')
}

pub fn close(sys: &dyn Sys, pid: u32, started: &str, grace: Duration) -> Result<Outcome, Refusal> {
    if pid <= 1 {
        return Err(Refusal::System("pid di sistema"));
    }
    if pid == sys.me() || pid == sys.parent() {
        return Err(Refusal::System("è il servizio stesso"));
    }
    let Some(p) = sys.read(pid) else { return Err(Refusal::NotFound) };
    if p.started != started.split_whitespace().collect::<Vec<_>>().join(" ") {
        return Err(Refusal::Reused { now: p.started });
    }
    let mine = sys.read(sys.me()).map(|m| m.user);
    if mine.as_deref() != Some(p.user.as_str()) {
        return Err(Refusal::System("processo di un altro utente"));
    }
    if SYSTEM_PREFIXES.iter().any(|s| p.command.starts_with(s)) {
        return Err(Refusal::System("programma di macOS"));
    }
    if is_gone(&p) {
        return Ok(Outcome::Gone);
    }
    if !sys.signal(pid, SIGTERM) {
        return Err(Refusal::Failed("SIGTERM non consegnato".into()));
    }
    let until = Instant::now() + grace;
    while Instant::now() < until {
        std::thread::sleep(Duration::from_millis(50));
        // il pid può essere stato riusato nella tregua: se la nascita è cambiata, il nostro è morto
        match sys.read(pid) {
            None => return Ok(Outcome::Terminated),
            Some(n) if n.started != p.started || is_gone(&n) => return Ok(Outcome::Terminated),
            _ => {}
        }
    }
    // ultimo controllo prima del colpo: se nel frattempo è un altro processo, non si spara
    match sys.read(pid) {
        Some(n) if n.started == p.started && !is_gone(&n) => {}
        _ => return Ok(Outcome::Terminated),
    }
    sys.signal(pid, SIGKILL);
    for _ in 0..40 {
        std::thread::sleep(Duration::from_millis(50));
        match sys.read(pid) {
            None => return Ok(Outcome::Killed),
            Some(n) if n.started != p.started || is_gone(&n) => return Ok(Outcome::Killed),
            _ => {}
        }
    }
    Err(Refusal::Failed("il processo resiste a SIGKILL".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Child, Stdio};

    fn spawn(script: &str) -> Child {
        Command::new("sh").args(["-c", script]).stdout(Stdio::null()).stderr(Stdio::null()).spawn().expect("sh")
    }

    fn wait_alive(pid: u32) -> Proc {
        for _ in 0..50 {
            if let Some(p) = RealSys.read(pid) {
                return p;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("processo finto non visibile");
    }

    #[test]
    fn terminates_with_sigterm() {
        let mut c = spawn("sleep 60");
        let p = wait_alive(c.id());
        let r = close(&RealSys, c.id(), &p.started, Duration::from_secs(2));
        assert_eq!(r, Ok(Outcome::Terminated));
        let _ = c.wait();
    }

    #[test]
    fn escalates_to_sigkill_when_term_is_ignored() {
        // il figlio ignora SIGTERM: solo SIGKILL lo ferma
        let mut c = spawn("trap '' TERM; while :; do sleep 1; done");
        let p = wait_alive(c.id());
        std::thread::sleep(Duration::from_millis(300)); // il trap deve essere armato
        let r = close(&RealSys, c.id(), &p.started, Duration::from_millis(400));
        assert_eq!(r, Ok(Outcome::Killed));
        let _ = c.wait();
    }

    #[test]
    fn refuses_a_reused_pid() {
        let mut c = spawn("sleep 60");
        let p = wait_alive(c.id());
        let r = close(&RealSys, c.id(), "Mon Jan  1 00:00:00 2001", Duration::from_millis(200));
        assert!(matches!(r, Err(Refusal::Reused { ref now }) if *now == p.started));
        assert!(RealSys.read(c.id()).is_some_and(|x| !is_gone(&x)), "il processo vero non deve essere toccato");
        let _ = c.kill();
        let _ = c.wait();
    }

    #[test]
    fn refuses_system_processes() {
        assert_eq!(close(&RealSys, 1, "x", Duration::ZERO), Err(Refusal::System("pid di sistema")));
        assert_eq!(close(&RealSys, 0, "x", Duration::ZERO), Err(Refusal::System("pid di sistema")));
        let me = std::process::id();
        assert_eq!(close(&RealSys, me, "x", Duration::ZERO), Err(Refusal::System("è il servizio stesso")));
    }

    struct Fake(Proc);
    impl Sys for Fake {
        fn read(&self, pid: u32) -> Option<Proc> {
            (pid == 4242).then(|| self.0.clone()).or_else(|| (pid == 1).then(|| self.0.clone()))
        }
        fn signal(&self, _: u32, _: i32) -> bool {
            panic!("un processo di sistema non deve ricevere segnali")
        }
        fn me(&self) -> u32 {
            1
        }
        fn parent(&self) -> u32 {
            1
        }
    }

    #[test]
    fn refuses_macos_binaries_and_other_users() {
        let mut p = Proc { stat: "Ss".into(), started: "Mon Nov 9 10:00:00 2026".into(), user: "me".into(), command: "/usr/libexec/trustd".into() };
        // me() = 1 legge lo stesso finto: l'utente coincide, resta il percorso
        assert_eq!(close(&Fake(p.clone()), 4242, &p.started, Duration::ZERO), Err(Refusal::System("programma di macOS")));
        p.command = "/Applications/App".into();
        p.user = "root".into();
        // utente di chi chiude = quello del finto: forzo la differenza con un secondo finto
        struct Other(Proc, Proc);
        impl Sys for Other {
            fn read(&self, pid: u32) -> Option<Proc> {
                if pid == 4242 { Some(self.0.clone()) } else { Some(self.1.clone()) }
            }
            fn signal(&self, _: u32, _: i32) -> bool {
                panic!("nessun segnale")
            }
            fn me(&self) -> u32 {
                7
            }
            fn parent(&self) -> u32 {
                8
            }
        }
        let mine = Proc { user: "me".into(), ..p.clone() };
        assert_eq!(close(&Other(p.clone(), mine), 4242, &p.started, Duration::ZERO), Err(Refusal::System("processo di un altro utente")));
    }

    #[test]
    fn parses_ps_output() {
        let p = parse_ps_line("S+   Mon Nov  9 10:00:00 2026 me /bin/sh -c sleep 1").unwrap();
        assert_eq!((p.stat.as_str(), p.started.as_str(), p.user.as_str(), p.command.as_str()), ("S+", "Mon Nov 9 10:00:00 2026", "me", "/bin/sh -c sleep 1"));
    }
}
