#![cfg(target_os = "macos")]
//! A fine giro si ferma tutto ciò che gira nei profili del turno murato, anche ciò che l'ospite ha staccato apposta
//! (`nohup`, `setsid`, doppio fork): il SIGHUP al gruppo non lo prende, e il 14/12 un `nohup` del muro restava vivo,
//! figlio di launchd. Il sorvegliante lo ritrova col sandbox (`reap_sandboxed`): un processo non esce dal suo profilo.

use jarvis_channels::detach_run::{Proc, Run, Spec};
use std::time::Duration;

fn alive(pid: i32) -> bool {
    unsafe { libc::kill(pid, 0) == 0 }
}

#[tokio::test]
async fn detached_guest_processes_die_with_the_round() {
    let base = std::env::temp_dir().join(format!("jc-reap-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).unwrap();
    let base = base.canonicalize().unwrap();
    let mark = base.join("sandbox-segno");
    let profile = base.join("p.sb");
    // come i profili veri: ammette il segno del giro, nega un file di sistema che fuori da un sandbox si legge sempre
    // i segni degli altri giri negati (qui l'altro test, nello stesso processo): un profilo vero nega tutto di default
    std::fs::write(&profile, format!("(version 1)\n(allow default)\n(deny file-read-data (literal \"/private/etc/shells\"))\n(deny file-read* (regex #\"/sandbox-[^/]*$\"))\n(allow file-read* (literal {:?}))\n", mark.display().to_string())).unwrap();
    // il comando dell'ospite: un figlio che si stacca (fork, setsid) e scrive il suo pid, mentre il comando esce subito
    let daemon = format!("/usr/bin/sandbox-exec -f '{}' /usr/bin/perl -e 'use POSIX; exit 0 if fork; POSIX::setsid(); exit 0 if fork; open F, \">\", \"{}/pid\"; print F $$; close F; sleep 300'", profile.display(), base.display());
    // un processo fuori da ogni sandbox, dello stesso utente: non va toccato
    let mut bystander = std::process::Command::new("/bin/sleep").arg("300").spawn().unwrap();
    let dir = base.join("giro");
    std::fs::create_dir_all(&dir).unwrap();
    // il comando esce quando il demone c'è (su un Mac carico il demone può metterci più di un secondo a scrivere il pid)
    let wait_pid = format!("i=0; while [ ! -s '{}/pid' ] && [ $i -lt 200 ]; do sleep 0.1; i=$((i+1)); done", base.display());
    let spec = Spec { main: Proc { program: "/bin/sh".into(), args: vec!["-c".into(), format!("{daemon}; {wait_pid}")], ..Default::default() }, reap_mark: Some(mark.display().to_string()), ..Default::default() };
    let mut run = Run::start(&dir, &spec, None).unwrap();
    tokio::time::timeout(Duration::from_secs(30), run.wait()).await.expect("il giro finisce");
    let pid: i32 = std::fs::read_to_string(base.join("pid")).unwrap().trim().parse().unwrap();
    let mut gone = false;
    for _ in 0..50 {
        if !alive(pid) {
            gone = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let still = alive(pid);
    if still {
        unsafe { libc::kill(pid, libc::SIGKILL) };
    }
    let bystander_alive = bystander.try_wait().unwrap().is_none();
    let _ = bystander.kill();
    let _ = std::fs::remove_dir_all(&base);
    assert!(gone, "il processo staccato dall'ospite ({pid}) è ancora vivo a giro finito");
    assert!(bystander_alive, "un processo fuori dal sandbox del giro non si tocca");
}

/// Un sorvegliante morto male non fa la sua pulizia: la fa chi toglie la cartella del giro (`forget`), dal segno scritto
/// nella sua spec.
#[test]
fn forgetting_a_round_stops_what_its_sandbox_left_running() {
    let base = std::env::temp_dir().join(format!("jc-reap-forget-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(base.join("giro")).unwrap();
    let base = base.canonicalize().unwrap();
    // il segno sta fuori dalla cartella del giro (come lo mette il motore): forget toglie la cartella e poi lo usa
    let mark = base.join("sandbox-segno");
    std::fs::write(&mark, "").unwrap();
    let profile = base.join("p.sb");
    // i segni degli altri giri negati (qui l'altro test, nello stesso processo): un profilo vero nega tutto di default
    std::fs::write(&profile, format!("(version 1)\n(allow default)\n(deny file-read-data (literal \"/private/etc/shells\"))\n(deny file-read* (regex #\"/sandbox-[^/]*$\"))\n(allow file-read* (literal {:?}))\n", mark.display().to_string())).unwrap();
    let spec = Spec { reap_mark: Some(mark.display().to_string()), ..Default::default() };
    std::fs::write(base.join("giro").join("spec.json"), serde_json::to_vec(&spec).unwrap()).unwrap();
    let st = std::process::Command::new("/bin/sh").arg("-c").arg(format!("/usr/bin/sandbox-exec -f '{}' /usr/bin/perl -e 'use POSIX; exit 0 if fork; POSIX::setsid(); exit 0 if fork; open F, \">\", \"{}/pid\"; print F $$; close F; sleep 300' </dev/null >/dev/null 2>&1", profile.display(), base.display())).status().unwrap();
    assert!(st.success(), "{st:?}");
    let mut pid = 0;
    for _ in 0..200 {
        if let Ok(p) = std::fs::read_to_string(base.join("pid")) {
            pid = p.trim().parse().unwrap_or(0);
            if pid > 0 {
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(pid > 0 && alive(pid));
    jarvis_channels::detach_run::forget(&base.join("giro"));
    std::thread::sleep(Duration::from_millis(300));
    let still = alive(pid);
    if still {
        unsafe { libc::kill(pid, libc::SIGKILL) };
    }
    let _ = std::fs::remove_dir_all(&base);
    assert!(!still, "dopo forget il processo staccato del giro ({pid}) è ancora vivo");
}
