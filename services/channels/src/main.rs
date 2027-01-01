use jarvis_channels::channel::{Channel, Inbound};
use jarvis_channels::channels::telegram::Telegram;
use jarvis_channels::cron::{Job, Scheduler};
use jarvis_channels::migrate;
use jarvis_channels::outbox::{Message, Outbox, Outcome};
use jarvis_channels::rules::Rules;
use jarvis_channels::store::{self, note};
use jarvis_channels::turn::{TurnConfig, TurnQueue};
use serde::Deserialize;
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

#[derive(Deserialize)]
struct Config {
    #[serde(default)]
    channels: ChannelsConfig,
    #[serde(alias = "turno")]
    turn: TurnConfig,
    #[serde(default)]
    #[serde(alias = "regole")]
    rules: Rules,
    // ombra: si riceve e si lavora come davvero, ma non parte niente
    #[serde(default)]
    #[serde(alias = "ombra")]
    shadow: bool,
    // la chat dei job senza destinazione fissa e degli avvisi; senza, la chat WhatsApp del primo proprietario
    #[serde(rename = "main", alias = "principale")]
    main_chat: Option<jarvis_channels::cron::Deliver>,
    #[serde(default)]
    retrospectives: jarvis_channels::retro::Config,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ChannelsConfig {
    #[serde(rename = "fake", alias = "finto")]
    fake_channel: Option<Base>,
    telegram: Option<Token>,
    // account → token: «default» è Jarvis, «visione» il secondo bot
    discord: HashMap<String, Token>,
    whatsapp: Option<WhatsAppConfig>,
}

#[derive(Deserialize)]
struct Base {
    base: String,
}

#[derive(Deserialize)]
struct Token {
    token: String,
    #[serde(default, rename = "statusDots")]
    status_dots: jarvis_channels::status_dots::Config,
    // solo al taglio: i messaggi Discord arrivati mentre nessuno ascoltava
    #[serde(default)]
    #[serde(alias = "recupero")]
    backfill: Option<jarvis_channels::channels::discord::Backfill>,
    #[serde(default, rename = "mentionPatterns")]
    mention_patterns: Vec<String>,
}

#[derive(Deserialize)]
struct WhatsAppConfig {
    // la sessione del dispositivo collegato, in un file nostro
    #[cfg_attr(not(feature = "whatsapp"), allow(dead_code))]
    store: String,
    // il numero dell'account, per il primo abbinamento col codice
    #[cfg_attr(not(feature = "whatsapp"), allow(dead_code))]
    #[serde(alias = "numero")]
    number: Option<String>,
    // le chiamate con Gemini Live: senza, le chiamate squillano solo sul telefono di Jarvis
    #[cfg_attr(not(feature = "voce"), allow(dead_code))]
    #[serde(default)]
    voce: Option<VoceConfig>,
}

#[derive(Deserialize)]
#[cfg_attr(not(feature = "voce"), allow(dead_code))]
struct VoceConfig {
    // «keychain:gemini/api-key»
    gemini: String,
    #[serde(default, alias = "modello")]
    model: Option<String>,
    // come Jarvis chiama a voce il proprietario
    #[serde(alias = "nome")]
    name: String,
    // nome → numero dei contatti che Jarvis chiama per conto del proprietario (`chiama mamma "…"`): li aggiunge lui
    #[serde(default, alias = "chiamabili")]
    callable: std::collections::BTreeMap<String, String>,
    // registra le chiamate (`voce/registrazioni/`, 30 giorni); quella per conto arriva con l'esito
    #[serde(default, alias = "registra")]
    record: bool,
}

fn usage() -> ! {
    eprintln!(
        "uso: jarvis-channels run | thread chiudi|pausa|riprendi <id thread> [motivo] | send [testo] | send-to <canale> <chat> [--thread T] [--key K] [--fuori-turno] [testo] | revoke <canale> <chat> <id> | revoke <id in coda> | bg start|done|fail|ls | chats [nome] | health | probes [n] | resume < righe.jsonl | cron-list | cron-runs <id> [n] | cron-run <id> | job-fire < definizione.json | cron-pause-spent | migrate <openclaw-cron.json> <jobs.json> | import-whatsapp <cartella-baileys> <store.db> | echo <testo> | speak <testo> | fake-engine [prefisso] [secondi] [codice] | test-turn <chiave> dm|group [--walled] [--id N] [--config <file>] [--group-chat <canale>:<chat>] testo | chiama [--prova] [chat|nome] [motivo]"
    );
    std::process::exit(2)
}

/// Dagli script la variabile spesso manca: la cartella è sempre quella.
fn default_home() -> PathBuf {
    jarvis_channels::home_dir()
}

// senza JARVIS_CHANNELS_HOME vale la cartella del servizio: il 03/11 `riprendi` lanciato a mano si fermava qui
fn home() -> PathBuf {
    default_home()
}

#[tokio::main(flavor = "multi_thread", worker_threads = 4)]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Rust ignores SIGPIPE, so a closed stdout turns println! into a panic and, with panic=abort,
    // into SIGABRT plus a crash report. A one-shot command must die quietly like any Unix tool;
    // the long-lived processes keep the ignore, since a broken socket must not kill them.
    if !matches!(args.first().map(String::as_str), Some("run" | "detach-run")) {
        unsafe { libc::signal(libc::SIGPIPE, libc::SIG_DFL) };
    }
    // before every command, compat ones and future ones included: a quiet session (quiet.rs) only reads
    let topics_session = std::env::var("TOPICS_SESSION_KEY").ok();
    if let Some(why) = jarvis_channels::quiet::refusal(&default_home(), topics_session.as_deref(), &args) {
        eprintln!("{why}");
        std::process::exit(jarvis_channels::quiet::REFUSED_EXIT);
    }
    apply_owner_identity(&default_home());
    // col vecchio nome `openclaw` (script non ancora aggiornati) parla la sua lingua
    let argv0 = std::env::args().next().unwrap_or_default();
    let name = Path::new(&argv0).file_name().and_then(|n| n.to_str()).unwrap_or("");
    // anche `jarvis-canali message send …`: gli script chiamano noi, col nostro nome
    let compat = matches!(args.first().map(String::as_str), Some("message" | "agent" | "gateway" | "cron" | "channels" | "--version"));
    if name == "openclaw" || compat {
        std::process::exit(jarvis_channels::compat::main(&default_home(), &args).await);
    }
    match args.first().map(String::as_str) {
        // il sorvegliante di un giro staccato (turno nel muro, cron a comando): sopravvive ai riavvii del servizio
        Some("detach-run") if args.len() == 2 => std::process::exit(jarvis_channels::detach_run::supervise(Path::new(&args[1]))),
        // La chiusura esplicita spegne il pallino e archivia il thread in una sola richiesta.
        Some("thread") if args.len() >= 3 && args[1] == "chiudi" => {
            let kept = args.iter().position(|a| a == "--doppione-di").and_then(|i| args.get(i + 1)).cloned();
            let home = home();
            let cfg = load_config(&home);
            let Some((account, discord)) = cfg.channels.discord.iter().find(|(_, d)| d.status_dots.enabled) else {
                eprintln!("pallini Discord non configurati"); std::process::exit(1);
            };
            // qui i bot non sono collegati: il giro dopo la chiusura lo fa il servizio, che li vede tutti
            let mut dots = discord.status_dots.clone();
            dots.accounts = cfg.channels.discord.len();
            let store = db(&home);
            // with the answer still on its way the service closes it after delivering: now it would reopen at once
            let closed = if jarvis_channels::status_dots::defer_close(&store, &args[2]) {
                Ok("il thread si chiude dopo la consegna della risposta")
            } else {
                jarvis_channels::status_dots::close(&store, &dots, &secret(&discord.token), account, &home, &args[2]).map(|()| "thread chiuso")
            };
            match closed {
                Ok(done) => {
                    println!("{done}: {}", args[2]);
                    if let Some(kept) = kept {
                        let (moved, stopped) = jarvis_channels::threads::merge_duplicate(&db(&home), &args[2], &kept);
                        println!("lavori spostati su {kept}: {moved}, fermati perché doppi: {stopped}");
                    }
                }
                Err(e) => { eprintln!("thread non chiuso: {e}"); std::process::exit(1); }
            }
        }
        // an open promise waits on a shell command instead of a model: `jarvis-channels attendi <promise id> <command>`
        Some("attendi") if args.len() >= 3 => {
            let id: i64 = args[1].trim_start_matches('#').parse().unwrap_or(0);
            if jarvis_channels::promises::set_watch(&db(&home()), id, &args[2..].join(" ")) {
                println!("promessa #{id}: il modello si sveglia solo quando l'output del comando cambia");
            } else {
                eprintln!("promessa #{id} non trovata o già chiusa"); std::process::exit(1);
            }
        }
        // pausa di Jarvis: il thread aspetta altro lavoro, non il proprietario (⏸️ al posto di 🟢)
        Some("thread") if args.len() >= 2 && matches!(args[1].as_str(), "-h" | "--help" | "help") => {
            println!("uso: jc thread chiudi <id thread>            ✅ e archivia (cancella la pausa)\n     jc thread pausa <id thread> [\"motivo\"]  ⏸️: Jarvis aspetta altro lavoro, non il proprietario\n     jc thread riprendi <id thread>          toglie la pausa (torna 🟢)\nIn pausa: ⏳ durante un turno o lavoro, 🕒 se c'è un job futuro; il padre mostra 🟢 se un altro thread aspetta il proprietario.");
        }
        Some("thread") if (args.len() == 3 || (args.len() >= 3 && args[1] == "pausa")) && matches!(args[1].as_str(), "pausa" | "riprendi") => {
            let home = home();
            let cfg = load_config(&home);
            let Some((_, discord)) = cfg.channels.discord.iter().find(|(_, d)| d.status_dots.enabled) else {
                eprintln!("pallini Discord non configurati"); std::process::exit(1);
            };
            jarvis_channels::status_dots::set_guild(&discord.status_dots.guild_id);
            let pause = args[1] == "pausa";
            match jarvis_channels::status_dots::pause(&db(&home), &secret(&discord.token), &args[2], pause, &args[3..].join(" ")) {
                Ok(()) => println!("{}: {} (il nome si aggiorna al prossimo giro, entro un minuto)", if pause { "thread in pausa" } else { "pausa tolta" }, args[2]),
                Err(e) => { eprintln!("pausa non registrata: {e}"); std::process::exit(1); }
            }
        }
        // i lavori in background di un turno: `jc bg start|done|fail|ls`
        Some("bg") => std::process::exit(jarvis_channels::bg::cli(&home(), &args[1..])),
        // prima di rimettere un binario di prima: i giri staccati in volo finiscono e nessuno nuovo parte (cutover.sh indietro)
        Some("staccati") => std::process::exit(jarvis_channels::detach_run::hold_cli(&home(), &args[1..])),
        // prima di mettere questo binario al posto di uno che non stacca i giri: un momento senza cron né figli in volo
        Some("quieto") => std::process::exit(jarvis_channels::detach_run::quiet_cli(&home(), &args[1..])),
        // il job «Salute dei canali» avvisa e scrive nel diario dell'hub; a mano si legge il quadro. Sceglie `cli`, la
        // stessa di `openclaw health`: scelta due volte, il vecchio nome era rimasto a fare sempre il giro del job
        // the probe of the main-node check (principale-manifest.py probe): health reads no secret of its own
        Some("health" | "salute") if jarvis_channels::envvar::var_os("JARVIS_SECRETS_PROBE").is_some() => {
            let f = jarvis_channels::envvar::var_os("JARVIS_SECRETS_PROBE").unwrap();
            let ok = std::fs::OpenOptions::new().create(true).append(true).open(f).and_then(|mut f| std::io::Write::write_all(&mut f, b"jarvis-channels-health ok\n"));
            println!("NO_REPLY");
            std::process::exit(if ok.is_ok() { 0 } else { 1 });
        }
        // the probe history, newest first: `probes [n]`
        Some("probes" | "prove") => {
            let n = args.get(1).and_then(|a| a.parse().ok()).unwrap_or(20);
            for line in jarvis_channels::probe::history(&db(&home()), n) {
                println!("{line}");
            }
            return;
        }
        Some("health" | "salute") => std::process::exit(jarvis_channels::health::cli(&home())),
        Some("run") => run(&home()).await,
        Some("send" | "invia" | "s") => send_cmd(&home(), &args[1..]).await,
        Some("send-to" | "manda") if args.len() >= 3 => send_to(&home(), &args[1], &args[2], &args[3..]),
        // toglie dalla coda un messaggio non partito: `revoke <id>`, l'id che `send-to` stampa («in coda (1222)»)
        Some("revoke" | "revoca") if args.len() == 2 => {
            let Ok(id) = args[1].parse::<i64>() else { usage() };
            match jarvis_channels::outbox::revoke_unsent(&db(&home()), id) {
                Ok(()) => println!("tolto dalla coda: {id}"),
                Err(e) => {
                    println!("non tolto: {e}");
                    std::process::exit(1)
                }
            }
        }
        // cancella per tutti un messaggio già mandato: `revoke <canale> <chat> <id del messaggio>`, lo fa il servizio
        Some("revoke" | "revoca") if args.len() == 4 => {
            let now = store::now_ms();
            db(&home()).lock().unwrap().execute(
                "INSERT INTO outbox (channel, chat, text, origin, status, next_at, created) VALUES (?1, ?2, ?3, 'revoca', 'pending', ?4, ?4)",
                (&args[1], &args[2], &args[3], now),
            ).expect("outbox");
            println!("in coda: il servizio lo toglie al prossimo giro");
        }
        Some("chats" | "chat") => chats(&home(), args.get(1).map(String::as_str)),
        Some("card-reply") if args.len() == 4 => {
            let mut text = String::new();
            let result = std::io::stdin().read_to_string(&mut text).map_err(|error| error.to_string())
                .and_then(|_| args[3].parse().map_err(|_| "Data risposta non valida.".to_string()))
                .and_then(|sent_at| jarvis_channels::card_reply::enqueue_punto(&db(&home()), &args[1], &args[2], sent_at, text));
            if let Err(error) = result {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
        // Jarvis telefona su WhatsApp: `chiama [chat|nome] [motivo]`, senza chat il proprietario (la chat principale), con un nome di `voce.chiamabili` quel contatto per conto suo
        Some("chiama" | "call") => call_cmd(&home(), &args[1..]),
        // the role the scheduler reads now (cutover.sh uses it to tell a binary that knows roles from an old one)
        Some("host-role") => {
            let st = jarvis_channels::host_role::read_dir_state(&home());
            println!("{}", serde_json::json!({"role": st.role.as_str(), "epoch": st.epoch, "since": st.since.map(|s| s.to_rfc3339()), "before": st.before.as_str(), "why": st.why, "channels": st.role.opens_channels()}));
        }
        Some("cron-list" | "cron-elenco") => println!("{}", jarvis_channels::topics_cron::merged_listing(&home(), jarvis_channels::cron::listing(&db(&home()), &load_jobs(&home()), chrono::Utc::now()))),
        Some("cron-runs" | "cron-giri") if args.len() >= 2 => {
            use jarvis_channels::{cron, topics_cron as tc};
            let (h, lim) = (home(), args.get(2).and_then(|n| n.parse().ok()).unwrap_or(20));
            let (db, base) = (db(&h), tc::base(&h));
            // the id is resolved like `cron list` shows it (a prefix is enough) among everything that may have runs:
            // the file, the registry (removed jobs keep their history) and the native Topics jobs
            let mut known: Vec<serde_json::Value> = serde_json::to_value(load_all_jobs(&h)).ok().and_then(|v| v.as_array().cloned()).unwrap_or_default();
            known.extend(cron::run_job_ids(&db).into_iter().map(|id| serde_json::json!({"id": id})));
            known.extend(base.as_deref().and_then(|b| tc::fetch(b).ok()).unwrap_or_default());
            let mut seen = std::collections::HashSet::new();
            known.retain(|j| seen.insert(j["id"].as_str().unwrap_or_default().to_string()));
            let id = match cron::find_job(&known, &args[1]) {
                Ok(i) => known[i]["id"].as_str().unwrap_or_default().to_string(),
                Err(e) => {
                    eprintln!("{e}");
                    std::process::exit(1)
                }
            };
            let file = cron::runs_json(&db, &id, lim);
            // a native Topics job has no rows in the old registry: its runs come from Topics
            let native = file["entries"].as_array().is_some_and(|e| e.is_empty())
                .then_some(base)
                .flatten()
                .and_then(|b| tc::runs(&b, &id, lim).ok())
                .filter(|v| v["entries"].as_array().is_some_and(|e| !e.is_empty()));
            println!("{}", native.unwrap_or(file))
        }
        // spegne i job a data unica già eseguiti con successo (pulizia una tantum; da qui in poi si spengono da soli a fine giro)
        // solo senza argomenti: con `--help` il 30/11 un agente in sola lettura ha messo in pausa due job davvero
        Some("cron-pause-spent" | "cron-spegni-fatti") if args.len() == 1 => {
            let done = jarvis_channels::cron::pause_all_spent_at(&db(&home()), &home());
            println!("{}", serde_json::json!({"paused": done.len(), "ids": done}));
        }
        Some("cron-run" | "cron-esegui") if args.len() == 2 => cron_run_now(&home(), &args[1]).await,
        Some("job-fire") if args.len() == 1 => job_fire(&home()).await,
        Some("resume" | "riprendi") if args.len() == 1 => resume_cmd(&home()).await,
        Some("migrate" | "migra") if args.len() == 3 => migrate_cmd(&args[1], &args[2]),
        #[cfg(feature = "whatsapp")]
        Some("import-whatsapp") if args.len() == 3 => {
            match jarvis_channels::whatsapp_import::import_store(Path::new(&args[1]), Path::new(&args[2])).await {
                Ok(r) => println!("{}", serde_json::to_string(&r).unwrap()),
                Err(e) => {
                    eprintln!("import-whatsapp: {e}");
                    std::process::exit(1)
                }
            }
        }
        // due aiuti per i test, uguali su Mac e sul PC Windows: niente /bin/sh
        Some("echo") => println!("{}", args[1..].join(" ")),
        // la voce delle risposte ai vocali, da sola: `speak testo` stampa il file ogg creato
        Some("speak") if args.len() >= 2 => {
            jarvis_channels::media::set_dir(home().join("media").join("in"));
            match jarvis_channels::media::speak(&args[1..].join(" ")).await {
                Some(f) => println!("{f}"),
                None => {
                    eprintln!("voce non riuscita");
                    std::process::exit(1)
                }
            }
        }
        // un turno vero sul motore, fuori dal servizio e senza consegnare niente (canale «-»):
        // `test-turn <chiave> dm|group [--walled] [--id N] [--config <file>] [--group-chat <canale>:<chat>] testo`
        Some("test-turn") if args.len() >= 4 => {
            let (mut walled, mut id, mut config, mut group_chat, mut words) = (false, None::<i64>, None::<String>, None::<String>, Vec::new());
            let mut rest = args[3..].iter();
            while let Some(a) = rest.next() {
                match a.as_str() {
                    "--walled" => walled = true,
                    // --id N: lo stesso turno rilanciato, per provare la ripresa dopo un'interruzione
                    "--id" => id = rest.next().and_then(|v| v.parse().ok()),
                    "--config" => config = rest.next().cloned(),
                    "--group-chat" => group_chat = rest.next().cloned(),
                    _ => words.push(a.clone()),
                }
            }
            let text = words.join(" ");
            // con --group-chat il turno porta la chat del gruppo (la sua cartella di lavoro è quella), sul canale «-» che non consegna
            let chat = group_chat.as_deref().and_then(|g| g.split_once(':')).map_or("prova".to_string(), |(_, c)| c.to_string());
            let meta = match group_chat {
                None => jarvis_channels::turn::Meta { agent: "main".into(), walled, owner: !walled, sender_id: "Prova".into(), ..Default::default() },
                // la regola di quel gruppo, letta da --config (default config.json del servizio), passa per `admit` come un messaggio vero
                Some(gc) => {
                    let file = config.map(PathBuf::from).unwrap_or_else(|| home().join("config.json"));
                    match test_turn_group_meta(&file, &gc, &args[2], &text) {
                        Ok(m) => m,
                        Err(e) => {
                            eprintln!("test-turn: {e}");
                            std::process::exit(2)
                        }
                    }
                }
            };
            let t = jarvis_channels::engine::Turn { id: id.unwrap_or(-(store::now_ms())), key: &args[1], channel: "-", chat: &chat, thread: None, chat_type: &args[2], text: &text, meta: &meta };
            match jarvis_channels::engine::run(&home(), &t).await {
                Ok(out) => println!("{out}"),
                Err(e) => {
                    eprintln!("guasto: {e}");
                    std::process::exit(1)
                }
            }
        }
        // `fake-engine [prefisso] [secondi] [codice]`: il terzo argomento è il codice d'uscita, per fingere un guasto
        // del motore (un errore di quota nelle prove e nella prova dal vivo)
        Some("fake-engine") => {
            let mut input = String::new();
            let _ = std::io::stdin().read_to_string(&mut input);
            if let Some(s) = args.get(2).and_then(|s| s.parse().ok()) {
                std::thread::sleep(Duration::from_secs(s));
            }
            println!("{}{}", args.get(1).map_or("", String::as_str), input.trim());
            std::process::exit(args.get(3).and_then(|c| c.parse().ok()).unwrap_or(0));
        }
        _ => usage(),
    }
}

/// Il turno di prova di un ospite in un gruppo della configurazione: le regole vengono da `file` (un config.json, basta
/// la sua parte `rules`), il messaggio arriva da un mittente qualunque che menziona Jarvis. Il turno deve uscire murato:
/// serve a provare ciò che il gruppo dà agli ospiti (sistema, strumenti tolti, server MCP) senza un canale vero.
fn test_turn_group_meta(file: &Path, group_chat: &str, chat_type: &str, text: &str) -> Result<jarvis_channels::turn::Meta, String> {
    if chat_type != "group" {
        return Err("--group-chat vuole il tipo «group»".into());
    }
    let (channel, chat) = group_chat.split_once(':').filter(|(c, g)| !c.is_empty() && !g.is_empty()).ok_or("--group-chat vuole <canale>:<chat>")?;
    let raw = std::fs::read_to_string(file).map_err(|e| format!("{}: {e}", file.display()))?;
    let v: serde_json::Value = serde_json::from_str(&raw).map_err(|e| format!("{}: {e}", file.display()))?;
    let rules: Rules = serde_json::from_value(v.get("rules").or_else(|| v.get("regole")).cloned().unwrap_or_default()).map_err(|e| format!("{}: regole: {e}", file.display()))?;
    // il server Discord della regola esatta, se ne ha uno: il messaggio di prova arriva da lì
    let space = rules.groups.iter().find(|g| g.channel == channel && g.chat == chat).and_then(|g| g.space.clone());
    let m = Inbound {
        channel: channel.into(),
        account: "default".into(),
        space,
        chat: chat.into(),
        user: "prova-ospite".into(),
        user_name: Some("Prova".into()),
        chat_type: "group",
        text: text.into(),
        mentioned: true,
        ..Default::default()
    };
    let a = rules.admit(&m).map_err(|why| format!("{group_chat}: messaggio non ammesso ({why})"))?;
    if !a.walled {
        return Err(format!("{group_chat}: il mittente di prova non risulta ospite (fiducia?), il turno non sarebbe murato"));
    }
    Ok(jarvis_channels::turn::Meta {
        agent: a.agent,
        model: a.model,
        system: a.system,
        denied: a.denied,
        mcp: a.mcp,
        paths: a.paths,
        walled: true,
        explicit_send_only: a.explicit_send_only,
        sender_id: "Prova".into(),
        ..Default::default()
    })
}

/// For the one-shot commands. An agent kept away from the database gets a reason and a 1: a panic here aborts, and left
/// 30 crash reports in four days (01/01/2027).
fn db(home: &Path) -> store::Db {
    store::open(home.join("channels.sqlite").to_str().unwrap()).unwrap_or_else(|e| {
        eprintln!("channels.sqlite: {e}");
        std::process::exit(1)
    })
}

/// I job: un jobs.json rovinato (scritto a metà da uno script) non ferma il servizio, vale l'ultima copia buona.
fn load_jobs(home: &Path) -> Vec<Job> {
    jarvis_channels::cron::for_role(load_all_jobs(home), &jarvis_channels::host_role::read_dir_state(home))
}

fn load_all_jobs(home: &Path) -> Vec<Job> {
    let (file, good) = (home.join("jobs.json"), home.join("jobs.last-good.json"));
    match std::fs::read_to_string(&file).map(|s| serde_json::from_str::<Vec<Job>>(&s)) {
        Ok(Ok(jobs)) => {
            let _ = std::fs::copy(&file, &good);
            jobs
        }
        Err(_) => Vec::new(),
        Ok(Err(e)) => {
            eprintln!("jobs.json non valido ({e}): uso l'ultima copia buona");
            std::fs::read_to_string(&good).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
        }
    }
}

/// One-shot processes (agent, test-turn, cron-run, job-fire) build prompts too: like `run`, they must
/// know the owner's name. Tolerant on purpose: a missing or invalid config.json sets nothing and never panics.
fn apply_owner_identity(home: &Path) {
    let Some(config) = std::fs::read_to_string(home.join("config.json")).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok()) else { return };
    // the board card of a job that keeps failing: where it is born is this install's business
    if let (Some(card), Some(user_home)) = (config.get("failureCard").and_then(|v| serde_json::from_value(v.clone()).ok()), std::env::var_os("HOME")) {
        jarvis_channels::cron::set_failure_card(card, Path::new(&user_home));
    }
    let Some(rules) = config.get("rules") else { return };
    if let Some(name) = rules.get("owner_name").and_then(|n| n.as_str()) {
        jarvis_channels::texts::set_owner_name(name);
    }
    let discord = rules.get("owners").and_then(|o| o.as_array()).and_then(|o| o.iter().filter_map(|x| x.as_str()).find_map(|o| o.strip_prefix("discord:")));
    if let Some(id) = discord {
        jarvis_channels::engine::set_owner_discord(id);
    }
}

fn load_config(home: &Path) -> Config {
    serde_json::from_str(&std::fs::read_to_string(home.join("config.json")).expect("config.json")).expect("config.json valido")
}

/// `--file <percorso>` fra gli argomenti: il file deve esistere, il percorso diventa assoluto.
fn take_opt(args: &[String], flag: &str) -> (Option<String>, Vec<String>) {
    let mut rest = args.to_vec();
    let Some(i) = rest.iter().position(|a| a == flag) else { return (None, rest) };
    let v = rest.get(i + 1).cloned();
    rest.drain(i..(i + 2).min(rest.len()));
    (v, rest)
}

fn take_file(args: &[String]) -> (Option<String>, Vec<String>) {
    let mut rest = args.to_vec();
    let Some(i) = rest.iter().position(|a| a == "--file") else { return (None, rest) };
    let Some(p) = rest.get(i + 1).cloned() else {
        eprintln!("--file vuole un percorso");
        std::process::exit(2)
    };
    rest.drain(i..=i + 1);
    // un allegato per messaggio, come per la riga `MEDIA:`: il secondo `--file` restava nel testo e la chat riceveva il
    // primo file con «--file /percorso/del/secondo» scritto sotto (22/11, esito del mattino nel thread di Zeno)
    if rest.iter().any(|a| a == "--file") {
        println!("non mandato: un allegato per messaggio, qui ci sono più --file: manda un messaggio per file");
        std::process::exit(2)
    }
    match std::fs::canonicalize(&p) {
        Ok(abs) => (Some(abs.to_string_lossy().into()), rest),
        Err(e) => {
            eprintln!("{p}: {e}");
            std::process::exit(2)
        }
    }
}

/// La chat dei job senza destinazione e degli avvisi: quella data, o il WhatsApp del primo proprietario.
fn main_chat(cfg: &Config) -> Option<jarvis_channels::cron::Deliver> {
    cfg.main_chat.clone().or_else(|| {
        cfg.rules.owners.iter().find_map(|p| p.strip_prefix("whatsapp:")).map(|n| jarvis_channels::cron::Deliver { channel: "whatsapp".into(), chat: n.trim_start_matches('+').into(), thread: None })
    })
}

/// `chiama [chat] [motivo…]`: la richiesta entra nella coda (origine `chiamata`) e la prende il servizio, che ha la
/// sessione WhatsApp. Esce 0 quando il telefono squilla, 1 se la chiamata non parte (con il motivo), 2 se il
/// servizio non la prende entro 20 s.
fn call_cmd(home: &Path, args: &[String]) {
    let cfg = load_config(home);
    // `--prova`: dice chi chiamerebbe e con quale numero, senza toccare la coda né far squillare nessuno
    let dry = args.iter().any(|a| a == "--prova" || a == "--dry-run");
    let args: Vec<String> = args.iter().filter(|a| *a != "--prova" && *a != "--dry-run").cloned().collect();
    let args = &args[..];
    // un'opzione che non conosciamo non è un motivo: l'11/11 «chiama --help» ha fatto squillare il proprietario davvero
    if let Some(flag) = args.iter().find(|a| a.starts_with('-') && !a.trim_start_matches('+').chars().all(|c| c.is_ascii_digit())) {
        if flag != "-h" && flag != "--help" {
            eprintln!("non chiamato: opzione sconosciuta {flag}");
        }
        eprintln!("uso: jarvis-channels chiama [--prova] [chat|nome] [motivo]");
        std::process::exit(if flag == "-h" || flag == "--help" { 0 } else { 1 });
    }
    // `chiama mamma "…"`: un nome di `voce.chiamabili` vale il suo numero
    let named = args.first().and_then(|a| cfg.channels.whatsapp.as_ref()?.voce.as_ref()?.callable.iter().find(|(k, _)| k.eq_ignore_ascii_case(a.trim())).map(|(_, n)| n.clone()));
    let (chat, words) = match args.first() {
        Some(_) if named.is_some() => (named.unwrap(), &args[1..]),
        Some(c) if jarvis_channels::channels::whatsapp::check_chat(c).is_ok() => (c.clone(), &args[1..]),
        _ => match main_chat(&cfg).filter(|d| d.channel == "whatsapp") {
            Some(d) => (d.chat, args),
            None => {
                println!("non chiamato: nessuna chat WhatsApp principale, scrivi il numero");
                std::process::exit(1)
            }
        },
    };
    if let Some(why) = foreign_chat_refused(home, "whatsapp", &chat) {
        println!("non chiamato: {why}");
        std::process::exit(1);
    }
    if dry {
        let callable = cfg.channels.whatsapp.as_ref().and_then(|w| w.voce.as_ref()).map(|v| &v.callable);
        let bare = |n: &str| n.trim_start_matches("whatsapp:").trim_start_matches('+').to_string();
        let who = callable.and_then(|m| m.iter().find(|(_, n)| bare(n) == bare(&chat)).map(|(k, _)| k.clone()));
        let is_owner = cfg.rules.owners.iter().any(|o| bare(o) == bare(&chat));
        let reason = words.join(" ");
        match (who, is_owner) {
            (Some(name), _) if reason.trim().is_empty() => {
                println!("prova: non chiamabile, manca il messaggio da portare a {name} ({chat})");
                std::process::exit(1)
            }
            (Some(name), _) => println!("prova: chiamerei {name} ({chat}) per conto del proprietario, messaggio: {reason}"),
            (None, true) => println!("prova: chiamerei il proprietario ({chat}), motivo: {}", if reason.is_empty() { "nessuno" } else { &reason }),
            (None, false) => {
                println!("prova: non chiamabile, {chat} non è un proprietario né un contatto di voce.chiamabili");
                std::process::exit(1)
            }
        }
        println!("prova: nessuna chiamata fatta, niente in coda");
        return;
    }
    let db = db(home);
    let now = store::now_ms();
    let id = {
        let c = db.lock().unwrap();
        c.execute(
            "INSERT INTO outbox (channel, chat, text, origin, status, next_at, created) VALUES ('whatsapp', ?1, ?2, 'chiamata', 'pending', ?3, ?3)",
            (&chat, words.join(" "), now),
        )
        .expect("outbox");
        c.last_insert_rowid()
    };
    for _ in 0..40 {
        std::thread::sleep(Duration::from_millis(500));
        let row: Option<(String, Option<String>)> = db.lock().unwrap().query_row("SELECT status, error FROM outbox WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).ok();
        match row {
            Some((s, _)) if s == "sent" => {
                println!("squilla ({id})");
                return;
            }
            Some((s, e)) if s == "failed" => {
                println!("non chiamato: {}", e.unwrap_or_default());
                std::process::exit(1)
            }
            Some((s, Some(e))) if s == "pending" && e == jarvis_channels::outbox::CALL_WAITING => {
                println!("in coda ({id}): c'è già una chiamata aperta, squilla appena si chiude");
                return;
            }
            _ => {}
        }
    }
    let _ = jarvis_channels::outbox::revoke_unsent(&db, id);
    println!("non chiamato: il servizio non l'ha presa in 20 s (è acceso?)");
    std::process::exit(2)
}

/// Un messaggio verso una chat qualsiasi, da script e cron: è `openclaw message send`. Passa dalle regole d'uscita.
fn send_to(home: &Path, channel: &str, chat: &str, rest: &[String]) {
    // the Mac's heartbeat (relay.rs): recorded, never queued nor sent
    if channel == jarvis_channels::relay::HEARTBEAT_CHANNEL {
        if let Err(e) = jarvis_channels::relay::record_heartbeat(home, store::now_ms()) {
            eprintln!("battito del Mac non registrato: {e}");
            std::process::exit(1);
        }
        println!("battito del Mac registrato");
        return;
    }
    // a flag where channel or chat belongs (`send-to discord --thread T`) used to be queued as chat "--thread" and fail at
    // delivery with "invalid channel id": refuse at once and show the right order (card edcb28c6)
    if let Some(bad) = [channel, chat].into_iter().find(|w| w.starts_with("--")) {
        eprintln!("non mandato: «{bad}» è un'opzione, non un canale o una chat. Sintassi: jc send-to <canale> <chat> [--thread <id>] [testo], per esempio `jc send-to discord <chat-id> --thread <thread-id> \"testo\"`");
        std::process::exit(2);
    }
    let (file, rest) = take_file(rest);
    // `--title "…"` apre un thread nuovo col titolo dato (in parole del proprietario), `--card <id>` lo lega a una card di Topics
    let (title, rest) = take_opt(&rest, "--title");
    let (card, rest) = take_opt(&rest, "--card");
    // `--qui` (il richiamo di una domanda aperta): resta nella chat o nel thread dato, senza aprirne uno nuovo
    let here = rest.iter().any(|w| w == "--qui");
    // `--fuori-turno`: l'invio non è di nessun turno (un lavoro a orario consegnato da Topics), anche se il proprietario ne ha uno aperto
    let outside_turn = rest.iter().any(|w| w == "--fuori-turno");
    let rest: Vec<String> = rest.into_iter().filter(|w| w != "--qui" && w != "--fuori-turno").collect();
    // `--key K`: una chiave, un messaggio solo, anche se il comando viene richiamato dopo un riavvio
    let (once_key, rest) = take_opt(&rest, "--key");
    let (thread, words) = match rest.as_slice() {
        [flag, t, words @ ..] if flag == "--thread" => (Some(t.as_str()), words),
        words => (None, words),
    };
    // a card born from the chat of another card writes in the thread of its mother: learn the kinship before queueing
    if let (Some(c), None) = (card.as_deref(), thread) {
        let _ = jarvis_channels::threads::note_mother(&db(home), &jarvis_channels::engine::topics_base(home), &jarvis_channels::launch::topics_token(), c);
    }
    let marker = (thread.is_none() && (title.is_some() || card.is_some())).then(|| jarvis_channels::threads::marker(title.as_deref().unwrap_or(""), card.as_deref()));
    let thread = marker.as_deref().or(thread);
    // con un file la didascalia va negli argomenti: stdin non si aspetta
    let text = if words.is_empty() && file.is_none() {
        let mut s = String::new();
        let _ = std::io::stdin().read_to_string(&mut s);
        s
    } else {
        words.join(" ")
    };
    // una riga `MEDIA:<file>` nel testo è l'allegato; se non si può allegare non parte niente
    let (text, file) = jarvis_channels::media::take_media_lines(&text, file).unwrap_or_else(|why| {
        println!("non mandato: {why}");
        std::process::exit(2)
    });
    // da dentro il turno di un contatto si scrive solo nella sua chat: le altre sono del proprietario
    if let Some(why) = foreign_chat_refused(home, channel, chat) {
        println!("non mandato: {why}");
        std::process::exit(1);
    }
    // un destinatario che il canale non sa raggiungere lo sa subito chi scrive, e in coda non entra niente
    if let Err(why) = jarvis_channels::outbox::check_chat(channel, chat) {
        println!("non mandato: {why}");
        // le chat con quel nome e il loro id: l'agente che ha scritto «il proprietario» (06/11, un cron su Muse) riscrive
        // subito al destinatario giusto, invece di indovinare di nuovo
        let base = channel.split(':').next().unwrap_or(channel);
        let name = chat.split('@').next().unwrap_or(chat);
        for line in known_chats(home, Some(name)).iter().filter(|l| l.split('\t').next() == Some(base)) {
            println!("  {line}");
        }
        std::process::exit(1);
    }
    // da Topics il turno non passa JARVIS_TURN_ID (325 `send-to` su 325 in una settimana, 11/11): senza id il messaggio
    // passava per un'iniziativa e apriva un thread nuovo («hai scritto in un altro thread», Migrazione server Giuseppe).
    // Se in quella chat c'è UN solo turno in corso, è il suo: il messaggio segue il suo thread e la sua menzione
    // Mai per un comando di un cron (`JARVIS_CRON_JOB`): non è l'agente di quel turno, e finirebbe nel suo thread con la sua menzione
    let from_cron = jarvis_channels::envvar::var("JARVIS_CRON_JOB").is_ok_and(|j| !j.is_empty());
    let turn_id = if outside_turn {
        None
    } else {
        jarvis_channels::envvar::var("JARVIS_TURN_ID").ok().filter(|t| !t.is_empty()).or_else(|| (thread.is_none() && marker.is_none() && !from_cron).then(|| only_open_turn(home, channel, chat)).flatten())
    };
    let origin = if here { "richiamo".to_string() } else { format!("manda:{}", turn_id.unwrap_or_default()) };
    match Outbox::writer(db(home)).enqueue_checked(Message { channel, chat, thread, text: text.trim(), origin: &origin, media: file.as_deref() }, once_key.as_deref()) {
        Outcome::Queued(n) => println!("in coda ({n})"),
        Outcome::Duplicate => println!("già in coda (stessa chiave)"),
        // non è partito: chi chiama non deve credere di aver consegnato (exit 3, il motivo su stderr)
        Outcome::Refused(why) => {
            eprintln!("non mandato: {why}");
            std::process::exit(3);
        }
    }
}

/// L'unico turno in corso in quella chat (in qualunque thread), se è uno solo: con due thread al lavoro non si indovina.
/// Solo un turno del proprietario che gira su Topics (senza muro): è l'unico il cui agente scrive senza JARVIS_TURN_ID.
fn only_open_turn(home: &Path, channel: &str, chat: &str) -> Option<String> {
    let conn = rusqlite::Connection::open_with_flags(home.join("channels.sqlite"), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    let mut q = conn.prepare("SELECT id FROM turns WHERE channel = ?1 AND chat = ?2 AND status = 'pending' AND key NOT LIKE 'cron:%' \
         AND COALESCE(json_extract(meta, '$.owner'), 0) = 1 AND COALESCE(json_extract(meta, '$.walled'), 0) = 0 LIMIT 2").ok()?;
    let ids: Vec<i64> = q.query_map((channel, chat), |r| r.get(0)).ok()?.flatten().collect();
    (ids.len() == 1).then(|| ids[0].to_string())
}

/// Le chat conosciute, dalla più recente: per scrivere a qualcuno senza sapere il numero o l'id (era conversations_list di OpenClaw).
fn chats(home: &Path, filter: Option<&str>) {
    for line in known_chats(home, filter) {
        println!("{line}");
    }
}

/// Le righe di `chats`: canale, chat, tipo, nome, ultima volta. Senza database niente righe.
fn known_chats(home: &Path, filter: Option<&str>) -> Vec<String> {
    let Ok(conn) = rusqlite::Connection::open_with_flags(home.join("channels.sqlite"), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY) else { return vec![] };
    let Ok(mut q) = conn.prepare("SELECT channel, chat, chat_type, meta, MAX(created) FROM turns WHERE key NOT LIKE 'cron:%' GROUP BY channel, chat ORDER BY MAX(created) DESC") else {
        return vec![];
    };
    let Ok(rows) = q.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, Option<String>>(3)?, r.get::<_, i64>(4)?))) else {
        return vec![];
    };
    let want = filter.map(str::to_lowercase);
    let mut out = vec![];
    for (channel, chat, kind, meta, last) in rows.flatten() {
        let m: serde_json::Value = meta.and_then(|m| serde_json::from_str(&m).ok()).unwrap_or_default();
        let name = if kind == "dm" { m["sender_name"].as_str() } else { m["chat_title"].as_str() }.unwrap_or("").to_string();
        let line = format!("{channel}\t{chat}\t{}\t{name}", if kind == "dm" { "privata" } else { "gruppo" });
        if want.as_ref().is_some_and(|w| !line.to_lowercase().contains(w)) {
            continue;
        }
        let when = jarvis_channels::fuso::Zone::Device.format_ms(last, "%d/%m %H:%M");
        out.push(format!("{line}\t{when}"));
    }
    out
}

/// Il turno da cui parte l'invio, se c'è: un contatto che non è il proprietario resta nella sua chat.
fn foreign_chat_refused(home: &Path, channel: &str, chat: &str) -> Option<&'static str> {
    let id: i64 = jarvis_channels::envvar::var("JARVIS_TURN_ID").ok()?.parse().ok()?;
    let conn = rusqlite::Connection::open(home.join("channels.sqlite")).ok()?;
    let (key, ch, c, meta): (String, String, String, Option<String>) =
        conn.query_row("SELECT key, channel, chat, meta FROM turns WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).ok()?;
    // i lavori programmati li scrive il proprietario
    if key.starts_with("cron:") {
        return None;
    }
    let owner = meta.and_then(|m| serde_json::from_str::<serde_json::Value>(&m).ok()).is_some_and(|m| m["owner"] == true || m["proprietario"] == true);
    let same = ch.split(':').next() == channel.split(':').next() && c == chat;
    (!owner && !same).then_some("solo il proprietario scrive in altre chat")
}

/// Un job subito, fuori orario: è `openclaw cron run`. Il processo vivo manda ciò che finisce in coda.
async fn cron_run_now(home: &Path, id: &str) {
    let jobs = load_jobs(home);
    let Some(j) = jobs.iter().find(|j| j.id == id || j.id.starts_with(id)) else {
        // a job of the other machine is not "not found": say whose it is, it must not run here
        match load_all_jobs(home).into_iter().find(|j| j.id == id || j.id.starts_with(id)) {
            Some(j) => eprintln!("job {id} non gira su questa macchina (host {}, ruolo {})", j.host.as_deref().unwrap_or("principale"), jarvis_channels::host_role::read_dir_state(home).role.as_str()),
            None => eprintln!("job {id} non trovato"),
        }
        std::process::exit(1)
    };
    fire_definition(home, j).await;
}

/// `job-fire`: the same body as `cron-run`, with the definition read from stdin instead of looked up in jobs.json.
/// Exit codes: 0 ran, 75 skipped (no quota, previous round still open), 143 stopped halfway (the round is closed as
/// interrupted), 2 unreadable definition.
async fn job_fire(home: &Path) {
    let mut text = String::new();
    if std::io::Read::read_to_string(&mut std::io::stdin(), &mut text).is_err() {
        eprintln!("job-fire: definizione illeggibile da stdin");
        std::process::exit(2)
    }
    let j: jarvis_channels::cron::Job = match serde_json::from_str(&text) {
        Ok(j) => j,
        Err(e) => {
            eprintln!("job-fire: definizione non valida: {e}");
            std::process::exit(2)
        }
    };
    let (id, db_for_stop) = (j.id.clone(), db(home));
    tokio::spawn(async move {
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate()).unwrap();
        tokio::select! { _ = term.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
        jarvis_channels::cron::close_open_runs(&db_for_stop, &id);
        std::process::exit(143)
    });
    if !fire_definition(home, &j).await {
        std::process::exit(75)
    }
}

/// The body shared by `cron-run` and `job-fire`: same persona, keyed queue, run log. False = the round was skipped.
async fn fire_definition(home: &Path, j: &jarvis_channels::cron::Job) -> bool {
    let cfg = load_config(home);
    let db = db(home);
    let outbox = Arc::new(Outbox::writer(db.clone()));
    let p = main_chat(&cfg);
    let turn_queue = TurnQueue::new(db.clone(), Arc::clone(&outbox), cfg.turn, cfg.rules);
    turn_queue.set_main_chat(p.clone());
    let sch = Scheduler::new(db, outbox, Arc::clone(&turn_queue));
    *sch.main_chat.lock().unwrap() = p;
    // a job of the main node run by hand passes through the primary lease like a scheduled one
    if let Some(l) = jarvis_channels::primary_lease::reader_for_manual_run().await {
        let _ = sch.lease.set(l);
    }
    // un giro saltato (Claude senza quota, o il giro di prima ancora in corso) esce 0: non è un errore di chi lo lancia
    if !sch.fire(j).await {
        println!("saltato: {} (il motivo è nel registro)", j.name);
        return false;
    }
    turn_queue.idle().await;
    println!("eseguito: {}", j.name);
    true
}

#[derive(Deserialize)]
struct ResumeLine {
    #[serde(rename = "channel", alias = "canale")]
    channel_name: String,
    #[serde(default = "default_account")]
    account: String,
    #[serde(alias = "spazio")]
    space: Option<String>,
    chat: String,
    thread: Option<String>,
    // «dm» o «group»: decide muro e regole come per un messaggio vero
    #[serde(rename = "kind", alias = "tipo")]
    kind_text: String,
    #[serde(rename = "text", alias = "testo")]
    body_text: String,
    // chi scrive: senza, il proprietario del canale; con un ospite il turno resta nel muro come un messaggio suo
    #[serde(default)]
    from: Option<String>,
}

fn default_account() -> String {
    "default".into()
}

/// Al taglio: le chat che OpenClaw stava lavorando ripartono qui, una riga JSON per chat su stdin.
/// Passano dalle stesse regole di un messaggio del proprietario (muro nei gruppi compreso) e vanno nella sessione già portata.
async fn resume_cmd(home: &Path) {
    let mut cfg = load_config(home);
    // solo per le prove dal vivo: un motore al posto di Topics (`["jc","fake-engine","<errore>","0","1"]` finge la quota finita)
    if let Some(cmd) = jarvis_channels::envvar::var("JARVIS_TURN_CMD").ok().and_then(|c| serde_json::from_str::<Vec<String>>(&c).ok()) {
        cfg.turn.cmd = cmd;
    }
    let main = main_chat(&cfg);
    let owner = |ch: &str| {
        cfg.rules.owners.iter().find_map(|p| p.strip_prefix(&format!("{ch}:")).map(str::to_string)).unwrap_or_default()
    };
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let resumes: Vec<ResumeLine> = input.lines().filter(|l| !l.trim().is_empty()).filter_map(|l| serde_json::from_str(l).map_err(|e| eprintln!("riga scartata: {e}")).ok()).collect();
    let inbound: Vec<Inbound> = resumes
        .into_iter()
        .map(|r| Inbound {
            user: r.from.clone().unwrap_or_else(|| owner(&r.channel_name)),
            channel: r.channel_name,
            account: r.account,
            space: r.space,
            chat: r.chat,
            thread: r.thread,
            chat_type: if r.kind_text == "dm" { "dm" } else { "group" },
            text: r.body_text,
            mentioned: true,
            ..Default::default()
        })
        .collect();
    let db = db(home);
    let outbox = Arc::new(Outbox::writer(db.clone()));
    let turn_queue = TurnQueue::new(db, outbox, cfg.turn, cfg.rules.clone());
    turn_queue.set_probe(Arc::new(jarvis_channels::launch::HttpProbe::new(home.to_path_buf())));
    turn_queue.set_main_chat(main);
    let n = inbound.iter().filter(|m| turn_queue.receive(m)).count();
    println!("ripresi {n} su {}", inbound.len());
    turn_queue.idle().await;
}

/// Lo strumento «message» dell'agente: scrive nella coda, il processo vivo lo manda entro 5 s.
/// Senza argomenti legge il testo da stdin. La destinazione è la chat del turno.
async fn send_cmd(home: &Path, args: &[String]) {
    let env = |k: &str| std::env::var(k).unwrap_or_default();
    let (mut channel, mut chat, mut thread, mut id) = (env("JARVIS_TURN_CHANNEL"), env("JARVIS_TURN_CHAT"), env("JARVIS_TURN_THREAD"), env("JARVIS_TURN_ID"));
    // da Topics il turno non passa le variabili: lo si nomina, e vale finché è in corso e per 24 ore dopo la chiusura
    let mut args = args.to_vec();
    if let Some(i) = args.iter().position(|a| a == "--turn" || a == "--turno" || a == "-t") {
        let n = args.get(i + 1).cloned().unwrap_or_default();
        args.drain(i..(i + 2).min(args.len()));
        let (job, drained) = take_opt(&args, "--job");
        args = drained;
        let db = store::open(home.join("channels.sqlite").to_str().unwrap()).expect("channels.sqlite");
        // a message merged into another turn is answered under the number of the turn that took it
        let n = store::taking_turn(&db, &n);
        // a turn closed for over an hour does not take a bare send: the agent names the destination (or the job of that turn)
        if let Some(t) = store::stale_turn(&db, &n, job.as_deref(), store::now_ms()) {
            let place = match (t.title.as_deref(), t.thread.as_deref()) {
                (Some(title), _) => format!("thread «{title}»"),
                (None, Some(th)) => format!("thread {th}"),
                (None, None) => "chat principale".to_string(),
            };
            let thread = t.thread.as_deref().map(|x| format!(" --thread {x}")).unwrap_or_default();
            eprintln!(
                "send: il turno {n} ({place}) è chiuso da più di 60 minuti e un invio col solo --turn non basta: ripeti con la destinazione esplicita, \
                 `jc send-to {} {}{thread} \"testo\"`, oppure aggiungi `--job <id>` di un lavoro di quel turno",
                t.channel, t.chat
            );
            std::process::exit(3);
        }
        match store::turn_dest(&db, &n, store::TURN_DEST_MAX_AGE_MS) {
            Some(d) => (channel, chat, thread, id) = (d.channel, d.chat, d.thread.unwrap_or_default(), n),
            None => {
                eprintln!("send: il turno {n} non esiste o è chiuso da più di 24 ore");
                std::process::exit(2);
            }
        }
    }
    let args = &args[..];
    if channel.is_empty() || chat.is_empty() {
        eprintln!("send: si usa solo dentro un turno");
        std::process::exit(2);
    }
    let (file, args) = take_file(args);
    let text = if args.is_empty() && file.is_none() {
        let mut s = String::new();
        let _ = std::io::stdin().read_to_string(&mut s);
        s
    } else {
        args.join(" ")
    };
    let db = store::open(home.join("channels.sqlite").to_str().unwrap()).expect("channels.sqlite");
    // dal muro una riga `MEDIA:` non allega mai: si toglie qui (la coda la allegherebbe), l'ospite lo legge e il registro
    // lo annota. L'allegato degli ospiti è solo `--file`, che il ponte controlla e copia. Murato è il turno che la riga
    // dice murato, o un invio con le cartelle del turno nell'ambiente (le mette il motore nel ponte): una delle due basta,
    // così una riga del turno mancante non riapre gli allegati
    let walled = jarvis_channels::turn::origin_walled(&db, &format!("invio:{id}")) || std::env::var_os("JARVIS_GUEST_DIRS").is_some();
    let (text, file) = if walled {
        let (text, dropped) = jarvis_channels::media::drop_media_lines(&text);
        for p in &dropped {
            store::note(&db, "allegato_dal_muro_tolto", &format!("turno:{id} MEDIA:{p}"));
            println!("muro: allegato tolto, MEDIA:{p} (dal muro un file parte solo con --file)");
        }
        if text.trim().is_empty() && file.is_none() {
            println!("non mandato: niente da mandare");
            std::process::exit(2)
        }
        (text, file)
    } else {
        jarvis_channels::media::take_media_lines(&text, file).unwrap_or_else(|why| {
            println!("non mandato: {why}");
            std::process::exit(2)
        })
    };
    let thread = (!thread.is_empty()).then_some(thread.as_str());
    for line in jarvis_channels::turn::send_explicit(home, &db, &channel, &chat, thread, &id, &text, file.as_deref()).await {
        println!("{line}");
    }
}

fn migrate_cmd(src: &str, dst: &str) {
    let data: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(src).expect("file dei cron")).expect("json dei cron");
    let jobs = data.get("jobs").cloned().unwrap_or(data);
    let (out, skipped) = migrate::migrate(serde_json::from_value(jobs).expect("formato dei cron"), chrono::Utc::now());
    std::fs::write(dst, serde_json::to_string_pretty(&out).unwrap()).expect("scrittura dei job");
    let paused = out.iter().filter(|j| j.paused).count();
    println!("{}", serde_json::json!({ "migrati": out.len(), "in_pausa": paused, "saltati": skipped }));
}

/// «keychain:servizio/uso» si legge dal Portachiavi all'avvio: nel file di configurazione non sta mai un token.
fn secret(v: &str) -> String {
    let Some((service, account)) = v.strip_prefix("keychain:").and_then(|s| s.split_once('/')) else { return v.into() };
    match jarvis_channels::secrets::lookup(service, account) {
        Some(v) => v,
        None => panic!("segreto {service}/{account} assente (ambiente, file dei segreti o Portachiavi)"),
    }
}

/// The channel names this machine would open, each one a relay to the main node (`relay.rs`). Empty without a relay.
fn relay_channels(cfg: &ChannelsConfig) -> HashMap<String, Arc<dyn Channel>> {
    let Some(cmd) = jarvis_channels::relay::Relay::from_env() else { return HashMap::new() };
    let mut names: Vec<String> = cfg.discord.keys().map(|a| jarvis_channels::channel::send_key("discord", a)).collect();
    names.extend(["whatsapp".to_string(), "telegram".to_string()]);
    if cfg.fake_channel.is_some() {
        names.push("finto".into());
    }
    names.into_iter().map(|n| (n.clone(), Arc::new(jarvis_channels::relay::Relay::new(&n, cmd.clone())) as Arc<dyn Channel>)).collect()
}

fn channels_from(cfg: &ChannelsConfig, rules: &Rules, db: &store::Db, report_to: Option<String>) -> HashMap<String, Arc<dyn Channel>> {
    let _ = &report_to;
    let _ = rules;
    let mut list: Vec<Arc<dyn Channel>> = vec![];
    if let Some(f) = &cfg.fake_channel {
        list.push(Arc::new(Telegram::fake_channel(&f.base).expect("canale finto")));
    }
    if let Some(t) = &cfg.telegram {
        list.push(Arc::new(Telegram::real(&secret(&t.token))));
    }
    #[cfg(feature = "discord")]
    for (account, t) in &cfg.discord {
        // il recupero del buco rilegge i canali ammessi per questo bot (gruppi attivi, «*» = tutto il server)
        let groups: Vec<_> = rules.groups.iter().filter(|g| g.channel == "discord" && g.active && g.account.as_deref().is_none_or(|a| a == account)).collect();
        let recovery = jarvis_channels::channels::discord::Recovery {
            db: db.clone(),
            chats: groups.iter().filter(|g| g.chat != "*").map(|g| g.chat.clone()).collect(),
            all_in: groups.iter().filter(|g| g.chat == "*").filter_map(|g| g.space.clone()).collect(),
        };
        list.push(Arc::new(jarvis_channels::channels::discord::Discord::new(account, &secret(&t.token)).with_backfill(t.backfill.clone()).with_mention_patterns(&t.mention_patterns).with_recovery(recovery).with_status_owners(if t.status_dots.enabled { rules.owners.iter().filter_map(|o| o.strip_prefix("discord:").map(str::to_string)).collect() } else { vec![] })));
    }
    #[cfg(feature = "whatsapp")]
    if let Some(w) = &cfg.whatsapp {
        let wa = jarvis_channels::channels::whatsapp::WhatsApp::new(&w.store, w.number.as_deref()).expect("canale whatsapp").with_db(db.clone());
        #[cfg(feature = "voce")]
        let wa = match &w.voce {
            Some(v) => wa.with_voice(jarvis_channels::voice::Voice::new(
                jarvis_channels::voice::VoiceConfig {
                    key: secret(&v.gemini),
                    model: v.model.clone().unwrap_or_else(|| jarvis_channels::voice::gemini::DEFAULT_MODEL.into()),
                    name: v.name.clone(),
                    owners: rules.owners.iter().filter(|o| o.starts_with("whatsapp:")).cloned().collect(),
                    home: jarvis_channels::home_dir(),
                    callable: v.callable.iter().map(|(k, n)| (k.clone(), n.clone())).collect(),
                    report_to: report_to.clone(),
                    record: v.record,
                },
                Some(db.clone()),
            )),
            None => wa,
        };
        list.push(Arc::new(wa));
    }
    #[cfg(not(all(feature = "discord", feature = "whatsapp")))]
    if !cfg.discord.is_empty() || cfg.whatsapp.is_some() {
        eprintln!("canale configurato ma escluso dalla build");
    }
    list.into_iter().map(|c| (c.name().to_string(), c)).collect()
}

/// Le voci e le cartelle dei giri staccati che nessuno riprenderà: il turno non è più in coda, non ha passi rimasti né
/// giri in più di un suo lavoro; il cron non ha più il giro aperto.
fn sweep_runs(home: &Path, db: &store::Db) -> usize {
    let (turns, cron): (std::collections::HashSet<i64>, std::collections::HashSet<String>) = {
        let c = db.lock().unwrap();
        let turns = c
            .prepare("SELECT id FROM turns WHERE status = 'pending' UNION SELECT turn_id FROM turn_after UNION SELECT j.turn_id FROM bg_rounds r JOIN bg_jobs j ON j.id = r.job_id")
            .and_then(|mut q| q.query_map([], |r| r.get(0)).map(|m| m.flatten().collect()))
            .unwrap_or_default();
        let cron = c
            .prepare("SELECT dir FROM cron_runs WHERE end IS NULL AND dir IS NOT NULL")
            .and_then(|mut q| q.query_map([], |r| r.get(0)).map(|m| m.flatten().collect()))
            .unwrap_or_default();
        (turns, cron)
    };
    jarvis_channels::engine::sweep_runs(home, |id| turns.contains(&id), |d| cron.contains(&d.display().to_string()))
}

async fn run(home: &Path) {
    // per il recupero dei giri persi: il servizio era fermo fino a qui (cron.rs `was_down`)
    let booted = jarvis_channels::store::now_ms();
    // a `mac` (or closed) machine opens no channel: they belong to the main node. Its jobs' messages are relayed there
    let start_role = jarvis_channels::host_role::read_dir_state(home);
    let opens = start_role.role.opens_channels();
    // what this process decided, for `health`, written under the lock before the pid: a role file changed under a live
    // service does not reopen its channels, and health must never see this pid without it
    let svc = jarvis_channels::host_role::ServiceRole {
        pid: std::process::id(),
        role: start_role.role.as_str().into(),
        channels: opens,
        relay: jarvis_channels::relay::Relay::from_env().is_some(),
    };
    // a second service on the same folder would open a second WhatsApp device: it refuses, the first keeps working
    let _instance = match jarvis_channels::instance::acquire_then(home, || {
        if !opens {
            // a flag left by a binary that had WhatsApp open: no session here, nobody would ever remove it
            let _ = std::fs::remove_file(home.join("whatsapp-connected"));
        }
        if let Err(e) = jarvis_channels::host_role::write_service_role(home, &svc) {
            eprintln!("service-role non scritto: {e}");
        }
    }) {
        Ok(i) => i,
        Err(e) => {
            eprintln!("non parto: {e}");
            std::process::exit(75);
        }
    };
    let cfg = load_config(home);
    if let Some((_, t)) = cfg.channels.discord.iter().find(|(_, t)| t.status_dots.enabled) {
        jarvis_channels::status_dots::set_guild(&t.status_dots.guild_id);
    }
    jarvis_channels::texts::set_owner_name(&cfg.rules.owner_name);
    jarvis_channels::engine::set_owner_discord(cfg.rules.owners.iter().find_map(|o| o.strip_prefix("discord:")).unwrap_or(""));
    let db = db(home);
    jarvis_channels::media::set_dir(home.join("media").join("in"));
    // l'esito delle chiamate per conto va nella chat principale del proprietario
    let report_to = main_chat(&cfg).filter(|d| d.channel == "whatsapp").map(|d| d.chat);
    // the primary lease (primary_lease.rs, T23 of nodo-principale-a-mano): when configured the reader exists whatever the
    // role, and a machine that would open the channels opens them only once it holds the lease, so two machines never
    // have WhatsApp open together
    let lease = jarvis_channels::primary_lease::reader_from_env();
    if let Some(l) = lease.as_ref().filter(|_| opens) {
        l.until_held(|why| note(&db, "attesa_lease", &format!("canali chiusi finché questa macchina non tiene la lease del principale: {why}"))).await;
        note(&db, "lease_presa", "lease del principale valida: si aprono i canali");
    }
    if let Some(l) = &lease {
        l.spawn_poller();
    }
    let channels = if opens { channels_from(&cfg.channels, &cfg.rules, &db, report_to) } else { relay_channels(&cfg.channels) };
    if !opens {
        let how = if channels.is_empty() { "nessun JARVIS_RELAY_CMD: i messaggi restano in coda qui" } else { "messaggi inoltrati al principale" };
        note(&db, "ruolo_senza_canali", &format!("ruolo {} {}: niente canali, {how}", start_role.role.as_str(), start_role.why));
    }
    if !cfg.shadow && opens {
        // un giro solo per il server: quello del primo account abilitato legge già anche gli altri nostri bot (16/11).
        // Due giri rinominerebbero due volte gli stessi thread e consumerebbero due volte il budget delle rinomine
        let accounts = cfg.channels.discord.len();
        if let Some((account, t)) = cfg.channels.discord.iter().find(|(_, t)| t.status_dots.enabled) {
            let mut dots = t.status_dots.clone();
            dots.owner_ids = cfg.rules.owners.iter().filter_map(|o| o.strip_prefix("discord:").map(str::to_string)).collect();
            dots.accounts = accounts;
            jarvis_channels::status_dots::spawn(db.clone(), dots, secret(&t.token), account.clone(), home.to_path_buf());
        }
    }

    let outbox = Arc::new(Outbox::new(db.clone(), channels.clone(), None));
    *outbox.owner_dm.lock().unwrap() = main_chat(&cfg).map(|d| (d.channel, d.chat));
    outbox.shadow.store(cfg.shadow, Ordering::SeqCst);
    let retro_cfg = Arc::new(cfg.retrospectives.clone());
    if retro_cfg.enabled && !cfg.shadow && opens {
        let _ = outbox.diary.set(jarvis_channels::retro::diary::Diary::new(db.clone(), Arc::clone(&retro_cfg)));
    }
    let main_chat = main_chat(&cfg);
    let turn_queue = TurnQueue::new(db.clone(), Arc::clone(&outbox), cfg.turn, cfg.rules);
    turn_queue.set_probe(Arc::new(jarvis_channels::launch::HttpProbe::new(home.to_path_buf())));
    turn_queue.set_main_chat(main_chat.clone());
    // in ombra nessun turno parte: OpenClaw sta già facendo il lavoro vero, farlo due volte darebbe mail e file doppi
    turn_queue.log_only.store(cfg.shadow, Ordering::SeqCst);
    let interrupted = jarvis_channels::cron::close_interrupted(&db);
    let scheduler = Scheduler::new(db.clone(), Arc::clone(&outbox), Arc::clone(&turn_queue));
    scheduler.set_booted(booted);
    // the role is re-read from the folder before every occurrence; the scheduler gets every job, not only today's
    scheduler.set_role(jarvis_channels::host_role::RoleSource::file(home));
    if let Some(l) = &lease {
        jarvis_channels::primary_lease::attach(l, opens, &outbox, &scheduler);
    }
    *scheduler.main_chat.lock().unwrap() = main_chat;
    let jobs = load_all_jobs(home);

    // un ritorno a un binario di prima finito (o lasciato a metà): da qui i giri staccati ripartono
    let _ = std::fs::remove_file(home.join("runs").join(jarvis_channels::detach_run::HOLD));
    let swept = sweep_runs(home, &db);
    let profiles = jarvis_channels::engine::sweep_wall_profiles(home);
    if profiles > 0 {
        note(&db, "profili_muro_tolti", &profiles.to_string());
    }
    // i passi rimasti ai turni chiusi dal processo di prima: nella coda della chat prima dei turni ripresi
    let after = turn_queue.resume_after();
    let resumed = turn_queue.resume();
    // i giri in più dei lavori in background lasciati a metà dal processo di prima
    let rounds = turn_queue.resume_rounds();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Inbound>();
    for ch in channels.values() {
        if let Err(e) = ch.start(tx.clone()).await {
            note(&db, "canale_non_partito", &format!("{} {e}", ch.name()));
        }
    }
    // synthetic probes (probe.rs): off unless probe.json names a probe sender and test chats
    let probe_cfg = jarvis_channels::probe::Config::load(home);
    if probe_cfg.enabled() && opens && !cfg.shadow {
        jarvis_channels::probe::set_active(Some(probe_cfg.clone()));
        tokio::spawn(jarvis_channels::probe::run_loop(jarvis_channels::probe::Prober { home: home.to_path_buf(), db: db.clone(), inbox: tx.clone() }, probe_cfg));
    }
    // the owner's Discord mentions for local apps (mentions.rs): only where the gateway is open, on loopback
    let mentions_port = jarvis_channels::mentions::port_from_env();
    if opens && !cfg.channels.discord.is_empty() && mentions_port != 0 {
        if let Err(e) = jarvis_channels::mentions::serve(db.clone(), mentions_port) {
            note(&db, "menzioni_non_servite", &format!("127.0.0.1:{mentions_port} {e}"));
        }
    }
    // i giri a comando ancora vivi dal processo di prima: prima di `start`, che altrimenti li rilancerebbe
    let adopted = scheduler.adopt_interrupted(&jobs);
    let active = scheduler.start(&jobs);
    let rerun = scheduler.resume_interrupted(&jobs, &interrupted);
    let names: Vec<_> = channels.keys().cloned().collect();
    note(&db, "avvio", &format!("canali {names:?}, turni ripresi {resumed}, cron ripresi {rerun}, cron adottati {adopted}, giri ripresi {rounds}, dopo-turno ripresi {after}, giri tolti {swept}, job {}, attivi {active}, ombra {}", jobs.len(), cfg.shadow));

    // a `mac` machine tells the main node it is alive, through the same relay as its messages (relay.rs)
    if start_role.role == jarvis_channels::host_role::Role::Mac {
        if let Some(cmd) = jarvis_channels::relay::Relay::from_env() {
            let db = db.clone();
            tokio::spawn(async move {
                let mut failing = false;
                loop {
                    match jarvis_channels::relay::heartbeat(&cmd).await {
                        Ok(()) => failing = false,
                        // said once per failure streak, not every five minutes
                        Err(e) if !failing => {
                            failing = true;
                            note(&db, "battito_non_arrivato", &e);
                        }
                        Err(_) => {}
                    }
                    tokio::time::sleep(jarvis_channels::relay::HEARTBEAT_EVERY).await;
                }
            });
        }
    }
    let t = Arc::clone(&turn_queue);
    tokio::spawn(async move {
        while let Some(m) = rx.recv().await {
            t.receive(&m);
            jarvis_channels::channel::stored(&m);
        }
    });
    if !cfg.shadow && opens {
        let reply_db = db.clone();
        let reply_home = home.to_path_buf();
        tokio::spawn(async move {
            loop {
                let db = reply_db.clone();
                let home = reply_home.clone();
                match tokio::task::spawn_blocking(move || jarvis_channels::card_reply::flush(&db, &home)).await {
                    Ok(Ok(())) => {}
                    Ok(Err(error)) => eprintln!("Sincronizzazione risposte card: {error}"),
                    Err(error) => eprintln!("Coda risposte card: {error}"),
                }
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
        });
    }
    let o = Arc::clone(&outbox);
    tokio::spawn(async move {
        loop {
            // si sveglia a ogni messaggio nuovo, e comunque ogni 5 s per i ritentativi e per ciò che scrive `invia`
            let _ = tokio::time::timeout(Duration::from_secs(5), o.wake.notified()).await;
            o.tick().await;
        }
    });

    // Claude senza quota (quota.rs): i messaggi del proprietario in attesa ripartono quando la quota torna, e il blocco nato di
    // notte si dice al mattino. Il primo giro subito: un riavvio dopo l'ora del ritorno non aspetta 30 s
    let t = Arc::clone(&turn_queue);
    tokio::spawn(async move {
        loop {
            let n = t.quota_tick(store::now_ms());
            if n > 0 {
                eprintln!("messaggi ripresi dopo la quota: {n}");
            }
            tokio::time::sleep(Duration::from_secs(30)).await;
        }
    });

    // un turno preso dalla riga di comando (`resume`) il cui processo è morto non lo riprende nessuno: lo adotta il servizio
    let t = Arc::clone(&turn_queue);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            let t2 = Arc::clone(&t);
            let n = tokio::task::spawn_blocking(move || t2.adopt_orphans()).await.unwrap_or(0);
            if n > 0 {
                eprintln!("turni adottati: {n}");
            }
        }
    });

    // i lavori lanciati dai turni: righe nella chat d'origine e giri in più. Dopo il resume, perché i turni ripresi
    // possono registrarne di nuovi. Ogni giro in un task suo: un panic nel tick non ferma il ciclo e non tocca i turni
    let (t, tdb) = (Arc::clone(&turn_queue), db.clone());
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(jarvis_channels::tick::TICK_SECS)).await;
            let t2 = Arc::clone(&t);
            if tokio::spawn(async move { t2.bg_tick(store::now_ms()).await }).await.is_err() {
                note(&tdb, "bg_tick_errore", "panic nel tick");
            }
        }
    });

    // the Mac stays awake only while a turn runs or the outbox has rows waiting (awake.rs): a link that fell during sleep
    // needs the Mac up to reconnect and to retry. Released the moment the service is idle
    let kdb = db.clone();
    tokio::spawn(async move {
        let mut keeper = jarvis_channels::awake::Keeper::system();
        loop {
            let d = kdb.clone();
            let want = tokio::task::spawn_blocking(move || jarvis_channels::awake::busy(&d)).await.unwrap_or(false);
            keeper.sync(want);
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    });

    // «sta scrivendo» finché un lavoro in background è in corso nella chat
    let t = Arc::clone(&turn_queue);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(jarvis_channels::tick::TYPING_SECS)).await;
            let t2 = Arc::clone(&t);
            let _ = tokio::task::spawn_blocking(move || t2.bg_typing(store::now_ms())).await;
        }
    });

    // lo storico non cresce senza fine: una pulizia all'avvio e poi una al giorno, 30 giorni di memoria
    let pdb = db.clone();
    let diary_days = cfg.retrospectives.keep_days;
    tokio::spawn(async move {
        loop {
            let n = store::prune(&pdb, 30) + jarvis_channels::retro::prune(&pdb, diary_days, store::now_ms());
            jarvis_channels::media::prune();
            if n > 0 {
                note(&pdb, "pulizia", &format!("{n} righe oltre 30 giorni"));
            }
            tokio::time::sleep(Duration::from_secs(86_400)).await;
        }
    });

    // one retrospective at a time (retro/run.rs), each step on disk: a stop in the middle goes on at the next start
    if outbox.diary.get().is_some() {
        let retro = jarvis_channels::retro::Retro::new(home.to_path_buf(), db.clone(), retro_cfg);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(jarvis_channels::retro::EVERY).await;
                retro.tick(store::now_ms()).await;
            }
        });
    }

    // jobs.json cambia da fuori (cron add/rm/edit, l'aggancio al taglio): si ricaricano i job senza riavviare
    let (sch, h, ldb) = (Arc::clone(&scheduler), home.to_path_buf(), db.clone());
    tokio::spawn(async move {
        let mtime = |h: &Path| std::fs::metadata(h.join("jobs.json")).and_then(|m| m.modified()).ok();
        let mut seen = mtime(&h);
        loop {
            tokio::time::sleep(Duration::from_secs(30)).await;
            let now = mtime(&h);
            if now != seen {
                seen = now;
                let Ok(jobs) = std::fs::read_to_string(h.join("jobs.json")).map(|s| serde_json::from_str::<Vec<Job>>(&s)) else { continue };
                match jobs {
                    Ok(jobs) => {
                        let _ = std::fs::copy(h.join("jobs.json"), h.join("jobs.last-good.json"));
                        sch.stop();
                        let n = sch.start(&jobs);
                        note(&ldb, "job_ricaricati", &format!("{} job, attivi {n}", jobs.len()));
                    }
                    Err(e) => eprintln!("jobs.json non valido, tengo i job di prima: {e}"),
                }
            }
        }
    });

    // a lease lost (expired, taken by another machine, store mute past the lease) stops the service the same way a
    // SIGTERM does; launchd starts it again, and the new process waits for the lease before opening the channels
    let lost = async {
        match lease.as_ref().filter(|_| opens) {
            Some(l) => Some(l.until_lost().await),
            None => std::future::pending::<Option<jarvis_channels::primary_lease::Refusal>>().await,
        }
    };
    let lost = tokio::select! { _ = wait_for_stop() => None, why = lost => why };
    if let Some(why) = &lost {
        note(&db, "lease_persa", &format!("{why}: chiudo i canali e mi fermo"));
    }
    let stop_at = std::time::Instant::now();
    // da qui i giri staccati (turni nel muro, cron a comando) restano vivi: li riprende il servizio nuovo
    jarvis_channels::detach_run::set_shutting_down();
    // da qui nessun giro parte più: chi riparte recupera ciò che cade dopo questa riga (cron.rs `was_down`)
    note(&db, "arresto", "giri fermati");
    scheduler.stop();
    // niente lavoro nuovo: i canali smettono di ricevere (con un tetto: una disconnessione appesa non trattiene l'uscita)
    let _ = tokio::time::timeout(Duration::from_secs(2), async {
        for ch in channels.values() {
            ch.stop().await;
        }
    })
    .await;
    // i messaggi già ricevuti e non ancora scritti in coda: un attimo perché entrino
    tokio::time::sleep(Duration::from_millis(200)).await;
    // i turni che stanno consegnando arrivano alla riga chiusa, e l'invio in volo finisce; tutto con un tetto di pochi
    // secondi: ciò che resta a metà riparte all'avvio senza rifare lavoro (giri staccati, chiave di Topics, id di consegna)
    let closed = jarvis_channels::turn::closing_drained(Duration::from_secs(3)).await;
    let drained = outbox.drain(Duration::from_secs(2)).await;
    note(&db, "fine", &format!("in {} ms{}{}", stop_at.elapsed().as_millis(), if closed { "" } else { ", un turno a metà consegna" }, if drained { "" } else { ", un invio a metà" }));
    // senza aspettare le chiamate ancora aperte (lo stream di un turno su Topics, un invio appeso): il runtime le
    // aspetterebbe fino al SIGKILL di launchd, 20 s dopo. Il lavoro vero vive altrove e il servizio nuovo lo riprende
    // not a clean exit, and not the 75 the systemd unit keeps off: launchd and systemd start the service again to wait
    std::process::exit(if lost.is_some() { jarvis_channels::primary_lease::LEASE_LOST_EXIT } else { 0 });
}

#[cfg(unix)]
async fn wait_for_stop() {
    use tokio::signal::unix::{SignalKind, signal};
    let mut term = signal(SignalKind::terminate()).unwrap();
    tokio::select! { _ = term.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
}

#[cfg(not(unix))]
async fn wait_for_stop() {
    let _ = tokio::signal::ctrl_c().await;
}
