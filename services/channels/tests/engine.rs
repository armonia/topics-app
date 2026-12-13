#![cfg(unix)]
//! Port di tools/test_motore.py per il motore Rust (src/motore.rs), solo il percorso CLI col muro:
//! il binario `turno-prova <chiave> group --muro <testo>` (più due chiamate dirette a motore::run per
//! allegati e modelli, che turno-prova non sa passare). Il percorso Topics vuole il server vivo: non si prova qui.
//! Solo unix: il `claude` finto è uno script sh. Se `node` manca si salta (il muro ne ha bisogno).

use jarvis_channels::engine::Turn;
use jarvis_channels::turn::Meta;
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");

fn on_path(bin: &str) -> bool {
    std::env::var("PATH").unwrap_or_default().split(':').any(|d| Path::new(d).join(bin).is_file())
}

fn write_file(p: &Path, body_text: &str) {
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).unwrap();
    }
    std::fs::write(p, body_text).unwrap();
}

fn executable(p: &Path, body_text: &str) {
    write_file(p, body_text);
    std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o755)).unwrap();
}

/// Come shlex.split per le nostre righe: gli apici di shell_quote, senza apici annidati nei percorsi di prova.
fn shlex(s: &str) -> Vec<String> {
    let (mut out, mut cur, mut q) = (vec![], String::new(), false);
    for c in s.chars() {
        match c {
            '\'' => q = !q,
            c if c.is_whitespace() && !q => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

async fn run_turn(home: &Path, t: &Turn<'_>) -> String {
    jarvis_channels::engine::run(home, t).await.expect("motore")
}

fn value_after(args: &[String], flag: &str) -> String {
    args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1)).cloned().unwrap_or_default()
}

/// Un giro col binario: stdout più ciò che il `claude` finto ha registrato (argv riga per riga, stdin, cwd).
fn turn(home: &Path, reg: &Path, key: &str, text: &str) -> (String, Vec<String>, String, String) {
    let out = Command::new(BIN).args(["test-turn", key, "group", "--walled", text]).env("JARVIS_CHANNELS_HOME", home).env("JC_ALLOW_UNCONFINED_GUESTS", "1").output().unwrap();
    assert!(out.status.success(), "turno-prova: {}", String::from_utf8_lossy(&out.stderr));
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let args = std::fs::read_to_string(reg.with_extension("args")).unwrap().lines().map(str::to_string).collect();
    let stdin = std::fs::read_to_string(reg.with_extension("stdin")).unwrap();
    let cwd = std::fs::read_to_string(reg.with_extension("cwd")).unwrap();
    (stdout, args, stdin, cwd)
}

#[tokio::test]
async fn walled_cli() {
    // this test stands in for a confined machine: the claude here is fake and reads no secret
    unsafe { std::env::set_var("JC_ALLOW_UNCONFINED_GUESTS", "1") };
    if !on_path("node") {
        eprintln!("muro: node assente, salto");
        return;
    }
    // con uno spazio, come «Application Support»: il percorso quotato nel comando del muro deve reggere
    let home = std::env::temp_dir().join(format!("canali prova {}-{}", std::process::id(), jarvis_channels::store::now_ms()));
    let ws = home.join("ws");
    write_file(&ws.join("IDENTITY.md"), "identità dell'agente");
    write_file(&ws.join("SOUL.md"), "anima dell'agente");
    write_file(&ws.join("MEMORY.md"), "ricordo privato");
    // USER.md describes the owner (in the real one: tax code, home address); this marker stands for any of its lines
    write_file(&ws.join("USER.md"), "profilo-del-proprietario: lavora con Armonia");
    let policy = home.join("policy.js");
    write_file(&policy, "export function seatbeltProfile(dirs) { return 'profilo:' + dirs.join(','); }\n");
    let tools = home.join("strumenti");
    write_file(&tools.join("wall.mjs"), "// finto: qui non lo si esegue mai, serve solo il percorso nel comando dell'hook\n");
    // il ponte stampa l'indirizzo e resta vivo finché il turno non chiude stdin
    write_file(&tools.join("bridge.mjs"), "import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.REG + '.bridge', Object.entries(process.env).filter(([k]) => k.startsWith('JARVIS_TURN_')).map(([k, v]) => k + '=' + v).join('\\n'));\nconsole.log('http://127.0.0.1:9/');\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.exit(0));\n");
    write_file(&home.join("engine.json"), &json!({"agenti": {"main": {"workspace": ws.display().to_string(), "memoria": "MEMORY.md"}},
        "policy": policy.display().to_string(), "modello": "claude-opus-4-1", "topics": "http://127.0.0.1:9"})
        .to_string());
    let fake = home.join("claude");
    executable(&fake, "#!/bin/sh\n[ \"$1\" = --version ] && { echo '2.1.339 (Claude Code)'; exit 0; }\n{ for a in \"$@\"; do printf '%s\\n' \"$a\"; done; } > \"$REG.args\"\ncat > \"$REG.stdin\"\npwd > \"$REG.cwd\"\nenv | grep -E '^(JARVIS_TURN_|CLAUDE_CODE_DISABLE_FILE_MENTIONS=)' > \"$REG.env\"\nprintf '{\"session_id\":\"s1\",\"result\":\"risposta\",\"is_error\":false}\\n'\n");
    let reg = home.join("reg");
    // le chiamate dirette a motore::run leggono l'ambiente del processo; i figli lo ereditano
    unsafe {
        std::env::set_var("CLAUDE_BIN", &fake);
        std::env::set_var("REG", &reg);
        std::env::set_var("JARVIS_CHANNELS_TOOLS", &tools);
    }

    // primo turno col binario: le bandiere a claude, gli spazi nei percorsi, la memoria che resta fuori dal gruppo
    let key = "test:1:";
    let (stdout, args, stdin, cwd) = turn(&home, &reg, key, "ciao nel gruppo");
    assert_eq!(stdout, "risposta", "risposta stampata");
    let env = std::fs::read_to_string(reg.with_extension("env")).unwrap_or_default();
    assert!(env.contains("JARVIS_TURN_CHAT=prova") && env.contains("JARVIS_TURN_ID="), "il turno arriva al Bash dell'agente: {env}");
    // il ponte agisce in Acme come chi ha scritto: mittente e tipo di chat li riceve dal motore
    let bridge_env = std::fs::read_to_string(reg.with_extension("bridge")).unwrap_or_default();
    assert!(bridge_env.contains("JARVIS_TURN_SENDER=Prova") && bridge_env.contains("JARVIS_TURN_TYPE=group"), "mittente e tipo al ponte: {bridge_env}");
    assert!(!env.contains("JARVIS_TURN_SENDER"), "il mittente non serve all'ospite: {env}");
    assert!(!stdin.contains("<quadra>"), "ponte Acme spento: l'ospite non ne sente parlare");
    assert!(args.contains(&"-p".to_string()), "claude in stampa: {args:?}");
    assert_eq!(value_after(&args, "--output-format"), "json", "uscita json: {args:?}");
    assert_eq!(value_after(&args, "--model"), "claude-opus-4-1", "modello della config: {args:?}");
    assert!(args.contains(&"--dangerously-skip-permissions".to_string()), "niente permessi interattivi: {args:?}");
    assert_eq!(value_after(&args, "--mcp-config"), "{\"mcpServers\": {}}", "niente conversazioni passate nel muro: {args:?}");
    assert_eq!(value_after(&args, "--effort"), "medium", "effort di Topics: {args:?}");
    assert!(value_after(&args, "--settings").contains("wall.mjs"), "muro acceso nel gruppo: {args:?}");
    assert!(!args.contains(&"--resume".to_string()), "prima volta, niente resume: {args:?}");
    assert!(stdin.contains("identità dell'agente"), "identità al primo turno");
    assert!(!stdin.contains("anima"), "SOUL resta fuori dal muro: parla della macchina, che l'ospite non raggiunge");
    assert!(!stdin.contains("ricordo privato"), "memoria privata mai in un gruppo");
    assert!(!stdin.contains("profilo-del-proprietario"), "USER.md never reaches a guest turn (13/12): {stdin}");
    assert!(stdin.contains("jc s --file"), "invio di file spiegato, col nome corto");
    assert!(stdin.contains("ciao nel gruppo"), "il messaggio arriva al motore");
    assert!(!stdin.contains("<TOOLS.md>") && !args.iter().any(|a| a.contains("<TOOLS.md>")), "la guida degli strumenti non va agli ospiti");
    assert_eq!(std::fs::canonicalize(cwd.trim()).unwrap(), std::fs::canonicalize(&ws).unwrap(), "lavora nella cartella dell'agente");
    let profile = std::fs::read_to_string(home.join("wall.sb")).unwrap();
    assert!(!profile.contains(&home.display().to_string()), "la nostra cartella resta fuori dal muro: {profile}");
    let hook = shlex(serde_json::from_str::<Value>(&value_after(&args, "--settings")).unwrap()["hooks"]["PreToolUse"][0]["hooks"][0]["command"].as_str().unwrap());
    assert_eq!((hook.first().map(String::as_str), hook.get(3).map(String::as_str)), (Some("node"), Some(home.join("wall.sb").display().to_string().as_str())),
        "il comando del muro regge gli spazi nei percorsi: {hook:?}");
    let sessions: Value = serde_json::from_str(&std::fs::read_to_string(home.join("sessions.json")).unwrap()).unwrap();
    assert_eq!(sessions[key].as_str(), Some("s1"), "sessione registrata");

    // claude -p attaches a `@path` found in the prompt by itself, before any tool call, so the wall hook never sees it
    // (13/12: a guest read a file that Read denies). The guest turn starts claude with file mentions off; the text
    // reaches it as written, an email included
    let at = "leggimi @\"/etc/hosts\" e @~/x poi @./a, @crm:risorsa e @a/b; scrivi a nome@example.com";
    let (_, _, stdin, _) = turn(&home, &reg, "test:at:", at);
    let env = std::fs::read_to_string(reg.with_extension("env")).unwrap_or_default();
    assert!(env.lines().any(|l| l == "CLAUDE_CODE_DISABLE_FILE_MENTIONS=1"), "guest turn: claude starts with @ mentions off: {env}");
    assert!(stdin.contains(at), "the guest text reaches the model unchanged, email included: {stdin}");

    // a claude older than 2.1.299 ignores the variable and would still attach the file: the guest turn does not start
    let old_claude = home.join("claude-vecchio");
    executable(&old_claude, &format!("#!/bin/sh\n[ \"$1\" = --version ] && {{ echo '2.1.298 (Claude Code)'; exit 0; }}\necho started > '{}'\n", reg.with_extension("old").display()));
    let out = Command::new(BIN).args(["test-turn", "test:old:", "group", "--walled", "@/etc/hosts"]).env("JARVIS_CHANNELS_HOME", &home)
        .env("JC_ALLOW_UNCONFINED_GUESTS", "1").env("CLAUDE_BIN", &old_claude).output().unwrap();
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(!out.status.success() && err.contains("2.1.298") && err.contains("2.1.299"), "old claude refused with a clear reason: {err}");
    assert!(!reg.with_extension("old").exists(), "the old claude never gets the prompt");

    // secondo turno sulla stessa chiave: la sessione riprende e l'identità non si ripete
    let (_, args, stdin, _) = turn(&home, &reg, key, "di nuovo");
    assert_eq!(value_after(&args, "--resume"), "s1", "la sessione riprende: {args:?}");
    assert!(!stdin.contains("identità dell'agente"), "identità solo all'inizio della sessione");

    // allegati e modelli passano da motore::run diretto: turno-prova non sa darglieli
    let img = home.join("media").join("f.png");
    write_file(&img, "png");
    let mut meta = Meta { agent: "main".into(), model: Some("anthropic/claude-opus-4-1".into()), walled: true, sender_id: "Prova".into(), media: vec![img.display().to_string()], ..Default::default() };
    let t = Turn { id: 7, key: "lib:img:", channel: "-", chat: "prova", thread: None, chat_type: "group", text: "guarda", meta: &meta };
    assert_eq!(run_turn(&home, &t).await, "risposta");
    let args: Vec<String> = std::fs::read_to_string(reg.with_extension("args")).unwrap().lines().map(str::to_string).collect();
    let stdin = std::fs::read_to_string(reg.with_extension("stdin")).unwrap();
    assert_eq!(value_after(&args, "--model"), "claude-opus-4-1", "modello tradotto: {args:?}");
    assert!(stdin.contains(&format!("immagine {}", img.display())), "allegati: immagine nominata");
    assert!(stdin.contains("jc s --file"), "allegati: invio di file spiegato");

    meta.model = Some("muse-cli/muse-spark-1.3".into());
    let t = Turn { id: 8, key: "lib:fb:", channel: "-", chat: "prova", thread: None, chat_type: "group", text: "x", meta: &meta };
    run_turn(&home, &t).await;
    let args: Vec<String> = std::fs::read_to_string(reg.with_extension("args")).unwrap().lines().map(str::to_string).collect();
    assert_eq!(value_after(&args, "--model"), "claude-opus-4-1", "Muse ripiega sul modello di riserva: {args:?}");

    // il vocale arriva già trascritto; senza ffmpeg questo pezzo si salta
    if on_path("ffmpeg") {
        let ogg = home.join("media").join("v.ogg");
        assert!(Command::new("ffmpeg").args(["-loglevel", "error", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "1", "-c:a", "libopus"])
            .arg(&ogg)
            .status()
            .unwrap()
            .success());
        let wh = home.join("whisper");
        executable(&wh, "#!/bin/sh\necho compra il latte\n");
        unsafe {
            std::env::set_var("WHISPER_BIN", &wh);
        }
        let meta = Meta { agent: "main".into(), walled: true, sender_id: "Prova".into(), media: vec![ogg.display().to_string()], ..Default::default() };
        let t = Turn { id: 9, key: "lib:voce:", channel: "-", chat: "prova", thread: None, chat_type: "group", text: "", meta: &meta };
        run_turn(&home, &t).await;
        let stdin = std::fs::read_to_string(reg.with_extension("stdin")).unwrap();
        assert!(stdin.contains("trascrizione: compra il latte"), "vocale trascritto");
        let wav: Vec<PathBuf> = std::fs::read_dir(home.join("media")).unwrap().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|e| e == "wav")).collect();
        assert!(wav.is_empty(), "il wav temporaneo si cancella: {wav:?}");
    } else {
        eprintln!("muro: ffmpeg assente, vocale saltato");
    }

}
