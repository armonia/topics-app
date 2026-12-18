//! rollback --backup DIR [--apply]: rimette i plist vecchi (DIR/*.plist) in ~/Library/LaunchAgents e riavvia i servizi.
//! Senza --apply stampa soltanto cosa farebbe: i servizi vivi non si toccano da qui prima del via al pacchetto (C1).
use hub_service::arg;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let Some(backup) = arg(&args, "--backup").map(PathBuf::from) else {
        eprintln!("uso: rollback --backup DIR [--apply]");
        std::process::exit(2);
    };
    let apply = args.iter().any(|a| a == "--apply");
    let agents = PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Library/LaunchAgents");
    let uid = String::from_utf8_lossy(&Command::new("id").arg("-u").output().map(|o| o.stdout).unwrap_or_default()).trim().to_string();
    let mut plists: Vec<_> = std::fs::read_dir(&backup).map(|d| d.filter_map(|e| e.ok()).map(|e| e.path()).collect()).unwrap_or_default();
    plists.retain(|p| p.extension().is_some_and(|e| e == "plist"));
    plists.sort();
    if plists.is_empty() {
        eprintln!("nessun plist in {}", backup.display());
        std::process::exit(1);
    }
    for p in &plists {
        let dest = agents.join(p.file_name().unwrap());
        let label = p.file_stem().unwrap().to_string_lossy().into_owned();
        println!("{}rimetto {} -> {}", if apply { "" } else { "(prova) " }, p.display(), dest.display());
        if apply {
            let _ = Command::new("launchctl").args(["bootout", &format!("gui/{uid}/{label}")]).status();
            std::fs::copy(p, &dest).expect("copia del plist");
            let ok = Command::new("launchctl").args(["bootstrap", &format!("gui/{uid}")]).arg(&dest).status().is_ok_and(|s| s.success());
            if !ok {
                eprintln!("bootstrap fallito per {label}");
                std::process::exit(1);
            }
        }
    }
}
