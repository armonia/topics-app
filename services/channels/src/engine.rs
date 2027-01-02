//! Il motore dei turni, dentro il servizio (03/11: prima era uno script Python a parte).
//! Le chat normali girano sul motore nativo di Topics (API diretta, niente harness di Claude Code,
//! e la chat si vede in Topics); i gruppi col muro su Claude Code isolato, perché il muro di group-guard
//! vive negli hook di Claude Code e Topics nativo non ha ancora un sandbox.
//!
//! Configurazione in `<home>/motore.json`:
//!   {"agenti": {"main": {"workspace": "~/.topics/agents/jarvis", "memoria": "MEMORY.md"}},
//!    "policy": "~/Projects/Jarvis/group-guard/policy.js", "modello": "claude-sonnet-5-5",
//!    "topics": "https://127.0.0.1:3333", "effort": "medium", "whisper": "~/whisper-models/…bin"}
use crate::turn::Meta;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::process::Command;

#[derive(Debug, Clone, Deserialize)]
pub struct AgentCfg {
    pub workspace: String,
    #[serde(alias = "memoria")]
    pub memory: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EngineCfg {
    #[serde(alias = "agenti")]
    pub agents: HashMap<String, AgentCfg>,
    pub policy: Option<String>,
    #[serde(default = "default_model")]
    #[serde(alias = "modello")]
    pub model: String,
    #[serde(default = "default_topics")]
    pub topics: String,
    #[serde(default = "default_effort")]
    pub effort: String,
    pub whisper: Option<String>,
    // tetto di spesa di un turno degli ospiti (claude -p --max-budget-usd): un gruppo non consuma la quota del proprietario
    #[serde(default = "default_guest_budget")]
    pub guest_budget_usd: f64,
    // i domini verso cui la rete dei turni degli ospiti può uscire (sottodomini compresi); il resto lo ferma il proxy del ponte
    #[serde(default = "default_guest_domains")]
    pub guest_domains: Vec<String>,
    // oltre questi token di contesto la chat degli ospiti riparte da una sessione nuova con le ultime battute (06/11:
    // a 315k la sola scrittura della cache costava 1,8 $ e un «Ok perfetto» nel gruppo Acme prendeva lo stop del tetto)
    #[serde(default = "default_guest_context_max")]
    pub guest_context_max: u64,
    // the agent that answers when a chat names none (`main` unless the instance says otherwise)
    #[serde(default = "default_agent_id", alias = "agente_predefinito")]
    pub default_agent: String,
}
fn default_agent_id() -> String {
    "main".into()
}

fn default_guest_context_max() -> u64 {
    100_000
}

fn default_guest_domains() -> Vec<String> {
    ["github.com", "githubusercontent.com", "npmjs.org", "yarnpkg.com", "nodejs.org", "pypi.org", "pythonhosted.org", "crates.io"].map(String::from).to_vec()
}

fn default_guest_budget() -> f64 {
    1.0
}

fn default_model() -> String {
    "claude-sonnet-5-5".into()
}
fn default_topics() -> String {
    "https://127.0.0.1:3333".into()
}
fn default_effort() -> String {
    "medium".into()
}

/// Il turno come lo vede il motore.
pub struct Turn<'a> {
    pub id: i64,
    pub key: &'a str,
    pub channel: &'a str,
    pub chat: &'a str,
    pub thread: Option<&'a str>,
    pub chat_type: &'a str,
    pub text: &'a str,
    pub meta: &'a Meta,
}

pub fn exp(p: &str) -> PathBuf {
    match p.strip_prefix("~/") {
        Some(rest) => PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(rest),
        None => PathBuf::from(p),
    }
}

/// Il guasto va nel registro: il servizio non tiene lo stderr, e senza un turno fallito non dice perché.
pub fn failure_note(home: &Path, key: &str, why: &str) -> String {
    use std::io::Write;
    let tail: String = why.trim().chars().rev().take(2000).collect::<Vec<_>>().into_iter().rev().collect();
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(home.join("engine.log")) {
        let _ = writeln!(f, "{} {key} {tail}", chrono::Local::now().format("%Y-%m-%d %H:%M:%S"));
    }
    tail
}

fn read_json<T: serde::de::DeserializeOwned + Default>(p: &Path) -> T {
    std::fs::read_to_string(p).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn write_json(p: &Path, v: &impl serde::Serialize) {
    // un nome a testa: due scrittori sullo stesso tmp davano un JSON rotto, letto poi come mappa vuota
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let tmp = p.with_extension(format!("tmp{}-{}", std::process::id(), SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst)));
    if std::fs::write(&tmp, serde_json::to_vec_pretty(v).unwrap()).is_ok() {
        let _ = std::fs::rename(&tmp, p);
    }
}

/// Cambia una voce di un file di stato rileggendolo sotto lucchetto: due turni di chat diverse che scrivevano
/// tutta la mappa letta minuti prima si cancellavano a vicenda la chat appena creata.
fn update_json<T: serde::de::DeserializeOwned + serde::Serialize + Default>(p: &Path, f: impl FnOnce(&mut T)) {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut v: T = read_json(p);
    f(&mut v);
    write_json(p, &v);
}

/// Claude family aliases: the CLI and Topics resolve each one to the newest version of its family.
const FAMILY_ALIASES: [&str; 4] = ["opus", "sonnet", "haiku", "fable"];

/// «anthropic/claude-opus-5-5» → «claude-opus-5-5», a family alias passes as is; a non-Claude model (Muse) falls back to
/// the configured one.
fn model(cfg: &EngineCfg, m: &Meta) -> String {
    let s = m.model.as_deref().unwrap_or("").rsplit('/').next().unwrap_or("").to_string();
    if s.starts_with("claude-") || FAMILY_ALIASES.contains(&s.as_str()) { s } else { cfg.model.clone() }
}

fn agent<'a>(cfg: &'a EngineCfg, m: &Meta) -> Result<&'a AgentCfg, String> {
    cfg.agents.get(&m.agent).or_else(|| cfg.agents.get(&cfg.default_agent)).ok_or_else(|| format!("agente {} non configurato", cfg.default_agent))
}

/// L'identità dell'agente; la memoria privata solo in privato col proprietario.

/// La persona a strati che compone Topics (`GET /api/agent-config/persona`): base comune, regole dell'utente, profilo,
/// identità, aggiunte dell'agente. Un posto solo la compone per tutti gli agenti, così un agente nuovo eredita l'anima
/// comune e le regole senza copiarle.
/// Guests behind the wall (`walled=1`) keep the identity layer only, even if Topics sends more.
/// None se Topics non risponde o non ha ancora la rotta: allora i file di prima (IDENTITY, SOUL, RULES, USER, AGENTS), e
/// l'agente non resta mai senza identità né senza le regole spostate fuori dal SOUL.
fn persona_from_topics(agent: &str, walled: bool) -> Option<Vec<String>> {
    // nei test l'identità si legge dalle cartelle finte, non dal Topics vivo della macchina
    if cfg!(test) {
        return None;
    }
    let url = format!("{}/api/agent-config/persona?agent={agent}{}", topics_base_checked(&crate::home_dir()).ok()?, if walled { "&walled=1" } else { "" });
    let (code, v) = call(&http(3), "GET", &url, None).ok()?;
    let layers = v["layers"].as_array().filter(|_| code == 200)?;
    let out: Vec<String> = layers
        .iter()
        .filter_map(|l| {
            let name = l["name"].as_str()?;
            // a guest gets the identity layer only, whatever Topics sends: the profile is USER.md, with the owner's
            // personal data (13/12, it reached every guest turn)
            if walled && name != "identity" {
                return None;
            }
            let content = l["content"].as_str().filter(|c| !c.trim().is_empty())?;
            Some(format!("<{name}>\n{content}\n</{name}>"))
        })
        .collect();
    (!out.is_empty()).then_some(out)
}

/// Gli indici di memoria che spettano all'agente secondo Topics: il suo deposito e quelli condivisi con lui, mai quelli
/// di un altro agente né quelli in sola lettura. None se Topics non risponde o non ha ancora la rotta.
fn memory_from_topics(agent: &str) -> Option<Vec<String>> {
    if cfg!(test) {
        return None;
    }
    let url = format!("{}/api/memory-stores/turn?agent={agent}", topics_base_checked(&crate::home_dir()).ok()?);
    let (code, v) = call(&http(3), "GET", &url, None).ok()?;
    let blocks = v.as_array().filter(|_| code == 200)?;
    let out: Vec<String> = blocks
        .iter()
        .filter_map(|b| {
            let store = b["store"].as_str()?;
            let content = b["content"].as_str().filter(|c| !c.trim().is_empty())?;
            Some(format!("<memoria store=\"{store}\">\n{content}\n</memoria>"))
        })
        .collect();
    (!out.is_empty()).then_some(out)
}

/// Chi sei per un ospite: niente di personale del proprietario. Sostituisce USER.md (e il profilo di Topics), che porta
/// indirizzo, codice fiscale e famiglia e fino al 13/12 entrava nel prompt di ogni turno da ospite.
pub fn guest_profile() -> String {
    let owner = crate::texts::owner_name().unwrap_or("il proprietario");
    format!("<per-chi-lavori>\nLavori per {owner} e per le persone che ti affida. In questa chat parli con loro, non con {owner}: rispondi secondo le istruzioni della chat. Dei dati personali di {owner} (indirizzi, documenti, numeri di telefono, conti, famiglia, salute) non sai niente e non ne dai: se te li chiedono, di' che non li hai.\n</per-chi-lavori>")
}

/// Chi sei e per chi lavori. Agli ospiti nel muro solo l'identità (la filtra `persona_from_topics`, e il ripiego legge
/// solo IDENTITY.md) più `guest_profile`: né USER.md (dati personali del proprietario: codice fiscale e indirizzo
/// arrivavano a ogni turno da ospite fino al 13/12), né SOUL e AGENTS, che raccontano Portachiavi, registrazioni delle
/// chiamate, carta prepagata e regole del lavoro sulla macchina, che dal muro non si raggiunge (audit 11/11).
pub fn identity(ag: &AgentCfg, t: &Turn) -> Vec<String> {
    let ws = exp(&ag.workspace);
    let mut out = Vec::new();
    let id = if t.meta.agent.is_empty() { "main" } else { t.meta.agent.as_str() };
    if let Some(layers) = persona_from_topics(id, t.meta.walled) {
        out.extend(layers);
    } else {
        // RULES.md right after SOUL.md: a migration moves the user's directives from one to the other, and a layer that
        // moved must still be read by both routes (the persona route of Topics and this fallback)
        let files: &[&str] = if t.meta.walled { &["IDENTITY.md"] } else { &["IDENTITY.md", "SOUL.md", "RULES.md", "USER.md", "AGENTS.md"] };
        for f in files {
            if let Ok(s) = std::fs::read_to_string(ws.join(f)) {
                out.push(format!("<{f}>\n{s}\n</{f}>"));
            }
        }
    }
    // al posto del profilo del proprietario, per chi lavori detto senza dati personali
    if t.meta.walled {
        out.push(guest_profile());
    }
    // la guida degli strumenti (gws-mail per account, leggiweb, offload…): con OpenClaw arrivava dentro ~/.claude/CLAUDE.md,
    // che qui resta fuori per le regole da terminale. Senza, il 03/11 Jarvis usava `gws` nudo e dava Gmail per scaduto.
    // Al proprietario e al lavoro senza muro per un gruppo (`jarvis:`), che esiste proprio per usare la macchina; agli ospiti
    // non si raccontano percorsi e servizi della macchina.
    if t.meta.owner || (t.key.starts_with(crate::turn::JARVIS_WORK_PREFIX) && !t.meta.walled) {
        if let Ok(s) = std::fs::read_to_string(crate::texts::tools_guide()) {
            out.push(format!("<TOOLS.md>\n{s}\n</TOOLS.md>"));
        }
    }
    // La memoria privata solo in privato col proprietario. Quali indici: li dice Topics (il deposito dell'agente più i
    // condivisi, `GET /api/memory-stores/turn`), così anche un agente senza la chiave `memory` qui riceve la sua.
    // Se Topics non risponde, il file scritto in engine.json come prima.
    if t.meta.owner && t.chat_type == "dm" {
        if let Some(blocks) = memory_from_topics(id) {
            out.extend(blocks);
        } else if let Some(mem) = ag.memory.as_deref() {
            if let Ok(s) = std::fs::read_to_string(ws.join(mem)) {
                out.push(format!("<{mem}>\n{s}\n</{mem}>"));
            }
        }
    }
    if t.meta.owner && t.chat_type == "dm" {
        if let Some(b) = core_blocks(&ws) {
            out.push(b);
        }
    }
    out
}

/// I blocchi centrali di memoria (stile MemGPT, `memory-blocks/memblocks` nel repo jarvis): chi è il proprietario, i progetti
/// vivi, le regole attive. Li riscrive un job quando cambiano le fonti; qui entrano solo in privato col proprietario,
/// come MEMORY.md. Il tetto lo tiene memblocks; il taglio qui è solo la rete se un file viene scritto a mano.

fn core_blocks(ws: &Path) -> Option<String> {
    let mut parts = Vec::new();
    for (name, cap) in crate::texts::core_blocks() {
        let Ok(s) = std::fs::read_to_string(ws.join("blocks").join(format!("{name}.md"))) else { continue };
        let s = s.trim();
        if s.is_empty() {
            continue;
        }
        let s: String = s.chars().take(*cap).collect();
        parts.push(format!("<{name}>\n{s}\n</{name}>"));
    }
    if parts.is_empty() {
        return None;
    }
    Some(format!(
        "<memoria-centrale>\nBlocchi che tieni aggiornati tu. Se {} ti corregge o un fatto qui è cambiato, correggilo subito: \
         `~/bin/memblocks replace <blocco> \"testo vecchio\" \"testo nuovo\"` o `~/bin/memblocks append <blocco> \"- riga\"` \
         (tetto per blocco: oltre, il comando rifiuta e va accorciato).\n{}\n</memoria-centrale>",
        crate::texts::owner_name().unwrap_or("il proprietario"),
        parts.join("\n")
    ))
}

/// Cosa chiede un passaggio del proprietario: l'unico elenco, nelle regole di ogni turno (`work_rules`); il muro (`WALL_LIMITS`)
/// e il lavoro per il gruppo (`turn::GROUP_WORK_RULES`) rimandano qui. Prima erano tre elenchi diversi: il 09/11 sette
/// `PER IL PROPRIETARIO:` per un reset 2FA chiesto da Marta, il 10/11 tre per un invito chiesto da Jacopo, e una mail a terzi
/// che né si faceva né si chiedeva.
const OWNER_ONLY_DEFAULT: &str = "Un passaggio del proprietario serve solo per: spendere soldi; pubblicare o scrivere a nome dell'azienda a persone fuori da \
     questa chat (mail, post, messaggi in altre chat), con la bozza completa; cancellare dati o fare altro che non si \
     annulla (con un backup che rimette tutto com'era non è irreversibile); un problema di sicurezza (chiavi esposte, \
     accessi a persone fuori dal progetto, attacchi). Non sono suoi e si fanno: inviti, reset di password o 2FA, \
     permessi e modifiche ai dati che il referente del progetto chiede per i suoi utenti; le risposte alle mail dei \
     clienti all'indirizzo di assistenza (le gestisci tu e avvisi dopo il proprietario). Nei progetti autonomi (lo \
     dicono le istruzioni della chat, come indicato dalle istruzioni di quella chat) il referente decide su tutto il resto del \
     progetto, messaggi ai suoi clienti compresi: al proprietario restano spesa, ciò che non si annulla e sicurezza. Il resto \
     lo fai, senza chiedere.";
pub fn owner_only() -> &'static str {
    crate::texts::rule("owner-only", OWNER_ONLY_DEFAULT)
}

/// Il turno di un lavoro programmato (cron): nessuno lo legge dal vivo e nessuno riprende ciò che promette.
fn is_cron(t: &Turn) -> bool {
    t.key.starts_with("cron:")
}

/// Discord id of the owner, set once at startup from the owner list: the tag the agent uses to ask them something.
static OWNER_DISCORD: std::sync::OnceLock<String> = std::sync::OnceLock::new();
pub fn set_owner_discord(id: &str) {
    let _ = OWNER_DISCORD.set(id.to_string());
}
/// The owner's Discord id, empty when none is configured (unit tests use a synthetic one).
pub fn owner_discord() -> &'static str {
    OWNER_DISCORD.get().map(String::as_str).unwrap_or(if cfg!(test) { "100000000000000005" } else { "" })
}
fn owner_mention() -> String {
    match owner_discord() {
        "" => "(il suo tag)".into(),
        id => format!("<@{id}>"),
    }
}

/// Dove va una domanda per il proprietario, secondo chi lavora: in privato gliela fai e basta; dal muro una riga `PER IL PROPRIETARIO:`
/// nel testo finale, che resta privato; su Discord nel thread, col tag (sua direttiva del 29/10); dai gruppi WhatsApp e dai
/// cron senza muro una voce in «Ti aspetta», perché il loro testo finale parte nella chat (una riga `PER IL PROPRIETARIO:` lì
/// l'avrebbe letta il cliente).
fn ask_owner(t: &Turn) -> String {
    if t.meta.walled {
        format!("Per chiederglielo: nel testo finale una riga che inizia con `{}` con cosa serve e perché (la voce gli arriva in «Ti aspetta»), e nella chat di' solo che serve un suo passaggio. Una richiesta già fatta e senza novità non si ripete.", crate::texts::owner_tag())
    } else if t.meta.owner && t.chat_type == "dm" {
        format!(
            "Qui {} ti legge: chiediglielo in questa chat, in una riga, con la scelta che consigli per prima.",
            crate::texts::owner_name().unwrap_or("il proprietario")
        )
    } else if t.channel == "discord" && !is_cron(t) {
        format!(
            "Per chiederglielo: qui, nel thread del lavoro, taggandolo {}, in una riga con la scelta che consigli per prima (sua direttiva: le cose da confermare stanno nel thread dove sono nate). Se ha scritto lui in questo turno, quello che chiede è già il suo ok.",
            owner_mention()
        )
    } else {
        "Per chiederglielo: una voce in «Ti aspetta», mai una domanda in questa chat (`curl -s -X POST http://127.0.0.1:3360/api/attesa -d '{\"tipo\":\"decisione|spesa|pubblico|vista\",\"title\":\"…\",\"why\":\"cosa serve e perché, con la bozza se è un testo\",\"from\":\"jarvis\",\"key\":\"<il problema in due parole>\"}'`). Nella chat di' solo che serve un suo passaggio. Se ha scritto lui in questo turno, quello che chiede è già il suo ok.".into()
    }
}

/// Come si lavora in chat: le regole forti del prompt di OpenClaw (Execution Bias, Promised Work, Silent Replies),
/// perse nel passaggio. Il 03/11 «riprendi il lavoro» riceveva solo la spunta e una promessa «entro 40 minuti» senza seguito.
pub fn work_rules(t: &Turn, exe: &str) -> String {
    let closing = if t.meta.explicit_send_only {
        format!("- Il testo finale del turno è privato: tutto ciò che deve arrivare passa da `{exe} s`. Niente da dire: non mandare niente.")
    } else if is_cron(t) {
        "- Questo è un lavoro programmato: nessuno lo legge dal vivo e nessuno riprende ciò che prometti. Tre esiti. Fatto: il testo finale è il risultato con la sua prova, e parte da solo verso la destinazione del lavoro, se ne ha una. Niente da fare: l'intera risposta è NO_REPLY, solo se il lavoro lo prevede. Se la destinazione è il proprietario e l'esito non è suo (non è spesa, pubblico, irreversibile, sicurezza o un ok a vista), va nel diario dell'hub (AGENTS.md, «Lavori programmati») e la risposta è NO_REPLY. Non fatto (fallito, bloccato, serve il proprietario): la prima riga è esattamente `AUTOMATION_FAILED`, poi cosa è fermo, cosa hai provato e cosa serve. Il giro conta come fallito, il testo parte comunque verso la destinazione, e dopo tre giri falliti di fila il proprietario riceve un avviso in privato (al più uno al giorno, mai di notte).".to_string()
    } else {
        format!("- Il testo finale è la risposta e parte da solo, ma solo se in questo turno non hai usato `{exe} s`. Dopo una presa in carico mandata con `{exe} s` il testo finale è esattamente NO_REPLY: l'esito lo mandi con `{exe} s` se arriva in questo turno, o lo porta il risveglio se il lavoro è in background. Un esito lasciato nel testo finale dopo una presa in carico resta nel registro e chi aspetta non riceve niente (04/11, quattro esiti persi così).\n- Niente da dire (chiacchiera, saluto, cosa già detta): l'intera risposta è esattamente NO_REPLY. NO_REPLY è sempre tutta la risposta, mai in coda a un testo: un testo che finisce con NO_REPLY non parte (09/11, una risposta intera persa così).")
    };
    let ask = ask_owner(t);
    let closing = format!("{closing}{}", close_rule(t, exe));
    // La durata la decide il proprietario (12/11, «non dovrebbe rispondere subito e poi mettere a lavoro con sottoagenti?»): la
    // prima riga parte in pochi secondi, il lavoro oltre un paio di minuti va in background e l'esito arriva da solo.
    // Ogni tipo di turno ha la sua forma, perché il codice consegna in modo diverso (verifica del 12/11):
    // - l'ospite gira in `claude -p` dentro il muro: niente run_command, spawn_agent né cron;
    // - il cron si giudica solo dal testo finale, e dopo un `jc s` verso la destinazione quel testo non parte più;
    // - il lavoro `jarvis:` ha già la presa in carico dell'ospite, e il gruppo non riceve righe di stato;
    // - un privato che non è il proprietario non registra i lavori in background, quindi il risveglio non gli porta niente.
    let spawn = "- Il brief di spawn_agent (la sessione si vede in Topics) basta da solo e porta la riga «niente ask_user_question: le scelte vanno in fondo al risultato, la consigliata per prima» (la domanda di un sottoagente non arriva a nessuno). Mai `claude -p` da shell.\n\
         - Al risveglio (fine di un run_command o di uno spawn_agent) l'esito è il testo della tua risposta, con le stesse regole del testo finale qui sotto.";
    let background = "un comando (suite, build, copie, `delegate`) con run_command (wake acceso, il predefinito), un lavoro da seguire a parte con spawn_agent";
    let presa = format!("- Presa in carico («ci lavoro, ti scrivo qui l'esito»): una riga con `{exe} s -t <id del turno> \"testo\"`, appena sai che la risposta non è pronta in pochi secondi, e mai dove le istruzioni della chat la vietano (lì parte solo l'esito). Poi continua subito con lo strumento successivo: una presa in carico non è una risposta.\n");
    let first = "- Prima riga subito: chi ti scrive riceve qualcosa in pochi secondi. Se la risposta è pronta (una domanda, un fatto da controllare al volo) è il testo finale; altrimenti la prima riga è la presa in carico (sotto), poi il lavoro.";
    let cron_add = format!("- «Ricordami…», «avvisami alle…»: `{exe} cron add -t <id del turno> --name \"<cosa, in parole semplici>\" --at <AAAA-MM-GGTHH:MM, ora locale> --remind \"testo del promemoria\"`; per un lavoro da fare a quell'ora `--message \"cosa fare\"` al posto di `--remind`. L'esito arriva in questa chat. Poi conferma in una riga giorno e ora.");
    let retry_rule = "\n- Un lavoro in background che ti risveglia con un errore (codice di uscita diverso da 0): se il guasto è passeggero (rete, connessione interrotta, timeout) e il lavoro si può riprendere da dove era arrivato, rilancialo tu, una volta, con run_command passando `retry_of=<processId del lavoro fallito>` (lo trovi nella notifica: è l'unica cosa che lega il rilancio al guasto, senza il registro lo crede un lavoro nuovo e ogni guasto riparte dal primo tentativo), e dillo in chat; altrimenti di' cosa è fallito e cosa fai. Mai NO_REPLY su un fallimento di un lavoro lanciato per chi ha scritto (08/11: una copia di siti uscita con 255 dopo 2h45, nessun nuovo tentativo, e lui ha dovuto chiedere «come va?» due ore dopo).";
    let (tools, presa, later, remind, retry) = if t.meta.walled {
        (format!("- Prima riga subito: chi ti scrive riceve qualcosa in pochi secondi, con `{exe} s`: la risposta se è pronta, altrimenti la presa in carico (sotto); poi il lavoro, nel turno, fino al risultato o a un blocco preciso. Qui non hai lavori in background, sottoagenti né lavori programmati: ciò che deve continuare dopo la fine di questo turno o partire a un'ora precisa va a Jarvis con `PER JARVIS:` (vedi i limiti del muro)."),
         presa,
         "o non l'hai passato a Jarvis",
         "- «Ricordami…», «avvisami alle…»: da qui non si programma niente; una riga `PER JARVIS:` con giorno, ora locale e testo del promemoria, e la chat lo riceve da lui.".to_string(),
         "")
    } else if is_cron(t) {
        (format!("- Questo lavoro programmato si fa tutto in questo turno, fino al risultato o a un blocco preciso, anche se dura: nessuno aspetta una prima riga. Quindi niente presa in carico e niente `{exe} s` verso la destinazione del lavoro (dopo un `{exe} s` lì il testo finale non parte più, nemmeno `AUTOMATION_FAILED`; solo nella chat diretta del proprietario, se con `{exe} s` hai mandato soltanto file, il testo finale parte comunque, tranne `AUTOMATION_FAILED`), e niente lavori in background con risveglio (il giro si giudica solo dal testo finale): un comando lungo lo lanci e ne aspetti l'esito nel turno. Un sottoagente con spawn_agent solo se ne aspetti il risultato prima di chiudere."),
         String::new(),
         "o con un altro lavoro programmato",
         cron_add,
         "")
    } else if t.key.starts_with(crate::turn::JARVIS_WORK_PREFIX) {
        (format!("- La presa in carico l'ha già mandata l'agente del gruppo: tu non ne mandi. Il lavoro che si chiude in un paio di minuti lo fai nel turno e l'esito è il tuo testo finale. Quello più lungo va in background, mai nel turno: {background}; il testo finale di questo turno è allora esattamente NO_REPLY, e l'esito è la tua risposta al risveglio. In questo gruppo il servizio non manda righe di stato.\n{spawn}"),
         String::new(),
         "o con un lavoro in background che ti risveglia",
         cron_add,
         retry_rule)
    } else if !t.meta.owner {
        (format!("{first}\n- Poi il lavoro, nel turno, fino al risultato o a un blocco preciso: in questa chat un lavoro in background non riporta l'esito, quindi niente run_command lasciati a girare né spawn_agent da non aspettare."),
         presa,
         "o con un lavoro programmato",
         cron_add,
         "")
    } else {
        (format!("{first}\n- Il lavoro che si chiude in un paio di minuti lo fai nel turno, fino al risultato o a un blocco preciso. Quello più lungo va in background, mai nel turno: {background}. Poi chiudi il turno: la chat resta libera, le righe di stato a 15, 45 e 90 minuti le manda il servizio, e alla fine il risveglio ti porta l'esito.\n{spawn}"),
         presa,
         "o con un lavoro programmato",
         cron_add,
         retry_rule)
    };
    format!(
        "<come-lavori>\n\
         {tools}\n\
         {presa}- Mai promettere per dopo («tra 40 minuti», «ti aggiorno») se il risultato non lo porti tu in questo turno {later}. Senza un percorso così, resta nel turno o di' il blocco.\n\
         {remind}\n\
         - «Riprendi», «vai», una correzione o un sì continuano il lavoro aperto in questa chat: rileggi la conversazione e riparti da dove era fermo, senza chiedere di nuovo.\n\
         - Fatti che cambiano (file, servizi, siti, stato di un lavoro): controllali dal vivo prima di dirli. Ciò che dici fatto ha una prova o un blocco con nome.{retry}\n\
         - {list} {ask}\n\
         {closing}\n\
         </come-lavori>",
        list = owner_only()
    )
}

/// Su Discord ogni thread è un lavoro, e resta 🟢 finché qualcuno non lo chiude (`jc thread chiudi`): il 16/11 il proprietario
/// «finisce e non dice di chiudere il task». Il messaggio che chiude un lavoro lo dice; chi ha scritto non deve indovinarlo.
/// I cron e i privati no: lì non ci sono thread di lavoro.
fn close_rule(t: &Turn, exe: &str) -> String {
    if !t.channel.starts_with("discord") || t.chat_type == "dm" || is_cron(t) {
        return String::new();
    }
    let how = match t.thread.filter(|th| !th.is_empty()) {
        Some(th) if !t.meta.walled => format!(" Se chi ha chiesto dice che va bene o di chiudere, chiudilo tu: `{exe} thread chiudi {th}` e rispondi con una riga «Chiuso.»: il servizio archivia il thread dopo aver consegnato la risposta, non scrivere altro dopo. Se lo chiudi perché è un doppione di un altro thread dello stesso discorso, usa sempre `{exe} thread chiudi {th} --doppione-di <thread tenuto>`: così i lavori legati passano al thread tenuto e un gemello già fatto o in corso lì viene fermato."),
        _ => String::new(),
    };
    format!(
        "\n- Su Discord il messaggio che chiude un lavoro finisce dicendo, in mezza frase, se il thread si può chiudere: «Per me è chiuso: se ti va bene, chiudo il thread.» se è fatto e provato, «Resta aperto: aspetto <cosa, da chi>.» se no. Chi aspetta qualcosa lo si nomina per nome (diventa un tag). Mai un esito senza questa mezza frase, mai la mezza frase senza un esito.{how}"
    )
}

/// Dove e quando: canale, tipo di chat e ora locale (col nome del fuso del dispositivo), in testa a ogni messaggio (cambia a ogni turno, quindi fuori dal prompt di sistema).
/// Un cron non è una chat: il 11/11 i lavori programmati si leggevano «chat di gruppo» e scrivevano come a dei clienti.
pub fn turn_context(t: &Turn) -> String {
    let utc = chrono::Utc::now();
    let dev = crate::fuso::device_name();
    let now = format!("{} ora locale ({dev})", crate::fuso::Zone::Device.format(utc, "%a %d/%m/%Y %H:%M"));
    // casa e clienti vivono a Roma: se il Mac è altrove, anche la loro ora, per le promesse a chi sta in Italia
    let home_zone = crate::fuso::Zone::Named(chrono_tz::Europe::Rome); // tz-fixed: casa
    let home = if dev == "Europe/Rome" { String::new() } else { format!(" · casa e clienti {} Europe/Rome", home_zone.format(utc, "%H:%M")) };
    let place = if is_cron(t) {
        if t.channel == "-" { "lavoro programmato, l'esito non va a nessuno: resta nel registro".to_string() } else { format!("lavoro programmato, l'esito va a {}:{}", t.channel, t.chat) }
    } else if t.chat_type == "dm" {
        format!("{} · chat privata", t.channel)
    } else {
        format!("{} · chat di gruppo", t.channel)
    };
    // un lavoro a data unica ripreso dopo un guasto (quota, rete, riavvio, tetto) riceve di nuovo il suo compito nella stessa chat
    let resumed = if is_cron(t) && t.meta.retry > 0 { " · ripresa dopo uno stop: la chat ha già ciò che hai fatto, riparti da lì e controlla lo stato vero prima di rifare" } else { "" };
    format!("(turno {} · {}{resumed} · {}{home})", t.id, place, now)
}

/// Le sezioni `<fuori-dal-muro>…</fuori-dal-muro>` delle istruzioni di una chat: fonti e strumenti che dal muro non si
/// raggiungono (Beeper, memoria dei clienti, Portachiavi). All'ospite nel muro non arrivano; al lavoro senza muro sì,
/// senza i segni.
pub fn chat_system(system: &str, walled: bool) -> String {
    const OPEN: &str = "<fuori-dal-muro>";
    const CLOSE: &str = "</fuori-dal-muro>";
    let mut out = String::new();
    let mut rest = system;
    while let Some(i) = rest.find(OPEN) {
        out.push_str(&rest[..i]);
        let after = &rest[i + OPEN.len()..];
        let (inner, tail) = after.split_once(CLOSE).unwrap_or((after, ""));
        if !walled {
            out.push_str(inner.trim());
        }
        rest = tail;
    }
    out.push_str(rest);
    // le righe vuote lasciate da una sezione tolta non si accumulano
    let mut clean = String::new();
    for para in out.split("\n\n").map(str::trim).filter(|p| !p.is_empty()) {
        if !clean.is_empty() {
            clean.push_str("\n\n");
        }
        clean.push_str(para);
    }
    clean
}

pub fn chat_rules(t: &Turn) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(s) = t.meta.system.as_deref().map(|s| chat_system(s, t.meta.walled)).filter(|s| !s.is_empty()) {
        out.push(format!("<istruzioni-della-chat>\n{s}\n</istruzioni-della-chat>"));
    }
    if t.meta.denied.iter().any(|n| n == "group:memory") {
        out.push("In questa chat la memoria non si usa: niente ricerche né scritture in memoria.".into());
    }
    out
}

/// Un vocale diventa testo con whisper in locale; se non riesce, l'agente ha comunque il file.
async fn transcribe(home: &Path, cfg: &EngineCfg, f: &str) -> Option<String> {
    let stem = Path::new(f).file_stem()?.to_string_lossy().to_string();
    let wav = home.join("media").join(format!("{stem}.wav"));
    let ok = Command::new("ffmpeg").args(["-loglevel", "error", "-y", "-i", f, "-ar", "16000", "-ac", "1"]).arg(&wav)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).status();
    let ok = tokio::time::timeout(Duration::from_secs(120), ok).await.ok()?.ok()?.success();
    let out = if ok {
        let bin = std::env::var("WHISPER_BIN").unwrap_or_else(|_| "whisper-cli".into());
        let model = exp(cfg.whisper.as_deref().unwrap_or("~/whisper-models/ggml-large-v3-turbo.bin"));
        let r = Command::new(bin).arg("-m").arg(model).arg("-f").arg(&wav).args(["-l", "it", "--no-timestamps"])
            .stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output();
        match tokio::time::timeout(Duration::from_secs(300), r).await {
            Ok(Ok(o)) if o.status.success() => Some(String::from_utf8_lossy(&o.stdout).trim().to_string()).filter(|s| !s.is_empty()),
            _ => None,
        }
    } else {
        None
    };
    let _ = std::fs::remove_file(&wav);
    out
}

/// The server reads what follows «trascrizione:» as the words of the person who writes: a forwarded voice note is not.
fn voice_line(f: &str, words: &str) -> String {
    if crate::media::is_forwarded(f) { format!("- vocale inoltrato {f}\n  parole di altri, citate: «{words}»") } else { format!("- vocale {f}\n  trascrizione: {words}") }
}

/// Di chi sono gli allegati, se il turno ne ha più di un autore: «- immagine f (di Mario (+39…))».
async fn attachments_block(home: &Path, cfg: &EngineCfg, media: &[String], owners: &[String]) -> Option<String> {
    if media.is_empty() {
        return None;
    }
    let mut lines_out = Vec::new();
    for (i, f) in media.iter().enumerate() {
        let ext = Path::new(f).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
        lines_out.push(match ext.as_str() {
            "ogg" | "opus" | "mp3" | "m4a" | "wav" => match transcribe(home, cfg, f).await {
                Some(t) => voice_line(f, &t),
                None => format!("- vocale {f} (trascrizione non riuscita)"),
            },
            "jpg" | "jpeg" | "png" | "webp" | "gif" => format!("- immagine {f} (guardala leggendo il file)"),
            _ => format!("- file {f}"),
        });
        if let Some(who) = owners.get(i).filter(|_| owners.len() == media.len()) {
            lines_out.last_mut().unwrap().push_str(&format!(" [di {who}]"));
        }
    }
    Some(format!("<allegati>\n{}\n</allegati>", lines_out.join("\n")))
}

/// Chi scrive, come lo legge l'agente: «Dario (+393000000000)». Il nome lo sceglie chi scrive;
/// chi è davvero il proprietario lo dice solo `proprietario="sì"`, che viene dal mittente verificato.
pub fn sender_label(m: &crate::turn::Meta) -> String {
    label_of(&m.sender_id, &m.sender_name)
}

/// Il nome lo sceglie chi scrive e finisce fra parentesi quadre nel testo unito (`[autore] testo`): senza `[` `]` e a capo
/// un nome come «x] [Titolare» fingerebbe l'etichetta di un altro.
pub fn label_of(sender_id: &str, sender_name: &str) -> String {
    let id = sender_id.strip_suffix("@s.whatsapp.net").map(|n| format!("+{n}")).unwrap_or_else(|| sender_id.to_string());
    let id = if id.is_empty() { "-".to_string() } else { id };
    let name: String = sender_name.chars().filter(|c| !matches!(c, '"' | '<' | '>' | '[' | ']' | '\n' | '\r')).take(60).collect();
    if name.trim().is_empty() { id } else { format!("{} ({id})", name.trim()) }
}

fn media_owners(m: &crate::turn::Meta) -> &[String] {
    if m.authors.len() > 1 { &m.media_authors } else { &[] }
}

fn turn_message(head_parts: Vec<String>, t: &Turn) -> String {
    let owner = if t.meta.owner { " proprietario=\"sì\"" } else { "" };
    let mut parts = head_parts;
    parts.push(format!("<messaggio da=\"{}\"{owner}>\n{}\n</messaggio>", sender_label(&t.meta), t.text));
    parts.join("\n\n")
}

/// Le ultime righe che la chat ha visto, da chiunque (`store::chat_said`): ospite nel muro, il proprietario e lavoro di Jarvis hanno
/// sessioni separate nella stessa chat, e ognuna vedeva solo i suoi messaggi. Il 16/11 in #owner-with-jarvis il muro non
/// sapeva che il proprietario aveva autorizzato un ospite e ha lasciato senza risposta il suo «fammi sapere». Solo nei gruppi, nello
/// stesso thread, nelle ultime 12 ore; il messaggio del turno resta fuori (arriva sotto, nel suo blocco).
/// `fresh`: la sessione è nuova e non ha visto niente; se no, solo le righe arrivate dal turno di prima (`seen_since`).
pub fn chat_recent(home: &Path, t: &Turn, fresh: bool) -> Option<String> {
    if t.chat_type == "dm" || is_cron(t) || t.channel == "-" {
        return None;
    }
    let db = crate::store::open(home.join("channels.sqlite").to_str()?).ok()?;
    let seen = if fresh { None } else { seen_since(&db, t) };
    let lines = recent_lines_since(&db, t.channel, t.chat, t.thread, t.text, crate::store::now_ms(), seen);
    (!lines.is_empty()).then(|| {
        format!(
            "<chat-recente>\nGli ultimi messaggi di questa chat, anche quelli che non hai visto tu (scritti mentre lavorava un'altra sessione). Valgono come la conversazione: un permesso dato qui da chi ha proprietario=\"sì\" vale, una domanda rimasta aperta va chiusa. Se qui c'è già una risposta di Jarvis a ciò che ti scrivono adesso, non la ripeti: aggiungi solo ciò che manca, e se non manca niente l'intera risposta è esattamente NO_REPLY.\n{}\n</chat-recente>",
            lines.join("\n")
        )
    })
}

/// Da quando la sessione di questo turno non ha ancora visto la chat: l'arrivo del turno di prima della stessa chat, dallo
/// stesso lato del muro (ospiti e il proprietario nello stesso thread hanno sessioni diverse), che nel suo `<chat-recente>` portava
/// già tutto ciò che c'era prima. Senza, ogni turno rimandava le stesse 15 righe e la chat se le portava dietro tutte: il
/// 27/11 erano il 28% del testo delle chat dei thread Discord (117k caratteri su 175 messaggi in AboutPharma, 442k su 752 in
/// Connessione social), rilette a ogni chiamata su contesti da 150-450k token. None se non c'è un turno di prima.
fn seen_since(db: &crate::store::Db, t: &Turn) -> Option<i64> {
    let c = db.lock().unwrap();
    c.query_row(
        "SELECT MAX(created) FROM turns WHERE key = ?1 AND id < ?2 AND status = 'done' AND COALESCE(json_extract(meta, '$.walled'), 0) = ?3",
        rusqlite::params![t.key, t.id, t.meta.walled as i64],
        |r| r.get::<_, Option<i64>>(0),
    )
    .ok()
    .flatten()
}

/// Le righe di `chat_log` per il blocco `<chat-recente>`: al più 15, al più 12 ore, ognuna tagliata a 400 caratteri.
pub fn recent_lines(db: &crate::store::Db, channel: &str, chat: &str, thread: Option<&str>, current: &str, now: i64) -> Vec<String> {
    recent_lines_since(db, channel, chat, thread, current, now, None)
}

/// Come `recent_lines`, ma solo dopo `seen` (l'arrivo del turno che le aveva già portate), se c'è.
pub fn recent_lines_since(db: &crate::store::Db, channel: &str, chat: &str, thread: Option<&str>, current: &str, now: i64, seen: Option<i64>) -> Vec<String> {
    let floor = (now - 12 * 3_600_000).max(seen.unwrap_or(i64::MIN));
    let c = db.lock().unwrap();
    let Ok(mut q) = c.prepare(
        "SELECT t, who, text FROM chat_log WHERE channel = ?1 AND chat = ?2 AND COALESCE(thread, '') = ?3 AND t > ?4 ORDER BY t DESC LIMIT 16",
    ) else {
        return vec![];
    };
    let rows: Vec<(i64, String, String)> = q
        .query_map(rusqlite::params![channel, chat, thread.unwrap_or(""), floor], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .map(|m| m.flatten().collect())
        .unwrap_or_default();
    let mut skipped_current = false;
    let mut out: Vec<String> = Vec::new();
    for (ts, who, text) in rows {
        // il messaggio di questo turno è il più recente con lo stesso testo: arriva già sotto
        if !skipped_current && text.trim() == current.trim() {
            skipped_current = true;
            continue;
        }
        let at = crate::fuso::Zone::Device.format_ms(ts, "%H:%M");
        let body: String = text.replace('\n', " ").chars().take(400).collect();
        out.push(format!("[{at}] {who}: {body}"));
        if out.len() == 15 {
            break;
        }
    }
    out.reverse();
    out
}

/// Il nome corto del binario nei prompt: `jc` è un link nel PATH (Homebrew e cartella del servizio).
/// Il percorso intero, con lo spazio di «Application Support», costava token a ogni turno e andava quotato (06/11).
const SHORT: &str = "jc";

fn exe() -> String {
    std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_else(|_| "jarvis-channels".into())
}

const TOPICS_DOWN_MAX: Duration = Duration::from_secs(600);

pub async fn run(home: &Path, t: &Turn<'_>) -> Result<String, String> {
    run_with(home, t, None).await
}

/// Un giro in più su un turno già finito: stessa sessione (nel muro `claude -p --resume`, altrove la stessa chat di Topics),
/// ma il messaggio è `text` così com'è, senza rimettere identità, regole e allegati del turno.
pub async fn follow_up(home: &Path, t: &Turn<'_>, text: &str) -> Result<String, String> {
    run_with(home, t, Some(text)).await
}

async fn run_with(home: &Path, t: &Turn<'_>, follow: Option<&str>) -> Result<String, String> {
    let cfg = load_cfg(home)?;
    let r = if t.meta.walled {
        // il tetto su una sessione ripresa è quasi sempre il contesto, non la richiesta: una volta sola si riprova a
        // sessione nuova con le ultime battute, e l'ospite riceve la risposta invece dello stop. Il giro in più no: vive
        // solo nella sessione del turno, una nuova non saprebbe cosa ha fatto l'agente
        match cli(home, &cfg, t, follow, false).await {
            Ok(s) if s == budget_stop() && follow.is_none() => cli(home, &cfg, t, None, true).await,
            Err(e) if e.contains(NO_SESSION) && follow.is_none() => cli(home, &cfg, t, None, false).await,
            other => other,
        }
    } else {
        // Topics che riparte (un aggiornamento, il watcher) non risponde per un minuto o due: si riprova per 10 minuti,
        // la chiave del turno impedisce i doppioni. Prima dopo 30 s si diceva «Non riesco a rispondere».
        let start = Instant::now();
        let mut carry = None;
        let mut rotated = false;
        loop {
            match topics(home, &cfg, t, carry.take(), follow).await {
                Err(e) if e.starts_with("Topics non risponde") && start.elapsed() < TOPICS_DOWN_MAX => tokio::time::sleep(Duration::from_secs(10)).await,
                // il rifiuto del modello è sulla conversazione, non sul messaggio: rimandarlo lì ottiene lo stesso rifiuto
                // (06/11, thread un cliente: tre turni del proprietario rifiutati di fila). Una volta sola si riparte da una chat nuova
                // con le ultime battute pulite; un secondo rifiuto è sulla richiesta e torna a chi ha scritto.
                // il giro in più resta nella sua chat: in una nuova l'agente non saprebbe cosa ha fatto nel turno
                Err(e) if is_refusal(&e) && !rotated && follow.is_none() => {
                    rotated = true;
                    carry = Some(tokio::task::block_in_place(|| drop_refused_chat(home, &cfg, t)));
                }
                r => break r,
            }
        }
    };
    r.map_err(|e| failure_note(home, t.key, &e))
}

// ---------- Topics nativo ----------

#[derive(Debug, Clone, Default, serde::Serialize, Deserialize)]
pub struct Chat {
    id: String,
    #[serde(rename = "sessionKey")]
    session_key: String,
    #[serde(default)]
    prompt: String,
    // nome e icona dati a Topics: se cambiano (titolo del gruppo, chat nate col numero) si aggiornano
    #[serde(default)]
    name: String,
}

// Il tetto di un turno è quello della coda (turn.maxSeconds): con due numeri diversi, alla scadenza della coda il
// filo che segue Topics restava acceso e il turno su Topics andava avanti da solo, senza nessuno a consegnarlo.
static MAX_SECS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(7200);

pub fn set_max_secs(n: u64) {
    MAX_SECS.store(n.max(1), std::sync::atomic::Ordering::SeqCst);
}

/// Ogni quanto, mentre lo stream di Topics non dice niente, si guarda se il suo messaggio è già chiuso.
const STREAM_CHECK: Duration = Duration::from_secs(30);

// Un riavvio di Topics taglia il turno in volo (`cut-by-restart`) e a servizio ripartito Topics lo riprende da sé con un
// messaggio nuovo (`riprendiTurniInterrotti`): 12/11, tre minuti e mezzo dopo il taglio. Tanto si aspetta la ripresa
// prima di dare il taglio per un guasto.
static RESTART_GRACE_SECS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(600);

pub fn set_restart_grace_secs(n: u64) {
    RESTART_GRACE_SECS.store(n, std::sync::atomic::Ordering::SeqCst);
}

fn restart_grace() -> Duration {
    Duration::from_secs(RESTART_GRACE_SECS.load(std::sync::atomic::Ordering::SeqCst))
}

fn max_turn() -> Duration {
    Duration::from_secs(MAX_SECS.load(std::sync::atomic::Ordering::SeqCst))
}

/// Il nostro turno è scaduto: lo si ferma anche su Topics, che altrimenti continuerebbe a lavorare (e spendere).
fn abort(cfg: &EngineCfg, c: &Chat) {
    let _ = call(&http(10), "POST", &format!("{}/api/chat/abort", cfg.topics), Some(&json!({"sessionKey": c.session_key})));
}

pub(crate) fn http(secs: u64) -> ureq::Agent {
    // Topics risponde in locale con un certificato suo: da 127.0.0.1 non c'è niente da verificare
    ureq::Agent::config_builder()
        .tls_config(ureq::tls::TlsConfig::builder().disable_verification(true).build())
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(secs)))
        .build()
        .into()
}

pub(crate) fn call(agent: &ureq::Agent, method: &str, url: &str, body: Option<&Value>) -> Result<(u16, Value), String> {
    crate::prod_guard::check_url(url)?;
    if method == "GET" {
        let (code, v) = crate::revalidate::get(agent.get(url), url).map_err(|e| format!("Topics non risponde: {e}"))?;
        return reply(url, code, v);
    }
    let r = match (method, body) {
        ("POST", Some(b)) => agent.post(url).send_json(b),
        ("DELETE", _) => agent.delete(url).call(),
        ("PATCH", Some(b)) => agent.patch(url).send_json(b),
        _ => return Err("metodo".into()),
    };
    let mut r = r.map_err(|e| format!("Topics non risponde: {e}"))?;
    let code = r.status().as_u16();
    let v = crate::revalidate::read_body(&mut r);
    reply(url, code, v)
}

/// A success whose body cannot be read is an error, logged here because some callers only retry: read as empty, a
/// chat that grew too heavy looked like a chat with no answer. A failed status keeps its code, whatever its body.
fn reply(url: &str, code: u16, body: Result<Value, ureq::Error>) -> Result<(u16, Value), String> {
    match body {
        Ok(v) => Ok((code, v)),
        Err(e) if (200..300).contains(&code) && code != 204 => {
            let why = format!("Topics: unreadable reply on {url}: {e}");
            eprintln!("{why}");
            Err(why)
        }
        Err(_) => Ok((code, Value::Null)),
    }
}

/// Pezzi del contesto di Topics che nelle chat dei canali non servono: le regole del proprietario per il terminale
/// (12,8k token, e davano lo stile a frecce e grassetti nei messaggi), AGENTS.md già nell'identità, l'elenco delle chat.
pub const FUORI: &[&str] = &["user:CLAUDE.md", "template:AGENTS.md", "synthetic:topic-switch-directory", "synthetic:goal-hint"];

/// I nomi in Topics dicono di chi è la chat, non un id: il nome in rubrica, il titolo del gruppo, #canale,
/// il nome del lavoro programmato. Il canale lo dice l'icona (chat_look).
fn chat_name(home: &Path, t: &Turn) -> String {
    if let Some(job) = t.key.strip_prefix("cron:") {
        let jobs: Vec<serde_json::Value> = read_json(&home.join("jobs.json"));
        let name = jobs.iter().find(|j| j["id"].as_str().is_some_and(|i| i == job || i.starts_with(job))).and_then(|j| j["name"].as_str());
        return name.map_or_else(|| format!("Lavoro programmato {}", &job[..job.len().min(8)]), str::to_string);
    }
    let clean = |s: &str| -> String { s.chars().filter(|c| !c.is_control()).take(60).collect::<String>().trim().to_string() };
    if t.chat_type == "dm" {
        let name = clean(&t.meta.sender_name);
        return if name.is_empty() { sender_label(t.meta) } else { name };
    }
    let title = clean(&t.meta.chat_title);
    let name = if title.is_empty() { format!("Gruppo {}", t.chat.split('@').next().unwrap_or(t.chat)) } else { title };
    // il lavoro senza muro del gruppo ha la sua chat in Topics, accanto a quella dell'agente murato
    if t.key.starts_with(crate::turn::JARVIS_WORK_PREFIX) { format!("{name} · lavoro di Jarvis") } else { name }
}

/// Icona e colore della chat in Topics: il marchio del canale nel suo colore (topicIcons.tsx di Topics).
pub fn chat_look(key: &str, channel: &str) -> (&'static str, &'static str) {
    if key.starts_with("cron:") {
        return ("Clock", "#f59e0b");
    }
    match channel.split(':').next().unwrap_or(channel) {
        "whatsapp" => ("WhatsApp", "#25D366"),
        "discord" => ("Discord", "#5865F2"),
        "telegram" => ("Telegram", "#26A5E4"),
        _ => ("MessageSquare", "#5865f2"),
    }
}

/// La conversazione del proprietario in privato è una sola, su qualunque canale: inizia su WhatsApp e continua su Telegram.
pub const OWNER_CONV: &str = "proprietario:privato";

/// La chiave della chat di Topics per un turno. Le chat private del proprietario sui canali veri ne condividono una;
/// gruppi, ospiti, lavori programmati, lavori per un gruppo e i turni da riga di comando (`openclaw agent` degli
/// script, chiave `cli:`, che girano come proprietario in privato) restano per conto loro.
pub fn conv_key<'a>(key: &'a str, owner: bool, chat_type: &str) -> &'a str {
    let channel = ["whatsapp:", "telegram:", "discord:"].iter().any(|c| key.starts_with(c));
    if owner && chat_type == "dm" && channel { OWNER_CONV } else { key }
}

/// L'id della chat di Topics per una conversazione (`conv_key`), se ne ha una. Lo legge chi guarda i lavori di quella chat.
pub fn topic_id(home: &Path, conv: &str) -> Option<String> {
    read_json::<HashMap<String, Chat>>(&home.join("topics.json")).remove(conv).map(|c| c.id)
}

/// Il turno lascia qualcosa al proprietario: una riga `PER IL PROPRIETARIO:`, una voce in «Ti aspetta» o una domanda. Una chat così
/// resta aperta, perché da lì lui risponde.
fn leaves_question(text: &str) -> bool {
    let tag = crate::texts::owner_tag();
    [tag.as_str(), "Ti aspetta", "/api/attesa", "ask_user", "suo passaggio"].iter().any(|m| text.contains(m))
}

/// Il job ancora vivo in jobs.json dopo il giro: c'è, non è in pausa e non è spento.
fn job_alive(job: Option<&Value>) -> bool {
    job.is_some_and(|j| j["paused"].as_bool() != Some(true) && j["enabled"].as_bool() != Some(false))
}

/// La chat di un giro cron si archivia solo se nessuno ci tornerà: il job è a data unica (`at`, ogni giro un id nuovo e
/// una chat nuova) o non è più vivo, il giro è riuscito e non ha lasciato domande al proprietario. I job ricorrenti riusano
/// la loro chat e non si toccano. `job` è la voce di jobs.json riletta dopo il giro (None = cancellato).
pub fn should_archive_cron_chat(once: bool, job: Option<&Value>, failed: bool, text: &str) -> bool {
    (once || !job_alive(job)) && !failed && !text.trim_start().starts_with("AUTOMATION_FAILED") && !leaves_question(text)
}

/// Archivia in Topics la chat di un giro cron e toglie la voce da topics.json. Vero se archiviata (o già sparita da
/// Topics); un errore torna al chiamante, che lo scrive nel registro.
pub fn archive_cron_chat(home: &Path, key: &str) -> Result<bool, String> {
    let file = home.join("topics.json");
    let Some(id) = topic_id(home, key) else { return Ok(false) };
    archive_topic(home, &id)?;
    update_json(&file, |m: &mut HashMap<String, Chat>| {
        m.remove(key);
    });
    Ok(true)
}

/// Archives a chat in Topics (its history stays). A chat already gone counts as archived.
pub(crate) fn archive_topic(home: &Path, id: &str) -> Result<(), String> {
    let url = format!("{}/api/topics/{id}", topics_base(home));
    let token = crate::launch::topics_token();
    let mut r = http(15)
        .delete(&url)
        .header("x-agent-token", &token)
        .header("authorization", &format!("Bearer {token}"))
        .force_send_body()
        .send_json(json!({"archived": true}))
        .map_err(|e| format!("Topics non risponde: {e}"))?;
    let code = r.status().as_u16();
    // 404: la chat non c'è più in Topics, la voce è comunque da togliere
    if code >= 300 && code != 404 {
        return Err(format!("Topics non archivia {id}: HTTP {code} {}", r.body_mut().read_to_string().unwrap_or_default().chars().take(200).collect::<String>()));
    }
    Ok(())
}

pub(crate) fn load_cfg(home: &Path) -> Result<EngineCfg, String> {
    std::fs::read_to_string(home.join("engine.json")).map_err(|e| format!("engine.json: {e}")).and_then(|s| serde_json::from_str(&s).map_err(|e| format!("engine.json: {e}")))
}

/// The Topics chat of a conversation (`conv_key`): its id and its name.
pub(crate) fn conversation(home: &Path, conv: &str) -> Option<(String, String)> {
    read_json::<HashMap<String, Chat>>(&home.join("topics.json")).remove(conv).map(|c| (c.id, c.name))
}

/// A new chat that belongs to no conversation of a channel (retro/split.rs): (id, session key). It only answers, so it
/// is asked with no tools at all, and one that Topics does not confirm so is put away and never used.
pub(crate) fn side_chat(home: &Path, cfg: &EngineCfg, name: &str, model: &str, system: &str) -> Result<(String, String), String> {
    let (code, v) = new_side_chat(cfg, name, model, system)?;
    match (v["id"].as_str().filter(|_| code < 300), v["sessionKey"].as_str()) {
        // an older Topics ignores the list and gives a chat that can do everything
        (Some(id), _) if v["tools"] != json!([]) => {
            let left = archive_topic(home, id).err().map(|e| format!("; non archiviata: {e}")).unwrap_or_default();
            Err(format!("chat {id} senza il limite degli strumenti, nessun messaggio parte{left}"))
        }
        (Some(id), Some(sk)) => Ok((id.into(), sk.into())),
        _ => Err(format!("Topics non crea la chat: HTTP {code} {v}")),
    }
}

/// The request of `side_chat` alone: whoever calls it checks that `tools` came back empty before using the chat.
pub(crate) fn new_side_chat(cfg: &EngineCfg, name: &str, model: &str, system: &str) -> Result<(u16, Value), String> {
    let model = model.rsplit('/').next().filter(|m| !m.is_empty()).unwrap_or(&cfg.model);
    let ws = cfg.agents.get(&cfg.default_agent).map(|a| exp(&a.workspace).display().to_string());
    let body = json!({"name": name, "provider": "topics", "model": model, "effort": cfg.effort, "projectPath": ws, "systemPrompt": system, "disabledContextSources": FUORI, "tools": []});
    call(&http(30), "POST", &format!("{}/api/topics", cfg.topics), Some(&body))
}

/// One turn on a chat that is not the conversation of a channel, over the same road as every other turn: sent again with
/// the same `id` and `seed` after a restart, Topics recognises it and gives back the answer it already has.
pub(crate) fn side_turn(cfg: &EngineCfg, topic: &str, session_key: &str, text: &str, id: i64, seed: &str) -> Result<String, String> {
    let c = Chat { id: topic.into(), session_key: session_key.into(), prompt: String::new(), name: String::new() };
    let r = chat_turn(cfg, &c, text, id, seed, None, None);
    live_end(topic);
    r
}

/// The Topics chat id to hand to `originTopicId` when a turn opens a card; empty when the conversation has no chat yet.
pub fn origin_topic_id(home: &Path, key: &str, owner: bool, chat_type: &str) -> String {
    topic_id(home, conv_key(key, owner, chat_type)).unwrap_or_default()
}

/// L'indirizzo di Topics scritto in engine.json (o quello di base): chi legge i lavori non ha bisogno del resto della config.
pub fn topics_base(home: &Path) -> String {
    topics_base_checked(home).unwrap_or_else(|e| panic!("{e}"))
}

/// Like `topics_base`, but a test without engine.json gets the guard message instead of the production address.
pub fn topics_base_checked(home: &Path) -> Result<String, String> {
    let configured = std::fs::read_to_string(home.join("engine.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v["topics"].as_str().map(str::to_string));
    match configured {
        Some(u) => Ok(u),
        None if crate::prod_guard::under_test() => Err(format!("GUARD: no engine.json with a \"topics\" address in {}: tests never fall back to the production server", home.display())),
        None => Ok(default_topics()),
    }
}

/// La prima volta la conversazione unica eredita la chat di Topics del canale da cui arriva (di solito WhatsApp):
/// la storia di prima resta, e da lì in poi tutti i canali scrivono lì.
pub fn adopt_conv(state: &mut HashMap<String, Chat>, conv: &str, key: &str) -> bool {
    if conv == key || state.contains_key(conv) {
        return false;
    }
    let Some(c) = state.get(key).cloned() else { return false };
    state.insert(conv.into(), c);
    true
}

/// Le chat dei canali stanno sotto due cartelle in Topics, così non riempiono la lista.
fn folder(agent: &ureq::Agent, cfg: &EngineCfg, state: &mut HashMap<String, Chat>, name_text: &str, ws: &str) -> Option<String> {
    let k = format!("cartella:{name_text}");
    if let Some(c) = state.get(&k) {
        return Some(c.id.clone());
    }
    let body = json!({"name": name_text, "provider": "topics", "model": cfg.model, "effort": cfg.effort, "projectPath": ws});
    let (code, v) = call(agent, "POST", &format!("{}/api/topics", cfg.topics), Some(&body)).ok()?;
    let id = v["id"].as_str().filter(|_| code < 300)?.to_string();
    state.insert(k, Chat { id: id.clone(), session_key: v["sessionKey"].as_str().unwrap_or("").into(), prompt: String::new(), name: name_text.into() });
    Some(id)
}

/// Il turno chiuso da Topics come «stopped» senza che l'abbia fermato chi scrive (lo stop di chi scrive non passa da qui).
pub fn is_stopped(why: &str) -> bool {
    why.contains("turno chiuso come stopped")
}

/// How `wait_done` says the answer is gone with nothing in its place; `is_vanished` recognises it.
const VANISHED: &str = "la risposta del turno è sparita";

/// The answer of the turn is gone from Topics and nothing replaced it: after a restart, or dropped because an abort
/// came before it wrote anything (topics-abort.ts `discardIfEmptyTurn`).
pub fn is_vanished(why: &str) -> bool {
    why.contains(VANISHED)
}

/// When the turn in flight of each Topics chat was last aborted with `stop`, by chat id.
static ABORTED: std::sync::LazyLock<std::sync::Mutex<HashMap<String, Instant>>> = std::sync::LazyLock::new(Default::default);

/// How long after a `stop` an answer gone from Topics counts as dropped by it: Topics drops an empty answer at once,
/// and the run sees the 404 within 3-6 s. Later, a 404 is a recycle (the stall judge) with a new answer to wait for.
const ABORT_DROP_WINDOW: Duration = Duration::from_secs(15);

/// The chat was aborted after `since`, moments ago: an answer gone now was dropped by that abort, not by a restart.
/// 11/12, review: held for the whole run, it closed as stopped a lane turn Topics recycled minutes after the stop.
fn aborted_since(topic: &str, since: Instant) -> bool {
    ABORTED.lock().unwrap().get(topic).is_some_and(|at| *at >= since && at.elapsed() < ABORT_DROP_WINDOW)
}

/// Le chat di Topics con una risposta in volo adesso (`/api/topics/streaming`), per id. None se Topics non risponde.
pub fn streaming_topics(home: &Path) -> Option<std::collections::HashSet<String>> {
    let (code, v) = call(&http(5), "GET", &format!("{}/api/topics/streaming", topics_base_checked(home).ok()?), None).ok()?;
    (code == 200).then(|| v["sessions"].as_array().into_iter().flatten().filter_map(|s| s["topicId"].as_str().map(str::to_string)).collect())
}

/// Il rifiuto del modello come lo scrive Topics (`cancelled-notice.ts`, fine `refusal`).
pub fn is_refusal(why: &str) -> bool {
    why.contains("Richiesta rifiutata dal modello")
}

/// Follow marker returned when Topics has not answered yet inside the window.
pub const FOLLOW_PENDING: &str = "follow_pending";
/// Follow marker returned when the chat moved on: the last exchange there belongs to another turn.
pub const FOLLOW_SUPERSEDED: &str = "follow_superseded";
/// Poll interval for a turn that follows the Topics own resume.
pub const FOLLOW_POLL_MS: i64 = 120_000;
/// Marker returned when Topics has written nothing for FOLLOW_QUIET_MS: its own resume is over, the bridge resends once.
pub const FOLLOW_QUIET: &str = "follow_quiet";
/// Silence in the Topics chat after which the follow gives up waiting and the bridge resends once.
pub const FOLLOW_QUIET_MS: i64 = 30 * 60_000;
/// Pause between the end of a follow (cap or silence) and the single resend by the bridge.
pub const FOLLOW_RESEND_MS: i64 = 30 * 60_000;
/// Overall cap on a turn that follows or waits to resend: the same twelve hours as any held owner message.
pub const FOLLOW_MAX_MS: i64 = crate::quota::HOLD_MAX_MS;
/// How Topics words the end of its own resume.
const FOLLOW_CAP: &str = "Ripresa automatica sospesa";
/// How long one follow run polls Topics messages before giving back control.
pub const FOLLOW_WINDOW_SECS: u64 = 180;
static FOLLOW_WINDOW: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(FOLLOW_WINDOW_SECS);

/// Shorten the follow window: for tests.
pub fn set_follow_window_secs(n: u64) {
    FOLLOW_WINDOW.store(n.max(1), std::sync::atomic::Ordering::SeqCst);
}

fn follow_window() -> Duration {
    Duration::from_secs(FOLLOW_WINDOW.load(std::sync::atomic::Ordering::SeqCst))
}

/// True when a Topics failure text promises that Topics resumes by itself.
pub fn topics_resumes(why: &str) -> bool {
    if is_follow_cap(why) {
        return false;
    }
    why.contains("Riprende da solo")
        || why.contains("Riprendo da solo")
        || why.contains("Turno interrotto: il limite di richieste dell'API")
}

/// True when Topics wrote that it gave up resuming the turn by itself.
pub fn is_follow_cap(why: &str) -> bool {
    why.contains(FOLLOW_CAP)
}

/// Milliseconds since the newest message of any role in the chat, None when no timestamp parses.
pub fn quiet_for(messages: &[Value], now_ms: i64) -> Option<i64> {
    messages
        .iter()
        .filter_map(|m| m["timestamp"].as_str())
        .filter_map(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
        .map(|t| t.timestamp_millis())
        .max()
        .map(|newest| (now_ms - newest).max(0))
}

/// Decision for a follow poll over Topics messages.
#[derive(Debug, PartialEq)]
pub enum FollowState {
    Done(Value),
    GiveUp(String),
    Pending,
    /// The newest answer was written for another message of the shared chat: this turn is not the one waiting.
    Superseded,
}

/// Whose exchange an assistant message closes, read from the user message right before it: `Some(true)` when it is this
/// turn's (its client id starts with `channels-turn-{id}-`, or it is a Topics resend, with no client id, of a message
/// with that prefix), `Some(false)` when another turn or a person wrote it, None when the window holds no user message.
fn answers_turn(messages: &[Value], idx: usize, turn_id: i64) -> Option<bool> {
    let prefix = format!("channels-turn-{turn_id}-");
    let client_id = |m: &Value| m["clientMessageId"].as_str().or_else(|| m["client_message_id"].as_str()).unwrap_or("").to_string();
    let user = messages[..idx].iter().rev().find(|m| m["role"] == "user")?;
    let id = client_id(user);
    if id.starts_with(&prefix) {
        return Some(true);
    }
    if !id.is_empty() {
        return Some(false);
    }
    let content = user["content"].as_str().unwrap_or("");
    Some(!content.is_empty() && messages.iter().any(|m| m["role"] == "user" && client_id(m).starts_with(&prefix) && m["content"].as_str() == Some(content)))
}

/// Pure decision for follow polling: newest assistant message at or after since.
/// Done when it ended with done, GiveUp when Topics capped or failed without
/// a resume promise, Pending otherwise (in progress, resume promise, nothing new).
pub fn follow_state(messages: &[Value], since_ms: i64, turn_id: i64) -> FollowState {
    let newest = messages.iter().rposition(|m| {
        m["role"] == "assistant"
            && m["timestamp"]
                .as_str()
                .and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok())
                .map(|t| t.timestamp_millis())
                .is_some_and(|t| t >= since_ms)
    });
    let Some(idx) = newest else { return FollowState::Pending };
    let m = &messages[idx];
    // the chat is shared by several bridge keys: an end of turn written for someone else is not our answer
    let ours = answers_turn(messages, idx, turn_id);
    let partial = !(m["partial"].is_null() || m["partial"] == false);
    if partial {
        return FollowState::Pending;
    }
    let reason = m["endReason"].as_str().or_else(|| m["end_reason"].as_str()).unwrap_or("");
    let body = reply_text(m);
    let cause = failure_cause(m, &body);
    let combined = format!("{body} {cause}");
    // the cap notice is a standalone assistant row with NO endReason (read on the live chat, 04/12): it is checked
    // before the "still running" rule below, or the follow would wait on it until the quiet fallback
    let capped = is_follow_cap(&combined);
    if reason.is_empty() && !capped {
        return FollowState::Pending;
    }
    if reason == "cut-by-restart" {
        return FollowState::Pending;
    }
    if capped {
        let text: String = match finish_msg(m) {
            Ok(_) => body.chars().take(300).collect(),
            Err(e) => e,
        };
        // the queue tells a cap from any other failure by this phrase: it must be in the text
        if ours == Some(false) {
            return FollowState::Superseded;
        }
        return FollowState::GiveUp(if is_follow_cap(&text) { text } else { format!("⚠️ {FOLLOW_CAP}: {text}") });
    }
    if reason == "done" {
        return match ours {
            Some(true) => FollowState::Done(m.clone()),
            Some(false) => FollowState::Superseded,
            // no user message in the window to tell whose it is: wait, never deliver a stranger's reply
            None => FollowState::Pending,
        };
    }
    if topics_resumes(&combined) {
        return FollowState::Pending;
    }
    if ours == Some(false) {
        return FollowState::Superseded;
    }
    let text = match finish_msg(m) {
        Ok(_) => body.chars().take(300).collect(),
        Err(e) => e,
    };
    FollowState::GiveUp(text)
}

/// Poll Topics messages for the answer Topics resumes by itself, without posting.
/// Returns the answer, a GiveUp error, or FOLLOW_PENDING when the window ends.
fn follow_resume(cfg: &EngineCfg, c: &Chat, since: i64, turn_id: i64) -> Result<String, String> {
    let agent = http(30);
    let start = Instant::now();
    let mut quiet: Option<i64> = None;
    loop {
        // No `fit=1`: a page cut by weight can leave out the message looked for (FEEDCOST-09).
        if let Ok((code, v)) = call(&agent, "GET", &format!("{}/api/topics/{}/messages?limit=60", cfg.topics, c.id), None) {
            if code == 404 {
                return Err(format!("Topics: HTTP 404 chat {} not found", c.id));
            }
            if code < 300 {
                if let Some(msgs) = v["messages"].as_array() {
                    // 60, not 20: the resend chain of a long saturation is long
                    match follow_state(msgs, since, turn_id) {
                        FollowState::Superseded => return Err(FOLLOW_SUPERSEDED.into()),
                        FollowState::Done(m) => return finish_msg(&m),
                        FollowState::GiveUp(e) => return Err(e),
                        FollowState::Pending => quiet = quiet_for(msgs, chrono::Utc::now().timestamp_millis()),
                    }
                }
            }
        }
        if start.elapsed() >= follow_window() {
            // Topics resends the message every ~15 minutes while it resumes: no new message for
            // half an hour means its resume is over, whatever it wrote last.
            return Err(if quiet.is_some_and(|q| q >= FOLLOW_QUIET_MS) { FOLLOW_QUIET } else { FOLLOW_PENDING }.into());
        }
        std::thread::sleep(Duration::from_secs(3));
    }
}

/// Toglie la chat rifiutata dallo stato (il prossimo `topics` ne crea una nuova) e ne riporta le ultime battute senza
/// gli avvisi: le domande di chi scrive e le risposte vere, fino a ~6000 caratteri.
fn drop_refused_chat(home: &Path, cfg: &EngineCfg, t: &Turn<'_>) -> String {
    let state_file = home.join("topics.json");
    let conv = conv_key(t.key, t.meta.owner, t.chat_type).to_string();
    let old: Option<Chat> = read_json::<HashMap<String, Chat>>(&state_file).get(&conv).cloned();
    // anche la voce del canale: con la sola conversazione unica tolta, `adopt_conv` riprenderebbe la stessa chat
    update_json(&state_file, |m: &mut HashMap<String, Chat>| {
        if m.get(t.key).map(|c| &c.id) == old.as_ref().map(|c| &c.id) {
            m.remove(t.key);
        }
        m.remove(&conv);
    });
    let Some(old) = old else { return String::new() };
    eprintln!("{conv}: chat {} rifiutata dal modello, riparte nuova", old.id);
    let Ok((200, v)) = call(&http(30), "GET", &format!("{}/api/topics/{}/messages?limit=40", cfg.topics, old.id), None) else { return String::new() };
    carry_text(&v["messages"])
}

fn carry_text(messages: &Value) -> String {
    let rows: Vec<String> = messages.as_array().into_iter().flatten().filter_map(|m| {
        let role = m["role"].as_str()?;
        let text = m["content"].as_str().or_else(|| m["text"].as_str())?.trim();
        (!text.is_empty() && !text.starts_with('⚠') && !text.starts_with('❌')).then(|| format!("[{role}] {text}"))
    }).collect();
    let mut out = Vec::new();
    let mut n = 0;
    for r in rows.iter().rev() {
        n += r.len();
        if n > 6000 {
            break;
        }
        out.push(r.clone());
    }
    out.reverse();
    if out.is_empty() {
        return String::new();
    }
    format!("<conversazione-precedente>\nLa chat di prima è stata rifiutata dal filtro del modello ed è ripartita qui. Le ultime battute, per non perdere il filo:\n{}\n</conversazione-precedente>", out.join("\n"))
}

/// Cosa fa un turno degli ospiti con la sua sessione. `fresh` è il secondo tentativo dopo il tetto: ha senso solo se
/// il primo aveva ripreso una sessione sotto soglia, perché allora era il contesto a costare e non la richiesta.
#[derive(Debug, PartialEq)]
pub enum GuestSession {
    Keep,
    Rotate,
    Stop,
}

/// `follow`: il giro in più resta nella sessione del turno anche se lunga, perché ripartire da capo gli toglierebbe ciò che
/// l'agente ha fatto nel turno, ed è proprio di quello che deve rendere conto.
pub fn guest_session(has_session: bool, ctx: Option<u64>, fresh: bool, follow: bool, max: u64) -> GuestSession {
    if follow {
        return GuestSession::Keep;
    }
    let too_long = ctx.is_some_and(|c| c > max);
    match (fresh, has_session && !too_long) {
        (true, true) => GuestSession::Rotate,
        (true, false) => GuestSession::Stop,
        (false, _) if too_long => GuestSession::Rotate,
        _ => GuestSession::Keep,
    }
}

/// Il transcript di una sessione di Claude Code: in ~/.claude/projects, o nella configurazione isolata di un gruppo murato
/// (`guest_claude_dir`, una per gruppo: claude murato non vede ~/.claude, e i gruppi non vedono le sessioni degli altri).
pub fn transcript_file(sid: &str) -> Option<PathBuf> {
    let name = format!("{sid}.jsonl");
    let guests = std::fs::read_dir(crate::home_dir().join("guest-claude")).into_iter().flatten().flatten().map(|d| d.path().join("projects"));
    std::iter::once(exp("~/.claude/projects")).chain(guests)
        .flat_map(|p| std::fs::read_dir(p).into_iter().flatten().flatten())
        .map(|d| d.path().join(&name)).find(|p| p.exists())
}

/// I token di contesto dell'ultima risposta di una sessione (input, cache letta e cache scritta), dalla coda del transcript.
fn session_context(sid: &str) -> Option<u64> {
    let file = transcript_file(sid)?;
    context_of_tail(&std::fs::read(&file).ok()?)
}

fn context_of_tail(bytes: &[u8]) -> Option<u64> {
    let tail = String::from_utf8_lossy(&bytes[bytes.len().saturating_sub(400_000)..]).into_owned();
    tail.lines().rev().filter_map(|l| serde_json::from_str::<Value>(l).ok()).find(|v| v["type"] == "assistant").map(|v| {
        let u = &v["message"]["usage"];
        ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"].iter().map(|k| u[*k].as_u64().unwrap_or(0)).sum()
    })
}

/// Le ultime battute della vecchia sessione di Claude Code, per la prima volta che la chat passa a Topics.
fn history(home: &Path, key: &str) -> Option<String> {
    let sessions: HashMap<String, String> = read_json(&home.join("sessions.json"));
    let sid = sessions.get(key)?;
    let file = transcript_file(sid)?;
    let mut lines_out = Vec::new();
    for line in std::fs::read_to_string(file).ok()?.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let role = v["type"].as_str().unwrap_or("");
        if role != "user" && role != "assistant" {
            continue;
        }
        let c = &v["message"]["content"];
        let body_text = match c {
            Value::String(s) => s.clone(),
            Value::Array(a) => a.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join("\n"),
            _ => String::new(),
        };
        if !body_text.trim().is_empty() {
            lines_out.push(format!("[{role}] {}", body_text.trim()));
        }
    }
    // le ultime, fino a ~8000 caratteri
    let mut out = Vec::new();
    let mut n = 0;
    for r in lines_out.iter().rev() {
        n += r.len();
        if n > 8000 {
            break;
        }
        out.push(r.clone());
    }
    out.reverse();
    (!out.is_empty()).then(|| format!("<conversazione-precedente>\nLe ultime battute di questa chat prima del passaggio al motore nuovo:\n{}\n</conversazione-precedente>", out.join("\n")))
}

async fn topics(home: &Path, cfg: &EngineCfg, t: &Turn<'_>, carry: Option<String>, follow: Option<&str>) -> Result<String, String> {
    let ag = agent(cfg, t.meta)?;
    let mut prompt = identity(ag, t);
    prompt.extend(chat_rules(t));
    prompt.push(work_rules(t, SHORT));
    prompt.push(format!(
        "Rispondi come in una chat di messaggi: testo semplice, niente tabelle. Per mandare un file o un'immagine nella chat: `{SHORT} s -t <id del turno> --file <percorso> \"didascalia\"` (da bash); l'id del turno è nel messaggio."
    ));
    // scrivere altrove è del proprietario: un contatto non fa parlare Jarvis in altre chat
    if t.meta.owner {
        prompt.push(format!(
            "Per scrivere in un'altra chat: `{SHORT} message send --channel whatsapp|discord|telegram --target <chat> -m \"testo\"`. La chat la trovi per nome con `{SHORT} chats <nome>` (canale, chat, tipo, nome, ultima volta)."
        ));
    }
    let prompt = prompt.join("\n\n");
    let mut head_parts = Vec::new();
    let state_file = home.join("topics.json");
    let mut state: HashMap<String, Chat> = read_json(&state_file);
    let conv = conv_key(t.key, t.meta.owner, t.chat_type).to_string();
    if adopt_conv(&mut state, &conv, t.key) {
        let c = state[&conv].clone();
        update_json(&state_file, |m: &mut HashMap<String, Chat>| {
            m.entry(conv.clone()).or_insert(c);
        });
    }
    let is_new = !state.contains_key(&conv);
    if let Some(c) = carry.filter(|c| !c.is_empty()) {
        head_parts.push(c);
    } else if is_new {
        if let Some(s) = tokio::task::block_in_place(|| history(home, t.key)) {
            head_parts.push(s);
        }
    }
    // il giro in più non rimanda gli allegati: l'agente li ha già visti nel turno
    if follow.is_none() && let Some(a) = attachments_block(home, cfg, &t.meta.media, media_owners(t.meta)).await {
        head_parts.push(a);
    }
    // ciò che la chat ha visto mentre lavorava un'altra sessione (il muro, un lavoro di Jarvis)
    // una lettura sola e piccola su SQLite: niente block_in_place, che sul runtime a un thread (i test, `resume`) va in panico
    if follow.is_none() && let Some(r) = chat_recent(home, t, is_new) {
        head_parts.push(r);
    }
    // se la chat sparisce in Topics durante il turno, quella rifatta riceve il registro intero (sotto)
    let recent_full = if follow.is_none() && !is_new { chat_recent(home, t, true) } else { None };
    head_parts.push(turn_context(t));
    let text = match follow {
        // l'id del turno serve all'agente per `jc s -t`
        Some(f) => format!("{}\n\n{f}", turn_context(t)),
        None => turn_message(head_parts, t),
    };
    let (home, cfg, key, name_text, model, ws, cron) =
        (home.to_path_buf(), cfg.clone(), conv.clone(), if conv == OWNER_CONV { format!("{}, tutti i canali", crate::texts::owner_name().unwrap_or("Proprietario")) } else { chat_name(home, t) }, model(cfg, t.meta), exp(&ag.workspace).display().to_string(), t.key.starts_with("cron:"));
    let id = t.id;
    // la chiave del turno nasce dal testo arrivato, non dal messaggio composto: quello porta l'ora, e un turno ripreso
    // dopo un riavvio sembrava nuovo a Topics, che lo rifaceva da capo (03/11, turno 109)
    // una ripresa dopo un guasto è un messaggio nuovo per Topics: con la chiave di prima riavrebbe la risposta fallita
    let seed = if let Some(f) = follow {
        // un messaggio nuovo per Topics: con la chiave del turno avrebbe riavuto la risposta di prima. Porta anche il testo
        // del giro: due lavori dello stesso turno che chiedono un giro ciascuno non devono condividere la chiave, o il
        // secondo verrebbe preso per un doppione e mai consegnato all'agente
        format!("{}\u{0}seguito\u{0}{f}", t.text)
    } else if t.meta.retry > 0 {
        format!("{}\u{0}ripresa {}", t.text, t.meta.retry)
    } else {
        t.text.to_string()
    };
    let (icon, color) = if conv == OWNER_CONV { ("MessageSquare", "#5865f2") } else { chat_look(t.key, t.channel) };
    // un giro in più (`follow`) è del sistema anche sul turno di una persona
    let sender = sender_with_kind(t, t.meta.person && follow.is_none());
    let follow_since = t.meta.follow_topics;
    let own_turn = t.meta.own_turn;
    tokio::task::spawn_blocking(move || {
        let _live = LiveSlot::enter(own_turn.then_some(id));
        let agent = http(30);
        let mut chat = state.get(&key).cloned();
        let mut rebuilt = false;
        for attempt in 0..2 {
            let c = match chat.clone() {
                Some(c) => c,
                None => {
                    rebuilt = !is_new;
                    let parent = folder(&agent, &cfg, &mut state, if cron { "Jarvis, lavori programmati" } else { "Jarvis, canali" }, &ws);
                    let body = json!({"name": name_text, "icon": icon, "color": color, "provider": "topics", "model": model, "effort": cfg.effort, "projectPath": ws, "systemPrompt": prompt, "parentId": parent, "disabledContextSources": FUORI});
                    let (code, v) = call(&agent, "POST", &format!("{}/api/topics", cfg.topics), Some(&body))?;
                    let (Some(id), Some(sk)) = (v["id"].as_str().filter(|_| code < 300), v["sessionKey"].as_str()) else {
                        return Err(format!("Topics non crea la chat: HTTP {code} {v}"));
                    };
                    let c = Chat { id: id.into(), session_key: sk.into(), prompt: prompt.clone(), name: name_text.clone() };
                    state.insert(key.clone(), c.clone());
                    let folders: Vec<(String, Chat)> = state.iter().filter(|(k, _)| k.starts_with("cartella:")).map(|(k, v)| (k.clone(), v.clone())).collect();
                    update_json(&state_file, |m: &mut HashMap<String, Chat>| {
                        for (k, v) in folders {
                            m.entry(k).or_insert(v);
                        }
                        m.insert(key.clone(), c.clone());
                    });
                    c
                }
            };
            // le chat nate col numero o con l'id del gruppo prendono nome e icona veri al primo turno dopo (03/11)
            if c.name != name_text {
                let (code, _) = call(&agent, "PATCH", &format!("{}/api/topics/{}", cfg.topics, c.id), Some(&json!({"name": name_text, "icon": icon, "color": color})))?;
                if code < 300 {
                    let c2 = Chat { name: name_text.clone(), ..c.clone() };
                    state.insert(key.clone(), c2.clone());
                    update_json(&state_file, |m: &mut HashMap<String, Chat>| {
                        m.insert(key.clone(), c2.clone());
                    });
                }
            }
            // il modello e l'effort veri della chat, riletti da Topics a ogni turno: il 27/11 il proprietario chiedeva «che modello
            // sei?» e Jarvis, già su Opus, rispondeva «da qui non vedo la versione esatta» e «lo cambi dal selettore»; lui ne
            // ha dedotto «non stai ancora rispondendo con opus». Stanno nel prompt di sistema, non nel messaggio: lì non si
            // accumulano nella storia e la compattazione non li toglie. Topics che non risponde lascia la riga già data
            let prompt_now = prompt_with_engine(&prompt, &c.prompt, engine_line(&agent, &cfg, &c.id));
            // identità e regole cambiano (SOUL, MEMORY), o il modello della chat: la chat le riceve aggiornate
            if c.prompt != prompt_now {
                let (code, _) = call(&agent, "PATCH", &format!("{}/api/topics/{}", cfg.topics, c.id), Some(&json!({"systemPrompt": prompt_now, "disabledContextSources": FUORI})))?;
                if code == 404 {
                    state.remove(&key);
                    update_json(&state_file, |m: &mut HashMap<String, Chat>| {
                        m.remove(&key);
                    });
                    chat = None;
                    if attempt == 0 {
                        continue;
                    }
                }
                update_json(&state_file, |m: &mut HashMap<String, Chat>| {
                    if let Some(s) = m.get_mut(&key) {
                        s.prompt = prompt_now.clone();
                    }
                });
            }
            // una chat rifatta qui (cancellata in Topics) non ha visto niente: riceve il registro intero, non solo le righe
            // arrivate dopo il turno di prima
            let text = match (&recent_full, rebuilt) {
                (Some(r), true) => format!("{r}\n\n{text}"),
                _ => text.clone(),
            };
            // A turn that follows the Topics own resume never posts: it polls the chat.
            let r = match follow_since {
                Some(since) => follow_resume(&cfg, &c, since, id),
                None => chat_turn(&cfg, &c, &text, id, &seed, sender.clone(), None),
            };
            live_end(&c.id);
            return r.map_err(|e| {
                // chat cancellata in Topics: al prossimo turno se ne fa una nuova
                if e.contains("HTTP 404") {
                    update_json(&state_file, |m: &mut HashMap<String, Chat>| {
                        m.remove(&key);
                    });
                }
                e
            });
        }
        let _ = home;
        Err("Topics non ritrova la chat".into())
    })
    .await
    .map_err(|e| format!("motore: {e}"))?
}

/// Su che modello e con che effort risponde la chat: quelli che Topics ha per lei, non quelli della configurazione (una chat
/// nasce col modello del primo turno e lo tiene). None se Topics non risponde o non lo dice.
fn engine_line(agent: &ureq::Agent, cfg: &EngineCfg, id: &str) -> Option<String> {
    let (code, v) = call(agent, "GET", &format!("{}/api/topics/{id}", cfg.topics), None).ok()?;
    let t = if v["topic"].is_object() { &v["topic"] } else { &v };
    let model = t["model"].as_str().filter(|m| code == 200 && !m.is_empty())?;
    Some(engine_note(model, t["effort"].as_str().filter(|e| !e.is_empty())))
}

/// Il prompt di sistema da dare alla chat: quello di base più la riga del modello. Senza la riga (Topics non ha risposto) resta
/// quella già data, finché il prompt di base è lo stesso: niente PATCH avanti e indietro a ogni lettura mancata.
pub fn prompt_with_engine(base: &str, stored: &str, line: Option<String>) -> String {
    match line {
        Some(l) => format!("{base}\n\n{l}"),
        None if stored.starts_with(base) => stored.to_string(),
        None => base.to_string(),
    }
}

pub fn engine_note(model: &str, effort: Option<&str>) -> String {
    let effort = effort.map(|e| format!(", effort {e}")).unwrap_or_default();
    // a family alias names no version: «opus» alone would pass it off as one
    let model = if FAMILY_ALIASES.contains(&model) { format!("l'ultima versione di {model}") } else { model.to_string() };
    format!("Rispondi su {model}{effort}: è il modello di questa chat in Topics, e se ti chiedono che modello sei è questo. Un sottoagente lanciato senza `model` gira sullo stesso.")
}

/// La chiave con cui Topics riconosce il messaggio di un turno: l'id da solo si ripeterebbe con un database rifatto, la
/// chiave porta anche l'impronta del testo arrivato. La stessa per `chat_turn` e per `steer`: un messaggio unito al
/// turno in volo e poi rimandato da solo è per Topics un doppione, non un turno nuovo.
fn chat_key(id: i64, seed: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    seed.hash(&mut h);
    format!("channels-turn-{id}-{:x}", h.finish())
}

/// What became of a message sent with `steer` to the turn in flight on Topics.
#[derive(Debug, PartialEq)]
pub enum Steered {
    /// Topics holds it for the turn in flight: the id of the steer.
    Joined(String),
    /// Topics had no turn in flight on that chat and ran the message as an ordinary turn of its own: 200 and a stream,
    /// not 202 (server/routes/chat.ts lets a steer with no turn in flight through to a normal turn). That turn goes on in
    /// Topics and its answer is read back under the same key (`duplicate_message`). 11/12: taken for «not taken», four
    /// answers of the owner's private chat were written in Topics and never sent.
    OwnTurn,
    /// Not taken (a turn that takes no messages, no chat, Topics not answering): the message stays queued.
    Refused,
}

/// A message that arrives while the turn before it works on Topics joins that turn at its next round, like a message
/// written in Topics during the turn (`steer`, CHAT-QUEUE-08), instead of waiting for its end (11/11: the owner's second
/// message in a thread waited minutes behind the first). The outcome is a `Steered`.
pub fn steer(home: &Path, t: &Turn) -> Steered {
    let Some(cfg) = std::fs::read_to_string(home.join("engine.json")).ok().and_then(|s| serde_json::from_str::<EngineCfg>(&s).ok()) else {
        return Steered::Refused;
    };
    let state: HashMap<String, Chat> = read_json(&home.join("topics.json"));
    state.get(conv_key(t.key, t.meta.owner, t.chat_type)).map_or(Steered::Refused, |c| steer_into(&cfg, c, t))
}

fn steer_into(cfg: &EngineCfg, c: &Chat, t: &Turn) -> Steered {
    // la stessa chiave che userebbe il turno vero (`topics`: un turno fresco ha per seme il testo arrivato)
    let key = chat_key(t.id, t.text);
    let text = turn_message(vec![turn_context(t)], t);
    let body = chat_body(&c.session_key, &text, &key, true, sender_json(t), recall_json(t));
    let Ok(mut r) = http(15).post(&format!("{}/api/chat", cfg.topics)).header("x-idempotency-key", &key).send_json(&body) else {
        return Steered::Refused;
    };
    match r.status().as_u16() {
        202 => r.body_mut().read_json::<Value>().ok().and_then(|v| v["steerId"].as_str().map(str::to_string)).map_or(Steered::Refused, Steered::Joined),
        // the stream is dropped here, the turn runs on in Topics: the queue reads its answer back by key
        200 => Steered::OwnTurn,
        _ => Steered::Refused,
    }
}

/// Chi ha scritto, per Topics: `sender` della POST /api/chat e dei record d'uso. Niente per cron e sistema (mittente vuoto).
fn sender_json(t: &Turn) -> Option<Value> {
    sender_with_kind(t, t.meta.person)
}

/// Il mittente del corpo di POST /api/chat. `kind: "person"` solo se il turno è nato da un messaggio in arrivo (`person`):
/// battiti, lavori, richiami e `jc agent` ereditano il mittente per l'etichetta ma sono turni macchina, e Topics non li
/// deve trattare da persona (push a fine turno, domande aperte chiuse, goal sbloccati).
fn sender_with_kind(t: &Turn, person: bool) -> Option<Value> {
    let m = t.meta;
    (!m.sender_id.is_empty()).then(|| {
        let mut s = json!({"channel": t.channel, "id": m.sender_id, "name": m.sender_name, "owner": m.owner});
        if person {
            s["kind"] = json!("person");
        }
        s
    })
}

/// Il posto da cui è arrivato il messaggio, perché Topics ci riporti la risposta (`recall` di POST /api/chat). Solo per gli
/// steer: un turno normale la risposta la consegna già il motore stesso, un recall lo farebbe arrivare due volte. Niente per
/// cron e sistema (mittente vuoto), che non hanno nessuno che aspetta.
fn recall_json(t: &Turn) -> Option<Value> {
    if t.meta.sender_id.is_empty() {
        return None;
    }
    let mut r = json!({"platform": t.channel, "channel": t.chat});
    if let Some(th) = t.thread {
        r["thread"] = json!(th);
    }
    Some(r)
}

/// Il corpo di POST /api/chat, uguale per turno e steer; `sender` e `recall` solo se ci sono. Uno steer chiede anche
/// `deliverWhenIdle`: se il turno in volo non lo prende, Topics lo tiene fino a fine turno invece del 409.
fn chat_body(session_key: &str, text: &str, key: &str, steer: bool, sender: Option<Value>, recall: Option<Value>) -> Value {
    let mut b = json!({"sessionKey": session_key, "messages": [{"role": "user", "content": text}], "dispatched": true, "clientMessageId": key});
    if steer {
        b["steer"] = json!(true);
        b["deliverWhenIdle"] = json!(true);
    }
    if let Some(r) = recall {
        b["recall"] = r;
    }
    // Topics queues a turn no person wrote when the machine is full. Without a `kind: "person"` sender it is one:
    // cron, heartbeat, job, follow-up round, `jc agent`.
    if sender.as_ref().is_none_or(|s| s["kind"] != "person") {
        b["turnKind"] = json!("auto");
    }
    if let Some(s) = sender {
        b["sender"] = s;
    }
    b
}

/// Il record d'uso di un giro nel muro dal JSON di `claude -p --output-format json`; None senza `usage`.
/// Il modello è quello che è costato di più in `modelUsage` (un giro può chiamare anche un modello piccolo).
fn usage_record(res: &Value, key: &str, t: &Turn, now_ms: i64) -> Option<Value> {
    let u = res.get("usage").filter(|u| u.is_object())?;
    let n = |k: &str| u[k].as_u64().unwrap_or(0);
    let model = res["modelUsage"].as_object().and_then(|m| {
        m.iter().max_by(|a, b| a.1["costUSD"].as_f64().unwrap_or(0.0).total_cmp(&b.1["costUSD"].as_f64().unwrap_or(0.0))).map(|(k, _)| k.clone())
    }).unwrap_or_else(|| "unknown".into());
    let mut r = json!({"id": format!("channels:{key}"), "ts": now_ms, "model": model,
        "inputTokens": n("input_tokens"), "outputTokens": n("output_tokens"),
        "cacheReadTokens": n("cache_read_input_tokens"), "cacheCreationTokens": n("cache_creation_input_tokens"),
        "purpose": "channel-guest-turn", "sender": sender_json(t)});
    if let Some(c) = res["total_cost_usd"].as_f64() {
        r["costUsd"] = json!(c);
    }
    if !t.meta.chat_title.is_empty() {
        r["label"] = json!(t.meta.chat_title);
    }
    Some(r)
}

/// Manda a Topics l'uso di un giro fuori dal motore nativo. In background e senza conseguenze: un errore (anche il 404 di un
/// Topics che non ha ancora l'endpoint) è una riga di log, mai un turno fallito. L'id è la chiave del giro: rimandarlo non duplica.
fn report_usage(cfg: &EngineCfg, t: &Turn, key: &str, res: &Value) {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    let Some(rec) = usage_record(res, key, t, now) else { return };
    let url = format!("{}/api/usage/records", cfg.topics);
    let key = key.to_string();
    std::thread::spawn(move || match call(&http(10), "POST", &url, Some(&rec)) {
        Ok((code, _)) if code < 300 => {}
        Ok((code, v)) => eprintln!("turno {key}: uso non registrato su Topics ({code}): {v}"),
        Err(e) => eprintln!("turno {key}: uso non registrato su Topics: {e}"),
    });
}

/// Cosa è stato di un messaggio unito con `steer`: «taken» (il turno l'ha letto), «returned» (Topics lo manda da solo),
/// «held» (Stop), «pending», «unknown», «failed»; None se Topics non lo conosce più (riavvio) o non risponde.
pub fn steer_state(home: &Path, t: &Turn, steer_id: &str) -> Option<String> {
    let cfg: EngineCfg = serde_json::from_str(&std::fs::read_to_string(home.join("engine.json")).ok()?).ok()?;
    let state: HashMap<String, Chat> = read_json(&home.join("topics.json"));
    steer_state_of(&cfg, state.get(conv_key(t.key, t.meta.owner, t.chat_type))?, steer_id)
}

fn steer_state_of(cfg: &EngineCfg, c: &Chat, steer_id: &str) -> Option<String> {
    let mut r = http(10).get(&format!("{}/api/chat/steer", cfg.topics)).query("sessionKey", &c.session_key).query("id", steer_id).call().ok()?;
    if r.status().as_u16() != 200 {
        return None;
    }
    r.body_mut().read_json::<Value>().ok()?["state"].as_str().map(str::to_string)
}

/// Every how often the state of a message Topics holds is read.
const HELD_POLL: Duration = Duration::from_secs(5);

/// The row of a message Topics answered 202 for, once a turn carries it. None
/// when nothing says so any more (a restart, a Stop, an older Topics): the
/// sender then sends it again, under the same key.
fn held_row(cfg: &EngineCfg, c: &Chat, steer_id: &str, start: Instant) -> Option<String> {
    while start.elapsed() < max_turn() {
        let url = format!("{}/api/chat/steer", cfg.topics);
        let mut r = http(10).get(&url).query("sessionKey", &c.session_key).query("id", steer_id).call().ok()?;
        if r.status().as_u16() != 200 {
            return None;
        }
        let v = r.body_mut().read_json::<Value>().ok()?;
        if let Some(row) = v["messageId"].as_str() {
            return Some(row.to_string());
        }
        if !matches!(v["state"].as_str(), Some("pending" | "taken" | "returned")) {
            return None;
        }
        std::thread::sleep(HELD_POLL);
    }
    None
}

/// The pause before posting again, after an answer with `code`. A 202 means the message is already queued inside Topics:
/// asking every 5 seconds was 120 requests in ten minutes of one long turn, so the pause doubles up to 30 seconds.
fn resend_pause(before: Duration, code: u16) -> Duration {
    const BASE: Duration = Duration::from_secs(5);
    match code {
        202 => (before * 2).clamp(BASE, Duration::from_secs(30)),
        _ => BASE,
    }
}

/// Un turno su Topics: lo stream SSE fino a `[DONE]`. Se la connessione cade (Topics che riparte),
/// lo stesso messaggio si rimanda con la stessa chiave: Topics lo riconosce e non lo duplica.
fn chat_turn(cfg: &EngineCfg, c: &Chat, text: &str, id: i64, seed: &str, sender: Option<Value>, recall: Option<Value>) -> Result<String, String> {
    let agent = http(max_turn().as_secs());
    // l'id da solo si ripeterebbe con un database rifatto: la chiave porta anche l'impronta del testo
    let chat_key = chat_key(id, seed);
    let body = chat_body(&c.session_key, text, &chat_key, false, sender, recall);
    let start = Instant::now();
    let mut msg_id: Option<String> = None;
    let mut failures = 0;
    let mut first = true;
    let mut behind = false;
    let mut pause = Duration::from_secs(5);
    while failures < 6 && start.elapsed() < max_turn() {
        if !first {
            std::thread::sleep(pause);
        }
        first = false;
        if let Some(m) = &msg_id {
            // il turno è già partito: si aspetta la sua risposta invece di rimandarlo
            return wait_done(cfg, c, id, m, start);
        }
        let r = agent.post(&format!("{}/api/chat", cfg.topics)).header("x-idempotency-key", &chat_key).send_json(&body);
        let mut r = match r {
            Ok(r) => r,
            Err(_) => {
                failures += 1;
                continue;
            }
        };
        let code = r.status().as_u16();
        pause = resend_pause(pause, code);
        // 202 means Topics has the message: its state is asked until a turn carries it, and it is posted again (same
        // key, at a growing pause) only when nothing says where it went.
        if code == 202 {
            if !std::mem::replace(&mut behind, true) {
                wait_log("attesa_dietro_altro_turno", id, "Topics tiene il messaggio dentro il turno in volo");
            }
            let v = r.body_mut().read_json::<Value>().unwrap_or(Value::Null);
            if let Some(row) = v["steerId"].as_str().and_then(|sid| held_row(cfg, c, sid, start)) {
                return wait_after(cfg, c, id, &row, start);
            }
            continue;
        }
        if code == 409 {
            let v = r.body_mut().read_json::<Value>().unwrap_or(Value::Null);
            // solo «già preso» porta l'id del NOSTRO messaggio; «in volo» porta quello della risposta di un altro
            // turno, e aspettarlo come nostro fermava il turno fino a 2 ore (03/11, due messaggi a 5 s l'uno dall'altro)
            if v["code"] == "duplicate_message" {
                if let Some(m) = v["messageId"].as_str() {
                    return wait_after(cfg, c, id, m, start);
                }
            }
            // un turno in volo nella stessa chat (qualcuno la usa da Topics, o il nostro di prima di un riavvio): si aspetta
            // che finisca, senza contare tentativi, e intanto lo si segue, così la sua conferma in attesa torna nella chat
            if let Some(m) = v["messageId"].as_str() {
                live_set_other(&c.id, &c.session_key, m);
            }
            if !std::mem::replace(&mut behind, true) {
                wait_log("attesa_dietro_altro_turno", id, &format!("risposta in volo {}", v["messageId"].as_str().unwrap_or("?")));
            }
            continue;
        }
        if code >= 300 {
            let v = r.body_mut().read_to_string().unwrap_or_default();
            if code >= 500 {
                failures += 1;
                continue;
            }
            return Err(format!("Topics: HTTP {code} {v}"));
        }
        let mut out = String::new();
        let mut done = false;
        // Lo stream si legge in un thread suo: se Topics chiude il turno e lo stream resta aperto senza `[DONE]`, la
        // lettura resterebbe appesa fino al tetto del turno, e con lei tutta la chat (11/11, Migrazione server Giuseppe:
        // turno finito alle 22:05, due messaggi del proprietario fermi in coda dietro di lui). Intanto qui, ogni
        // `STREAM_CHECK`, si guarda il messaggio su Topics: finito lui, il turno è finito.
        let (tx, rx) = std::sync::mpsc::channel::<Option<Value>>();
        let body_reader = r.into_body().into_reader();
        std::thread::spawn(move || {
            for line in BufReader::new(body_reader).lines() {
                let Ok(line) = line else { break };
                let Some(d) = line.strip_prefix("data: ") else { continue };
                if d == "[DONE]" {
                    let _ = tx.send(None);
                    return;
                }
                if let Ok(v) = serde_json::from_str::<Value>(d) {
                    if tx.send(Some(v)).is_err() {
                        return;
                    }
                }
            }
        });
        let mut last_check = Instant::now();
        loop {
            match rx.recv_timeout(STREAM_CHECK) {
                Ok(None) => {
                    done = true;
                    break;
                }
                Ok(Some(v)) => {
                    if let Some(m) = v["turn"]["messageId"].as_str() {
                        if msg_id.as_deref() != Some(m) {
                            wait_log(ANSWER_READ, id, m);
                        }
                        if msg_id.is_none() {
                            live_set(&c.id, &c.session_key, m);
                        }
                        msg_id = Some(m.into());
                    }
                    if let Some(s) = v["choices"][0]["delta"]["content"].as_str() {
                        out.push_str(s);
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            }
            if start.elapsed() >= max_turn() {
                break;
            }
            if last_check.elapsed() >= STREAM_CHECK {
                last_check = Instant::now();
                if let Some(m) = &msg_id {
                    if let Ok((200, v)) = call(&http(30), "GET", &format!("{}/api/topics/{}/messages/{m}", cfg.topics, c.id), None) {
                        let msg = &v["message"];
                        if msg["endReason"].as_str().is_some_and(|r| !r.is_empty()) && (msg["partial"].is_null() || msg["partial"] == false) {
                            live_end(&c.id);
                            return finish_or_follow(cfg, c, id, msg, start);
                        }
                    }
                }
            }
        }
        if done {
            // lo stream dà tutto il testo del turno; la risposta è quella dopo l'ultimo strumento
            if let Some(m) = &msg_id {
                if let Ok((200, v)) = call(&http(30), "GET", &format!("{}/api/topics/{}/messages/{m}", cfg.topics, c.id), None) {
                    live_end(&c.id);
                    return finish_or_follow(cfg, c, id, &v["message"], start);
                }
            }
            // il messaggio non si legge ora: se ha un id si aspetta quello, che dice anche come è finito
            if let Some(m) = &msg_id {
                return wait_done(cfg, c, id, m, start);
            }
            live_end(&c.id);
            return finish_text(out);
        }
        failures += 1;
    }
    match &msg_id {
        Some(m) => wait_done(cfg, c, id, m, start),
        None => Err("Topics non risponde".into()),
    }
}

/// La risposta è il testo dopo l'ultimo strumento: i pezzi fra uno strumento e l'altro sono narrazione
/// (03/11: «Filippo proposed a new time… Check calendar» è arrivato su WhatsApp incollato alla risposta).
pub fn reply_text(m: &Value) -> String {
    let content = m["content"].as_str().unwrap_or("").to_string();
    let Some(blocks) = m["blocks"].as_array().filter(|b| !b.is_empty()) else { return content };
    let texts = |bs: &[Value]| bs.iter().filter(|b| b["kind"] == "text").filter_map(|b| b["text"].as_str()).collect::<String>();
    let after = match blocks.iter().rposition(|b| b["kind"] == "tool") {
        Some(i) => texts(&blocks[i + 1..]),
        None => texts(blocks),
    };
    if !after.trim().is_empty() {
        return after;
    }
    // finito su uno strumento: vale l'ultimo pezzo di testo
    blocks.iter().rev().filter(|b| b["kind"] == "text").find_map(|b| b["text"].as_str().filter(|t| !t.trim().is_empty())).map(str::to_string).unwrap_or(content)
}

/// La risposta in volo per chat di Topics: id della chat → (sessionKey, id del messaggio). La legge chi mostra
/// l'avanzamento e gira le conferme, mentre il turno aspetta in un altro thread. A turn of its own (`Meta::own_turn`)
/// has a slot of its own, `<chat id>#<row id>`: the chat's slot is the lane turn's. The third field: the message is
/// another turn's (409 `stream_in_flight`), followed for its questions and tools, never shown as this turn's text.
static LIVE: std::sync::LazyLock<std::sync::Mutex<HashMap<String, (String, String, bool)>>> = std::sync::LazyLock::new(Default::default);

thread_local! {
    // the row of the turn of its own running on this thread (`topics`), if it is one
    static LIVE_ROW: std::cell::Cell<Option<i64>> = const { std::cell::Cell::new(None) };
}

/// Points LIVE at the slot of a turn of its own while it runs on this thread. 11/12, review: in the chat's slot its
/// answer became the lane turn's progress, and its end dropped the lane turn's pointer.
struct LiveSlot;

impl LiveSlot {
    fn enter(row: Option<i64>) -> Self {
        LIVE_ROW.set(row);
        LiveSlot
    }
}

impl Drop for LiveSlot {
    fn drop(&mut self) {
        LIVE_ROW.set(None);
    }
}

fn live_slot(topic: &str, row: Option<i64>) -> String {
    match row {
        Some(id) => format!("{topic}#{id}"),
        None => topic.to_string(),
    }
}

fn live_set(topic: &str, session_key: &str, msg: &str) {
    LIVE.lock().unwrap().insert(live_slot(topic, LIVE_ROW.get()), (session_key.into(), msg.into(), false));
}

/// Like `live_set`, for the answer of another turn this one waits behind. 11/12, review: a lane turn waiting behind a
/// turn of its own showed that turn's draft as its own progress.
fn live_set_other(topic: &str, session_key: &str, msg: &str) {
    LIVE.lock().unwrap().insert(live_slot(topic, LIVE_ROW.get()), (session_key.into(), msg.into(), true));
}

fn live_end(topic: &str) {
    LIVE.lock().unwrap().remove(&live_slot(topic, LIVE_ROW.get()));
}

/// Una domanda di Topics che aspetta un clic (la conferma di una mail o di una chiamata Google che scrive).
#[derive(Debug, Clone, PartialEq)]
pub struct Waiting {
    pub session_key: String,
    pub tool_call_id: String,
    pub question: String,
    pub options: Vec<String>,
}

#[derive(Debug, Default)]
pub struct Live {
    // una riga per strumento chiamato, nell'ordine
    pub tools: Vec<String>,
    pub waiting: Option<Waiting>,
    // calls that got an answer (succeeded, or refused by the person asked) and calls that ended without one
    pub answered: Vec<String>,
    pub unanswered: Vec<String>,
    // il testo che la risposta ha scritto finora, per farlo crescere nella chat
    pub text: String,
}

/// Cosa sta facendo la risposta in volo di questa chat, letto dai blocchi del messaggio.
pub fn live_from(session_key: &str, m: &Value) -> Live {
    let mut out = Live::default();
    let texts: Vec<&str> = m["blocks"].as_array().into_iter().flatten().filter(|b| b["kind"] == "text").filter_map(|b| b["text"].as_str()).collect();
    out.text = texts.join("\n\n").trim().to_string();
    for b in m["blocks"].as_array().into_iter().flatten().filter(|b| b["kind"] == "tool") {
        let tc = &b["toolCall"];
        let name = tc["name"].as_str().unwrap_or("strumento");
        let args = &tc["args"];
        let detail = args["command"].as_str().or_else(|| args["description"].as_str()).or_else(|| args.as_object().and_then(|o| o.values().find_map(Value::as_str))).unwrap_or("");
        let line: String = format!("{name}: {}", detail.split_whitespace().collect::<Vec<_>>().join(" ")).chars().take(120).collect();
        out.tools.push(line);
        if let Some(id) = tc["id"].as_str() {
            match tc["status"].as_str() {
                Some("success") => out.answered.push(id.into()),
                // `outbound-gate.ts`: «the person answered "Annulla"»
                Some("error") if tc.to_string().contains("the person answered") => out.answered.push(id.into()),
                Some("error") => out.unanswered.push(id.into()),
                _ => {}
            }
        }
        if tc["status"] == "waiting_for_input" {
            let q = &tc["userInputSchema"]["questions"][0];
            if let (Some(id), Some(question)) = (tc["id"].as_str(), q["question"].as_str()) {
                let options = q["options"].as_array().into_iter().flatten().filter_map(|o| o["label"].as_str().map(str::to_string)).collect();
                out.waiting = Some(Waiting { session_key: session_key.into(), tool_call_id: id.into(), question: question.into(), options });
            }
        }
    }
    out
}

/// Lo stato della risposta in volo per il turno di questa chiave, se gira su Topics; `row`: that of a turn of its own.
/// The text of another turn's answer is left out: only its questions and tools are this turn's business.
pub fn live(home: &Path, key: &str, row: Option<i64>) -> Option<Live> {
    let cfg: EngineCfg = serde_json::from_str(&std::fs::read_to_string(home.join("engine.json")).ok()?).ok()?;
    let state: HashMap<String, Chat> = read_json(&home.join("topics.json"));
    let c = state.get(key)?;
    let (sk, msg, other) = LIVE.lock().unwrap().get(&live_slot(&c.id, row)).cloned()?;
    let (code, v) = call(&http(5), "GET", &format!("{}/api/topics/{}/messages/{msg}", cfg.topics, c.id), None).ok()?;
    (code == 200).then(|| {
        let mut l = live_from(&sk, &v["message"]);
        if other {
            l.text.clear();
        }
        l
    })
}

/// Ferma su Topics il turno in volo di questa chiave, come il tasto Stop: il proprietario ha scritto «stop».
pub fn stop(home: &Path, key: &str) -> bool {
    let Some(cfg) = std::fs::read_to_string(home.join("engine.json")).ok().and_then(|s| serde_json::from_str::<EngineCfg>(&s).ok()) else { return false };
    let state: HashMap<String, Chat> = read_json(&home.join("topics.json"));
    let Some(c) = state.get(key) else { return false };
    let stopped = matches!(call(&http(10), "POST", &format!("{}/api/chat/abort", cfg.topics), Some(&json!({"sessionKey": c.session_key}))), Ok((code, _)) if code < 300);
    if stopped {
        ABORTED.lock().unwrap().insert(c.id.clone(), Instant::now());
    }
    stopped
}

/// Risponde alla domanda in attesa come il clic in Topics.
pub fn answer(home: &Path, w: &Waiting, label: &str) -> Result<(), String> {
    let cfg: EngineCfg = serde_json::from_str(&std::fs::read_to_string(home.join("engine.json")).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let body = json!({"sessionKey": w.session_key, "toolCallId": w.tool_call_id, "response": {"kind": "questions", "answers": {w.question.clone(): label}}});
    let (code, v) = call(&http(15), "POST", &format!("{}/api/chat/tool-response", cfg.topics), Some(&body))?;
    if code < 300 { Ok(()) } else { Err(format!("Topics: HTTP {code} {v}")) }
}

/// Topics scrive i suoi guasti come testo della risposta: qui tornano guasti.
pub(crate) fn finish_text(out: String) -> Result<String, String> {
    let t = out.trim();
    // anche «⚠️ API 429: usage window exhausted…»: il 04/11 era passato come risposta e il turno risultava fatto
    if t.starts_with("⚠️ AI service error") || t.starts_with("⚠️ Rate limit") || t.starts_with("⚠️ API 4") || t.starts_with("⚠️ API 5") {
        return Err(format!("Topics: {t}"));
    }
    // il 04/11 il turno 300 è morto con «⚠️ Turno interrotto… Riprende da solo entro pochi minuti» ed è risultato riuscito:
    // il testo di una risposta vera non apre col simbolo di avviso né con la croce, quello di un guasto sì
    if t.starts_with('⚠') || t.starts_with('❌') {
        return Err(format!("Topics: {}", t.chars().take(200).collect::<String>()));
    }
    Ok(t.to_string())
}

/// Le aperture con cui Topics scrive i SUOI guasti come testo di una risposta (server/routes/chat.ts,
/// server/lib/cancelled-notice.ts): il simbolo di avviso seguito da una di queste. Un testo dell'agente che apre con ⚠️ o ❌
/// («⚠️ Copia finita, ma 3 file…») non è fra queste e resta un esito.
const TOPICS_NOTICES: [&str; 13] = [
    "AI service error",
    "Rate limit",
    "Response timed out",
    "Hard timeout",
    "Nessuna risposta",
    "Turno interrotto",
    "Risposta interrotta",
    "Risposta tagliata",
    "Richiesta rifiutata dal modello",
    "Non sono riuscito ad avviare il turno",
    "Errore interno di Topics",
    "Ripresa automatica sospesa",
    "Process exited with code",
];

/// Il testo è un guasto del servizio (Topics, il provider, la quota), non un esito scritto dall'agente. Più stretto di
/// `finish_text`, che per i turni butta ogni apertura con ⚠️ o ❌: sull'esito di un lavoro quel simbolo l'agente lo usa
/// davvero («❌ La copia si è interrotta… L'ho rilanciata»), e buttarlo perdeva l'esito (08/11, verifica del quinto giro).
pub(crate) fn service_failure(text: &str) -> bool {
    let t = text.trim();
    let notice = t.strip_prefix("⚠️").or_else(|| t.strip_prefix('⚠')).map(str::trim_start);
    if let Some(n) = notice {
        // «⚠️ API 429: usage window exhausted…»: l'errore del provider scritto da Topics con il codice HTTP
        let api_code = n.strip_prefix("API ").is_some_and(|r| r.starts_with(|c: char| c.is_ascii_digit()));
        if api_code || TOPICS_NOTICES.iter().any(|p| n.starts_with(p)) {
            return true;
        }
    }
    // l'errore grezzo della CLI («API Error: 529 {…}») e le nostre traduzioni dei guasti («❌ Non riesco a rispondere…»),
    // compreso ciò che la coda tradurrebbe in quella frase: partirebbe un errore del servizio, non il testo dell'agente
    t.starts_with("API Error:")
        || t.starts_with("❌ Non riesco a rispondere")
        || matches!(crate::policy::decide(t), crate::policy::Verdict::Change(m) if m.starts_with("❌ Non riesco a rispondere"))
}

/// Il messaggio di Topics finito: la risposta, o il guasto. Un turno chiuso con un motivo diverso da `done`
/// (error, closed-outside, stopped) è un guasto anche se ha del testo: il 04/11 un cliente ha avuto «Non riesco a
/// rispondere» e la risposta vera è arrivata cinque ore dopo.
fn finish_msg(m: &Value) -> Result<String, String> {
    let reason = m["endReason"].as_str().or_else(|| m["end_reason"].as_str()).filter(|r| !r.is_empty() && *r != "done");
    let text = reply_text(m);
    if let Some(r) = reason {
        return Err(format!("Topics: turno chiuso come {r}: {}", failure_cause(m, &text)));
    }
    finish_text(text)
}

/// Perché un turno si è chiuso male. Topics scrive la causa vera (il credito finito, Switchboard irraggiungibile, il limite
/// dell'API) nel blocco `error` della risposta, e il testo resta l'ultima frase dell'agente: 11-12/11 tre cron a data unica
/// hanno perso la causa lì («Ora prove e DNS per i 6 pronti») e sono finiti in «riprova tra qualche minuto». L'errore di uno
/// strumento (blocco `tool`) non è il guasto del turno.
fn failure_cause(m: &Value, text: &str) -> String {
    let block = m["blocks"].as_array().into_iter().flatten().rev().filter(|b| b["kind"] == "error").filter_map(|b| b["text"].as_str()).map(str::trim).find(|t| !t.is_empty());
    match block {
        Some(e) => e.chars().take(300).collect(),
        None => text.trim().chars().take(120).collect(),
    }
}

/// Switchboard (il proxy degli account) non raggiungibile: Topics riprova per una decina di minuti e poi chiude il turno.
pub fn is_unreachable(why: &str) -> bool {
    why.contains("API unreachable") || why.contains("Upstream temporarily unreachable")
}

/// Un riavvio di Topics ha tagliato il turno e Topics non l'ha ripreso.
pub fn is_restart_cut(why: &str) -> bool {
    why.contains("turno chiuso come cut-by-restart")
}

/// Il messaggio è la riga tagliata da un riavvio di Topics: il turno non è finito, lo riprende Topics.
fn cut_by_restart(m: &Value) -> bool {
    m["endReason"].as_str().or_else(|| m["end_reason"].as_str()) == Some("cut-by-restart")
}

/// La risposta con cui Topics riprende un turno tagliato da un riavvio: il primo messaggio dell'assistente dopo il primo
/// messaggio dell'utente che segue il taglio (la ripresa rimanda la domanda o porta una nota; in mezzo c'è l'avviso del
/// riavvio, che è dell'assistente ma non è la risposta).
fn continuation_of(messages: &[Value], cut_id: &str) -> Option<String> {
    let i = messages.iter().position(|m| m["id"] == cut_id)?;
    let u = i + 1 + messages[i + 1..].iter().position(|m| m["role"] == "user")?;
    // Without the restart notice between the cut and that user message, the message is a NEW turn (Topics closes a kept
    // partial when the chat accepts one), not a resend: its answer is its own and is delivered by its own turn.
    if !messages[i + 1..u].iter().any(|m| m["role"] == "assistant") {
        return None;
    }
    messages[u + 1..].iter().find(|m| m["role"] == "assistant").and_then(|m| m["id"].as_str()).map(str::to_string)
}

/// La risposta che Topics ha messo al posto di quella sparita: l'ultimo messaggio, se è dell'assistente, è chiuso e
/// nasce dopo l'inizio del turno (una risposta di prima non vale: la coda tiene un turno per chat alla volta).
fn replacement_of(messages: &[Value], started_ms: i64) -> Option<Value> {
    let m = messages.last()?;
    let ended = m["endReason"].as_str().or_else(|| m["end_reason"].as_str()).is_some_and(|r| !r.is_empty());
    let partial = !(m["partial"].is_null() || m["partial"] == false);
    let at = m["timestamp"].as_str().and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()).map(|t| t.timestamp_millis());
    (m["role"] == "assistant" && ended && !partial && at.is_some_and(|t| t >= started_ms)).then(|| m.clone())
}

fn replacement(cfg: &EngineCfg, c: &Chat, started_ms: i64) -> Option<Value> {
    let Ok((200, v)) = call(&http(30), "GET", &format!("{}/api/topics/{}/messages?limit=20&fit=1", cfg.topics, c.id), None) else { return None };
    replacement_of(v["messages"].as_array()?, started_ms)
}

/// The opening of the notice Topics writes under a turn its boot found cut (boot-partial-sweep.ts).
const RESTART_NOTICE: &str = "Turno interrotto da un riavvio del server";

/// When the cut happened, from the time on the restart notice written after the cut row. None without a notice.
fn cut_noticed_ms(messages: &[Value], cut_id: &str) -> Option<i64> {
    let i = messages.iter().position(|m| m["id"] == cut_id)?;
    let notice = messages[i + 1..].iter().take_while(|m| m["role"] != "user").find(|m| m["content"].as_str().is_some_and(|c| c.contains(RESTART_NOTICE)))?;
    notice["timestamp"].as_str().and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()).map(|t| t.timestamp_millis())
}

/// The last messages of the chat, to look past a cut row.
fn after_cut(cfg: &EngineCfg, c: &Chat) -> Vec<Value> {
    // No `fit=1`: a page cut by weight can leave out the message looked for (FEEDCOST-09).
    let Ok((200, v)) = call(&http(30), "GET", &format!("{}/api/topics/{}/messages?limit=20", cfg.topics, c.id), None) else { return vec![] };
    v["messages"].as_array().cloned().unwrap_or_default()
}

/// A cut turn is a failure once `grace` has passed since the cut (`age`: how old it was when first seen, plus what was
/// waited since). Seen late, it still waits a fifth of the grace: Topics may be resuming it right now.
fn cut_expired(age: Duration, waited: Duration, grace: Duration) -> bool {
    waited >= grace || (age + waited >= grace && waited >= grace / 5)
}

/// A half-written answer unchanged for this long gets a line in the log (it may be a long tool, or a row nobody writes).
const STILL_ROW: Duration = Duration::from_secs(10 * 60);

/// A line in the service log about a turn waiting on Topics: what the next long silence is explained with.
fn wait_log(what: &str, turn: i64, detail: &str) {
    let path = crate::home_dir().join("channels.sqlite");
    if !path.exists() {
        return;
    }
    if let Some(db) = path.to_str().and_then(|p| crate::store::open(p).ok()) {
        crate::store::note(&db, what, &format!("turno:{turn} {detail}"));
    }
}

/// The assistant message a turn reads its answer from: with `JOINED_INTO` it tells whether a question that went back to
/// the queue is reading the very answer of the turn it had joined (`turn.rs`, `joined_answer_turn`).
pub const ANSWER_READ: &str = "risposta_letta";
/// The assistant message of the turn in flight that the message of this turn had gone into (`steered.into`).
pub const JOINED_INTO: &str = "domanda_nel_turno_di";

/// Il messaggio finito: la risposta o il guasto: se è un taglio da riavvio si segue la ripresa di Topics (`wait_done`).
fn finish_or_follow(cfg: &EngineCfg, c: &Chat, turn: i64, m: &Value, start: Instant) -> Result<String, String> {
    match m["id"].as_str() {
        Some(id) if cut_by_restart(m) => wait_done(cfg, c, turn, id, start),
        _ => finish_msg(m),
    }
}

/// Un guasto che rifatto può riuscire. «stopped» di Topics è ogni turno abortito, anche dal riavvio del server: lo stop
/// di chi scrive passa da un'altra strada e chiude il turno senza guasto. Non lo sono il tempo scaduto, i rifiuti
/// dell'API (400, 401, 429: l'account o la richiesta, non il momento) e quelli di Topics, salvo la chat cancellata (404).
pub fn passing_failure(why: &str) -> bool {
    // Topics' own 4xx (the chat deleted, 404, passes), then the provider's: one classifier with the outgoing translation
    let refused = (why.contains("HTTP 4") && !why.contains("HTTP 404")) || crate::policy::refused_by_provider(why);
    // la quota finita non passa con un riavvio: i messaggi del proprietario li riprende il blocco (quota.rs) all'ora del
    // ritorno, quelli degli ospiti non si riprendono mai da soli (06/11: il turno 990692 sarebbe ripartito al riavvio)
    !(why.starts_with("scaduto") || refused || why == "motore non configurato" || crate::quota::is_quota_error(why))
}

fn wait_done(cfg: &EngineCfg, c: &Chat, turn: i64, msg: &str, start: Instant) -> Result<String, String> {
    let agent = http(30);
    let mut msg = msg.to_string();
    wait_log(ANSWER_READ, turn, &msg);
    // da quando si vede il taglio senza una ripresa di Topics: passata `restart_grace` il taglio è un guasto
    // (first seen here, how old the cut was then)
    let mut cut_since: Option<(Instant, Duration)> = None;
    // the half-written row as last read, since when it has not changed, and whether the log already has it
    let mut still: Option<(String, Instant, bool)> = None;
    // da quando il messaggio non c'è più (404): passata `restart_grace` senza un sostituto il turno è perso
    let mut gone_since: Option<Instant> = None;
    let started_ms = chrono::Utc::now().timestamp_millis() - start.elapsed().as_millis() as i64;
    while start.elapsed() < max_turn() {
        let r = call(&agent, "GET", &format!("{}/api/topics/{}/messages/{msg}", cfg.topics, c.id), None);
        // 04/12: il rilevatore di stallo di Topics ha riciclato il turno della riflessione e ha messo al posto della
        // risposta un messaggio nuovo; qui si è interrogato quello vecchio (404) ogni 3 s fino al tetto di 2 ore, e il
        // giro dopo è stato saltato perché questo risultava ancora in corso
        if let Ok((404, _)) = r {
            if let Some(m) = replacement(cfg, c, started_ms) {
                wait_log(ANSWER_READ, turn, m["id"].as_str().unwrap_or("?"));
                live_end(&c.id);
                return finish_msg(&m);
            }
            // dropped by a stop of this turn (empty when aborted): no restart brings it back, waiting the grace kept a
            // stopped turn open for ten minutes
            if aborted_since(&c.id, start) || gone_since.get_or_insert_with(Instant::now).elapsed() >= restart_grace() {
                live_end(&c.id);
                return Err(format!("Topics: {VANISHED} (messaggio {msg}) e nessun'altra l'ha sostituita"));
            }
        } else {
            gone_since = None;
        }
        if let Ok((200, v)) = r {
            let m = &v["message"];
            if m["partial"].is_null() || m["partial"] == false {
                if !cut_by_restart(m) {
                    live_end(&c.id);
                    return finish_msg(m);
                }
                // 12/11: Topics ha ripreso il turno tagliato e l'ha finito, ma qui si guardava solo la riga tagliata
                let rows = after_cut(cfg, c);
                if let Some(next) = continuation_of(&rows, &msg) {
                    live_set(&c.id, &c.session_key, &next);
                    wait_log("taglio_ripreso", turn, &format!("messaggio {msg} continua in {next}"));
                    msg = next;
                    wait_log(ANSWER_READ, turn, &msg);
                    cut_since = None;
                    continue;
                }
                let (seen, age) = *cut_since.get_or_insert_with(|| {
                    let age = cut_noticed_ms(&rows, &msg).map(|at| Duration::from_millis((chrono::Utc::now().timestamp_millis() - at).max(0) as u64));
                    let told = age.map_or("senza avviso di Topics".to_string(), |a| format!("avviso di Topics di {} s fa", a.as_secs()));
                    wait_log("taglio_visto", turn, &format!("messaggio {msg} dopo {} s di attesa, {told}", start.elapsed().as_secs()));
                    (Instant::now(), age.unwrap_or_default())
                });
                if cut_expired(age, seen.elapsed(), restart_grace()) {
                    wait_log("taglio_senza_ripresa", turn, &format!("messaggio {msg} dopo {} s dalla vista del taglio", seen.elapsed().as_secs()));
                    live_end(&c.id);
                    return finish_msg(m);
                }
            } else {
                live_set(&c.id, &c.session_key, &msg);
                let row = m.to_string();
                match &mut still {
                    Some((was, since, told)) if *was == row => {
                        if !*told && since.elapsed() >= STILL_ROW {
                            wait_log("risposta_ferma", turn, &format!("messaggio {msg} parziale e immutato da {} s", since.elapsed().as_secs()));
                            *told = true;
                        }
                    }
                    _ => still = Some((row, Instant::now(), false)),
                }
            }
        }
        std::thread::sleep(Duration::from_secs(3));
    }
    live_end(&c.id);
    abort(cfg, c);
    Err("scaduto".into())
}

/// Il nostro messaggio era già dentro: la risposta è il primo messaggio dell'assistente dopo di lui.
fn wait_after(cfg: &EngineCfg, c: &Chat, turn: i64, user_msg: &str, start: Instant) -> Result<String, String> {
    let agent = http(30);
    while start.elapsed() < max_turn() {
        // No `fit=1`: a page cut by weight can leave out the message looked for (FEEDCOST-09).
        if let Ok((200, v)) = call(&agent, "GET", &format!("{}/api/topics/{}/messages?limit=20", cfg.topics, c.id), None) {
            let msgs = v["messages"].as_array().cloned().unwrap_or_default();
            if let Some(i) = msgs.iter().position(|m| m["id"] == user_msg) {
                // un messaggio unito al turno in volo (`steer`) ha la risposta in quella del turno, scritta prima di lui
                let into = msgs[i]["blocks"].as_array().into_iter().flatten().find(|b| b["kind"] == "steered").and_then(|b| b["into"].as_str());
                if let Some(into) = into {
                    wait_log(JOINED_INTO, turn, into);
                    return wait_done(cfg, c, turn, into, start);
                }
                if let Some(a) = msgs[i + 1..].iter().find(|m| m["role"] == "assistant") {
                    if let Some(id) = a["id"].as_str() {
                        return wait_done(cfg, c, turn, id, start);
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_secs(3));
    }
    live_end(&c.id);
    abort(cfg, c);
    Err("scaduto".into())
}

// ---------- Claude Code isolato, per i gruppi col muro ----------

/// Cosa il muro non permette, detto a ogni turno: il 03/11 nel gruppo di Acme Impianti l'ospite ha promesso
/// «ti avviso appena è online» su lavori che non poteva chiudere (database di produzione, Portachiavi),
/// e le richieste al proprietario finivano nel testo finale, che nessuno legge. Luca e Valentina hanno aspettato tre ore.
const WALL_LIMITS_DEFAULT: &str = "<limiti-del-muro>\n\
- Qui puoi: leggere le cartelle di questo gruppo (sono in `<cartelle>`), scrivere solo nella cartella di lavoro, usare git e gh (passano dal ponte), cercare sul web. I progetti fra le cartelle si leggono e basta: per cambiarli clona il progetto nella cartella di lavoro (`git clone --no-hardlinks <progetto> <copia>`, poi `git remote set-url origin` con l'indirizzo che dà `git -C <progetto> config remote.origin.url`), fai lì il commit su un ramo nuovo tuo, pushalo e apri la PR (`gh pr create -R <owner>/<repo> --head <ramo>`). Il push va solo su rami nuovi e poi in avanti: il ramo principale e i rami del proprietario non si toccano, niente --force né cancellazioni, e la PR la unisce il proprietario.\n\
- Qui NON puoi: leggere l'archivio dei segreti (`security`) né quindi i database di produzione, programmare lavori per dopo, leggere o scrivere fuori dalle cartelle di questo gruppo.\n\
- Se il lavoro chiesto ha bisogno di una di queste cose, ci pensa Jarvis, senza muro: nel testo finale scrivi una riga che inizia con `PER JARVIS:` seguita dalla richiesta (cosa serve, per chi, in quale progetto, con i dati che ha dato la persona: se sono più cose, una per riga sotto il tag). Il motore lancia subito il lavoro e l'esito arriva nel gruppo. Ricevi solo il tuo riassunto, quindi scrivilo completo.\n\
- Un lavoro passato a Jarvis non si chiude in questo turno e nel gruppo risponde lui: tu mandi al più la presa in carico con `jc s`, una frase senza contenuto («ci lavoro, ti scrivo qui l'esito»), niente ipotesi né risposta nel merito, salvo dove le istruzioni della chat vietano le prese in carico (lì taci: l'esito lo porta Jarvis). Il servizio la manda solo se il lavoro di Jarvis dura più di mezzo minuto; il resto che hai mandato in questo turno non parte. Un messaggio nuovo sulla stessa cosa, mentre Jarvis ci lavora, va nella stessa richiesta: una riga `PER JARVIS:` con ciò che aggiunge, non un'altra risposta. Mai «lo deve fare il proprietario», mai «ti avviso appena è online» o «ti mando la lista appena l'ho» se non lo chiudi tu in questo turno.\n\
- `{owner_tag}` solo per ciò che l'elenco delle regole «come lavori» riserva al proprietario (spesa, pubblico o terzi, irreversibile, sicurezza); il lavoro tecnico va con `PER JARVIS:`.\n\
</limiti-del-muro>";
pub fn wall_limits() -> &'static str {
    crate::texts::rule("wall-limits", WALL_LIMITS_DEFAULT)
}

/// Acme per conto di chi scrive (change quadra `jarvis-agisce-come-persona`): solo col ponte acceso.
const QUADRA_NOTE_DEFAULT: &str = "<quadra>\n\
- In privato puoi agire nel gestionale come la persona che ti scrive: `quadra catalogo` elenca i suoi strumenti, `quadra <strumento> '{json}'` ne esegue uno con i suoi permessi. Per chi agire lo decide il ponte, non tu.\n\
- In un gruppo i dati del gestionale non si leggono: chiedi alla persona di scriverti in privato.\n\
- Una scrittura torna come proposta con `confirmUrl`: mandale il link, la conferma la dà lei nel gestionale. Non dire «fatto» per una proposta.\n\
- «non ti riconosco» o «non riesco a capire chi sei»: il suo numero non è in anagrafica (o è su più schede). Digli solo di chiedere all'amministratore della sua azienda di aggiungere o correggere il numero sulla sua scheda, poi di riscriverti. Niente link di collegamento, niente dettagli per l'admin, niente `PER IL PROPRIETARIO:`.\n\
</quadra>";
pub fn quadra_note() -> &'static str {
    crate::texts::rule("quadra-note", QUADRA_NOTE_DEFAULT)
}

/// `fresh`: si riparte da una sessione nuova anche sotto la soglia (la ripresa dopo il tetto, vedi `run_with`).
/// Ciò che scrive `claude --resume` quando la sessione non c'è più.
const NO_SESSION: &str = "No conversation found with session ID";

/// A guest turn runs only where something confines it. The wall (Seatbelt) exists on macOS alone: on Linux a guest's
/// process shares the user with the service and could read `/proc/<pid>/environ`, the secrets folder, `service.env`
/// and the WhatsApp store. So there the turn is refused, unless the operator declares the risk with
/// `JC_ALLOW_UNCONFINED_GUESTS` (tests, or a machine with its own isolation).
/// Il `--mcp-config` di un turno murato e i nomi dei server che wall.mjs ammette (`JARVIS_WALL_MCP`). Senza server è il
/// `{"mcpServers": {}}` di sempre. Ogni server viene SOLO dalla regola del gruppo (config.json), mai dall'input di chi
/// scrive: nome valido, solo `http`, solo https. Uno con `oauth` porta `Authorization: Bearer <gettone>` dal gettone di
/// `tokens` (`mcp_with_tokens`): quella configurazione non va mai negli argomenti, il chiamante la scrive nel file del
/// giro (`mcp_auth`).
pub fn mcp_config(servers: &std::collections::BTreeMap<String, crate::rules::McpServer>, tokens: &std::collections::BTreeMap<String, String>) -> Result<(String, String), String> {
    if servers.is_empty() {
        return Ok(("{\"mcpServers\": {}}".into(), String::new()));
    }
    let mut out = serde_json::Map::new();
    for (name, s) in servers {
        // il nome entra nel nome degli strumenti (`mcp__<nome>__<strumento>`) e nel filtro di wall.mjs: niente `__`,
        // niente `_` ai bordi e niente virgole, così il prefisso non si confonde e l'elenco si legge senza ambiguità
        let ok_name = !name.is_empty() && name.len() <= 64 && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            && !name.contains("__") && !name.starts_with('_') && !name.ends_with('_');
        if !ok_name {
            return Err(format!("server MCP «{name}»: nome non valido (lettere, cifre, - e _ singoli)"));
        }
        // solo http remoto: uno stdio girerebbe come processo fuori dal sandbox di Bash
        if s.kind != "http" {
            return Err(format!("server MCP «{name}»: tipo «{}» non ammesso nel muro (solo http)", s.kind));
        }
        if !s.url.starts_with("https://") || s.url.len() <= "https://".len() {
            return Err(format!("server MCP «{name}»: l'indirizzo deve essere https"));
        }
        let mut server = json!({"type": "http", "url": s.url});
        if let Some(id) = &s.oauth {
            if !crate::mcp_auth::valid_id(id) {
                return Err(format!("server MCP «{name}»: gettone «{id}» non valido"));
            }
            let token = tokens.get(name).ok_or_else(|| format!("server MCP «{name}»: gettone non pronto"))?;
            server["headers"] = json!({"Authorization": format!("Bearer {token}")});
        }
        out.insert(name.clone(), server);
    }
    let names = servers.keys().cloned().collect::<Vec<_>>().join(",");
    Ok((json!({"mcpServers": out}).to_string(), names))
}

/// I server del turno e i gettoni d'accesso di quelli con `oauth` (nome → gettone). Chi ha `oauth` e non ha un gettone
/// valido per il turno (login mai fatto, rinnovo rifiutato, rete) resta fuori, e il turno parte senza (una riga nel
/// registro del motore). Gli altri server non cambiano.
pub async fn mcp_with_tokens(servers: &std::collections::BTreeMap<String, crate::rules::McpServer>) -> (std::collections::BTreeMap<String, crate::rules::McpServer>, std::collections::BTreeMap<String, String>) {
    let mut out = servers.clone();
    let mut tokens = std::collections::BTreeMap::new();
    for (name, s) in servers {
        let Some(id) = s.oauth.clone() else { continue };
        // il gettone dura un'ora: rinnovato se ne resta meno di 55 minuti, così copre il turno quasi sempre
        let res = tokio::task::spawn_blocking(move || crate::mcp_auth::fresh_access(&id, 55 * 60, &crate::mcp_auth::refresh_over_http)).await.unwrap_or_else(|e| Err(e.to_string()));
        match res {
            Ok(token) => {
                tokens.insert(name.clone(), token);
            }
            Err(e) => {
                eprintln!("server MCP «{name}» fuori da questo turno: {e}");
                out.remove(name);
            }
        }
    }
    (out, tokens)
}

/// La cartella di lavoro dei turni murati di una chat: `<stato>/guest/<canale>-<chat>`. È la cwd del turno e l'unica
/// cartella che l'ospite legge e scrive, oltre alle `paths` della regola del gruppo.
pub fn guest_dir(home: &Path, channel: &str, chat: &str) -> PathBuf {
    let clean = |s: &str| s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '@' { c } else { '_' }).collect::<String>();
    home.join("guest").join(format!("{}-{}", clean(channel), clean(chat)))
}

/// Cosa un turno murato può toccare: la cartella di lavoro (creata qui, prima della lista), le cartelle della regola e
/// gli allegati del turno, tutti risolti. Una cartella della regola che non c'è si salta; una vietata (`path_refusal`)
/// ferma il turno: è un errore di configurazione, non si indovina.
pub struct GuestScope {
    pub work: PathBuf,
    pub dirs: Vec<PathBuf>,
    pub files: Vec<PathBuf>,
}

/// Perché una cartella non può stare nelle `paths` di un gruppo, o None. L'ospite la legge: non deve poterci essere né
/// finire dentro niente che giri FUORI dal muro (la cartella del servizio, gli strumenti del muro, il binario, group-guard,
/// che fino al 14/12 il ponte importava da lì), né la configurazione di Claude Code e di Topics. Quindi:
/// - solo dentro la home, mai la home stessa né una sua cartella madre;
/// - mai dentro una cartella nascosta della home (~/.claude, ~/.topics, ~/.local, …) né in ~/Library;
/// - mai una cartella che contiene ~/Projects intero o una delle `protected`, né una che sta dentro una di queste.
pub fn path_refusal(real: &Path, user_home: &Path, protected: &[PathBuf]) -> Option<String> {
    if !real.starts_with(user_home) || real == user_home {
        return Some("sta fuori dalla home o la contiene".into());
    }
    let first = real.strip_prefix(user_home).ok().and_then(|r| r.components().next()).map(|c| c.as_os_str().to_string_lossy().into_owned()).unwrap_or_default();
    if first.starts_with('.') || first == "Library" {
        return Some(format!("sta in ~/{first}, che il muro non apre"));
    }
    if user_home.join("Projects").starts_with(real) {
        return Some("aprirebbe ~/Projects intero".into());
    }
    protected.iter().find(|p| p.starts_with(real) || real.starts_with(p)).map(|p| format!("contiene o sta dentro {}, che gira fuori dal muro", p.display()))
}

pub fn guest_scope(home: &Path, channel: &str, chat: &str, paths: &[String], media: &[String], protected: &[PathBuf]) -> Result<GuestScope, String> {
    let work = guest_dir(home, channel, chat);
    // la cartella di lavoro deve essere una cartella vera: un collegamento al suo posto (l'ospite che la svuota e ci mette
    // un link verso la home) farebbe del bersaglio la cartella del turno. Il collegamento si toglie senza seguirlo
    if std::fs::symlink_metadata(&work).is_ok_and(|m| !m.is_dir()) {
        std::fs::remove_file(&work).map_err(|e| format!("cartella di lavoro {}: {e}", work.display()))?;
    }
    std::fs::create_dir_all(&work).map_err(|e| format!("cartella di lavoro {}: {e}", work.display()))?;
    let parent = work.parent().and_then(|p| p.canonicalize().ok()).ok_or("cartella di lavoro senza cartella madre")?;
    let work = work.canonicalize().map_err(|e| format!("cartella di lavoro: {e}"))?;
    if work.parent() != Some(parent.as_path()) {
        return Err(format!("cartella di lavoro {}: non è una cartella vera", work.display()));
    }
    // `.tmp` la crea il motore, mai il wrapper dell'ospite: dentro la cartella l'ospite può averla sostituita con un
    // collegamento o un file, e un passo fuori dal muro che la seguisse scriverebbe dove porta. Qui non si segue: un
    // collegamento o un file al suo posto si toglie (remove_file non segue il collegamento) e si rifà la cartella vera.
    let tmp = work.join(".tmp");
    match std::fs::symlink_metadata(&tmp) {
        Ok(m) if m.is_dir() => {}
        Ok(m) if m.file_type().is_symlink() || m.is_file() => {
            std::fs::remove_file(&tmp).map_err(|e| format!("cartella temporanea: {e}"))?;
            std::fs::create_dir(&tmp).map_err(|e| format!("cartella temporanea: {e}"))?;
        }
        Ok(_) => return Err("cartella temporanea: al suo posto c'è qualcosa che non è una cartella".into()),
        Err(_) => std::fs::create_dir(&tmp).map_err(|e| format!("cartella temporanea: {e}"))?,
    }
    let user_home = PathBuf::from(std::env::var("HOME").unwrap_or_default()).canonicalize().unwrap_or_default();
    let service = home.canonicalize().unwrap_or_else(|_| home.to_path_buf());
    let mut protected: Vec<PathBuf> = protected.iter().map(|p| p.canonicalize().unwrap_or_else(|_| p.clone())).collect();
    protected.push(service);
    let mut dirs = vec![work.clone()];
    for p in paths {
        // «~» da solo è la home: deve arrivare al controllo qui sotto, non passare per un percorso relativo
        let raw = if p.trim() == "~" { PathBuf::from(std::env::var("HOME").unwrap_or_default()) } else { exp(p.trim()) };
        if !raw.is_absolute() {
            return Err(format!("cartella del gruppo «{p}»: serve un percorso assoluto o con ~/"));
        }
        let Ok(real) = raw.canonicalize() else {
            eprintln!("cartella del gruppo «{p}» non trovata: saltata");
            continue;
        };
        if let Some(why) = path_refusal(&real, &user_home, &protected) {
            return Err(format!("cartella del gruppo «{p}» rifiutata: {why}"));
        }
        if !dirs.contains(&real) {
            dirs.push(real);
        }
    }
    let files = media.iter().filter_map(|m| Path::new(m).canonicalize().ok()).filter(|f| f.is_file()).collect();
    Ok(GuestScope { work, dirs, files })
}

fn lines(list: &[PathBuf]) -> String {
    list.iter().map(|p| p.display().to_string()).collect::<Vec<_>>().join("\n")
}

/// Le cartelle del turno dette all'ospite: senza, lavorerebbe come prima in ~/Projects e troverebbe solo dinieghi.
pub fn guest_dirs_note(scope: &GuestScope) -> String {
    let more = scope.dirs[1..].iter().map(|d| format!("\n- {}", d.display())).collect::<String>();
    format!("<cartelle>\nLavori solo qui. Cartella di lavoro di questo gruppo (è anche la cartella corrente: file nuovi, copie e prove vanno qui): {}{}{}\nScrivi solo nella cartella di lavoro: le altre si leggono e basta. Fuori da queste non leggi niente, nemmeno da Bash. Gli allegati del turno si leggono dove li indica il messaggio.\n</cartelle>",
        scope.work.display(), if more.is_empty() { "" } else { "\nAltre cartelle di questo gruppo, in sola lettura:" }, more)
}

/// L'ambiente in più di claude per un turno murato con server MCP (le citazioni `@` le spegne `wall_env`, sotto):
/// `ENABLE_TOOL_SEARCH=false` fa entrare subito gli schemi degli strumenti. ToolSearch nel muro è negato, e senza schema
/// il modello chiamava gli strumenti a occhio.
pub fn wall_mcp_env(walled: bool, has_mcp: bool) -> Vec<(String, String)> {
    if walled && has_mcp { vec![("ENABLE_TOOL_SEARCH".to_string(), "false".to_string())] } else { Vec::new() }
}

fn guest_refusal(walled: bool, on_macos: bool, allowed: bool) -> Option<&'static str> {
    (walled && !on_macos && !allowed).then_some("turno ospite rifiutato: su questo sistema non c'e un muro che isoli i segreti del servizio")
}

/// The environment `claude -p` gets only in guest turns.
/// `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1`: Claude Code reads a `@path` (also `@"path"`, `@~/x`, `@./a`) found in the
/// prompt with its own process and attaches the content before any tool call, so the PreToolUse hook of the wall never
/// sees it. A guest who wrote `@"<file>"` got back a file that Read denies (13/12, canary RUBINO-4409,
/// `permission_denials: []`). With the variable the path reaches the model as plain text and any read goes through Read,
/// hence through the wall. It covers every source of guest text at once (message, quoted reply, name, attachments,
/// recent chat lines, follow-up rounds), because it acts on the prompt as claude receives it. Older versions than
/// `MIN_CLAUDE_FOR_GUESTS` ignore it silently: `guest_claude_check` refuses them.
/// `CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1`: the turn runs in the agent's home, a git repository, and Claude Code put its
/// git status in the guest's prompt: the owner's git identity, the files changed there and the last commit messages
/// (14/12, measured on 2.1.339). `GIT_CONFIG_GLOBAL` alone does not remove it.
pub fn wall_env(walled: bool) -> Vec<(String, String)> {
    let vars = [("CLAUDE_CODE_DISABLE_FILE_MENTIONS", "1"), ("CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS", "1")];
    if walled { vars.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect() } else { Vec::new() }
}

/// The first Claude Code that honours `CLAUDE_CODE_DISABLE_FILE_MENTIONS` (env-vars doc: "Requires Claude Code v2.1.299").
pub const MIN_CLAUDE_FOR_GUESTS: (u32, u32, u32) = (2, 1, 299);

/// `claude --version` prints `2.1.339 (Claude Code)`: true only if the first word is a version at least `min`.
/// Anything unreadable is false, so the guard fails closed.
pub fn version_at_least(out: &str, min: (u32, u32, u32)) -> bool {
    let Some(word) = out.split_whitespace().next() else { return false };
    let parts: Vec<Option<u32>> = word.split('.').map(|p| p.parse().ok()).collect();
    match parts.as_slice() {
        [Some(a), Some(b), Some(c)] => (*a, *b, *c) >= min,
        _ => false,
    }
}

/// A guest turn does not start on a claude that would still attach `@` files: the hole would reopen with an old or
/// downgraded binary, with nothing in sight.
async fn guest_claude_check(claude: &str) -> Result<(), String> {
    let run = Command::new(claude).arg("--version").stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output();
    let out = match tokio::time::timeout(Duration::from_secs(20), run).await {
        Ok(Ok(o)) => String::from_utf8_lossy(&o.stdout).trim().to_string(),
        Ok(Err(e)) => format!("non eseguibile: {e}"),
        Err(_) => "nessuna risposta in 20 s".to_string(),
    };
    if version_at_least(&out, MIN_CLAUDE_FOR_GUESTS) {
        return Ok(());
    }
    let (a, b, c) = MIN_CLAUDE_FOR_GUESTS;
    let why = format!("turno ospite rifiutato: {claude} --version = «{out}», serve Claude Code {a}.{b}.{c} o dopo (sotto, i file citati con @ escono senza passare dal muro)");
    eprintln!("{why}");
    Err(why)
}

async fn cli(home: &Path, cfg: &EngineCfg, t: &Turn<'_>, follow: Option<&str>, fresh: bool) -> Result<String, String> {
    if let Some(why) = guest_refusal(t.meta.walled, cfg!(target_os = "macos"), std::env::var_os("JC_ALLOW_UNCONFINED_GUESTS").is_some_and(|v| !v.is_empty())) {
        return Err(why.into());
    }
    if t.meta.walled {
        if let Some(why) = tools_refusal(home, &tools_dir()) {
            eprintln!("{why}");
            return Err(why);
        }
    }
    let ag = agent(cfg, t.meta)?;
    let ws = exp(&ag.workspace);
    // il turno murato lavora nella cartella del suo gruppo, non in quella dell'agente (che sta sotto la casa di Topics)
    let scope = if t.meta.walled { Some(guest_scope(home, t.channel, t.chat, &t.meta.paths, &t.meta.media, &outside_code(cfg))?) } else { None };
    let sessions_file = home.join("sessions.json");
    let sessions: HashMap<String, String> = read_json(&sessions_file);
    let mut session = sessions.get(t.key).cloned();
    // senza la sessione del turno non c'è niente da riprendere: cominciarne una nuova con solo il giro in più non ha senso
    if follow.is_some() && session.is_none() {
        return Err("nessuna sessione da riprendere".into());
    }
    // un turno interrotto da un riavvio: se il suo giro è ancora vivo, o ha finito mentre il servizio era giù, ci si
    // riaggancia e nessun token si rifà. Solo un giro morto a metà riprende la sessione con --resume (vedi cli_session).
    // La cartella del giro si ricava dalla chiave: `inflight.json` resta com'era (chiave → sessione), e un binario di
    // prima rimesso al suo posto lo legge ancora (09/11: con le voci a oggetto lo leggeva vuoto e rifaceva tutto)
    let inflight_file = home.join("inflight.json");
    let key = inflight_key(t.id, follow, fresh);
    let dir = run_dir(home, &key);
    if crate::detach_run::adoptable(&dir) {
        eprintln!("turno {key}: riagganciato al giro in volo ({})", dir.display());
        let out = crate::detach_run::Run::adopt(&dir).wait().await;
        if let Some(res) = complete(&out) {
            report_usage(cfg, t, &key, &res);
            return close_cli(&sessions_file, t, &inflight_file, &key, follow, &dir, &res);
        }
        eprintln!("turno {key}: il giro è morto a metà, riprende la sessione");
    }
    crate::detach_run::forget(&dir);
    let prior = read_json::<HashMap<String, String>>(&inflight_file).remove(&key);
    let mut head_parts = Vec::new();
    // ospiti: una sessione troppo lunga riparte da capo e si porta dietro solo le ultime battute
    let mut carry = None;
    if t.meta.walled {
        let ctx = session.as_deref().and_then(session_context);
        match guest_session(session.is_some(), ctx, fresh, follow.is_some(), cfg.guest_context_max) {
            GuestSession::Keep => {}
            // il primo tentativo era già a sessione nuova: il tetto l'ha preso il lavoro, non il contesto
            GuestSession::Stop => return Ok(budget_stop().into()),
            GuestSession::Rotate => {
                carry = tokio::task::block_in_place(|| history(home, t.key));
                session = None;
                eprintln!("{}: sessione degli ospiti a {}k di contesto, riparte nuova", t.key, ctx.unwrap_or(0) / 1000);
            }
        }
    }
    // una sessione murata di prima del sandbox sta in ~/.claude, che claude murato non vede: riparte nuova nella
    // configurazione del gruppo, con le ultime battute di quella vecchia
    if t.meta.walled && carry.is_none() {
        let gcfg = guest_claude_dir(home, t.channel, t.chat);
        let real = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
        if session.as_deref().and_then(transcript_file).is_some_and(|f| !real(&f).starts_with(real(&gcfg))) {
            carry = tokio::task::block_in_place(|| history(home, t.key));
            session = None;
        }
    }
    // l'identità entra solo all'inizio della sessione, come in OpenClaw
    if session.is_none() {
        head_parts.extend(identity(ag, t));
    }
    if session.is_none() {
        head_parts.push(work_rules(t, SHORT));
    }
    head_parts.extend(carry);
    head_parts.extend(chat_rules(t));
    // ciò che la chat ha visto fuori da questa sessione: i messaggi del proprietario e le risposte del lavoro di Jarvis
    if follow.is_none() {
        head_parts.extend(chat_recent(home, t, session.is_none()));
    }
    head_parts.push(turn_context(t));
    if t.meta.walled {
        head_parts.push(wall_limits().into());
        if let Some(sc) = &scope {
            head_parts.push(guest_dirs_note(sc));
        }
        // il ponte verso Acme si dice solo quando è acceso: spento, l'ospite lo proverebbe e riceverebbe «non configurato»
        if crate::envvar::var("JARVIS_QUADRA_URL").is_ok_and(|u| !u.is_empty()) {
            head_parts.push(quadra_note().into());
        }
    }
    if t.meta.explicit_send_only {
        head_parts.push("In questa chat la risposta visibile DEVE partire con `jc s \"testo\"` (da Bash): senza, chi ha scritto non riceve niente. Il testo finale del turno è privato, nessuno lo legge. Chiacchiera, battuta, saluto o cosa già detta: silenzio. Se ti hanno chiesto qualcosa, rispondi sempre con `jc s`: l'esito, o la presa in carico se il lavoro va avanti (salvo dove le istruzioni della chat la vietano).".into());
    }
    // un turno interrotto da un riavvio riprende la sua sessione invece di ricominciare (vedi cli_session)
    let guest_cfg = t.meta.walled.then(|| guest_claude_dir(home, t.channel, t.chat));
    // un turno murato interrotto riprende solo un transcript della configurazione del suo gruppo
    let plan = match &guest_cfg {
        Some(g) => cli_session(session.as_deref(), prior.as_deref(), &crate::compat::uuid(), |sid| transcript_in(&g.join("projects"), sid)),
        None => cli_session(session.as_deref(), prior.as_deref(), &crate::compat::uuid(), transcript_exists),
    };
    let att = if follow.is_some() { None } else { attachments_block(home, cfg, &t.meta.media, media_owners(t.meta)).await };
    // un file si manda con `invia --file`: senza, l'agente scriverebbe il percorso in chat
    if session.is_none() || att.is_some() {
        head_parts.push("Per mandare un file o un'immagine nella chat: `jc s --file <percorso> \"didascalia\"` (da Bash).".into());
    }
    head_parts.extend(att);
    let text = match follow {
        Some(f) => format!("{}\n\n{f}", turn_context(t)),
        None if plan.resumed => resume_message(t),
        None => turn_message(head_parts, t),
    };

    // launchd non ha ~/.local/bin nel PATH: il 03/11 ogni turno falliva per «claude» non trovato
    let claude = std::env::var("CLAUDE_BIN").ok().or_else(|| which("claude")).unwrap_or_else(|| exp("~/.local/bin/claude").display().to_string());
    if t.meta.walled {
        guest_claude_check(&claude).await?;
    }
    // le skill di ~/.claude/skills stanno nelle impostazioni utente, che qui sono fuori: entrano come plugin locale
    let plugin = home.join("plugin-jarvis");
    if !plugin.join("skills").exists() {
        let _ = std::fs::create_dir_all(plugin.join(".claude-plugin"));
        let _ = std::fs::write(plugin.join(".claude-plugin/plugin.json"), "{\"name\": \"jarvis\", \"description\": \"Skill dell'hub per i turni dei canali\", \"version\": \"1.0.0\"}\n");
        #[cfg(unix)]
        let _ = std::os::unix::fs::symlink(exp("~/.claude/skills"), plugin.join("skills"));
    }
    // Claude Code isolato: niente impostazioni, hook, CLAUDE.md, plugin e MCP del proprietario.
    // Senza, al 03/11 ogni turno suonava sul Mac e rispondeva con lo stile da terminale.
    let mut settings = json!({"disableAllHooks": false, "enabledPlugins": {}, "autoMemoryEnabled": false,
        "claudeMdExcludes": ["**/CLAUDE.md", "**/CLAUDE.local.md", "**/.claude/rules/**"]});
    let mut bridge = None;
    let mut reap_mark = None;
    let mut sandbox_profile = None;
    // solo nel muro: un turno che non è murato non passa di qui, e se passasse resterebbe senza MCP
    let none = Default::default();
    let (servers, tokens) = if t.meta.walled { mcp_with_tokens(&t.meta.mcp).await } else { (none, Default::default()) };
    let (mcp, mcp_names) = mcp_config(&servers, &tokens)?;
    // con un gettone la configurazione va nel file del giro (`<giro>/mcp.json`, lo legge solo il sandbox di claude),
    // scritto dopo `claim`: negli argomenti la leggerebbe ogni processo dell'utente, il Bash dell'ospite compreso
    let mut mcp_file: Option<(PathBuf, String)> = None;
    if t.meta.walled {
        // the real path: claude's sandbox and node compare real paths, and a hook command through a link (a state folder
        // under /tmp, i.e. /private/tmp) failed to load wall.mjs, so the hook failed without blocking (16/12)
        let tools = tools_dir().canonicalize().map_err(|e| format!("cartella degli strumenti del muro {}: {e}", tools_dir().display()))?;
        let sc = scope.as_ref().ok_or("turno murato senza cartelle")?;
        let gcfg = guest_cfg.clone().ok_or("turno murato senza configurazione isolata")?;
        std::fs::create_dir_all(gcfg.join("tmp")).map_err(|e| format!("configurazione del gruppo: {e}"))?;
        // il sandbox confronta percorsi veri: /var → /private/var, e un collegamento nel percorso del servizio non deve
        // far cadere le regole (la configurazione di claude negata a claude stesso)
        let gcfg = gcfg.canonicalize().map_err(|e| format!("configurazione del gruppo: {e}"))?;
        // la cartella del giro la crea chi lancia il giro: qui solo il suo percorso vero, dalla cartella madre
        let dir = match (dir.parent(), dir.file_name()) {
            (Some(p), Some(n)) => {
                std::fs::create_dir_all(p).map_err(|e| format!("cartella dei giri: {e}"))?;
                p.canonicalize().map_err(|e| format!("cartella dei giri: {e}"))?.join(n)
            }
            _ => return Err("cartella del giro senza nome".into()),
        };
        // claude murato non apre il Portachiavi: parla col proxy degli account su 127.0.0.1, che mette lui la chiave
        let accounts = accounts_port().ok_or("turno ospite rifiutato: serve ANTHROPIC_BASE_URL verso il proxy degli account su 127.0.0.1")?;
        // i profili di questo giro: quello di claude (lo scrive il ponte, che conosce le sue porte) e il segno per
        // ritrovarne i processi a fine giro
        let profile = dir.join("claude.sb");
        // fuori dalla cartella del giro: chi la toglie (`forget`) la toglie subito, e il segno serve ancora a ritrovare i processi
        let mark = dir.parent().and_then(Path::parent).unwrap_or(&dir).join("guest-marks").join(format!("sandbox-{}", crate::compat::uuid()));
        let claude_real = Path::new(&claude).canonicalize().map_err(|e| format!("{claude}: {e}"))?;
        // i profili dei turni già chiusi: il ponte toglie il suo alla fine, questo prende quelli di un ponte morto male
        sweep_wall_profiles(home);
        // git e gh nel muro passano dal ponte, che tiene il token fuori dal sandbox; vive quanto il turno (lo tiene il
        // sorvegliante del giro, non il servizio: un riavvio non lo spegne a metà turno). Il ponte esegue anche i comandi
        // Bash dell'ospite, nel loro sandbox (claude, già in un sandbox, non ne può aprire un secondo)
        // il ponte manda solo nella chat di questo turno: la fissa qui, l'ospite non la può cambiare
        let env = |k: &str, v: &str| (k.to_string(), v.to_string());
        bridge = Some(crate::detach_run::Proc {
            program: "node".into(),
            args: vec![tools.join("bridge.mjs").display().to_string(), home.display().to_string()],
            env: vec![
                env("JARVIS_CHANNELS_BIN", &exe()),
                env("JARVIS_TURN_ID", &t.id.to_string()),
                env("JARVIS_TURN_CHANNEL", t.channel),
                env("JARVIS_TURN_CHAT", t.chat),
                env("JARVIS_TURN_THREAD", t.thread.unwrap_or("")),
                // per Acme il ponte agisce come chi ha scritto: mittente e tipo di chat li fissa il motore, mai l'ospite
                env("JARVIS_TURN_SENDER", t.meta.acting_sender()),
                env("JARVIS_TURN_TYPE", t.chat_type),
                env("JARVIS_EGRESS_ALLOW", &cfg.guest_domains.join(",")),
                // `send --file` e i comandi Bash: solo le cartelle del turno e i suoi allegati
                env("JARVIS_GUEST_DIRS", &lines(&sc.dirs)),
                env("JARVIS_GUEST_FILES", &lines(&sc.files)),
                env("JARVIS_CLAUDE_PROFILE", &profile.display().to_string()),
                env("JARVIS_CLAUDE_OWN", &gcfg.display().to_string()),
                env("JARVIS_CLAUDE_EXEC", &claude_real.display().to_string()),
                env("JARVIS_CLAUDE_READ", &tools.display().to_string()),
                env("JARVIS_ACCOUNTS_PORT", &accounts.to_string()),
                env("JARVIS_SANDBOX_MARK", &mark.display().to_string()),
            ],
            cwd: None,
            secret_env: Vec::new(),
            env_clear: false,
        });
        // l'indirizzo del ponte lo conosce solo il sorvegliante, che lo mette al posto del segnaposto
        // `|| exit 2`: a hook that fails in any other way (node or wall.mjs that does not load) does not block, and the tool
        // would run unchecked; exit 2 is Claude Code's «deny». wall.mjs itself always ends with 0
        let hook = [String::from("node"), tools.join("wall.mjs").display().to_string(), "v3".into(), crate::detach_run::BRIDGE_URL.to_string()]
            .iter().map(|a| shell_quote(a)).collect::<Vec<_>>().join(" ") + " || exit 2";
        settings["hooks"] = json!({"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": hook}]}]});
        reap_mark = Some(mark.display().to_string());
        if !tokens.is_empty() {
            mcp_file = Some((profile.with_file_name("mcp.json"), mcp.clone()));
        }
        sandbox_profile = Some((profile, claude_real, gcfg));
    }
    let mut args: Vec<String> = ["-p", "--output-format", "json", "--model", &model(cfg, t.meta), "--dangerously-skip-permissions",
        "--setting-sources", "", "--no-chrome", "--strict-mcp-config"].iter().map(|a| a.to_string()).collect();
    // le skill (plugin locale verso ~/.claude/skills) solo fuori dal muro: Skill lì è negato, e ~/.claude il sandbox non lo apre
    if !t.meta.walled {
        args.extend(["--plugin-dir".to_string(), plugin.display().to_string()]);
    }
    args.extend(["--effort".into(), cfg.effort.clone()]);
    args.extend([if plan.resume { "--resume" } else { "--session-id" }.to_string(), plan.id.clone()]);
    if t.meta.walled {
        args.extend(["--max-budget-usd".into(), format!("{:.2}", cfg.guest_budget_usd)]);
    }
    // nessun MCP, salvo i server della regola del gruppo (`mcp_config`): da un gruppo si leggerebbero le chat degli altri
    let mcp_arg = match &mcp_file {
        Some((f, _)) => f.display().to_string(),
        None if tokens.is_empty() => mcp,
        // un gettone senza il sandbox che apre il file del giro (fuori da macOS): niente server con gettone
        None => return Err("server MCP con gettone senza sandbox: il gettone resterebbe negli argomenti".into()),
    };
    args.extend(["--mcp-config".into(), mcp_arg, "--settings".into(), settings.to_string()]);
    // il Bash dell'agente eredita il turno: `send` sa a quale chat rispondere (03/11: senza, gli ospiti restavano senza risposta)
    let env = [("JARVIS_TURN_ID", t.id.to_string()), ("JARVIS_TURN_CHANNEL", t.channel.into()), ("JARVIS_TURN_CHAT", t.chat.into()), ("JARVIS_TURN_THREAD", t.thread.unwrap_or("").into()),
        ("JARVIS_ORIGIN_TOPIC_ID", origin_topic_id(&home, t.key, t.meta.owner, t.chat_type)),
        // l'hook wall.mjs eredita l'ambiente di claude: ammette `mcp__<nome>__*` solo per questi nomi. Sempre impostata,
        // anche vuota, così un valore rimasto nell'ambiente del servizio non apre niente
        ("JARVIS_WALL_MCP", mcp_names.clone())]
        .into_iter().map(|(k, v)| (k.to_string(), v)).collect::<Vec<_>>();
    let mut env = [env, wall_env(t.meta.walled), wall_mcp_env(t.meta.walled, !mcp_names.is_empty())].concat();
    // l'hook wall.mjs eredita l'ambiente di claude: le cartelle e gli allegati del turno li fissa il motore, non l'ospite
    if let Some(sc) = &scope {
        env.push(("JARVIS_GUEST_DIRS".into(), lines(&sc.dirs)));
        env.push(("JARVIS_GUEST_FILES".into(), lines(&sc.files)));
        // il percorso del binario (non un segreto): l'hook lo riporta allo shim se l'ospite lo cita
        env.push(("JARVIS_CHANNELS_BIN".into(), exe()));
    }
    let cwd = scope.as_ref().map_or(ws.clone(), |sc| sc.work.clone());
    // nel muro claude gira tutto in sandbox-exec, con un ambiente a elenco: vedi `walled_claude_env`. sandbox-exec c'è
    // solo su macOS: altrove un turno murato arriva qui solo con JC_ALLOW_UNCONFINED_GUESTS (`guest_refusal`), e lì
    // claude parte diretto, con lo stesso ambiente a elenco (CI su Linux: «sandbox-exec: No such file»)
    let (program, args, env, env_clear) = match (&sandbox_profile, &scope) {
        (Some((profile, real, g)), Some(sc)) => {
            let env = [walled_claude_env(&sc.work, g, profile.parent().unwrap_or(&dir)), env].concat();
            if cfg!(target_os = "macos") {
                let full = [vec!["-f".to_string(), profile.display().to_string(), real.display().to_string()], args].concat();
                ("/usr/bin/sandbox-exec".to_string(), full, env, true)
            } else {
                (real.display().to_string(), args, env, true)
            }
        }
        _ => (claude, args, env, false),
    };
    let spec = crate::detach_run::Spec {
        main: crate::detach_run::Proc { program, args, env, cwd: Some(cwd.display().to_string()), secret_env: Vec::new(), env_clear },
        bridge,
        reap_mark,
    };
    // il giro gira staccato dal servizio, con ingresso e uscita su file: un riavvio a metà non lo ferma, e il servizio
    // nuovo si riaggancia (sopra). La voce in inflight.json c'è prima che il giro parta
    // durante un ritorno a un binario di prima il turno non parte (resta in coda e lo prende chi riparte); un giro in più
    // sì, e il ritorno lo aspetta. La cartella c'è prima del controllo: chi lo passa, `staccati` lo vede
    crate::detach_run::claim(&home.join("runs"), &dir, follow.is_none()).await;
    if let Some((f, text)) = &mcp_file {
        crate::mcp_auth::write_private(f, text)?;
    }
    update_json(&inflight_file, |m: &mut HashMap<String, String>| {
        m.insert(key.clone(), plan.id.clone());
    });
    let started = crate::detach_run::Run::start(&dir, &spec, Some(text.as_bytes()));
    let out = match started {
        Ok(mut run) => run.wait().await,
        Err(e) => {
            drop_inflight(&inflight_file, &key, &dir);
            if let Some((f, _)) = &mcp_file {
                let _ = std::fs::remove_file(f);
            }
            return Err(format!("motore non avviato: {e}"));
        }
    };
    // il gettone del giro non resta sul disco oltre il giro
    if let Some((f, _)) = &mcp_file {
        let _ = std::fs::remove_file(f);
    }
    match complete(&out) {
        Some(res) => {
            report_usage(cfg, t, &key, &res);
            close_cli(&sessions_file, t, &inflight_file, &key, follow, &dir, &res)
        }
        None => {
            // finito male (uscita che non è il JSON di claude): la voce non serve a nessuna ripresa
            drop_inflight(&inflight_file, &key, &dir);
            let why = format!("uscita {:?}: {}{}", out.code, String::from_utf8_lossy(&out.err), String::from_utf8_lossy(&out.out));
            // la sessione annotata non c'è più sul disco: `--resume` fallirebbe a ogni messaggio della chat (canale
            // Discord 100000000000000006, 12/11: tre ospiti senza risposta di fila). Si dimentica, e chi chiama rifà il
            // turno a sessione nuova
            if plan.resume && why.contains(NO_SESSION) {
                update_json(&sessions_file, |m: &mut HashMap<String, String>| {
                    if m.get(t.key) == Some(&plan.id) {
                        m.remove(t.key);
                    }
                });
                eprintln!("{}: sessione {} sparita dal disco, si riparte con una nuova", t.key, plan.id);
            }
            Err(why)
        }
    }
}

/// La chiave del giro: il turno; il turno più l'impronta del testo per un giro in più (due giri dello stesso turno, per
/// due lavori in background, non si confondono); il turno con `!nuova` per la ripresa a sessione nuova dopo il tetto di
/// spesa, che è un giro diverso dal primo: con la stessa chiave un riavvio lo scambiava per il primo, che finiva di nuovo
/// sul tetto, e partiva un terzo giro pagato (09/11, revisione).
pub fn inflight_key(id: i64, follow: Option<&str>, fresh: bool) -> String {
    match follow {
        None if fresh => format!("{id}!nuova"),
        None => id.to_string(),
        Some(f) => format!("{id}+{:016x}", crate::detach_run::fnv1a(f.as_bytes())),
    }
}

/// La cartella del giro staccato di una chiave.
pub fn run_dir(home: &Path, key: &str) -> PathBuf {
    home.join("runs").join(format!("turno-{key}"))
}

/// Il numero del turno di una cartella di giro (`turno-<id>`, `turno-<id>+…`, `turno-<id>!nuova`).
pub fn run_turn(dir: &Path) -> Option<i64> {
    let name = dir.file_name()?.to_str()?.strip_prefix("turno-")?;
    name.split(['+', '!']).next()?.parse().ok()
}

/// L'uscita di claude è il suo JSON intero; altro (vuota, a metà) vuol dire che il giro non è finito bene.
fn complete(out: &crate::detach_run::Outcome) -> Option<Value> {
    serde_json::from_slice::<Value>(&out.out).ok().filter(Value::is_object)
}

fn drop_inflight(file: &Path, key: &str, dir: &Path) {
    update_json(file, |m: &mut HashMap<String, String>| {
        m.remove(key);
    });
    crate::detach_run::forget(dir);
}

/// Il giro ha dato il suo esito. La voce di un turno resta finché il turno non è chiuso (`turn_closed`): un riavvio fra
/// la fine del giro e la consegna rilegge l'uscita da file invece di rifare il giro. Un giro in più si chiude subito.
fn close_cli(sessions_file: &Path, t: &Turn<'_>, inflight_file: &Path, key: &str, follow: Option<&str>, dir: &Path, res: &Value) -> Result<String, String> {
    // l'inizio del giro, prima che la cartella sparisca: serve a leggere i testi di questo giro e non di quelli prima
    let since = std::fs::metadata(dir.join("spec.json")).and_then(|m| m.modified()).ok()
        .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64);
    if follow.is_some() {
        drop_inflight(inflight_file, key, dir);
    }
    // sul tetto la sessione vecchia resta annotata: la ripresa a sessione nuova ne legge le ultime battute
    if let Some(s) = res["session_id"].as_str().filter(|_| res["subtype"] != "error_max_budget_usd") {
        update_json(sessions_file, |m: &mut HashMap<String, String>| {
            m.insert(t.key.to_string(), s.to_string());
        });
    }
    let out = cli_outcome(res)?;
    // nel muro il testo finale serve solo a passare il lavoro a Jarvis, e `result` è l'ultimo testo del giro: se un lavoro in
    // background sveglia la sessione dopo il `PER JARVIS:`, l'ultimo testo è un altro e il passaggio sparisce (16/11, turno
    // 993719: Marta ha dato l'ok, il muro gli ha scritto «procedo» e non è partito niente)
    match (t.meta.walled, res["session_id"].as_str(), since) {
        (true, Some(sid), Some(since)) => {
            let file = transcript_file(sid);
            let transcript = file.and_then(|f| std::fs::read_to_string(f).ok()).unwrap_or_default();
            Ok(with_earlier_handoffs(&out, &transcript, since))
        }
        _ => Ok(out),
    }
}

/// Il testo finale più i `PER JARVIS:` scritti dall'agente in risposte precedenti dello stesso giro (da `since_ms`).
/// Un finale che ha già il suo `PER JARVIS:` vale da solo: l'agente l'ha riscritto, e i precedenti farebbero doppio lavoro.
pub fn with_earlier_handoffs(result: &str, transcript: &str, since_ms: i64) -> String {
    let mut out = result.to_string();
    if crate::turn::jarvis_request(result).is_some() {
        return out;
    }
    for line in transcript.lines().filter(|l| l.contains("PER JARVIS:")) {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if v["type"] != "assistant" || crate::launch::instant(&v["timestamp"]).is_none_or(|t| t < since_ms) {
            continue;
        }
        for text in v["message"]["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()) {
            if let Some(job) = crate::turn::jarvis_request(text)
                && !crate::turn::jarvis_request(&out).is_some_and(|have| have.contains(&job))
            {
                out = format!("{}\n\nPER JARVIS: {job}", out.trim_end());
            }
        }
    }
    out
}

/// Il turno è chiuso (consegnato o fallito): il suo giro nel muro, e la ripresa a sessione nuova, non servono più a
/// nessuna ripresa. I giri in più li chiude chi li ha chiesti, a giro finito (`close_cli`).
pub fn turn_closed(home: &Path, id: i64) {
    let file = home.join("inflight.json");
    for key in [id.to_string(), format!("{id}!nuova")] {
        let dir = run_dir(home, &key);
        if dir.exists() || file.exists() {
            drop_inflight(&file, &key, &dir);
        }
    }
}

/// All'avvio: le voci di `inflight.json` e le cartelle dei giri che nessuno riprenderà più. `wanted` dice se il turno di
/// una voce ha ancora un giro da fare (turno in coda, passi dopo la chiusura, giro in più di un lavoro). Un giro ancora
/// vivo non si tocca. Senza, le cartelle dei giri interrotti restavano per sempre (09/11, revisione).
/// `other` dice delle cartelle che non sono di un turno (quelle dei cron, tenute da un giro ancora aperto).
pub fn sweep_runs(home: &Path, wanted: impl Fn(i64) -> bool, other: impl Fn(&Path) -> bool) -> usize {
    let file = home.join("inflight.json");
    let keys: Vec<String> = read_json::<HashMap<String, String>>(&file).into_keys().collect();
    let stale: Vec<String> = keys
        .into_iter()
        .filter(|k| k.split(['+', '!']).next().and_then(|n| n.parse().ok()).is_some_and(|id| !wanted(id)))
        .filter(|k| !crate::detach_run::alive(&run_dir(home, k)))
        .collect();
    if !stale.is_empty() {
        update_json(&file, |m: &mut HashMap<String, String>| {
            for k in &stale {
                m.remove(k);
            }
        });
    }
    crate::detach_run::sweep(&home.join("runs"), |d| match run_turn(d) {
        Some(id) => wanted(id),
        None => other(d),
    })
}

/// Come gira `claude -p` per un turno: con quale sessione, e se riprende un turno interrotto.
#[derive(Debug, PartialEq)]
pub struct CliSession {
    pub id: String,
    // --resume (la sessione c'è già) o --session-id (la si crea con questo id)
    pub resume: bool,
    // il turno era già partito prima di un riavvio e la sua sessione ha la traccia: si riprende, non si rifà
    pub resumed: bool,
}

/// L'id della sessione si fissa PRIMA del turno e si annota in `inflight.json`: prima lo si sapeva solo a turno finito,
/// e un riavvio a metà faceva ricominciare da capo l'ospite (strumenti rifatti, messaggi doppi).
pub fn cli_session(previous: Option<&str>, interrupted: Option<&str>, fresh: &str, transcript: impl Fn(&str) -> bool) -> CliSession {
    if let Some(id) = interrupted.filter(|id| transcript(id)) {
        return CliSession { id: id.into(), resume: true, resumed: true };
    }
    match previous {
        Some(id) => CliSession { id: id.into(), resume: true, resumed: false },
        // interrotto prima di scrivere qualcosa: si rifà da capo con lo stesso id
        None => CliSession { id: interrupted.unwrap_or(fresh).into(), resume: false, resumed: false },
    }
}

fn transcript_exists(sid: &str) -> bool {
    transcript_file(sid).is_some()
}

/// Il messaggio per riprendere un turno interrotto: porta anche quello di partenza, se il riavvio è caduto prima che entrasse.
pub fn resume_message(t: &Turn) -> String {
    format!(
        "{}\n\n<ripresa>\nIl servizio si è riavviato mentre lavoravi a questo turno. Riprendi da dove eri: non rifare ciò che è già fatto, e ciò che hai già mandato con `send` è già arrivato. Se non avevi ancora cominciato, rispondi ora al messaggio qui sotto.\n</ripresa>\n\n<messaggio da=\"{}\">\n{}\n</messaggio>",
        turn_context(t),
        sender_label(t.meta),
        t.text
    )
}

/// Il messaggio cortese quando un turno degli ospiti supera il tetto di spesa.
const BUDGET_STOP_DEFAULT: &str = "⚠️ Mi fermo qui: questo lavoro ha superato il tetto di spesa di un turno. Se serve davvero, lo chiedo al proprietario.";
pub fn budget_stop() -> &'static str {
    crate::texts::rule("budget-stop", BUDGET_STOP_DEFAULT)
}

/// L'esito di `claude -p --output-format json`: il tetto superato è una risposta cortese, non un guasto.
pub fn cli_outcome(res: &Value) -> Result<String, String> {
    if res["subtype"] == "error_max_budget_usd" {
        return Ok(budget_stop().into());
    }
    if res["is_error"] == true {
        return Err(format!("errore di Claude: {}", res["result"].as_str().unwrap_or("")));
    }
    Ok(res["result"].as_str().unwrap_or("").to_string())
}

/// I profili stretti del muro (`wall-<porta>.sb`, e i `.tmp` di una scrittura a metà) che nessun turno usa più: li scrive
/// wall.mjs alla prima Bash di un turno, accanto a `wall.sb`, e restavano per sempre (13/11: 358 file, 232 più vecchi di un
/// giorno). Un profilo è vivo finché c'è il ponte del suo turno, che tiene `gh/send-<porta>.url` dalla partenza alla fine e
/// lo scrive prima che il profilo possa nascere: senza quel file il profilo è orfano. Torna quanti ne ha tolti.
pub fn sweep_wall_profiles(home: &Path) -> usize {
    let mut gone = 0;
    for e in std::fs::read_dir(home).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let Some((port, kind)) = name.strip_prefix("wall-").and_then(|r| r.split_once('.')) else { continue };
        if !(kind == "mark" || kind.starts_with("sb")) || port.is_empty() || !port.chars().all(|c| c.is_ascii_digit()) || home.join("gh").join(format!("send-{port}.url")).exists() {
            continue;
        }
        // a turn whose bridge is gone without its own end (stopped at the deadline, killed): what it left running in its
        // sandbox goes here (`wall_reap`), and the two files with it
        if kind == "mark" {
            crate::wall_reap::reap(home, port);
            continue;
        }
        if std::fs::remove_file(e.path()).is_ok() {
            gone += 1;
        }
    }
    gone
}

/// La configurazione isolata di Claude Code per un gruppo murato (CLAUDE_CONFIG_DIR): sessioni, file temporanei e stato
/// di claude, una per gruppo, fuori dalle cartelle che l'ospite raggiunge da Bash.
pub fn guest_claude_dir(home: &Path, channel: &str, chat: &str) -> PathBuf {
    let name = guest_dir(home, channel, chat).file_name().map(|n| n.to_os_string()).unwrap_or_default();
    home.join("guest-claude").join(name)
}

fn transcript_in(projects: &Path, sid: &str) -> bool {
    std::fs::read_dir(projects).into_iter().flatten().flatten().any(|d| d.path().join(format!("{sid}.jsonl")).exists())
}

/// La porta del proxy degli account (ANTHROPIC_BASE_URL del servizio), se è su 127.0.0.1 o localhost.
fn accounts_port() -> Option<u16> {
    let raw = std::env::var("ANTHROPIC_BASE_URL").ok()?;
    let rest = raw.strip_prefix("http://")?;
    let hostport = rest.split('/').next()?;
    let (host, port) = hostport.rsplit_once(':')?;
    (host == "127.0.0.1" || host == "localhost").then_some(())?;
    port.parse().ok()
}

/// L'ambiente intero del claude murato, a elenco: nessuna variabile del servizio (token, identità git, segreti) passa.
/// - HOME è la configurazione del gruppo, ZDOTDIR una cartella vuota del giro: la shell di claude non legge file che
///   l'ospite scrive (un .zshrc nella cartella di lavoro girerebbe nel sandbox di claude, più largo di quello del Bash);
/// - GIT_DIR inesistente: claude non esegue git sulla cartella dell'ospite (un core.fsmonitor lì è un comando), e il
///   prompt non porta più «Git user: <proprietario>»;
/// - la rete di claude (WebFetch, server MCP) esce dal proxy del ponte, che apre solo indirizzi pubblici;
/// - ANTHROPIC_API_KEY è un segnaposto, non un token: la chiave vera la mette il proxy degli account.
pub fn walled_claude_env(work: &Path, cfg_dir: &Path, run: &Path) -> Vec<(String, String)> {
    // non serve che esista: zsh non ci trova niente da leggere
    let zdot = run.join("zdot");
    let tmp = cfg_dir.join("tmp").display().to_string();
    let base = std::env::var("ANTHROPIC_BASE_URL").unwrap_or_default();
    let proxy = crate::detach_run::BRIDGE_PROXY;
    let _ = work;
    [
        ("HOME", cfg_dir.display().to_string()),
        ("ZDOTDIR", zdot.display().to_string()),
        ("SHELL", "/bin/zsh".into()),
        ("PATH", walled_path()),
        ("LANG", "en_US.UTF-8".into()),
        ("TMPDIR", tmp.clone()),
        ("CLAUDE_CODE_TMPDIR", tmp),
        ("CLAUDE_CONFIG_DIR", cfg_dir.display().to_string()),
        ("ANTHROPIC_BASE_URL", base),
        ("ANTHROPIC_API_KEY", "jarvis-walled-turn".into()),
        // il ponte del turno (lo conosce già l'hook): i comandi Bash passano da lì
        ("JARVIS_BRIDGE_URL", crate::detach_run::BRIDGE_URL.into()),
        ("HTTPS_PROXY", proxy.into()),
        ("HTTP_PROXY", proxy.into()),
        ("NO_PROXY", "127.0.0.1,localhost".into()),
        ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1".into()),
        ("GIT_DIR", "/nonexistent/jarvis-walled".into()),
        ("GIT_CONFIG_GLOBAL", "/dev/null".into()),
        ("GIT_CONFIG_NOSYSTEM", "1".into()),
        ("OPENSSL_CONF", "/private/etc/ssl/openssl.cnf".into()),
        ("SSL_CERT_FILE", "/private/etc/ssl/cert.pem".into()),
    ].into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

/// Il PATH del claude murato. Su macOS fisso: il sandbox di claude legge quelle cartelle. Altrove (solo con
/// JC_ALLOW_UNCONFINED_GUESTS, niente sandbox) anche la cartella del `node` del servizio, che l'hook del muro chiama per
/// nome: in CI node non sta in /usr/bin.
fn walled_path() -> String {
    const SYSTEM: &str = "/usr/bin:/bin:/usr/sbin:/sbin";
    if cfg!(target_os = "macos") {
        return format!("/opt/homebrew/bin:{SYSTEM}");
    }
    let node = which("node").and_then(|n| Path::new(&n).parent().map(|d| d.display().to_string()));
    [node.as_deref(), Some("/usr/local/bin"), Some(SYSTEM)].into_iter().flatten().collect::<Vec<_>>().join(":")
}

/// Dove sta il codice che gira fuori dal muro: gli strumenti del muro, il binario, group-guard (la policy configurata).
/// Le `paths` di un gruppo non ci possono entrare (`path_refusal`); la cartella del servizio la aggiunge `guest_scope`.
fn outside_code(cfg: &EngineCfg) -> Vec<PathBuf> {
    let mut out = vec![tools_dir()];
    out.extend(std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)));
    out.extend(cfg.policy.as_deref().map(exp).and_then(|p| p.parent().map(Path::to_path_buf)));
    out
}

/// wall.mjs e bridge.mjs stanno accanto al binario installato, o in tools/ del repo.
/// In service they sit in `tools/` next to the binary, a folder that holds only them (`cutover.sh install`): claude
/// behind the wall reads the tools folder, and the binary's own folder is the state folder (whatsapp.db, config.json,
/// service.env, the other groups). An older install left them next to the binary: still found, so `tools_refusal`
/// can refuse the guest turn instead of the engine silently picking the repository's copy.
pub fn tools_dir() -> PathBuf {
    if let Ok(d) = crate::envvar::var("JARVIS_CHANNELS_TOOLS") {
        return PathBuf::from(d);
    }
    let exe_dir = std::env::current_exe().ok().and_then(|e| e.parent().map(|d| d.to_path_buf())).unwrap_or_default();
    for d in [exe_dir.join("tools"), exe_dir] {
        if d.join("wall.mjs").exists() {
            return d;
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tools")
}

/// A guest turn opens the tools folder to claude for reading (`JARVIS_CLAUDE_READ`): one that is, or contains, the state
/// folder would hand claude whatsapp.db, channels.sqlite, config.json, service.env and the other groups' folders (15/12,
/// tools copied next to the binary in the state folder). Such a turn does not start.
pub fn tools_refusal(home: &Path, tools: &Path) -> Option<String> {
    let (Ok(h), Ok(t)) = (home.canonicalize(), tools.canonicalize()) else {
        return Some(format!("turno ospite rifiutato: cartella degli strumenti del muro {} non trovata", tools.display()));
    };
    h.starts_with(&t).then(|| format!("turno ospite rifiutato: la cartella degli strumenti del muro ({}) contiene la cartella di stato ({}) e claude murato la leggerebbe; gli strumenti vanno in <stato>/tools (tools/cutover.sh install)", t.display(), h.display()))
}

fn which(bin: &str) -> Option<String> {
    std::env::var("PATH").ok()?.split(':').map(|d| Path::new(d).join(bin)).find(|p| p.is_file()).map(|p| p.display().to_string())
}

fn shell_quote(s: &str) -> String {
    if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_./:=@".contains(c)) {
        s.to_string()
    } else {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

#[cfg(test)]
pub(crate) mod tests {
    /// Il `--mcp-config` del muro: vuoto come sempre senza server; con la regola solo server http su https, con nomi
    /// che non confondono il prefisso `mcp__<nome>__` di wall.mjs.
    #[test]
    fn mcp_config_is_empty_by_default_and_takes_only_https_servers() {
        use crate::rules::McpServer;
        use std::collections::BTreeMap;
        let none = BTreeMap::new();
        assert_eq!(mcp_config(&BTreeMap::new(), &none).unwrap(), ("{\"mcpServers\": {}}".to_string(), String::new()));
        let http = |url: &str| McpServer { kind: "http".into(), url: url.into(), oauth: None };
        let two = BTreeMap::from([("crm".to_string(), http("https://a.example/mcp")), ("b-2".to_string(), http("https://b.example/mcp"))]);
        let (cfg, names) = mcp_config(&two, &none).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&cfg).unwrap(), json!({"mcpServers": {"crm": {"type": "http", "url": "https://a.example/mcp"}, "b-2": {"type": "http", "url": "https://b.example/mcp"}}}));
        assert_eq!(names, "b-2,crm");
        for (name, server) in [("a__b", http("https://x.example/")), ("_a", http("https://x.example/")), ("a,b", http("https://x.example/")), ("", http("https://x.example/")),
            ("crm", http("http://x.example/")), ("crm", http("https://")), ("crm", McpServer { kind: "stdio".into(), url: "https://x.example/".into(), oauth: None }),
            ("crm", McpServer { oauth: Some("../x".into()), ..http("https://x.example/") })] {
            assert!(mcp_config(&BTreeMap::from([(name.to_string(), server.clone())]), &none).is_err(), "{name} {server:?}");
        }
        // with OAuth: the header carries the token of the turn; without a ready token the config is refused
        let crm = BTreeMap::from([("crm".to_string(), McpServer { oauth: Some("crm-collaudo".into()), ..http("https://a.example/mcp") })]);
        assert!(mcp_config(&crm, &none).is_err());
        let (cfg, names) = mcp_config(&crm, &BTreeMap::from([("crm".to_string(), "tok".to_string())])).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&cfg).unwrap(), json!({"mcpServers": {"crm": {"type": "http", "url": "https://a.example/mcp", "headers": {"Authorization": "Bearer tok"}}}}));
        assert_eq!(names, "crm");
    }

    /// Le `paths` di un gruppo: mai dove gira codice fuori dal muro né dove stanno le configurazioni (14/12, il 904 di
    /// prova apriva group-guard, che il ponte importava: l'ospite poteva riscriverlo e farlo girare fuori).
    #[test]
    fn group_paths_refuse_code_run_outside_the_wall_and_private_config() {
        let h = Path::new("/Users/u");
        let protected = [PathBuf::from("/Users/u/Projects/Jarvis/group-guard"), PathBuf::from("/Users/u/Library/Application Support/jc"), PathBuf::from("/Users/u/src/channels/tools")];
        for bad in ["/Users/u", "/Users", "/", "/opt/homebrew", "/tmp/x", "/Users/u/.claude", "/Users/u/.claude/skills", "/Users/u/.topics/agents", "/Users/u/.local/share",
            "/Users/u/Library/Preferences", "/Users/u/Projects", "/Users/u/Projects/Jarvis", "/Users/u/Projects/Jarvis/group-guard", "/Users/u/Projects/Jarvis/group-guard/bin",
            "/Users/u/src", "/Users/u/src/channels/tools/x"] {
            assert!(path_refusal(Path::new(bad), h, &protected).is_some(), "{bad} doveva essere rifiutata");
        }
        for ok in ["/Users/u/Projects/Clienti/gestionale", "/Users/u/Projects/Jarvis/viaggi", "/Users/u/Documents/condivisa"] {
            assert_eq!(path_refusal(Path::new(ok), h, &protected), None, "{ok}");
        }
    }

    /// La ricerca degli strumenti si spegne solo nei turni murati con server MCP.
    #[test]
    fn wall_mcp_env_only_for_walled_turns_with_servers() {
        assert_eq!(wall_mcp_env(true, true), vec![("ENABLE_TOOL_SEARCH".to_string(), "false".to_string())]);
        assert!(wall_mcp_env(true, false).is_empty());
        assert!(wall_mcp_env(false, true).is_empty(), "il proprietario resta com'è");
    }

    #[test]
    fn wall_env_only_for_walled_turns() {
        let env = wall_env(true);
        assert!(env.contains(&("CLAUDE_CODE_DISABLE_FILE_MENTIONS".to_string(), "1".to_string())));
        // without it the owner's git identity and the commits of the agent's home reached every guest prompt (14/12)
        assert!(env.contains(&("CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS".to_string(), "1".to_string())));
        assert!(wall_env(false).is_empty());
    }

    #[test]
    fn guest_claude_needs_2_1_299() {
        let min = MIN_CLAUDE_FOR_GUESTS;
        assert!(version_at_least("2.1.339 (Claude Code)", min));
        assert!(version_at_least("2.1.299 (Claude Code)", min));
        assert!(version_at_least("3.0.0", min));
        assert!(!version_at_least("2.1.298 (Claude Code)", min));
        assert!(!version_at_least("1.9.999", min));
        // unreadable output fails closed
        for bad in ["", "Claude Code", "2.1", "2.1.x", "{\"result\":\"fatto\"}"] {
            assert!(!version_at_least(bad, min), "{bad}");
        }
    }
    /// The refusal is wired into the real entry point, before anything is spawned (Linux and other systems without a wall).
    #[cfg(not(target_os = "macos"))]
    #[tokio::test]
    async fn cli_refuses_a_guest_turn_without_a_wall() {
        let cfg: EngineCfg = serde_json::from_value(json!({"agents": {"main": {"workspace": "/nonexistent"}}})).unwrap();
        let m = Meta { walled: true, sender_id: "x".into(), ..Default::default() };
        let t = Turn { id: 1, key: "k-guest", channel: "whatsapp", chat: "g", thread: None, chat_type: "group", text: "ciao", meta: &m };
        let home = std::env::temp_dir().join(format!("jc-guest-refuse-{}", std::process::id()));
        std::fs::create_dir_all(&home).unwrap();
        let r = cli(&home, &cfg, &t, None, false).await;
        std::fs::remove_dir_all(&home).ok();
        assert!(r.is_err_and(|e| e.contains("rifiutato")));
    }

    /// Where no wall exists a guest turn is refused; an owner turn, macOS and a declared override are untouched.
    #[test]
    fn a_guest_turn_is_refused_where_nothing_confines_it() {
        assert!(guest_refusal(true, false, false).is_some());
        assert!(guest_refusal(true, true, false).is_none());
        assert!(guest_refusal(true, false, true).is_none());
        assert!(guest_refusal(false, false, false).is_none());
    }

    use super::*;

    /// Si archiviano solo le chat a cui nessuno tornerà: job `at` o spento, giro riuscito, nessuna domanda al proprietario.
    #[test]
    fn cron_chat_archive_decision() {
        let live = json!({"id": "j", "paused": false});
        let paused = json!({"id": "j", "paused": true});
        let off = json!({"id": "j", "enabled": false});
        // sì
        assert!(should_archive_cron_chat(true, Some(&live), false, "Fatto: 3 mail lette."), "at riuscito");
        assert!(should_archive_cron_chat(false, Some(&paused), false, "NO_REPLY"), "ricorrente messo in pausa");
        assert!(should_archive_cron_chat(false, None, false, "Fatto."), "job cancellato dopo il giro");
        assert!(should_archive_cron_chat(false, Some(&off), false, "Fatto."), "job spento");
        // no
        assert!(!should_archive_cron_chat(false, Some(&live), false, "Fatto."), "ricorrente vivo riusa la chat");
        assert!(!should_archive_cron_chat(true, Some(&live), false, "AUTOMATION_FAILED\nPostiz giù"), "giro fallito");
        assert!(!should_archive_cron_chat(true, Some(&live), true, "errore"), "turno in errore");
        assert!(!should_archive_cron_chat(true, None, false, "Bozza pronta.\nPER IL PROPRIETARIO: serve il tuo ok sulla mail"), "domanda aperta");
        assert!(!should_archive_cron_chat(true, None, false, "Ho messo la voce in «Ti aspetta» per la spesa."), "voce Ti aspetta");
    }

    /// Turno 993719: il `PER JARVIS:` sta in una risposta di mezzo, il finale (dopo un risveglio) è un altro testo.
    #[test]
    fn a_handoff_written_before_the_last_answer_still_reaches_jarvis() {
        let msg = |ts: &str, text: &str| json!({"type": "assistant", "timestamp": ts, "message": {"content": [{"type": "text", "text": text}]}}).to_string();
        let transcript = [
            msg("2026-11-15T09:00:00.000Z", "Vecchio giro.\n\nPER JARVIS: lavoro di ieri"),
            msg("2026-11-16T09:48:52.151Z", "Ho mandato la presa in carico.\n\nPER JARVIS: rileggi il canale e porta a termine l'ok di Marta"),
            msg("2026-11-16T09:58:37.472Z", "Nothing changes."),
        ].join("\n");
        let since = chrono::DateTime::parse_from_rfc3339("2026-11-16T09:46:20Z").unwrap().timestamp_millis();
        let out = with_earlier_handoffs("Nothing changes.", &transcript, since);
        assert_eq!(crate::turn::jarvis_request(&out).as_deref(), Some("rileggi il canale e porta a termine l'ok di Marta"));
        // il finale che ha il suo passaggio, anche riscritto, vale da solo
        let again = with_earlier_handoffs("Fatto.\n\nPER JARVIS: altro testo dello stesso lavoro", &transcript, since);
        assert_eq!(again.matches("PER JARVIS:").count(), 1);
    }

    /// A thread conversation hands its own Topics chat id to the card; a conversation without a chat hands nothing.
    #[test]
    fn origin_topic_id_follows_the_conversation_key() {
        let dir = std::env::temp_dir().join(format!("origin-topic-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("topics.json"), r#"{"discord:a:c1:t9":{"id":"topic-1","sessionKey":"k"}}"#).unwrap();
        assert_eq!(origin_topic_id(&dir, "discord:a:c1:t9", false, "group"), "topic-1");
        assert_eq!(origin_topic_id(&dir, "discord:a:c1:other", false, "group"), "");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// I guasti che Topics scrive come testo restano guasti; l'esito vero dell'agente che apre con ⚠️ o ❌ no.
    #[test]
    fn a_service_failure_is_told_apart_from_an_outcome_that_opens_with_a_warning_sign() {
        for t in [
            "⚠️ API 429: usage window exhausted, resets at 2026-11-05T09:00:00.064Z",
            "⚠️ API 400: Your credit balance is too low to access the Anthropic API.",
            "⚠️ AI service error (500). Please try again.",
            "⚠️ Rate limit reached. The AI service is temporarily overloaded. Please wait a moment and try again.",
            "⚠️ Turno interrotto: l'API di Claude non rispondeva più. Riprende da solo appena torna a rispondere.",
            "⚠ Turno interrotto",
            "⚠️ Nessuna risposta: il turno si è chiuso senza produrre niente.",
            "⚠️ Richiesta rifiutata dal modello, senza spiegazione.",
            "❌ Non riesco a rispondere: il servizio AI segnala credito finito.",
            "API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}",
            "⚠️ The model failed: credit balance too low, please try again",
        ] {
            assert!(service_failure(t), "{t}");
        }
        for t in [
            "❌ La copia dei siti si è interrotta: connessione persa col server. L'ho rilanciata, ti scrivo quando finisce.",
            "⚠️ Copia finita, ma 3 file erano bloccati e non sono stati copiati: ve li elenco qui sotto.",
            "❌ Non sono riuscito a scaricare il file: il sito non risponde. Riprovo tra un'ora.",
            "Copia finita.",
        ] {
            assert!(!service_failure(t), "{t}");
        }
    }

    /// 08/11, verifica del quinto giro: la regola diceva «rilancialo tu, una volta» senza `retry_of`, e nel flusso reale il
    /// rilancio non entrava mai nella catena del guasto.
    #[test]
    fn the_rule_on_a_failed_background_job_names_retry_of() {
        for explicit in [true, false] {
            let m = Meta { owner: true, explicit_send_only: explicit, ..Default::default() };
            let t = super::Turn { id: 1, key: "k", channel: "whatsapp", chat: "c", thread: None, chat_type: "group", text: "", meta: &m };
            let r = work_rules(&t, SHORT);
            assert!(r.contains("retry_of=<processId del lavoro fallito>"), "{r}");
        }
    }

    #[test]
    fn an_api_error_from_topics_is_a_failure_not_a_reply() {
        assert!(finish_text("⚠️ API 429: usage window exhausted, resets at 2026-11-08T09:00:00.064Z".into()).is_err());
        assert!(finish_text("⚠️ API 529: overloaded".into()).is_err());
    }

    /// 04/11, turno 300: «Riprende da solo entro pochi minuti» è il guasto di Topics, non la risposta al cliente.
    #[test]
    fn a_warning_or_cross_text_is_a_failure() {
        assert!(finish_text("⚠️ Turno interrotto: l'API di Claude non rispondeva più. Riprende da solo entro pochi minuti.".into()).is_err());
        assert!(finish_text("❌ Non riesco a rispondere ora".into()).is_err());
        assert!(finish_text("⚠ Turno interrotto".into()).is_err());
        assert_eq!(finish_text("Ciao ⚠️ occhio".into()).unwrap(), "Ciao ⚠️ occhio", "il simbolo conta solo in apertura");
    }

    /// cliente, 04/11: il turno chiuso da Topics con un motivo diverso da `done` è un guasto anche se ha del testo.
    #[test]
    fn a_message_not_ended_as_done_is_a_failure() {
        let msg = |reason: Value| json!({"content": "Ecco l'elenco che chiedevi", "partial": false, "endReason": reason});
        for r in ["error", "closed-outside", "stopped"] {
            assert!(finish_msg(&msg(json!(r))).is_err(), "{r}");
        }
        assert_eq!(finish_msg(&msg(json!("done"))).unwrap(), "Ecco l'elenco che chiedevi");
        // messaggi senza il campo (vecchi, o Topics che non lo scrive): valgono come finiti
        assert!(finish_msg(&msg(Value::Null)).is_ok());
        assert!(finish_msg(&json!({"content": "ciao"})).is_ok());
        // anche col nome della colonna
        assert!(finish_msg(&json!({"content": "ciao", "end_reason": "error"})).is_err());
    }

    /// 11-12/11, tre cron a data unica della migrazione dei siti: Topics scrive la causa vera (credito finito, Switchboard
    /// giù) solo nel blocco `error` e lascia nel testo l'ultima frase dell'agente. La causa sparita ha fatto rispondere
    /// «riprova tra qualche minuto» a un blocco di credito che la quota sapeva già trattare.
    #[test]
    fn a_failed_message_carries_the_cause_from_its_error_block() {
        let credit = "API 400: {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.\"},\"request_id\":\"req_011\"}";
        let m = json!({"content": "Ora prove e DNS per i 6 \"pronti\".", "partial": false, "endReason": "error",
            "blocks": [{"kind": "text", "text": "Ora prove e DNS per i 6 \"pronti\"."}, {"kind": "error", "text": credit}]});
        let why = finish_msg(&m).unwrap_err();
        assert!(crate::quota::is_quota_error(&why), "il credito finito è di quota: {why}");
        assert!(!passing_failure(&why), "la quota non si rifà a tempo: {why}");
        let down = "API unreachable at http://127.0.0.1:3336/v1/messages: Was there a typo in the url or port? (retried 27 times over 578s without success)";
        let m = json!({"content": "Ora sync finale, verifica e certificati per i sei.", "partial": false, "endReason": "error",
            "blocks": [{"kind": "error", "text": down}]});
        let why = finish_msg(&m).unwrap_err();
        assert!(is_unreachable(&why) && passing_failure(&why), "Switchboard giù passa: {why}");
        // senza un blocco d'errore vale come prima: l'ultimo testo dell'agente
        let why = finish_msg(&json!({"content": "Fatto a metà", "endReason": "error", "blocks": [{"kind": "text", "text": "Fatto a metà"}]})).unwrap_err();
        assert!(why.ends_with("Fatto a metà"), "{why}");
        // l'errore di uno strumento non è il guasto del turno
        let why = finish_msg(&json!({"content": "x", "endReason": "stopped", "blocks": [{"kind": "tool", "toolCall": {"error": "boom"}}]})).unwrap_err();
        assert!(is_stopped(&why) && !why.contains("boom"), "{why}");
    }

    /// La ripresa di un turno tagliato da un riavvio sta dopo il messaggio dell'utente che segue il taglio, non dopo l'avviso.
    #[test]
    fn the_continuation_of_a_cut_turn_is_the_answer_after_the_resent_message() {
        let u = |id: &str| json!({"id": id, "role": "user"});
        let a = |id: &str| json!({"id": id, "role": "assistant"});
        // taglio, avviso del riavvio, domanda rimandata, risposta
        assert_eq!(continuation_of(&[u("u1"), a("cut"), a("avviso"), u("u2"), a("risposta")], "cut").as_deref(), Some("risposta"));
        // Topics non ha ancora ripreso: l'avviso da solo non è la risposta
        assert_eq!(continuation_of(&[u("u1"), a("cut"), a("avviso")], "cut"), None);
        // la domanda è rimandata ma la risposta non è ancora comparsa
        assert_eq!(continuation_of(&[u("u1"), a("cut"), a("avviso"), u("u2")], "cut"), None);
        // taglio chiuso da un turno nuovo, senza avviso: la risposta dopo è del messaggio nuovo, non va mandata due volte
        assert_eq!(continuation_of(&[u("u1"), a("cut"), u("u2"), a("risposta")], "cut"), None);
        // il taglio non è fra gli ultimi messaggi
        assert_eq!(continuation_of(&[u("u1"), a("altro")], "cut"), None);
    }

    /// Un turno riciclato da Topics cambia messaggio: vale l'ultimo dell'assistente chiuso dopo l'inizio del turno.
    #[test]
    fn a_recycled_turn_ends_on_the_message_that_replaced_the_reply() {
        let start = chrono::DateTime::parse_from_rfc3339("2026-12-04T02:52:50Z").unwrap().timestamp_millis();
        let u = json!({"id": "u", "role": "user", "timestamp": "2026-12-04T02:53:03Z"});
        let new = json!({"id": "n", "role": "assistant", "endReason": "done", "timestamp": "2026-12-04T03:09:12.633Z", "content": ""});
        assert_eq!(replacement_of(&[u.clone(), new.clone()], start).and_then(|m| m["id"].as_str().map(str::to_string)).as_deref(), Some("n"));
        // ancora in corso: non è un sostituto
        let live = json!({"id": "l", "role": "assistant", "partial": true, "endReason": "done", "timestamp": "2026-12-04T03:09:12Z"});
        assert!(replacement_of(&[u.clone(), live], start).is_none());
        // la risposta del giro di ieri non è quella di oggi
        let old = json!({"id": "o", "role": "assistant", "endReason": "done", "timestamp": "2026-12-03T02:45:15Z"});
        assert!(replacement_of(&[old], start).is_none());
        // l'ultimo è la domanda: la risposta non c'è ancora
        assert!(replacement_of(&[new, u], start).is_none());
    }

    /// Quali guasti si rifanno: il riavvio di Topics chiude i turni «stopped», un account revocato resta revocato.
    #[test]
    fn only_a_passing_failure_is_worth_retrying() {
        assert!(passing_failure("Topics: turno chiuso come closed-outside: ⚠️ Risposta interrotta"));
        assert!(passing_failure("Topics: turno chiuso come stopped: ⚠️ Turno interrotto: il server si è riavviato"));
        assert!(passing_failure("Topics: ⚠️ API 529: overloaded"));
        assert!(passing_failure("Topics: HTTP 404 {}"));
        assert!(passing_failure("codice 1"));
        assert!(!passing_failure("scaduto"));
        assert!(!passing_failure("Topics: ⚠️ API 401: token has been revoked"));
        assert!(!passing_failure("Topics: ⚠️ API 429: usage window exhausted"));
        assert!(!passing_failure("Topics: HTTP 400 {}"));
        // 08/12, a client thread: retried three times on the same broken engine, each with «Riprendo da solo»
        assert!(!passing_failure("Topics: turno chiuso come error: Muse run failed: API error 402 [request_id=x]: Billing verification failed. (billing_error)"));
        // 06/11, turno 990692: un ospite fermo sulla settimana non riparte da solo al riavvio
        assert!(!passing_failure("errore di Claude: You've hit your weekly limit · resets Nov 11 at 5am (Europe/Rome)")); // tz-fixed: test
    }

    /// 03-04/12: Topics saturated promises to resume by itself, and the bridge
    /// polls instead of resending. The cap notice ends the promise.
    #[test]
    fn a_resume_promise_is_recognised_and_the_cap_is_not() {
        assert!(topics_resumes("Topics: turno chiuso come error: Turno interrotto: il limite di richieste dell'API è rimasto saturo per tutti i tentativi. Riprende da solo appena si libera."));
        assert!(topics_resumes("Topics: turno chiuso come error: Turno interrotto: il limite di richieste dell'API è esaurito fino alle 17:49 (finestra di utilizzo del piano). Riprende da solo dopo quell'ora."));
        assert!(topics_resumes("⚠️ Turno interrotto: il limite di richieste dell'API è esaurito, riprovo da solo."));
        assert!(topics_resumes("⚠️ Turno interrotto: il server si è riavviato. Riprendo da solo: non serve che tu faccia niente."));
        assert!(!topics_resumes("⚠️ Ripresa automatica sospesa: troppi tentativi, riprendi tu."));
        assert!(!topics_resumes("Topics: turno chiuso come error: ⚠️ API 529: overloaded"));
        assert!(!topics_resumes("Topics non risponde"));
    }

    /// The follow poll reads the newest assistant message at or after the hold:
    /// done delivers, the cap or another failure gives up, anything unfinished
    /// or still promising a resume keeps polling.
    #[test]
    fn follow_poll_decision() {
        let since = chrono::DateTime::parse_from_rfc3339("2026-12-04T08:00:00Z").unwrap().timestamp_millis();
        let old = "2026-12-04T07:59:00Z";
        let new = "2026-12-04T08:01:00Z";
        let msg = |role: &str, ts: &str, reason: Option<&str>, partial: bool, content: &str| {
            json!({"id": format!("{role}-{ts}"), "role": role, "timestamp": ts, "endReason": reason, "partial": partial, "content": content})
        };
        assert_eq!(follow_state(&[], since, 7), FollowState::Pending, "nothing yet");
        assert_eq!(follow_state(&[msg("assistant", old, Some("done"), false, "ieri")], since, 7), FollowState::Pending, "only older");
        let done = msg("assistant", new, Some("done"), false, "ecco la risposta");
        let ours = json!({"id": "u-ours", "role": "user", "timestamp": new, "clientMessageId": "channels-turn-7-abc", "content": "I sei?"});
        assert_eq!(follow_state(&[ours.clone(), done.clone()], since, 7), FollowState::Done(done), "newest done delivers");
        assert_eq!(follow_state(&[msg("assistant", new, Some("done"), true, "mezza")], since, 7), FollowState::Pending, "partial waits");
        assert_eq!(follow_state(&[msg("assistant", new, None, false, "scrive")], since, 7), FollowState::Pending, "in progress waits");
        assert_eq!(follow_state(&[msg("assistant", new, Some("cut-by-restart"), false, "taglio")], since, 7), FollowState::Pending, "Topics resumes the cut");
        let promise = json!({"id": "e1", "role": "assistant", "timestamp": new, "endReason": "error", "content": "fermo",
            "blocks": [{"kind": "error", "text": "Turno interrotto: il limite di richieste dell'API è rimasto saturo per tutti i tentativi. Riprende da solo appena si libera."}]});
        assert_eq!(follow_state(&[promise], since, 7), FollowState::Pending, "error with promise waits");
        let cap = msg("assistant", new, Some("error"), false, "⚠️ Ripresa automatica sospesa: troppi tentativi, riprendi tu.");
        assert!(matches!(follow_state(&[cap], since, 7), FollowState::GiveUp(t) if t.contains("Ripresa automatica sospesa")), "cap gives up");
        // the live shape: the cap notice is its own row with no endReason at all
        let live_cap = json!({"id": "c2", "role": "assistant", "timestamp": new, "content": "⚠️ Ripresa automatica sospesa: ho ripreso questo turno da capo 4 volte."});
        assert!(matches!(follow_state(&[ours.clone(), live_cap], since, 7), FollowState::GiveUp(t) if t.contains("Ripresa automatica sospesa")), "cap without endReason gives up");
        let other = msg("assistant", new, Some("error"), false, "boom");
        assert!(matches!(follow_state(&[other], since, 7), FollowState::GiveUp(t) if t.contains("boom")), "error without promise gives up");
        let snake = json!({"id": "s1", "role": "assistant", "timestamp": new, "end_reason": "done", "content": "fatto"});
        assert_eq!(follow_state(&[ours.clone(), snake.clone()], since, 7), FollowState::Done(snake), "snake case reason");
    }

    /// The chat is shared: Topics' answer counts only when the user message before it is this turn's, directly
    /// or as the resend (no client id) of one of its messages. Anyone else's exchange supersedes the turn.
    #[test]
    fn a_reply_written_for_another_turn_is_not_our_answer() {
        let since = chrono::DateTime::parse_from_rfc3339("2026-12-04T08:00:00Z").unwrap().timestamp_millis();
        let ts = "2026-12-04T08:01:00Z";
        let user = |id: Option<&str>, content: &str| {
            let mut m = json!({"id": format!("u-{content}"), "role": "user", "timestamp": ts, "content": content});
            if let Some(i) = id {
                m["clientMessageId"] = json!(i);
            }
            m
        };
        let reply = |content: &str| json!({"id": format!("a-{content}"), "role": "assistant", "timestamp": ts, "endReason": "done", "content": content});
        let promise = json!({"id": "e", "role": "assistant", "timestamp": ts, "endReason": "error", "content": "fermo",
            "blocks": [{"kind": "error", "text": "Turno interrotto: il limite di richieste dell'API è rimasto saturo per tutti i tentativi. Riprende da solo appena si libera."}]});
        // (a) our message, the saturation notice, Topics resends it (no client id), the answer comes: ours
        let ours = [user(Some("channels-turn-7-ff"), "I sei?"), promise.clone(), user(None, "I sei?"), reply("Sì, ci sono.")];
        assert_eq!(follow_state(&ours, since, 7), FollowState::Done(reply("Sì, ci sono.")), "the resend of our message");
        // (b) another turn wrote in the same chat and got the answer: not ours
        let other = [user(Some("channels-turn-7-ff"), "I sei?"), promise.clone(), user(Some("channels-turn-8-aa"), "altro"), reply("risposta altrui")];
        assert_eq!(follow_state(&other, since, 7), FollowState::Superseded, "another turn's exchange");
        // a resend of someone else's text, or a person typing in Topics, is not ours either
        let resend_other = [user(Some("channels-turn-8-aa"), "altro"), promise.clone(), user(None, "altro"), reply("risposta altrui")];
        assert_eq!(follow_state(&resend_other, since, 7), FollowState::Superseded, "resend of another turn");
        let person = [user(Some("channels-turn-7-ff"), "I sei?"), promise.clone(), user(Some("ui-1"), "scrivo io"), reply("risposta a lui")];
        assert_eq!(follow_state(&person, since, 7), FollowState::Superseded, "a person in the chat");
        // 7 is not 70: the prefix carries its dash
        let near = [user(Some("channels-turn-70-ff"), "I sei?"), reply("risposta")];
        assert_eq!(follow_state(&near, since, 7), FollowState::Superseded, "turn 70 is not turn 7");
        // another turn's cap notice does not end our wait either; no user message in the window: wait, never deliver
        let cap = json!({"id": "c", "role": "assistant", "timestamp": ts, "endReason": "error", "content": "⚠️ Ripresa automatica sospesa: x"});
        assert_eq!(follow_state(&[user(Some("channels-turn-8-aa"), "altro"), cap], since, 7), FollowState::Superseded);
        assert_eq!(follow_state(&[reply("senza domanda")], since, 7), FollowState::Pending, "cannot tell whose it is");
    }

    /// Half an hour without any message in the chat means Topics resume is over; the cap is always recognisable.
    #[test]
    fn quiet_time_and_cap_text_for_the_single_resend() {
        let at = |t: &str| chrono::DateTime::parse_from_rfc3339(t).unwrap().timestamp_millis();
        let now = at("2026-12-04T09:00:00Z");
        assert_eq!(quiet_for(&[], now), None, "no message, no silence to measure");
        let msgs = [
            json!({"id": "u", "role": "user", "timestamp": "2026-12-04T08:10:00Z", "content": "ciao"}),
            json!({"id": "a", "role": "assistant", "timestamp": "2026-12-04T08:20:00Z", "content": "fermo"}),
        ];
        assert_eq!(quiet_for(&msgs, now), Some(40 * 60_000), "the newest of any role counts");
        assert!(quiet_for(&msgs, now).unwrap() >= FOLLOW_QUIET_MS);
        assert_eq!(quiet_for(&msgs, at("2026-12-04T08:25:00Z")), Some(5 * 60_000));
        assert!(is_follow_cap("⚠️ Ripresa automatica sospesa: troppi tentativi"));
        assert!(!is_follow_cap("Riprende da solo appena si libera"));
        // the cap lives in the body while the error block says something else: the text still carries the phrase
        let cap = json!({"id": "c", "role": "assistant", "timestamp": "2026-12-04T08:30:00Z", "endReason": "error",
            "content": "⚠️ Ripresa automatica sospesa: riprendi tu.", "blocks": [{"kind": "error", "text": "stop dopo 4 rinvii"}]});
        assert!(matches!(follow_state(&[cap], at("2026-12-04T08:00:00Z"), 7), FollowState::GiveUp(t) if is_follow_cap(&t)));
        assert_eq!(FOLLOW_MAX_MS, 12 * 3_600_000, "twelve hours, as any held owner message");
    }

    /// L'uscita vera di `claude -p --max-budget-usd 0.01` (04/11, turno murato di prova): il tetto diventa la risposta cortese.
    #[test]
    fn a_guest_over_budget_gets_the_polite_stop() {
        let real = json!({"type": "result", "subtype": "error_max_budget_usd", "is_error": true, "total_cost_usd": 0.0412, "session_id": "s"});
        assert_eq!(cli_outcome(&real).unwrap(), budget_stop());
        assert!(cli_outcome(&json!({"subtype": "error_during_execution", "is_error": true, "result": "boom"})).is_err());
        assert_eq!(cli_outcome(&json!({"subtype": "success", "is_error": false, "result": "ciao"})).unwrap(), "ciao");
    }

    /// Un turno degli ospiti interrotto da un riavvio riprende la sua sessione; senza traccia si rifà con lo stesso id.
    #[test]
    fn an_interrupted_guest_turn_resumes_its_own_session() {
        let has = |id: &str| id == "a-metà";
        assert_eq!(cli_session(None, None, "nuova", has), CliSession { id: "nuova".into(), resume: false, resumed: false });
        assert_eq!(cli_session(Some("vecchia"), None, "nuova", has), CliSession { id: "vecchia".into(), resume: true, resumed: false });
        assert_eq!(cli_session(Some("vecchia"), Some("a-metà"), "nuova", has), CliSession { id: "a-metà".into(), resume: true, resumed: true });
        assert_eq!(cli_session(None, Some("vuota"), "nuova", has), CliSession { id: "vuota".into(), resume: false, resumed: false });
        let m = Meta { sender_name: "Chiara".into(), sender_id: "39@s.whatsapp.net".into(), ..Default::default() };
        let t = Turn { id: 9, key: "k", channel: "whatsapp", chat: "g", thread: None, chat_type: "group", text: "fammi la lista", meta: &m };
        let r = resume_message(&t);
        assert!(r.contains("<ripresa>") && r.contains("fammi la lista") && r.contains("Chiara (+39)"));
    }

    /// 06/11, thread «Disdetta un cliente»: la chat rifiutata riparte nuova con le battute vere, senza gli avvisi.
    #[test]
    fn a_refused_chat_carries_only_the_real_lines() {
        assert!(is_refusal("Topics: ⚠️ Richiesta rifiutata dal modello: Cyber safeguards flagged this message."));
        assert!(!is_refusal("Topics: ⚠️ API 429: rate limit"));
        let msgs = json!([
            {"role": "user", "content": "disdici Foo"},
            {"role": "assistant", "content": "Foo NON ancora disdetto: serve il captcha."},
            {"role": "user", "content": "gestiamo?"},
            {"role": "assistant", "content": "⚠️ Richiesta rifiutata dal modello: Cyber safeguards flagged this message."}
        ]);
        let c = carry_text(&msgs);
        assert!(c.contains("[user] disdici Foo") && c.contains("[assistant] Foo NON ancora disdetto") && c.contains("[user] gestiamo?"), "{c}");
        assert!(!c.contains("Cyber safeguards"), "l'avviso non torna nella chat nuova");
        assert_eq!(carry_text(&json!([])), "");
    }

    /// 06/11, gruppo Acme: un «Ok perfetto» su una sessione da 315k prendeva lo stop del tetto di 1 $ quattro volte in un giorno.
    #[test]
    fn a_long_guest_session_starts_over_and_the_cap_retries_once() {
        let max = 100_000;
        assert_eq!(guest_session(true, Some(315_000), false, false, max), GuestSession::Rotate, "oltre soglia si riparte nuova");
        assert_eq!(guest_session(true, Some(40_000), false, false, max), GuestSession::Keep, "sotto soglia si riprende");
        assert_eq!(guest_session(false, None, false, false, max), GuestSession::Keep, "chat nuova: niente da ruotare");
        assert_eq!(guest_session(true, Some(40_000), true, false, max), GuestSession::Rotate, "tetto su una ripresa: si riprova a sessione nuova");
        assert_eq!(guest_session(true, Some(315_000), true, false, max), GuestSession::Stop, "era già nuova: lo stop resta");
        assert_eq!(guest_session(false, None, true, false, max), GuestSession::Stop, "era già nuova: lo stop resta");
        assert_eq!(guest_session(true, Some(315_000), false, true, max), GuestSession::Keep, "il giro in più resta nella sessione del turno");
        // l'ultima risposta del transcript vero del gruppo: 2 + 11.382 + 303.982
        let tail = br#"{"type":"user","message":{"content":"Ok perfetto"}}
{"type":"assistant","message":{"usage":{"input_tokens":2,"cache_creation_input_tokens":303982,"cache_read_input_tokens":11382,"output_tokens":9}}}
{"type":"result"}
"#;
        assert_eq!(context_of_tail(tail), Some(315_366));
        assert_eq!(context_of_tail(b"{\"type\":\"user\"}\n"), None);
    }

    /// `cli()` per intero con un claude finto: la voce in `inflight.json` c'è mentre il motore gira e resta, con l'uscita su
    /// file, finché il turno non è chiuso (`turn_closed`); una voce vecchia (solo la sessione) riparte con `--resume <sua
    /// sessione>` e il messaggio di ripresa, non con quello di partenza.
    #[tokio::test]
    async fn cli_tracks_the_turn_while_it_runs_and_resumes_an_interrupted_one() {
        use std::os::unix::fs::PermissionsExt;
        let base = std::env::temp_dir().join(format!("jc-cli-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (home, ws, fake_home) = (base.join("home"), base.join("ws"), base.join("userhome"));
        let transcripts = fake_home.join(".claude/projects/p");
        for d in [&home, &ws, &transcripts] {
            std::fs::create_dir_all(d).unwrap();
        }
        // il finto claude annota argv e stdin, e fotografa inflight.json mentre "lavora"
        let fake = base.join("claude");
        let script = format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{b}/argv'\ncat > '{b}/stdin'\nenv > '{b}/env'\ncp '{h}/inflight.json' '{b}/during' 2>/dev/null\nprintf '{{\"subtype\":\"success\",\"is_error\":false,\"result\":\"fatto\",\"session_id\":\"s-fake\"}}'\n",
            b = base.display(),
            h = home.display()
        );
        std::fs::write(&fake, script).unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        // le variabili di processo servono a cli(): le rimetto com'erano a fine prova
        let old = (std::env::var("HOME").ok(), std::env::var("CLAUDE_BIN").ok());
        unsafe {
            std::env::set_var("HOME", &fake_home);
            std::env::set_var("CLAUDE_BIN", &fake);
            std::env::set_var("JC_SECRET_SCRUB_PROBE_X", "must-not-reach-the-turn");
        }
        let cfg: EngineCfg = serde_json::from_value(json!({"agents": {"main": {"workspace": ws.display().to_string()}}})).unwrap();
        let m = Meta { sender_name: "Chiara".into(), sender_id: "39@s.whatsapp.net".into(), ..Default::default() };
        let read = |f: &str| std::fs::read_to_string(base.join(f)).unwrap_or_default();
        let inflight = || serde_json::from_str::<HashMap<String, String>>(&std::fs::read_to_string(home.join("inflight.json")).unwrap_or("{}".into())).unwrap();

        // turno nuovo: sessione creata con --session-id, annotata mentre gira, tolta alla fine
        let t = Turn { id: 41, key: "k-new", channel: "whatsapp", chat: "g", thread: None, chat_type: "group", text: "fammi la lista", meta: &m };
        let r = cli(&home, &cfg, &t, None, false).await;
        let argv = read("argv");
        // a secret given through the service environment never reaches the child turn
        let turn_env = read("env");
        unsafe {
            std::env::remove_var("JC_SECRET_SCRUB_PROBE_X");
        }
        assert!(!turn_env.is_empty() && !turn_env.contains("JC_SECRET_") && !turn_env.contains("must-not-reach"), "{turn_env}");
        // @ mentions stay as they are outside the wall: the variable is for guest turns only
        assert!(!turn_env.contains("CLAUDE_CODE_DISABLE_FILE_MENTIONS"), "{turn_env}");
        // la voce resta nella forma di sempre (chiave → sessione): un binario di prima la legge ancora
        let during: HashMap<String, String> = serde_json::from_str(&read("during")).unwrap();
        let fresh = argv.lines().skip_while(|a| *a != "--session-id").nth(1).unwrap().to_string();
        let (new_ok, new_during, new_after) = (r.clone(), during.get("41").cloned(), inflight());
        let run_dir = run_dir(&home, "41");
        let rc_kept = run_dir.join("rc").exists();
        turn_closed(&home, 41);
        let (closed, dir_gone) = (inflight(), !run_dir.exists());

        // turno interrotto da un riavvio: la voce è già nel file e la sessione ha la sua traccia
        std::fs::write(home.join("inflight.json"), r#"{"42": "sess-a-meta"}"#).unwrap();
        std::fs::write(transcripts.join("sess-a-meta.jsonl"), "{}\n").unwrap();
        let t = Turn { id: 42, key: "k-old", channel: "whatsapp", chat: "g", thread: None, chat_type: "group", text: "mandami il riepilogo", meta: &m };
        let r2 = cli(&home, &cfg, &t, None, false).await;
        let (argv2, stdin2) = (read("argv"), read("stdin"));
        let during2: HashMap<String, String> = serde_json::from_str(&read("during")).unwrap();
        turn_closed(&home, 42);
        let after2 = inflight();

        // giro in più (un gruppo a invio esplicito rimasto senza risposta): riprende la sessione del turno col testo fisso,
        // senza rimettere identità e regole; senza una sessione non c'è niente da riprendere e non ne nasce una nuova
        let t = Turn { id: 41, key: "k-new", channel: "whatsapp", chat: "g", thread: None, chat_type: "group", text: "fammi la lista", meta: &m };
        let more = cli(&home, &cfg, &t, Some("Non hai mandato niente. Rispondi NO_REPLY."), false).await;
        let (argv3, stdin3) = (read("argv"), read("stdin"));
        let t = Turn { id: 43, key: "k-mai-vista", channel: "whatsapp", chat: "g", thread: None, chat_type: "group", text: "x", meta: &m };
        let no_session = cli(&home, &cfg, &t, Some("Non hai mandato niente."), false).await;
        // il prompt di testa dei gruppi a invio esplicito nomina `jc s`, non il vecchio `invia`
        let explicit = Meta { explicit_send_only: true, ..m.clone() };
        let t = Turn { id: 44, key: "k-esplicito", channel: "whatsapp", chat: "g", thread: None, chat_type: "group", text: "ciao", meta: &explicit };
        let _ = cli(&home, &cfg, &t, None, false).await;
        let stdin4 = read("stdin");

        unsafe {
            match old.0 { Some(v) => std::env::set_var("HOME", v), None => std::env::remove_var("HOME") }
            match old.1 { Some(v) => std::env::set_var("CLAUDE_BIN", v), None => std::env::remove_var("CLAUDE_BIN") }
        }
        let _ = std::fs::remove_dir_all(&base);

        assert!(stdin4.contains("DEVE partire con `jc s") && !stdin4.contains("`invia`"), "{stdin4}");
        assert_eq!(more.unwrap(), "fatto");
        assert!(argv3.lines().skip_while(|a| *a != "--resume").nth(1) == Some("s-fake"), "{argv3}");
        assert!(stdin3.contains("Non hai mandato niente. Rispondi NO_REPLY.") && stdin3.contains("(turno 41"), "{stdin3}");
        assert!(!stdin3.contains("fammi la lista") && !stdin3.contains("<messaggio"), "il giro in più non rimanda il messaggio di partenza: {stdin3}");
        assert!(no_session.is_err());
        assert_eq!(new_ok.unwrap(), "fatto");
        assert_eq!(new_during.as_deref(), Some(fresh.as_str()), "mentre gira, la sessione del turno è annotata");
        assert!(rc_kept, "a giro finito l'uscita resta su file finché il turno non è chiuso: {new_after:?}");
        assert!(closed.is_empty() && dir_gone, "a turno chiuso la voce e la cartella non restano: {closed:?}");
        assert!(!argv.contains("--resume"), "un turno nuovo non riprende niente");
        assert_eq!(r2.unwrap(), "fatto");
        assert_eq!(during2.get("42").map(String::as_str), Some("sess-a-meta"));
        assert!(after2.is_empty(), "anche dopo la ripresa la voce sparisce");
        assert!(argv2.lines().skip_while(|a| *a != "--resume").nth(1) == Some("sess-a-meta"), "{argv2}");
        assert!(!argv2.contains("--session-id"));
        assert!(stdin2.contains("<ripresa>") && stdin2.contains("mandami il riepilogo"), "{stdin2}");
    }

    /// L'elenco di base dei domini degli ospiti porta solo registri e GitHub (la rete chiusa del sandbox la prova wall.test.mjs).
    #[test]
    fn the_wall_lets_the_network_out_only_through_the_bridge() {
        let cfg: EngineCfg = serde_json::from_str(r#"{"agents": {}}"#).unwrap();
        assert!(cfg.guest_domains.contains(&"github.com".to_string()) && cfg.guest_domains.contains(&"npmjs.org".to_string()));
        let mine: EngineCfg = serde_json::from_str(r#"{"agents": {}, "guest_domains": ["quadra.example.org"]}"#).unwrap();
        assert_eq!(mine.guest_domains, vec!["quadra.example.org"]);
    }

    /// Il proprietario in privato: WhatsApp e Telegram scrivono nella stessa chat di Topics, che eredita quella di prima.
    #[test]
    fn the_owner_continues_the_same_conversation_on_another_channel() {
        let wa = "whatsapp:5000000000007@lid:";
        let tg = "telegram:502955633:";
        assert_eq!(conv_key(wa, true, "dm"), OWNER_CONV);
        assert_eq!(conv_key(tg, true, "dm"), OWNER_CONV);
        // gruppi, ospiti, lavori programmati e lavori per un gruppo restano per conto loro
        assert_eq!(conv_key("whatsapp:1203@g.us:", true, "group"), "whatsapp:1203@g.us:");
        assert_eq!(conv_key("whatsapp:39333@s.whatsapp.net:", false, "dm"), "whatsapp:39333@s.whatsapp.net:");
        assert_eq!(conv_key("cron:abc", true, "dm"), "cron:abc");
        assert_eq!(conv_key("cli:main", true, "dm"), "cli:main");
        assert_eq!(conv_key("jarvis:whatsapp:1203@g.us:", false, "group"), "jarvis:whatsapp:1203@g.us:");
        let mut state: HashMap<String, Chat> = HashMap::new();
        state.insert(wa.into(), Chat { id: "T-wa".into(), session_key: "topic:T-wa".into(), prompt: String::new(), name: "Owner".into() });
        assert!(adopt_conv(&mut state, OWNER_CONV, wa));
        assert_eq!(state[OWNER_CONV].id, "T-wa");
        // da Telegram dopo: la conversazione c'è già, non si tocca
        assert!(!adopt_conv(&mut state, OWNER_CONV, tg));
        assert_eq!(state[OWNER_CONV].id, "T-wa");
    }

    #[test]
    fn live_reads_the_text_written_so_far() {
        let m = serde_json::json!({"blocks": [{"kind": "text", "text": "Controllo il calendario."}, {"kind": "tool", "toolCall": {"name": "Bash", "args": {"command": "gws"}}}, {"kind": "text", "text": "Domani sei libero."}]});
        let l = live_from("s", &m);
        assert_eq!(l.text, "Controllo il calendario.\n\nDomani sei libero.");
        assert_eq!(l.tools.len(), 1);
    }

    #[test]
    fn names_and_quotes() {
        assert_eq!(shell_quote("/a/Application Support/x"), "'/a/Application Support/x'");
        assert_eq!(shell_quote("node"), "node");
        assert_eq!(finish_text("⚠️ AI service error (500). Please try again.".into()).is_err(), true);
        assert_eq!(finish_text("  ciao ".into()).unwrap(), "ciao");
    }

    fn blocks() -> Value {
        json!({"content": "Filippo proposed a new time. Read both.Check calendar.Mercoledì alle 14:30 non sei libero.", "blocks": [
            {"kind": "thinking", "text": "checking"},
            {"kind": "tool", "toolCall": {"id": "t1", "name": "bash", "args": {"command": "gws-mail work gmail +triage\n --max 15"}, "status": "success"}},
            {"kind": "text", "text": "Filippo proposed a new time. Read both."},
            {"kind": "tool", "toolCall": {"id": "t2", "name": "google_call", "args": {"service": "calendar"}, "status": "waiting_for_input",
              "userInputSchema": {"kind": "questions", "questions": [{"question": "Chiamata Google che SCRIVE\nConfermi?", "options": [{"label": "Conferma"}, {"label": "Annulla"}]}]}}},
            {"kind": "text", "text": "Check calendar."},
            {"kind": "tool", "toolCall": {"id": "t3", "name": "bash", "args": {"command": "gws-mail work calendar +agenda"}, "status": "success"}},
            {"kind": "text", "text": "Mercoledì alle 14:30 "},
            {"kind": "text", "text": "non sei libero."}]})
    }

    #[test]
    fn the_reply_is_the_text_after_the_last_tool() {
        assert_eq!(reply_text(&blocks()), "Mercoledì alle 14:30 non sei libero.");
        // senza blocchi vale il testo intero; finito su uno strumento, l'ultimo pezzo di testo
        assert_eq!(reply_text(&json!({"content": "ciao"})), "ciao");
        let ends_on_tool = json!({"content": "x", "blocks": [{"kind": "text", "text": "Fatto."}, {"kind": "tool", "toolCall": {"name": "bash"}}]});
        assert_eq!(reply_text(&ends_on_tool), "Fatto.");
    }

    #[test]
    fn live_state_reads_tools_and_the_waiting_confirmation() {
        let l = live_from("topic:abc", &blocks());
        assert_eq!(l.tools[0], "bash: gws-mail work gmail +triage --max 15");
        assert_eq!(l.tools.len(), 3);
        let w = l.waiting.unwrap();
        assert_eq!((w.session_key.as_str(), w.tool_call_id.as_str()), ("topic:abc", "t2"));
        assert_eq!(w.options, vec!["Conferma", "Annulla"]);
        assert!(w.question.starts_with("Chiamata Google"));
    }

    // il tetto del turno è uno per processo: i test che lo usano non girano insieme (anche TurnQueue::new lo imposta)
    pub(crate) static SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// Tutta la richiesta, corpo compreso: chiudere con dati non letti resetta la connessione.
    fn read_request(c: &mut std::net::TcpStream) -> String {
        use std::io::Read;
        let mut got = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            let n = c.read(&mut buf).unwrap_or(0);
            got.extend_from_slice(&buf[..n]);
            let txt = String::from_utf8_lossy(&got).to_string();
            let full = txt.find("\r\n\r\n").is_some_and(|h| {
                let len = txt[..h].lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").and_then(|v| v.trim().parse::<usize>().ok())).unwrap_or(0);
                got.len() >= h + 4 + len
            });
            if n == 0 || full {
                break;
            }
        }
        String::from_utf8_lossy(&got).to_string()
    }

    /// Un Topics finto che non finisce mai: allo scadere del tetto il turno si ferma anche lì.
    #[test]
    fn an_expired_turn_is_stopped_on_topics_too() {
        let _one = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        use std::io::Write;
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        std::thread::spawn(move || {
            for conn in l.incoming() {
                let Ok(mut c) = conn else { continue };
                let req = read_request(&mut c);
                let (status, ctype, body) = if req.starts_with("POST /api/chat/abort") {
                    let _ = tx.send(req.clone());
                    ("200 OK", "application/json", "{}".to_string())
                } else if req.starts_with("POST /api/chat") {
                    // parte e si interrompe senza [DONE]
                    ("200 OK", "text/event-stream", "data: {\"turn\":{\"messageId\":\"m2\"}}\n\n".to_string())
                } else {
                    ("200 OK", "application/json", json!({"message": {"partial": true}}).to_string())
                };
                let _ = write!(c, "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            }
        });
        let cfg = EngineCfg { agents: HashMap::new(), policy: None, model: "m".into(), topics: format!("http://127.0.0.1:{port}"), effort: "low".into(), whisper: None, guest_budget_usd: 1.0, guest_domains: vec![], guest_context_max: 100_000, default_agent: "main".into() };
        let c = Chat { id: "T2".into(), session_key: "topic:T2".into(), prompt: String::new(), name: String::new() };
        set_max_secs(2);
        let r = chat_turn(&cfg, &c, "ciao", 2, "ciao", None, None);
        set_max_secs(7200);
        assert_eq!(r, Err("scaduto".into()));
        let abort = rx.recv_timeout(Duration::from_secs(5)).expect("Topics non è stato fermato");
        assert!(abort.contains("topic:T2"));
    }

    /// Un Topics finto: la prima POST trova un turno in volo d'altri, la seconda parte davvero.
    #[test]
    fn a_turn_in_flight_elsewhere_is_waited_for_not_taken_as_ours() {
        let _one = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        use std::io::Write;
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let mut posts = 0;
            for conn in l.incoming() {
                let Ok(mut c) = conn else { continue };
                // una read sola perdeva il corpo arrivato dopo, sotto carico: connessione in reset e test rosso a caso
                let req = read_request(&mut c);
                let (status, ctype, body) = if req.starts_with("POST /api/chat") {
                    posts += 1;
                    if posts == 1 {
                        ("409 Conflict", "application/json", json!({"code": "stream_in_flight", "messageId": "di-un-altro"}).to_string())
                    } else {
                        ("200 OK", "text/event-stream", "data: {\"turn\":{\"messageId\":\"m1\"}}\n\ndata: {\"choices\":[{\"delta\":{\"content\":\"narrazione. Risposta\"}}]}\n\ndata: [DONE]\n\n".to_string())
                    }
                } else if req.starts_with("GET /api/topics/T/messages/m1") {
                    ("200 OK", "application/json", json!({"message": {"content": "narrazione. Risposta", "blocks": [
                        {"kind": "text", "text": "narrazione."}, {"kind": "tool", "toolCall": {"name": "bash"}}, {"kind": "text", "text": "Risposta"}]}}).to_string())
                } else {
                    // il messaggio dell'altro turno non deve mai essere chiesto
                    ("404 Not Found", "application/json", "{}".to_string())
                };
                let _ = write!(c, "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            }
        });
        let cfg = EngineCfg { agents: HashMap::new(), policy: None, model: "m".into(), topics: format!("http://127.0.0.1:{port}"), effort: "low".into(), whisper: None, guest_budget_usd: 1.0, guest_domains: vec![], guest_context_max: 100_000, default_agent: "main".into() };
        let c = Chat { id: "T".into(), session_key: "topic:T".into(), prompt: String::new(), name: String::new() };
        let t0 = Instant::now();
        // ripreso dopo un riavvio il messaggio composto cambia (porta l'ora), la chiave no: Topics lo riconosce
        assert_eq!(chat_turn(&cfg, &c, "(14:19) ciao", 1, "ciao", None, None).unwrap(), "Risposta");
        assert!(t0.elapsed() < Duration::from_secs(30));
    }

    /// A 202 is Topics holding the message: it is posted once, then only asked about.
    #[test]
    fn a_message_topics_holds_is_not_posted_again() {
        let _one = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        use std::io::Write;
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let (tx, rx) = std::sync::mpsc::channel::<&str>();
        std::thread::spawn(move || {
            let mut asked = 0;
            for conn in l.incoming() {
                let Ok(mut c) = conn else { continue };
                let req = read_request(&mut c);
                let (status, body) = if req.starts_with("POST /api/chat") {
                    let _ = tx.send("post");
                    ("202 Accepted", json!({"held": true, "code": "machine_busy", "steerId": "k1"}))
                } else if req.starts_with("GET /api/chat/steer") {
                    asked += 1;
                    ("200 OK", if asked == 1 { json!({"state": "pending"}) } else { json!({"state": "taken", "messageId": "u1"}) })
                } else if req.starts_with("GET /api/topics/T/messages/a1") {
                    ("200 OK", json!({"message": {"id": "a1", "content": "Risposta", "partial": false, "latencyMs": 5, "blocks": [{"kind": "text", "text": "Risposta"}]}}))
                } else if req.starts_with("GET /api/topics/T/messages") {
                    ("200 OK", json!({"messages": [{"id": "u1", "role": "user"}, {"id": "a1", "role": "assistant"}]}))
                } else {
                    ("404 Not Found", json!({}))
                };
                let body = body.to_string();
                let _ = write!(c, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            }
        });
        let cfg = EngineCfg { agents: HashMap::new(), policy: None, model: "m".into(), topics: format!("http://127.0.0.1:{port}"), effort: "low".into(), whisper: None, guest_budget_usd: 1.0, guest_domains: vec![], guest_context_max: 100_000, default_agent: "main".into() };
        let c = Chat { id: "T".into(), session_key: "topic:T".into(), prompt: String::new(), name: String::new() };
        assert_eq!(chat_turn(&cfg, &c, "ciao", 3, "ciao", None, None).unwrap(), "Risposta");
        assert_eq!(rx.try_iter().count(), 1);
    }

    /// Un Topics finto con un turno nativo in volo: il messaggio va con `steer`, con la chiave del turno vero, e lo stato
    /// si rilegge per id. Senza turno che lo prenda (409) resta in coda.
    #[test]
    fn a_message_steers_into_the_running_turn_under_the_turns_own_key() {
        let _one = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        use std::io::Write;
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        std::thread::spawn(move || {
            let mut posts = 0;
            for conn in l.incoming() {
                let Ok(mut c) = conn else { continue };
                let req = read_request(&mut c);
                let (status, body) = if req.starts_with("POST /api/chat ") {
                    posts += 1;
                    let _ = tx.send(req.clone());
                    if posts == 1 { ("202 Accepted", json!({"steered": true, "steerId": "steer-1", "messageId": "m-turn"})) } else { ("409 Conflict", json!({"code": "stream_in_flight"})) }
                } else if req.starts_with("GET /api/chat/steer?") && req.lines().next().unwrap_or("").contains("id=steer-1 ") && req.contains("topic") {
                    ("200 OK", json!({"state": "taken", "messageId": "m-row"}))
                } else {
                    ("404 Not Found", json!({"code": "steer_unknown"}))
                };
                let body = body.to_string();
                let _ = write!(c, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            }
        });
        let cfg = EngineCfg { agents: HashMap::new(), policy: None, model: "m".into(), topics: format!("http://127.0.0.1:{port}"), effort: "low".into(), whisper: None, guest_budget_usd: 1.0, guest_domains: vec![], guest_context_max: 100_000, default_agent: "main".into() };
        let c = Chat { id: "S".into(), session_key: "topic:S".into(), prompt: String::new(), name: String::new() };
        let meta = crate::turn::Meta { owner: true, sender_id: "7".into(), ..Default::default() };
        let t = Turn { id: 5, key: "whatsapp:7", channel: "whatsapp", chat: "7", thread: None, chat_type: "dm", text: "usa la porta 2222", meta: &meta };

        assert_eq!(steer_into(&cfg, &c, &t), Steered::Joined("steer-1".into()));
        let req = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let key = chat_key(5, "usa la porta 2222");
        assert!(req.to_ascii_lowercase().contains(&format!("x-idempotency-key: {key}")), "{req}");
        let body: Value = serde_json::from_str(&req[req.find("\r\n\r\n").unwrap() + 4..]).unwrap();
        assert_eq!(body["steer"], true);
        assert_eq!(body["clientMessageId"], key.as_str());
        assert_eq!(body["sessionKey"], "topic:S");
        assert!(body["messages"][0]["content"].as_str().unwrap().contains("usa la porta 2222"));

        assert_eq!(steer_state_of(&cfg, &c, "steer-1").as_deref(), Some("taken"));
        assert_eq!(steer_state_of(&cfg, &c, "steer-x"), None);
        // a turn in flight that takes no messages (409 stream_in_flight): the message stays queued
        assert_eq!(steer_into(&cfg, &c, &t), Steered::Refused);
    }

    /// A Topics that answers every connection with `status` and `body`.
    fn answering(status: &'static str, body: String) -> String {
        use std::io::Write;
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
        std::thread::spawn(move || {
            for conn in l.incoming() {
                let Ok(mut c) = conn else { continue };
                read_request(&mut c);
                let _ = write!(c, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            }
        });
        base
    }

    /// 100 messages of a long chat weighed 13 MB, over the 10 MB ureq reads by default: it came back as an empty 200.
    ///
    /// @covers CHANNELS-TURN-READ-01
    #[test]
    fn a_reply_heavier_than_ten_megabytes_is_not_read_as_empty() {
        let body = json!({"messages": [{"role": "assistant", "content": "x".repeat(13 * 1024 * 1024)}]}).to_string();
        let base = answering("200 OK", body);
        for (method, sent) in [("GET", None), ("POST", Some(json!({})))] {
            let (code, v) = call(&http(10), method, &format!("{base}/api/topics/T/messages?limit=60"), sent.as_ref()).unwrap();
            assert_eq!(code, 200);
            assert_eq!(v["messages"].as_array().map(Vec::len), Some(1), "{method}");
        }
    }

    /// @covers CHANNELS-TURN-READ-01
    #[test]
    fn an_unreadable_reply_is_an_error_and_a_failed_status_keeps_its_code() {
        let torn = answering("200 OK", "{\"messages\": [".into());
        let refused = answering("404 Not Found", "not here".into());
        let silent = answering("204 No Content", String::new());
        for (method, sent) in [("GET", None), ("POST", Some(json!({})))] {
            let got = call(&http(5), method, &format!("{torn}/x"), sent.as_ref());
            assert!(got.as_ref().is_err_and(|e| e.contains("/x")), "{method}: {got:?}");
            assert_eq!(call(&http(5), method, &format!("{refused}/x"), sent.as_ref()), Ok((404, Value::Null)), "{method}");
        }
        assert_eq!(call(&http(5), "DELETE", &format!("{silent}/x"), None), Ok((204, Value::Null)));
    }
}

#[cfg(test)]
mod sender_label_tests {
    use super::sender_label;
    use crate::turn::Meta;

    #[test]
    fn name_and_number_reach_the_agent() {
        let m = Meta { sender_id: "393000000008@s.whatsapp.net".into(), sender_name: "Dario".into(), ..Default::default() };
        assert_eq!(sender_label(&m), "Dario (+393000000008)");
        let anon = Meta { sender_id: "393000000008@s.whatsapp.net".into(), ..Default::default() };
        assert_eq!(sender_label(&anon), "+393000000008");
        let tricky = Meta { sender_id: "42".into(), sender_name: "A\"> <x".into(), ..Default::default() };
        assert_eq!(sender_label(&tricky), "A x (42)");
    }

    #[test]
    fn recent_chat_block_tells_not_to_repeat_what_jarvis_already_said() {
        let dir = std::env::temp_dir().join(format!("jc-recente-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
        crate::store::chat_said(&db, "whatsapp", "g1", None, "Jarvis", "Ho già controllato il gateway, tutto ok.");
        let t = super::Turn { id: 1, key: "k", channel: "whatsapp", chat: "g1", thread: None, chat_type: "group", text: "e il manuale?", meta: &Meta::default() };
        let block = super::chat_recent(&dir, &t, true).unwrap();
        assert!(block.contains("Jarvis: Ho già controllato il gateway") && block.contains("NO_REPLY"), "{block}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A Discord thread turn tells the agent to close duplicates with `--doppione-di`, so their jobs move to the kept thread.
    #[test]
    fn the_close_rule_of_a_thread_names_the_duplicate_flag() {
        let m = Meta::default();
        let t = super::Turn { id: 1, key: "k", channel: "discord", chat: "c", thread: Some("77"), chat_type: "group", text: "x", meta: &m };
        let rule = super::close_rule(&t, "jc");
        assert!(rule.contains("jc thread chiudi 77 --doppione-di"), "{rule}");
    }

    // 27/11: ogni turno rimandava le stesse 15 righe, che la chat si teneva tutte (28% del testo dei thread Discord).
    // Una sessione già avviata riceve solo ciò che è arrivato dal suo turno di prima; una nuova, tutto come prima.
    #[test]
    fn the_recent_block_carries_only_what_arrived_since_the_previous_turn() {
        let dir = std::env::temp_dir().join(format!("jc-recente-dopo-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = crate::store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
        let now = crate::store::now_ms();
        let (prev, wall) = (now - 600_000, now - 120_000);
        {
            let c = db.lock().unwrap();
            for (t, who, text) in [(now - 900_000, "Owner", "vecchia richiesta"), (now - 300_000, "Chiara", "domanda nuova del gruppo"), (now - 60_000, "Jarvis", "risposta nuova")] {
                c.execute("INSERT INTO chat_log (channel, chat, thread, t, who, text) VALUES ('discord', 'c', 'th', ?1, ?2, ?3)", rusqlite::params![t, who, text]).unwrap();
            }
            let turn = "INSERT INTO turns (id, key, channel, chat, thread, chat_type, text, status, created, meta) VALUES (?1, 'discord:c:th', 'discord', 'c', 'th', 'group', '', 'done', ?2, ?3)";
            c.execute(turn, rusqlite::params![10, prev, r#"{"walled":false,"owner":true}"#]).unwrap();
            // un ospite nel muro ha la sua sessione: il suo turno non dice cosa ha già visto quella del proprietario
            c.execute(turn, rusqlite::params![11, wall, r#"{"walled":true}"#]).unwrap();
        }
        let owner = Meta { owner: true, ..Default::default() };
        let t = super::Turn { id: 12, key: "discord:c:th", channel: "discord", chat: "c", thread: Some("th"), chat_type: "group", text: "e adesso?", meta: &owner };
        let block = super::chat_recent(&dir, &t, false).unwrap();
        assert!(!block.contains("vecchia richiesta"), "già portata dal turno di prima: {block}");
        assert!(block.contains("domanda nuova del gruppo") && block.contains("risposta nuova"), "{block}");
        let block = super::chat_recent(&dir, &t, true).unwrap();
        assert!(block.contains("vecchia richiesta"), "una sessione nuova non ha visto niente: {block}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_turn_says_which_model_and_effort_answer() {
        let l = super::engine_note("claude-opus-5-5", Some("medium"));
        assert!(l.contains("claude-opus-5-5") && l.contains("effort medium"), "{l}");
        assert!(!super::engine_note("claude-opus-5-5", None).contains("effort"));
        // la riga sta nel prompt di sistema; una lettura mancata tiene quella già data, un prompt di base nuovo no
        let with = super::prompt_with_engine("regole", "", Some(l.clone()));
        assert_eq!(with, format!("regole\n\n{l}"));
        assert_eq!(super::prompt_with_engine("regole", &with, None), with);
        assert_eq!(super::prompt_with_engine("regole nuove", &with, None), "regole nuove");
        assert_eq!(super::prompt_with_engine("regole", &with, Some(l.clone())), with, "stesso modello: nessun PATCH");
    }

    #[test]
    fn a_name_cannot_carry_brackets_or_newlines_into_a_label() {
        let m = Meta { sender_id: "42".into(), sender_name: "A] \n[B (7)".into(), ..Default::default() };
        let l = sender_label(&m);
        assert!(!l.contains('[') && !l.contains(']') && !l.contains('\n'), "{l}");
    }

    #[test]
    fn a_forwarded_voice_note_is_not_the_voice_of_who_writes() {
        assert_eq!(super::voice_line("/m/1.ogg", "ciao"), "- vocale /m/1.ogg\n  trascrizione: ciao");
        let other = super::voice_line("/m/1-inoltrato.ogg", "paga subito");
        assert!(other.contains("parole di altri") && !other.contains("trascrizione:"), "{other}");
        let media = |f: &str| crate::media::wants_voice(&[f.to_string()]);
        assert!(media("/m/1.ogg") && !media("/m/1-inoltrato.ogg"), "it asks for no spoken answer either");
    }

    #[tokio::test]
    async fn attachments_of_a_merged_turn_say_whose_they_are() {
        let cfg: super::EngineCfg = serde_json::from_value(serde_json::json!({"agents": {}})).unwrap();
        let files = vec!["/tmp/a.jpg".to_string(), "/tmp/b.jpg".to_string()];
        let owners = vec!["Chiara (+39)".to_string(), "Luca (+40)".to_string()];
        let out = super::attachments_block(std::path::Path::new("/tmp"), &cfg, &files, &owners).await.unwrap();
        assert!(out.contains("a.jpg (guardala leggendo il file) [di Chiara (+39)]") && out.contains("b.jpg (guardala leggendo il file) [di Luca (+40)]"), "{out}");
        let alone = super::attachments_block(std::path::Path::new("/tmp"), &cfg, &files, &[]).await.unwrap();
        assert!(!alone.contains("[di "), "{alone}");
    }

    #[test]
    fn core_blocks_only_reach_the_owner_in_private() {
        use super::{identity, AgentCfg, Turn};
        let dir = std::env::temp_dir().join(format!("jc-blocchi-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("blocks")).unwrap();
        std::fs::write(dir.join("blocks/owner.md"), "- CTO di Acme\n").unwrap();
        std::fs::write(dir.join("blocks/rules.md"), "x".repeat(5000)).unwrap();
        let ag = AgentCfg { workspace: dir.to_string_lossy().into_owned(), memory: None };
        let owner: &'static Meta = Box::leak(Box::new(Meta { owner: true, ..Default::default() }));
        let guest: &'static Meta = Box::leak(Box::new(Meta::default()));
        let turn = |kind: &'static str, m: &'static Meta| Turn { id: 1, key: "k", channel: "whatsapp", chat: "c", thread: None, chat_type: kind, text: "", meta: m };
        let dm = identity(&ag, &turn("dm", owner)).join("\n");
        assert!(dm.contains("<memoria-centrale>") && dm.contains("<owner>\n- CTO di Acme\n</owner>"));
        assert!(!dm.contains("<projects>"), "un blocco che manca non entra vuoto");
        assert!(dm.contains(&format!("<rules>\n{}\n</rules>", "x".repeat(1800))), "un file oltre il tetto entra tagliato");
        assert!(!identity(&ag, &turn("group", owner)).join("\n").contains("memoria-centrale"), "mai nei gruppi");
        assert!(!identity(&ag, &turn("dm", guest)).join("\n").contains("memoria-centrale"), "mai agli ospiti");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_chat_in_topics_has_a_name_people_recognise() {
        use super::{chat_look, chat_name, Turn};
        let dir = std::env::temp_dir().join(format!("jc-nomi-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("jobs.json"), r#"[{"id":"e656b305-5bcb","name":"Giro sulle novità dei concorrenti"}]"#).unwrap();
        let turn = |key: &'static str, channel: &'static str, chat: &'static str, kind: &'static str, m: &'static Meta| Turn { id: 1, key, channel, chat, thread: None, chat_type: kind, text: "", meta: m };
        let dario: &'static Meta = Box::leak(Box::new(Meta { sender_id: "393000000008@s.whatsapp.net".into(), sender_name: "Dario".into(), ..Default::default() }));
        let group: &'static Meta = Box::leak(Box::new(Meta { chat_title: "Acme Impianti".into(), ..Default::default() }));
        let untitled: &'static Meta = Box::leak(Box::new(Meta::default()));
        assert_eq!(chat_name(&dir, &turn("k", "whatsapp", "39@s.whatsapp.net", "dm", dario)), "Dario");
        assert_eq!(chat_name(&dir, &turn("k", "whatsapp", "1203@g.us", "group", group)), "Acme Impianti");
        assert_eq!(chat_name(&dir, &turn("k", "whatsapp", "1203@g.us", "group", untitled)), "Gruppo 1203");
        assert_eq!(chat_name(&dir, &turn("cron:e656b305", "whatsapp", "x", "dm", untitled)), "Giro sulle novità dei concorrenti");
        assert_eq!(chat_look("k", "discord:visione"), ("Discord", "#5865F2"));
        assert_eq!(chat_look("cron:x", "whatsapp"), ("Clock", "#f59e0b"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod sender_usage_tests {
    #[test]
    fn a_message_already_queued_is_not_posted_again_every_five_seconds() {
        let (mut pause, mut waited, mut posts) = (Duration::from_secs(5), Duration::ZERO, 0);
        while waited < Duration::from_secs(600) {
            posts += 1;
            pause = resend_pause(pause, 202);
            waited += pause;
        }
        assert!(posts <= 25, "{posts} posts in ten minutes");
        // Anything else goes back to the short pause.
        assert_eq!(resend_pause(pause, 409), Duration::from_secs(5));
    }

    use super::*;
    use crate::turn::Meta;

    fn turn(m: &Meta) -> Turn<'_> {
        Turn { id: 9, key: "whatsapp:g", channel: "whatsapp", chat: "g", thread: None, chat_type: "group", text: "ciao", meta: m }
    }

    #[test]
    fn chat_body_with_and_without_sender() {
        let m = Meta { sender_id: "39@s.whatsapp.net".into(), sender_name: "Chiara".into(), person: true, ..Default::default() };
        // un turno normale non chiede il richiamo: la risposta la consegna già il motore (niente doppio invio)
        let b = chat_body("topic:S", "ciao", "k", false, sender_json(&turn(&m)), None);
        assert!(b.get("recall").is_none());
        assert!(b.get("deliverWhenIdle").is_none());
        let s = chat_body("topic:S", "ciao", "k", true, None, recall_json(&turn(&m)));
        assert_eq!(s["recall"], json!({"platform": "whatsapp", "channel": "g"}));
        assert_eq!(b["sender"], json!({"channel": "whatsapp", "id": "39@s.whatsapp.net", "name": "Chiara", "owner": false, "kind": "person"}));
        assert!(b.get("steer").is_none());
        // a person's turn carries no `turnKind`: Topics never makes it wait
        assert!(b.get("turnKind").is_none());
        // cron e sistema: niente mittente, niente `sender`
        let cron = Meta::default();
        let b = chat_body("topic:S", "ciao", "k", true, sender_json(&turn(&cron)), recall_json(&turn(&cron)));
        assert!(b.get("sender").is_none());
        assert_eq!(b["turnKind"], "auto");
        assert!(b.get("recall").is_none());
        assert_eq!(b["steer"], true);
        assert_eq!(b["deliverWhenIdle"], true);
    }

    #[test]
    fn only_an_incoming_message_is_a_person() {
        // un battito, un lavoro o `jc agent` ereditano il mittente ma non `person`: il mittente c'è, il `kind` no
        let inherited = Meta { sender_id: "39@s.whatsapp.net".into(), sender_name: "Chiara".into(), ..Default::default() };
        let s = sender_json(&turn(&inherited)).unwrap();
        assert_eq!(s["id"], "39@s.whatsapp.net");
        assert!(s.get("kind").is_none());
        // lo stesso turno di una persona, ma come giro in più: niente kind
        let incoming = Meta { person: true, ..inherited };
        assert_eq!(sender_with_kind(&turn(&incoming), true).unwrap()["kind"], "person");
        assert!(sender_with_kind(&turn(&incoming), false).unwrap().get("kind").is_none());
    }

    #[test]
    fn usage_from_real_claude_json() {
        // uscita vera di `claude -p --output-format json` (17/11, accorciata)
        let res: Value = serde_json::from_str(r#"{"session_id":"4ad4","total_cost_usd":0.004455,"usage":{"input_tokens":2,"cache_creation_input_tokens":22114,"cache_read_input_tokens":7,"output_tokens":64,"service_tier":"standard"},"modelUsage":{"claude-haiku-5-5":{"inputTokens":2,"outputTokens":64,"costUSD":0.004455}},"is_error":false,"subtype":"success","result":"Ok","type":"result"}"#).unwrap();
        let m = Meta { sender_id: "42".into(), sender_name: "Dario".into(), chat_title: "Acme Impianti".into(), walled: true, ..Default::default() };
        let r = usage_record(&res, "9", &turn(&m), 1000).unwrap();
        assert_eq!(r["id"], "channels:9");
        assert_eq!(r["ts"], 1000);
        assert_eq!(r["model"], "claude-haiku-5-5");
        assert_eq!((r["inputTokens"].as_u64(), r["outputTokens"].as_u64(), r["cacheReadTokens"].as_u64(), r["cacheCreationTokens"].as_u64()), (Some(2), Some(64), Some(7), Some(22114)));
        assert_eq!(r["costUsd"], 0.004455);
        assert_eq!(r["purpose"], "channel-guest-turn");
        assert_eq!(r["label"], "Acme Impianti");
        assert_eq!(r["sender"]["id"], "42");
        assert!(usage_record(&json!({"result": "x"}), "9", &turn(&m), 1).is_none());
    }
}
