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

/// L'ambiente di chi lancia un turno murato nei test: il proxy degli account (finto), e ciò che NON deve arrivare a claude
/// (un token, l'identità git del proprietario). Le due variabili di Claude Code le deve mettere il motore: tolte qui.
fn walled_env(c: &mut Command) -> &mut Command {
    c.env("JC_ALLOW_UNCONFINED_GUESTS", "1").env("ANTHROPIC_BASE_URL", "http://127.0.0.1:9")
        .env("CLAUDE_CODE_MESSAGING_TOKEN", "token-che-non-deve-passare").env("GIT_AUTHOR_NAME", "Proprietario Vero")
        .env_remove("CLAUDE_CODE_DISABLE_FILE_MENTIONS").env_remove("ENABLE_TOOL_SEARCH").env_remove("JC_SECRETS_DIR")
}

/// Un giro col binario: stdout più ciò che il `claude` finto ha registrato (argv riga per riga, stdin, cwd).
fn turn(home: &Path, reg: &Path, key: &str, text: &str) -> (String, Vec<String>, String, String) {
    // le due variabili di Claude Code le deve mettere il motore: tolte qui, quelle che arrivano al claude finto sono sue
    let out = walled_env(Command::new(BIN).args(["test-turn", key, "group", "--walled", text]).env("JARVIS_CHANNELS_HOME", home)).output().unwrap();
    assert!(out.status.success(), "turno-prova: {}", String::from_utf8_lossy(&out.stderr));
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let args = std::fs::read_to_string(reg.with_extension("args")).unwrap().lines().map(str::to_string).collect();
    let stdin = std::fs::read_to_string(reg.with_extension("stdin")).unwrap();
    let cwd = std::fs::read_to_string(reg.with_extension("cwd")).unwrap();
    (stdout, args, stdin, cwd)
}

/// @covers CHANNELS-MODEL-01
#[test]
fn engine_note_names_a_family_as_its_newest_version() {
    let family = jarvis_channels::engine::engine_note("opus", None);
    assert!(family.starts_with("Rispondi su l'ultima versione di opus:"), "{family}");
    let exact = jarvis_channels::engine::engine_note("claude-opus-5-5", None);
    assert!(exact.starts_with("Rispondi su claude-opus-5-5:"), "{exact}");
}

/// @covers CHANNELS-MODEL-01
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
    // group-guard sta nella home (finta) come quello vero: le `paths` non lo possono aprire
    let fake_home = std::env::temp_dir().join(format!("canali casa {}-{}", std::process::id(), jarvis_channels::store::now_ms()));
    let policy = fake_home.join("Projects/Jarvis/group-guard/policy.js");
    write_file(&policy, "export function seatbeltProfile(dirs) { return 'profilo:' + dirs.join(','); }\n");
    let tools = home.join("strumenti");
    write_file(&tools.join("wall.mjs"), "// finto: finisce con 0 senza dire niente, come wall.mjs quando lascia passare\n");
    // the engine sees the tools through a link, as with a state folder under /tmp (/private/tmp): the hook command must
    // name the real path (16/12: through the link wall.mjs did not load and the hook failed without blocking)
    let tools_link = home.join("strumenti collegati");
    std::os::unix::fs::symlink(&tools, &tools_link).unwrap();
    // il ponte scrive il profilo di claude (qui: tutto ammesso salvo il canarino, così il claude finto dice se gira nel
    // profilo del ponte), stampa il suo indirizzo e quello del proxy, e resta vivo finché il turno non chiude stdin
    let canary = home.join("canarino.txt");
    write_file(&canary, "segreto");
    write_file(&tools.join("bridge.mjs"), &format!("import {{ writeFileSync }} from 'node:fs';\nwriteFileSync(process.env.REG + '.bridge', Object.entries(process.env).filter(([k]) => k.startsWith('JARVIS_TURN_') || k.startsWith('JARVIS_GUEST_') || k.startsWith('JARVIS_CLAUDE_')).map(([k, v]) => k + '=' + v).join('\\n'));\nwriteFileSync(process.env.JARVIS_CLAUDE_PROFILE, '(version 1)\\n(allow default)\\n(deny file-read-data (literal {:?}))\\n');\nconsole.log('http://127.0.0.1:9/ponte http://127.0.0.1:8');\nprocess.stdin.resume();\nprocess.stdin.on('end', () => process.exit(0));\n", std::fs::canonicalize(&canary).unwrap().display().to_string()));
    write_file(&home.join("engine.json"), &json!({"agenti": {"main": {"workspace": ws.display().to_string(), "memoria": "MEMORY.md"}},
        "policy": policy.display().to_string(), "modello": "claude-opus-4-1", "topics": "http://127.0.0.1:9"})
        .to_string());
    let reg = home.join("reg");
    // il claude finto riceve solo l'ambiente che fissa il motore (niente REG): il percorso dei registri è scritto qui
    let fake = home.join("claude");
    executable(&fake, &format!("#!/bin/sh\n[ \"$1\" = --version ] && {{ echo '2.1.339 (Claude Code)'; exit 0; }}\nREG='{reg}'\n{{ for a in \"$@\"; do printf '%s\\n' \"$a\"; done; }} > \"$REG.args\"\nfor a in \"$@\"; do case \"$a\" in */mcp.json) cat \"$a\" > \"$REG.mcp\" 2>/dev/null || echo negato > \"$REG.mcp\"; stat -c %a \"$a\" > \"$REG.mcp-mode\" 2>/dev/null || stat -f %Lp \"$a\" > \"$REG.mcp-mode\";; esac; done\ncat > \"$REG.stdin\"\npwd > \"$REG.cwd\"\nenv | grep -E '^(JARVIS_(TURN|WALL|GUEST)_|CLAUDE_CODE_DISABLE_FILE_MENTIONS=|ENABLE_TOOL_SEARCH=)' > \"$REG.env\"\nenv > \"$REG.allenv\"\nif cat '{canary}' >/dev/null 2>&1; then echo letto; else echo negato; fi > \"$REG.sandbox\"\nprintf '%s' \"$JARVIS_GUEST_DIRS\" > \"$REG.dirs\"\nprintf '{{\"session_id\":\"s1\",\"result\":\"risposta\",\"is_error\":false}}\\n'\n", reg = reg.display(), canary = canary.display()));
    // le chiamate dirette a motore::run leggono l'ambiente del processo; i figli lo ereditano
    unsafe {
        std::env::set_var("CLAUDE_BIN", &fake);
        std::env::set_var("REG", &reg);
        std::env::set_var("JARVIS_CHANNELS_TOOLS", &tools_link);
        std::env::set_var("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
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
    assert!(stdin.contains("<per-chi-lavori>") && !stdin.contains("<USER.md>"), "al posto del profilo, il testo per gli ospiti: {stdin}");
    assert!(stdin.contains("jc s --file"), "invio di file spiegato, col nome corto");
    assert!(stdin.contains("ciao nel gruppo"), "il messaggio arriva al motore");
    assert!(!stdin.contains("<TOOLS.md>") && !args.iter().any(|a| a.contains("<TOOLS.md>")), "la guida degli strumenti non va agli ospiti");
    // claude gira nel profilo che scrive il ponte (14/12: il Read dell'ospite vinceva la corsa col controllo dell'hook e
    // leggeva fuori; col sandbox il kernel lo nega chiunque vinca)
    // Fuori da macOS il sandbox non c'è: un turno murato parte solo con JC_ALLOW_UNCONFINED_GUESTS e claude legge
    // davvero (la prova lo dice, così nessuno lo scambia per murato)
    let confined = if cfg!(target_os = "macos") { "negato" } else { "letto" };
    assert_eq!(std::fs::read_to_string(reg.with_extension("sandbox")).unwrap().trim(), confined, "claude murato gira nel sandbox del turno (solo macOS)");
    // l'ambiente di claude è a elenco: niente token, niente identità del proprietario, niente variabili del servizio
    let all = std::fs::read_to_string(reg.with_extension("allenv")).unwrap();
    for bad in ["CLAUDE_CODE_MESSAGING_TOKEN", "token-che-non-deve-passare", "Proprietario Vero", "REG=", "JARVIS_CHANNELS_HOME"] {
        assert!(!all.contains(bad), "{bad} non arriva a claude murato: {all}");
    }
    let gcfg = std::fs::canonicalize(jarvis_channels::engine::guest_claude_dir(&home, "-", "prova")).unwrap();
    for want in [format!("HOME={}", gcfg.display()), format!("CLAUDE_CONFIG_DIR={}", gcfg.display()), "GIT_DIR=/nonexistent/jarvis-walled".into(),
        "ANTHROPIC_BASE_URL=http://127.0.0.1:9".into(), "HTTPS_PROXY=http://127.0.0.1:8".into()] {
        assert!(all.lines().any(|l| l == want), "{want} nell'ambiente di claude: {all}");
    }
    assert!(!args.contains(&"--plugin-dir".to_string()), "niente plugin verso ~/.claude/skills nel muro: {args:?}");
    // il turno murato lavora nella cartella del suo gruppo, non in quella dell'agente (sotto la casa di Topics)
    let work = std::fs::canonicalize(home.join("guest").join("--prova")).unwrap();
    assert_eq!(std::fs::canonicalize(cwd.trim()).unwrap(), work, "lavora nella cartella del gruppo");
    assert!(work.join(".tmp").is_dir(), "con la sua cartella temporanea");
    assert!(env.lines().any(|l| l == format!("JARVIS_GUEST_DIRS={}", work.display())), "il muro conosce solo la cartella del gruppo: {env}");
    assert!(stdin.contains("<cartelle>") && stdin.contains(&work.display().to_string()), "l'ospite sa dove lavora");
    let hook = shlex(serde_json::from_str::<Value>(&value_after(&args, "--settings")).unwrap()["hooks"]["PreToolUse"][0]["hooks"][0]["command"].as_str().unwrap());
    assert_eq!((hook.first().map(String::as_str), hook.get(2).map(String::as_str), hook.get(3).map(String::as_str)), (Some("node"), Some("v3"), Some("http://127.0.0.1:9/ponte")),
        "il comando del muro regge gli spazi nei percorsi: {hook:?}");
    let real_wall = std::fs::canonicalize(tools.join("wall.mjs")).unwrap();
    assert_eq!(hook.get(1).map(String::as_str), Some(real_wall.to_str().unwrap()), "the hook names wall.mjs by its real path, not through the link: {hook:?}");
    // the hook as claude runs it (`sh -c`): 0 when wall.mjs runs, 2 (deny) when it does not load, never another failure
    // that lets the tool through
    let command = serde_json::from_str::<Value>(&value_after(&args, "--settings")).unwrap()["hooks"]["PreToolUse"][0]["hooks"][0]["command"].as_str().unwrap().to_string();
    let run_hook = || Command::new("/bin/sh").args(["-c", &command]).stdin(std::process::Stdio::null()).output().unwrap().status.code();
    assert_eq!(run_hook(), Some(0), "wall.mjs that loads: {command}");
    std::fs::rename(tools.join("wall.mjs"), tools.join("wall.mjs.via")).unwrap();
    let missing = run_hook();
    std::fs::rename(tools.join("wall.mjs.via"), tools.join("wall.mjs")).unwrap();
    assert_eq!(missing, Some(2), "wall.mjs that does not load: the hook denies (exit 2): {command}");
    let bridge_env = std::fs::read_to_string(reg.with_extension("bridge")).unwrap_or_default();
    assert!(bridge_env.contains(&format!("JARVIS_GUEST_DIRS={}", work.display())), "anche il ponte, per `send --file`: {bridge_env}");
    let sessions: Value = serde_json::from_str(&std::fs::read_to_string(home.join("sessions.json")).unwrap()).unwrap();
    assert_eq!(sessions[key].as_str(), Some("s1"), "sessione registrata");
    assert!(env.lines().any(|l| l == "JARVIS_WALL_MCP="), "senza server il muro non ammette nessun mcp__: {env}");
    assert!(!env.contains("ENABLE_TOOL_SEARCH"), "senza server MCP la ricerca degli strumenti non si tocca: {env}");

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
    let out = walled_env(Command::new(BIN).args(["test-turn", "test:old:", "group", "--walled", "@/etc/hosts"]).env("JARVIS_CHANNELS_HOME", &home)
        .env("CLAUDE_BIN", &old_claude)).output().unwrap();
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(!out.status.success() && err.contains("2.1.298") && err.contains("2.1.299"), "old claude refused with a clear reason: {err}");
    assert!(!reg.with_extension("old").exists(), "the old claude never gets the prompt");

    // il CRM solo nel suo canale: la regola del gruppo (da un config di prova, via `admit`) dà al turno solo quel server
    let cfg = home.join("config prova.json");
    // le `paths` stanno nella home (qui una finta), fuori da dove gira codice del servizio
    let project = fake_home.join("Projects").join("progetto del gruppo");
    std::fs::create_dir_all(&project).unwrap();
    write_file(&cfg, &json!({"rules": {"owners": ["discord:921"], "groups": [
        {"channel": "discord", "chat": "c-crm", "active": true, "mention": true, "mcp": {"crm": {"type": "http", "url": "https://crm.example/mcp", "oauth": "crm-prova"}},
         "paths": [project.display().to_string(), fake_home.join("Projects/non-c-e").display().to_string()]},
        {"channel": "discord", "chat": "c-casa", "active": true, "paths": ["~"]},
        {"channel": "discord", "chat": "c-strumenti", "active": true, "paths": [policy.parent().unwrap().display().to_string()]},
        {"channel": "discord", "chat": "c-projects", "active": true, "paths": ["~/Projects"]},
        {"channel": "discord", "chat": "c-ospiti", "active": true, "mention": true},
        {"channel": "discord", "chat": "c-crm-senza", "active": true, "mention": true, "mcp": {"crm": {"type": "http", "url": "https://crm.example/mcp", "oauth": "mai-fatto"}}},
        {"channel": "discord", "chat": "c-stdio", "active": true, "mcp": {"locale": {"type": "stdio", "url": "https://x.example/"}}}]}}).to_string());
    let group_turn = |chat: &str| walled_env(Command::new(BIN).args(["test-turn", &format!("prova:{chat}:"), "group", "--config", cfg.to_str().unwrap(), "--group-chat", &format!("discord:{chat}"), "ciao"])
        .env("JARVIS_CHANNELS_HOME", &home).env("HOME", &fake_home)).output().unwrap();
    let reg_args = || std::fs::read_to_string(reg.with_extension("args")).unwrap().lines().map(str::to_string).collect::<Vec<_>>();
    let reg_env = || std::fs::read_to_string(reg.with_extension("env")).unwrap_or_default();
    let all_env = || std::fs::read_to_string(reg.with_extension("allenv")).unwrap_or_default();
    // the OAuth tokens of the server, in the service's state as `tools/mcp-oauth.py login` leaves them: valid for an hour
    let canary = "GETTONE-CANARINO-4711";
    write_file(&home.join("secrets/mcp-oauth/crm-prova.json"), &json!({"token_url": "https://crm.example/token", "client_id": "c1", "refresh_token": "r1",
        "access_token": canary, "expires_at": jarvis_channels::store::now_ms() / 1000 + 3600}).to_string());
    let out = group_turn("c-crm");
    assert!(out.status.success(), "turno del canale CRM: {}", String::from_utf8_lossy(&out.stderr));
    let args = reg_args();
    // with a token the config is a file of the run, readable by claude (here the fake reads it from its sandbox), 0600;
    // the token is in no argument, no variable and no other file of the run (spec.json): any process of the user reads
    // arguments and environment (sysctl KERN_PROCARGS2), the guest's Bash included
    let mcp_path = PathBuf::from(value_after(&args, "--mcp-config"));
    assert!(mcp_path.ends_with("mcp.json") && mcp_path.starts_with(std::fs::canonicalize(home.join("runs")).unwrap()), "{args:?}");
    let mcp: Value = serde_json::from_str(&std::fs::read_to_string(reg.with_extension("mcp")).unwrap()).unwrap();
    assert_eq!(mcp, json!({"mcpServers": {"crm": {"type": "http", "url": "https://crm.example/mcp", "headers": {"Authorization": format!("Bearer {canary}")}}}}), "solo il server della regola, letto da claude: {args:?}");
    assert_eq!(std::fs::read_to_string(reg.with_extension("mcp-mode")).unwrap().trim(), "600", "the file of the run is private");
    assert!(!mcp_path.exists(), "the token of the run does not stay on disk after the run");
    assert!(!args.iter().any(|a| a.contains(canary)), "token in the arguments: {args:?}");
    assert!(!all_env().contains(canary), "token in claude's environment: {}", all_env());
    let in_runs = Command::new("grep").args(["-rl", "--exclude=mcp.json", canary, home.join("runs").to_str().unwrap()]).output().unwrap();
    assert!(String::from_utf8_lossy(&in_runs.stdout).trim().is_empty(), "token in the run folder: {}", String::from_utf8_lossy(&in_runs.stdout));
    assert!(args.contains(&"--strict-mcp-config".to_string()) && args.contains(&"--setting-sources".to_string()) && value_after(&args, "--setting-sources").is_empty(), "nessun altro MCP né impostazione: {args:?}");
    assert!(value_after(&args, "--settings").contains("wall.mjs") && args.contains(&"--max-budget-usd".to_string()), "il muro e il tetto restano: {args:?}");
    assert!(reg_env().lines().any(|l| l == "JARVIS_WALL_MCP=crm"), "il muro ammette solo crm: {}", reg_env());
    // la cartella del gruppo e quella della regola; quella che non c'è si salta
    let crm_work = std::fs::canonicalize(home.join("guest").join("--c-crm")).unwrap();
    let dirs = std::fs::read_to_string(reg.with_extension("dirs")).unwrap();
    assert_eq!(dirs, format!("{}\n{}", crm_work.display(), std::fs::canonicalize(&project).unwrap().display()), "cartelle del turno");
    assert!(!dirs.contains("non-c-e"), "{dirs}");
    // the guest is told that the paths are read only, and how to work on a copy
    let stdin = std::fs::read_to_string(reg.with_extension("stdin")).unwrap();
    assert!(stdin.contains("Altre cartelle di questo gruppo, in sola lettura:") && stdin.contains("scrivere solo nella cartella di lavoro") && stdin.contains("git clone --no-hardlinks"), "{stdin}");
    // ToolSearch nel muro è negato: con un server gli schemi entrano subito, e le citazioni di file restano spente
    assert!(reg_env().lines().any(|l| l == "ENABLE_TOOL_SEARCH=false"), "schemi MCP caricati subito: {}", reg_env());
    assert!(reg_env().lines().any(|l| l == "CLAUDE_CODE_DISABLE_FILE_MENTIONS=1"), "{}", reg_env());
    let out = group_turn("c-ospiti");
    assert!(out.status.success(), "turno di un altro gruppo: {}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(value_after(&reg_args(), "--mcp-config"), "{\"mcpServers\": {}}", "un gruppo senza `mcp` resta come oggi");
    assert!(!value_after(&reg_args(), "--mcp-config").contains("mcp.json") && !all_env().contains(canary), "another group never gets the token: {}", all_env());
    // a server whose login was never done stays out of the turn, and the turn goes on without it
    let out = group_turn("c-crm-senza");
    assert!(out.status.success(), "turno senza gettone: {}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(value_after(&reg_args(), "--mcp-config"), "{\"mcpServers\": {}}", "senza gettone il server resta fuori");
    assert!(reg_env().lines().any(|l| l == "JARVIS_WALL_MCP="), "{}", reg_env());
    assert!(reg_env().lines().any(|l| l == "JARVIS_WALL_MCP=") && !reg_env().contains("ENABLE_TOOL_SEARCH"), "{}", reg_env());
    assert!(reg_env().lines().any(|l| l == "CLAUDE_CODE_DISABLE_FILE_MENTIONS=1"), "anche nel gruppo senza MCP: {}", reg_env());
    // un server stdio girerebbe fuori dal sandbox: il turno si ferma prima di lanciare claude
    std::fs::remove_file(reg.with_extension("args")).unwrap();
    let out = group_turn("c-stdio");
    assert!(!out.status.success() && String::from_utf8_lossy(&out.stderr).contains("solo http"), "stdio rifiutato: {}", String::from_utf8_lossy(&out.stderr));
    assert!(!reg.with_extension("args").exists(), "claude non parte con un server fuori forma");
    // una regola che aprirebbe la home intera, ~/Projects intero o la cartella degli strumenti del muro (codice che gira
    // fuori) ferma il turno prima di claude
    for chat in ["c-casa", "c-strumenti", "c-projects"] {
        std::fs::remove_file(reg.with_extension("args")).ok();
        let out = group_turn(chat);
        assert!(!out.status.success() && String::from_utf8_lossy(&out.stderr).contains("rifiutata"), "{chat}: {}", String::from_utf8_lossy(&out.stderr));
        assert!(!reg.with_extension("args").exists(), "{chat}: claude non parte");
    }
    // un gruppo che non c'è: niente turno, uscita 2
    assert_eq!(group_turn("c-nessuno").status.code(), Some(2));

    // `.tmp` sostituita dall'ospite con un collegamento verso fuori: il motore la rifà vera e non tocca il bersaglio
    let fuori = home.join("fuori-tmp");
    std::fs::create_dir_all(&fuori).unwrap();
    std::fs::remove_dir_all(work.join(".tmp")).unwrap();
    std::os::unix::fs::symlink(&fuori, work.join(".tmp")).unwrap();
    // secondo turno sulla stessa chiave: la sessione riprende e l'identità non si ripete
    let (_, args, stdin, _) = turn(&home, &reg, key, "di nuovo");
    assert_eq!(value_after(&args, "--resume"), "s1", "la sessione riprende: {args:?}");
    assert!(!stdin.contains("identità dell'agente"), "identità solo all'inizio della sessione");
    let meta = std::fs::symlink_metadata(work.join(".tmp")).unwrap();
    assert!(meta.is_dir() && !meta.file_type().is_symlink(), "la cartella temporanea torna una cartella vera");
    assert!(fuori.exists() && std::fs::read_dir(&fuori).unwrap().next().is_none(), "il bersaglio del collegamento resta intatto");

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

    // a family alias reaches the CLI as written (prefix cut), it does not fall back to the configured model
    for (id, key, asked, want) in [(10, "lib:opus:", "opus", "opus"), (11, "lib:sonnet:", "anthropic/sonnet", "sonnet")] {
        meta.model = Some(asked.into());
        let t = Turn { id, key, channel: "-", chat: "prova", thread: None, chat_type: "group", text: "x", meta: &meta };
        run_turn(&home, &t).await;
        let args: Vec<String> = std::fs::read_to_string(reg.with_extension("args")).unwrap().lines().map(str::to_string).collect();
        assert_eq!(value_after(&args, "--model"), want, "alias di famiglia: {args:?}");
    }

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

/// A fake Topics holding one chat on `model`: it keeps what a PATCH sets, answers each turn and records every request
/// that writes, as (request line, body).
fn model_topics(model: &str) -> (String, std::sync::Arc<std::sync::Mutex<Vec<(String, Value)>>>) {
    use std::io::{BufRead, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let writes = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let (seen, current) = (writes.clone(), std::sync::Arc::new(std::sync::Mutex::new(model.to_string())));
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let (seen, current) = (seen.clone(), current.clone());
            std::thread::spawn(move || {
                let mut reader = std::io::BufReader::new(stream);
                let (mut first, mut line, mut len) = (String::new(), String::new(), 0);
                reader.read_line(&mut first).unwrap();
                while reader.read_line(&mut line).unwrap() > 2 {
                    if let Some(n) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = n.trim().parse().unwrap();
                    }
                    line.clear();
                }
                let mut raw = vec![0; len];
                reader.read_exact(&mut raw).unwrap();
                let body: Value = serde_json::from_slice(&raw).unwrap_or(Value::Null);
                let request = first.trim_end().trim_end_matches(" HTTP/1.1").to_string();
                if !request.starts_with("GET ") {
                    seen.lock().unwrap().push((request.clone(), body.clone()));
                }
                let mut ctype = "application/json";
                let reply = if request == "POST /api/topics" {
                    json!({"id": "folder", "sessionKey": "topic:folder"}).to_string()
                } else if request == "POST /api/chat" {
                    ctype = "text/event-stream";
                    "data: {\"turn\":{\"messageId\":\"m1\"}}\n\ndata: [DONE]\n\n".to_string()
                } else if request.starts_with("GET /api/topics/c1/messages/") {
                    json!({"message": {"content": "risposta", "endReason": "done"}}).to_string()
                } else if request == "GET /api/topics/c1" {
                    json!({"id": "c1", "model": *current.lock().unwrap()}).to_string()
                } else {
                    if let Some(m) = body["model"].as_str().filter(|_| request == "PATCH /api/topics/c1") {
                        *current.lock().unwrap() = m.to_string();
                    }
                    "{}".to_string()
                };
                let _ = write!(reader.get_mut(), "HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len());
            });
        }
    });
    (url, writes)
}

/// Two turns asked on `opus` in a chat Topics already has on `stored`; returns what each turn wrote to Topics.
async fn two_turns_on_a_chat_born_on(stored: &str, name: &str) -> [Vec<(String, Value)>; 2] {
    let (url, writes) = model_topics(stored);
    let home = std::env::temp_dir().join(format!("jc-model-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    write_file(&home.join("engine.json"), &json!({"agents": {"main": {"workspace": home.display().to_string()}}, "topics": url}).to_string());
    write_file(&home.join("topics.json"), &json!({"lib:model:": {"id": "c1", "sessionKey": "topic:c1"}}).to_string());
    let meta = Meta { agent: "main".into(), model: Some("opus".into()), sender_id: "Prova".into(), ..Default::default() };
    let mut turns = [Vec::new(), Vec::new()];
    for (id, wrote) in (1..).zip(turns.iter_mut()) {
        let t = Turn { id, key: "lib:model:", channel: "-", chat: "prova", thread: None, chat_type: "group", text: "ciao", meta: &meta };
        assert_eq!(run_turn(&home, &t).await, "risposta");
        *wrote = std::mem::take(&mut *writes.lock().unwrap());
    }
    let _ = std::fs::remove_dir_all(&home);
    turns
}

fn model_changes(wrote: &[(String, Value)]) -> Vec<&Value> {
    wrote.iter().filter(|(_, body)| !body["model"].is_null() && body["name"].is_null()).map(|(_, body)| body).collect()
}

/// @covers CHANNELS-MODEL-01
#[tokio::test(flavor = "multi_thread")]
async fn a_chat_born_on_a_numbered_model_moves_to_the_family_once_before_the_turn() {
    let [first, second] = two_turns_on_a_chat_born_on("claude-opus-5-6", "numbered").await;
    assert_eq!(model_changes(&first), [&json!({"model": "opus", "activity": false})], "{first:?}");
    let at = |want: &dyn Fn(&(String, Value)) -> bool| first.iter().position(want).unwrap_or_else(|| panic!("{first:?}"));
    assert!(at(&|(_, b)| b["model"] == "opus") < at(&|(r, _)| r == "POST /api/chat"), "before the turn: {first:?}");
    // nothing the first turn writes to the chat lifts it in the list, and its model line already names the family
    let patches: Vec<&Value> = first.iter().filter(|(r, b)| r == "PATCH /api/topics/c1" && b["name"].is_null()).map(|(_, b)| b).collect();
    assert!(patches.iter().all(|b| b["activity"] == false), "{patches:?}");
    assert!(patches.iter().any(|b| b["systemPrompt"].as_str().is_some_and(|p| p.contains("l'ultima versione di opus"))), "{patches:?}");
    assert!(model_changes(&second).is_empty(), "a second turn changes nothing: {second:?}");
}

/// @covers CHANNELS-MODEL-01
#[tokio::test(flavor = "multi_thread")]
async fn a_model_of_another_family_stays() {
    let [first, second] = two_turns_on_a_chat_born_on("claude-sonnet-5-6", "other").await;
    assert!(model_changes(&first).is_empty() && model_changes(&second).is_empty(), "{first:?} {second:?}");
}
