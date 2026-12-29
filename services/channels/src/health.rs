//! Salute dei canali: gira come job ogni 5 minuti, con consegna nel privato del proprietario su Discord.
//! Ogni problema è una riga, e una riga si dice quando porta un fatto nuovo, sulla strada di chi la può curare. Ad
//! il proprietario (stdout del job) va solo «WhatsApp scollegato», e il suo ✅: lo ricollega lui col telefono, e senza WhatsApp
//! il Punto non gli arriva. Il resto lo cura un agente e va nel diario dell'hub (06/11: «1 lavori senza esito» arrivato
//! sei volte in una sera). Il giro (`run`) lo fa solo il job che lancia `health`; a mano o da un agente (`check`) dice
//! com'è adesso e non tocca la sua memoria. Fra i due sceglie `cli`, per `jc health` e per `openclaw health`.
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::process::{Command, Stdio};

/// L'unica riga per il proprietario.
const OFFLINE: &str = "WhatsApp scollegato";
/// On the main node: the Mac's heartbeat (relay.rs) is older than `MAC_SILENT_MS`. What runs only on the Mac (card
/// revisions, the hub's delegation queue) is stopped, and the hub's diary lives on the Mac too: so it goes to il proprietario.
/// The text never carries the age, or every round would be a new line.
pub const MAC_SILENT: &str = "il Mac non si sente da oltre 3 ore: revisioni delle card e deleghe dell'hub ferme finché non torna";
pub const MAC_BACK: &str = "✅ Il Mac risponde di nuovo: revisioni delle card e deleghe dell'hub ripartono.";
/// A Mac that sleeps a while is normal; three hours without a heartbeat is a stop worth saying.
pub const MAC_SILENT_MS: i64 = 3 * 3_600_000;
/// Nel diario una riga sparita si ricorda un'ora: se torna prima senza fatti nuovi non si ridice. Il 06/11 la coda di
/// WhatsApp ferma andava e veniva, e ogni ritorno rifaceva partire l'avviso intero, con dentro righe mai cambiate.
pub const FORGET_MS: i64 = 60 * 60_000;
/// Chiude un avviso del diario quando la sua strada è pulita da `FORGET_MS`.
pub const ALL_CLEAR: &str = "✅ Canali di nuovo a posto.";
/// Chiude per il proprietario un «WhatsApp scollegato» che gli è stato detto, al primo giro in cui WhatsApp torna. La sua strada
/// porta solo WhatsApp: «Canali di nuovo a posto» gli arrivava con i guasti del diario ancora aperti, e lui li credeva
/// sistemati (07/11).
pub const BACK_ONLINE: &str = "✅ Canali: WhatsApp di nuovo collegato.";
/// Quanto può durare un collegamento in corso (avvio, riconnessione della libreria) prima di contare come guasto. Dopo il
/// riavvio delle 23:20:01 del 06/11 la sessione è tornata in 1,3 secondi, ma il job era già girato: «WhatsApp scollegato»
pub const LINK_GRACE_MS: i64 = 2 * 60_000;

/// Il job: stdout per il proprietario e orologio vero. Il diario lo sceglie chi chiama: il servizio passa `hub_diary`, le prove
/// uno finto. Il 06/11 una prova che chiamava il job senza sceglierlo ha scritto due righe nel diario vero.
pub fn run(home: &Path, diary: &mut dyn FnMut(&str, bool) -> bool) -> i32 {
    let ok = round(home, crate::store::now_ms(), &mut |text| println!("{text}"), diary);
    if ok { 0 } else { 1 }
}

/// Da riga di comando, col nome nostro o con quello di OpenClaw: il giro del job solo dentro il job della salute,
/// altrimenti la sola lettura. Il 07/11 `openclaw health` faceva sempre il giro: un agente al battito si prendeva il
/// «WhatsApp scollegato» del proprietario e scriveva nel diario vero.
pub fn cli(home: &Path) -> i32 {
    if in_health_job(home) { run(home, &mut hub_diary) } else { check(home) }
}

/// `JARVIS_CRON_JOB` nomina un job che lancia `health`. Che la variabile ci sia non basta: lo scheduler la dà al comando
/// di ogni job, e la ereditano gli agenti che quel comando sveglia. Il 07/11 il coordinatore del Punto (`punto giro` →
/// `jc cron-run` → turno) e le sessioni di riprendi-limiti (`muse exec`) l'avevano, e il loro `jc health` si prendeva il
/// «WhatsApp scollegato» del proprietario: il job poi taceva, e a lui arrivava solo il ✅ di una caduta mai saputa. Il job si
/// legge dove lo legge lo scheduler (jobs.json, o l'ultima copia buona se uno script l'ha scritto a metà), e `health`
/// può stare dietro un involucro come cron-clean.
/// Il job va scritto come argv, `jc cron add … --command-argv '["<binario>","health"]'`, mai con `--command`, che lo
/// mette in `sh -lc`: dentro una shell non si distingue da un agente svegliato da un job che lancia `jc health`, e
/// riconoscerlo lì riaprirebbe il buco qui sopra (07/11: provato e scartato). Scritto in shell, il job cadrebbe in
/// `check` e manderebbe al proprietario tutto il quadro a ogni giro.
fn in_health_job(home: &Path) -> bool {
    let Ok(id) = crate::envvar::var("JARVIS_CRON_JOB") else { return false };
    let jobs: Vec<crate::cron::Job> = ["jobs.json", "jobs.last-good.json"]
        .iter()
        .find_map(|f| serde_json::from_str(&std::fs::read_to_string(home.join(f)).ok()?).ok())
        .unwrap_or_default();
    jobs.iter().any(|j| j.id == id && matches!(&j.run, crate::cron::Run::Command { argv, .. } if argv.iter().skip(1).any(|a| a == "health" || a == "salute")))
}

/// Threshold after which the first reply of a turn counts as slow (measured p50 10 s, p95 167 s).
pub const SLOW_REPLY_MS: i64 = 180_000;

/// Finished turns of chats (not cron or internal) with no outbox row of their own and no `silence` mark.
pub const LOST_TURNS_SQL: &str = "SELECT '', t.id FROM turns t WHERE t.status = 'done' AND t.created > ?1 AND t.channel != '-'
    AND t.silence IS NULL AND t.error IS NULL AND t.key NOT LIKE 'cron:%'
    AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.origin IN ('turno:' || t.id, 'invio:' || t.id)
                    OR (o.origin = 'manda:' || t.id AND o.channel = t.channel AND o.chat = t.chat))";

/// Turns whose first reply left more than `SLOW_REPLY_MS` after the message arrived.
pub fn slow_turns_sql() -> String {
    format!(
        "SELECT '', t.id FROM turns t WHERE t.created > ?1 AND t.key NOT LIKE 'cron:%' AND t.key NOT LIKE '{}%'
         AND (SELECT MIN(o.created) FROM outbox o WHERE o.origin IN ('turno:' || t.id, 'invio:' || t.id)) - t.created > {SLOW_REPLY_MS}",
        crate::turn::JARVIS_WORK_PREFIX
    )
}

/// A Discord message that enters later than this after it was written is late (normal: 0.3 to 3 s).
pub const LATE_INBOUND_MS: i64 = 20_000;

/// Discord messages of the last hour that entered late: the id carries the time of writing, `seen.t` is the arrival.
/// The `#agenti` rows repeat a message already counted. WhatsApp is out: `seen` does not keep when it was written.
pub fn late_inbound_sql() -> String {
    format!(
        "SELECT '', CAST(msg_id AS INTEGER) FROM seen WHERE (channel = 'discord' OR channel LIKE 'discord:%') AND channel NOT LIKE '%#agenti'
         AND msg_id NOT GLOB '*[^0-9]*' AND t > ?1 AND t - ((CAST(msg_id AS INTEGER) >> 22) + {}) > {LATE_INBOUND_MS}",
        crate::channel::discord_snowflake_ms(0)
    )
}

/// Un problema di adesso: la riga e i fatti che conta (righe della coda, turni, voci del log, lavori). Il testo da solo
/// non basta a dire se è nuovo: «1 lavori senza esito» alle 11 e alle 12 può essere un lavoro diverso.
struct Problem {
    text: String,
    facts: BTreeSet<i64>,
    /// Una coda ferma è un fermo solo finché dentro resta qualcosa di già visto, anche mentre cresce o si svuota a
    /// metà; ogni altra riga conta fatti che succedono una volta (un messaggio perso, un lavoro senza esito).
    queue: bool,
}

impl Problem {
    /// Porta qualcosa da dire rispetto a `known`: una coda quando non ha più niente del fermo già visto, ogni altra riga
    /// quando ha un fatto mai detto.
    fn is_news(&self, known: &BTreeSet<i64>) -> bool {
        if self.queue { self.facts.is_disjoint(known) } else { !self.facts.is_subset(known) }
    }
}

/// Il quadro di adesso, un problema per voce; vuoto se tutto va.
pub fn problems(home: &Path, now_ms_val: i64) -> Result<Vec<String>, String> {
    Ok(findings(home, now_ms_val)?.into_iter().map(|p| p.text).collect())
}

/// I problemi di adesso, una riga ciascuno coi suoi fatti.
fn findings(home: &Path, now_ms_val: i64) -> Result<Vec<Problem>, String> {
    let c = rusqlite::Connection::open_with_flags(home.join("channels.sqlite"), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "channels.sqlite non si apre".to_string())?;
    let _ = c.busy_timeout(std::time::Duration::from_secs(30));
    let (mut problems, service) = role_findings(home, now_ms_val);
    // a live service without channels has no WhatsApp session: nothing to say about it, and an old flag proves nothing
    if service.as_ref().is_none_or(|s| s.channels) && whatsapp_down(home, now_ms_val) {
        // il fatto è la caduta: se il proprietario ricollega e WhatsApp ricade fra due giri, la riga non manca mai ma la caduta
        // è un'altra, e lui crede di averlo sistemato
        problems.push(Problem { text: OFFLINE.to_string(), facts: fell_at(home).into_iter().collect(), queue: false });
    }
    // gli id di ciò che trova una query, per canale (la prima colonna)
    let ids = |sql: &str, t: i64| {
        let mut by: BTreeMap<String, BTreeSet<i64>> = BTreeMap::new();
        if let Ok(mut q) = c.prepare(sql) {
            for (group, id) in q.query_map([t], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))).into_iter().flatten().flatten() {
                by.entry(group).or_default().insert(id);
            }
        }
        by
    };
    let hour_ago = now_ms_val - 3_600_000;
    // chiusi come falliti nell'ultima ora: next_at di una riga fallita è l'ora in cui si è chiusa. Contava l'ora di
    // nascita, e un messaggio che smette di ritentare dopo un'ora non si vedeva mai
    for (ch, facts) in ids("SELECT channel, id FROM outbox WHERE status = 'failed' AND next_at > ?1", hour_ago) {
        problems.push(Problem { text: format!("{} messaggi non consegnati su {ch} nell'ultima ora", facts.len()), facts, queue: false });
    }
    // un messaggio che aspetta da oltre 15 minuti: il canale è fermo anche se la sessione sembra viva
    // (04/11 12:21-12:30, WhatsApp «client is not connected» e nessun avviso)
    for (ch, facts) in ids("SELECT channel, id FROM outbox WHERE status = 'pending' AND created < ?1", now_ms_val - 15 * 60_000) {
        // senza il numero: è lo stesso fermo mentre la coda cresce
        problems.push(Problem { text: format!("messaggi fermi in coda su {ch} da oltre 15 minuti"), facts, queue: true });
    }
    let all = |sql: &str, t: i64| ids(sql, t).into_values().flatten().collect::<BTreeSet<i64>>();
    // un turno in coda da mezz'ora la cui chat di Topics sta ancora rispondendo lavora, non è fermo (09/11, 991478: il
    // motore aspettava una CI da 9 minuti). Senza risposta da Topics si contano tutti, come prima
    let live = crate::engine::streaming_topics(home).unwrap_or_default();
    // un messaggio del proprietario fermo dietro un turno che lavora ancora non è «fermo» per la riga sopra, ma lui aspetta: il
    // 01/12 tre suoi messaggi sono rimasti dietro il turno 997414 per due ore (`behind`)
    let mut behind = BTreeSet::new();
    let stuck: BTreeSet<i64> = {
        let mut out = BTreeSet::new();
        if let Ok(mut q) = c.prepare("SELECT id, key, chat_type, meta FROM turns WHERE status = 'pending' AND created < ?1") {
            let rows = q.query_map([now_ms_val - 30 * 60_000], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, Option<String>>(3)?)));
            for (id, key, chat_type, meta) in rows.into_iter().flatten().flatten() {
                let owner = meta.and_then(|m| serde_json::from_str::<crate::turn::Meta>(&m).ok()).is_some_and(|m| m.owner);
                let topic = crate::engine::topic_id(home, crate::engine::conv_key(&key, owner, &chat_type));
                if !topic.is_some_and(|t| live.contains(&t)) {
                    out.insert(id);
                } else if owner && queued_behind(&c, id, &key) {
                    behind.insert(id);
                }
            }
        }
        out
    };
    let counted = [
        (stuck, true, "turni fermi in coda da oltre mezz'ora"),
        (behind, true, "messaggi del proprietario in coda da oltre mezz'ora dietro un turno ancora al lavoro"),
        // ciò che la fine del turno non riprende da sola (turn.rs, `owner_awaits_reply`): il giro in più è rimasto in silenzio,
        // o la chat è anche di altre persone e il silenzio dopo il lavoro resta una scelta da guardare
        (all("SELECT '', rowid FROM log WHERE what = 'proprietario_ancora_senza_risposta' AND t > ?1", hour_ago), false, "messaggi del proprietario rimasti senza risposta anche dopo il giro in più nell'ultima ora"),
        (all("SELECT '', rowid FROM log WHERE what = 'proprietario_silenzio_condiviso' AND t > ?1", hour_ago), false, "messaggi del proprietario chiusi in silenzio dopo il lavoro in una chat con altre persone nell'ultima ora"),
        (all("SELECT '', id FROM turns WHERE status = 'failed' AND created > ?1", hour_ago), false, "turni falliti nell'ultima ora (perché: engine.log)"),
        // a finished turn with no message in the outbox and no chosen silence is a lost reply, not a choice
        (all(LOST_TURNS_SQL, hour_ago), false, "turni chiusi senza risposta e senza silenzio voluto nell'ultima ora"),
        // first reply later than the slow threshold: the p95 over 14 days was 167 s and nothing fired before the timeout
        (all(&slow_turns_sql(), hour_ago), false, "turni con la prima risposta oltre la soglia di lentezza nell'ultima ora"),
        // 29/12: one silent address of Discord delayed every message by 76 s for four hours and this said «Canali a posto».
        // Counted like a stopped queue: one line for the whole stretch, not one per message
        (all(&late_inbound_sql(), hour_ago), true, "messaggi Discord entrati con oltre 20 secondi di ritardo nell'ultima ora"),
        (all("SELECT '', rowid FROM log WHERE what = 'ospite_senza_risposta' AND t > ?1", hour_ago), false, "turni di ospiti finiti senza nessun messaggio partito nell'ultima ora"),
        // una promessa che un giorno di battiti non ha chiuso (chat_beat.rs): fino al 22/11 quelle ai clienti restavano aperte
        // per giorni senza che nessuno le leggesse
        (all("SELECT '', rowid FROM log WHERE what = 'promessa_scaduta' AND t > ?1", hour_ago), false, "promesse scadute senza esito nell'ultima ora (registro: promessa_scaduta)"),
        // un lavoro in background aperto da ore non è più un lavoro che avanza, a meno che Topics lo veda vivo (il tick scrive
        // `alive_at` ogni 30 secondi) e abbia dato un passo o scritto in chat nelle ultime 3 ore (`last_step_at`,
        // `activity_at`), come in `tick::stale`. Solo col passo, un orchestratore vivo che ripete la stessa frase restava
        // «aperto da oltre 3 ore» e teneva `jc health` a 1 (25/11, lavoro 1370 con turni ogni mezz'ora)
        (
            all(
                &format!(
                    "SELECT '', id FROM bg_jobs WHERE state = 'running' AND started < ?1
                     AND NOT (COALESCE(alive_at, 0) > {} AND MAX(COALESCE(last_step_at, 0), COALESCE(activity_at, 0)) > ?1)",
                    now_ms_val - crate::tick::ALIVE_FRESH_MS
                ),
                now_ms_val - 3 * 3_600_000,
            ),
            false,
            "lavori aperti da oltre 3 ore",
        ),
        // «inviato» non è «consegnato»: WhatsApp manda la ricevuta del telefono in meno di un secondo (17/11-01/12: p95 0,6 s,
        // 1293 messaggi su 1301). Senza ricevuta dopo un'ora il messaggio è probabilmente rimasto su un socket morto (26/11
        // 18:06-18:33, sette messaggi mentre il Mac si addormentava) e `delivered_at` non lo leggeva nessuno. Solo l'ultimo giorno.
        (
            all(
                "SELECT '', id FROM outbox WHERE channel = 'whatsapp' AND status = 'sent' AND remote_id IS NOT NULL AND delivered_at IS NULL
                 AND origin NOT LIKE 'chiamata%' AND origin NOT LIKE 'revoca%' AND sent_at < ?1 AND sent_at > ?1 - 86400000",
                now_ms_val - 3_600_000,
            ),
            false,
            "messaggi WhatsApp partiti senza ricevuta di consegna da oltre un'ora",
        ),
        // un recupero di Discord che non ha coperto il periodo (discord.rs, `close_recovery`): messaggi più vecchi di 6 ore, o
        // canali non letti. Il 26 e il 30/11 due blackout di 7 ore hanno lasciato fuori quasi due ore senza che nessuno lo
        // sapesse. Un giorno e non un'ora: la riga si scrive al risveglio del Mac, che può riaddormentarsi prima del giro dopo
        (all("SELECT '', rowid FROM log WHERE what = 'recupero_incompleto' AND t > ?1", now_ms_val - 86_400_000), false, "recuperi Discord incompleti nell'ultimo giorno (registro: recupero_incompleto)"),
        // «senza esito» è ciò che il tick deve ancora consegnare ed è in ritardo: la definizione è quella dei giri che consegnano
        (crate::tick::late_jobs(&c, now_ms_val).iter().map(|j| j.id).collect(), false, "lavori senza esito"),
    ];
    for (facts, queue, what) in counted {
        if !facts.is_empty() {
            problems.push(Problem { text: format!("{} {what}", facts.len()), facts, queue });
        }
    }
    Ok(problems)
}

/// The role of this machine and what the live service did with it. A closed machine runs no job, the health job
/// included: only a check by hand (`jc health`) sees it, and it must not see green. The service writes
/// `service-role` at startup; a role changed afterwards does not open or close its channels until a restart. With a
/// live service (pid in `instance.lock`) and no `service-role` of that pid, the running binary predates the file:
/// nobody knows whether its channels are open, so it is red until a restart, never a green guess.
fn role_findings(home: &Path, now_ms_val: i64) -> (Vec<Problem>, Option<crate::host_role::ServiceRole>) {
    use crate::host_role::{read_dir_state, read_service_role, Role};
    let alive = |pid: u32| pid > 0 && crate::bg::pid_alive(pid);
    let line = |text: String| Problem { text, facts: BTreeSet::new(), queue: false };
    let mut out = Vec::new();
    let now = read_dir_state(home);
    if now.role == Role::Closed {
        out.push(line(format!("macchina chiusa, nessun job gira qui: {}", if now.why.is_empty() { "nessun ruolo" } else { now.why.as_str() })));
    }
    // only once a heartbeat has arrived: before the Mac takes its `mac` role there is nothing to miss yet
    if now.role == Role::Principale && crate::relay::last_heartbeat(home).is_some_and(|t| now_ms_val - t > MAC_SILENT_MS) {
        out.push(line(MAC_SILENT.into()));
    }
    // the lock first: the service writes `service-role` before its pid lands there, so a pid seen here has its file
    let locked = std::fs::read_to_string(home.join("instance.lock")).ok().and_then(|p| p.trim().parse::<u32>().ok()).filter(|p| alive(*p));
    let service = read_service_role(home).filter(|s| alive(s.pid));
    match &service {
        Some(s) => {
            if s.channels != now.role.opens_channels() {
                let had = if s.channels { "con i canali aperti" } else { "senza canali" };
                out.push(line(format!("servizio partito {had} (ruolo {}) ma il ruolo ora è {}: riavviare il servizio", s.role, now.role.as_str())));
            }
            if !s.channels && !s.relay && now.role == Role::Mac {
                out.push(line("ruolo mac senza JARVIS_RELAY_CMD: i messaggi dei job restano in coda".into()));
            }
        }
        None => {
            if let Some(pid) = locked {
                out.push(line(format!("servizio in corso (pid {pid}) senza service-role, binario di prima: canali sconosciuti, riavviare il servizio")));
            }
        }
    }
    (out, service)
}

/// Giù da oltre `LINK_GRACE_MS` (i segnali li scrive `channels::whatsapp::set_link`). Senza l'ora della caduta conta
/// come giù da sempre.
pub(crate) fn whatsapp_down(home: &Path, now_ms_val: i64) -> bool {
    if !home.join("whatsapp.db").exists() || home.join("whatsapp-connected").exists() {
        return false;
    }
    !fell_at(home).is_some_and(|t| now_ms_val - t < LINK_GRACE_MS)
}

/// L'ora della caduta di WhatsApp, finché non torna: `set_link` tiene quella della prima volta.
fn fell_at(home: &Path) -> Option<i64> {
    std::fs::read_to_string(home.join("whatsapp-disconnected")).ok().and_then(|s| s.trim().parse().ok())
}

/// Dove va una riga: al proprietario (stdout, lo consegna il job) o nel diario dell'hub.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Road {
    Owner,
    Diary,
}

/// La strada la decide chi può curare la riga.
fn road(line: &str) -> Road {
    if line == OFFLINE || line == MAC_SILENT { Road::Owner } else { Road::Diary }
}

/// La stessa riga, qualunque sia il conto: «9 turni falliti…» e «8 turni falliti…» sono un avviso solo, e se è nuovo lo
/// dicono i fatti. Il 06/11 il conto che scendeva da 9 a 6 faceva ripartire l'avviso a ogni giro.
fn key(line: &str) -> String {
    line.trim().trim_start_matches(|c: char| c.is_ascii_digit()).trim_start().to_string()
}

/// Ciò che la salute ricorda fra un giro e l'altro, in health.txt.
#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Memory {
    /// Le righe già dette, per chiave.
    lines: BTreeMap<String, Said>,
    /// Le strade su cui è partito un avviso e non ancora il suo ✅: quella del proprietario solo dopo un «WhatsApp scollegato».
    all_clear_owed: BTreeSet<Road>,
}

#[derive(Serialize, Deserialize)]
struct Said {
    road: Road,
    /// L'ultimo testo visto, per chi legge il file.
    text: String,
    /// I fatti già detti, e per una coda anche quelli entrati dopo. Vuoto per «WhatsApp scollegato» del file di prima,
    /// che non li sapeva: vale detta la caduta che c'è al primo giro.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    facts: Option<BTreeSet<i64>>,
    /// Da quando la riga manca (millisecondi); vuoto finché c'è.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    gone_since: Option<i64>,
}

impl Memory {
    /// Il file di questo formato, oppure quello di prima: il testo dell'ultimo avviso, una riga per problema, tutto
    /// arrivato al proprietario e niente nel diario. Resta detta solo la riga che è ancora sua, così il passaggio non gli
    /// ripete «WhatsApp scollegato»; le altre il diario non le ha mai lette, e al primo giro ci vanno se ci sono ancora.
    /// Contate già dette, sulla copia dei dati del 06/11 un lavoro perso sotto la chiave del falso «1 lavori senza
    /// esito» non arrivava a nessuno. Il ✅ del proprietario resta dovuto solo se nel file c'era «WhatsApp scollegato», l'unica
    /// riga che chiude: col file del 07/11, solo «1 lavori senza esito», il primo giro gli mandava «di nuovo a posto».
    fn load(path: &Path) -> Memory {
        let text = std::fs::read_to_string(path).unwrap_or_default();
        if let Ok(m) = serde_json::from_str(&text) {
            return m;
        }
        let mut m = Memory::default();
        for line in text.lines().map(str::trim).filter(|l| !l.is_empty()) {
            if road(line) == Road::Owner {
                m.lines.insert(key(line), Said { road: Road::Owner, text: line.to_string(), facts: None, gone_since: None });
                m.all_clear_owed.insert(Road::Owner);
            }
        }
        m
    }

    /// Prima un file accanto, poi lo scambio: un giro interrotto a metà scrittura non lascia un file illeggibile, che
    /// farebbe ridire tutto al giro dopo.
    fn save(&self, path: &Path) -> bool {
        let tmp = path.with_extension("txt.tmp");
        serde_json::to_string_pretty(self).is_ok_and(|s| std::fs::write(&tmp, s + "\n").is_ok() && std::fs::rename(&tmp, path).is_ok())
    }
}

/// Un giro. `say` è lo stdout del job, che il cron consegna al proprietario; `diary` scrive una riga nel diario dell'hub
/// (il secondo argomento dice se è un problema) e torna vero se l'ha scritta. Falso se qualcosa non è andato: il job
/// esce con errore e la riga non detta si riprova al giro dopo; tre giri falliti di fila li dice il cron.
pub fn round(home: &Path, now: i64, say: &mut dyn FnMut(&str), diary: &mut dyn FnMut(&str, bool) -> bool) -> bool {
    let problems = match findings(home, now) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("{e}");
            return false;
        }
    };
    let path = home.join("health.txt");
    let mut memory = Memory::load(&path);
    let mut ok = true;
    let mut warn = Vec::new();
    for p in &problems {
        let k = key(&p.text);
        if let Some(said) = memory.lines.get_mut(&k) {
            // c'è ancora, o è tornata prima di essere dimenticata: si ridice solo per un fatto nuovo. Il 06/11 un
            // messaggio perso o un lavoro in ritardo dietro uno già detto non arrivavano più a nessuno
            said.gone_since = None;
            said.text = p.text.clone();
            let known = said.facts.get_or_insert_with(|| p.facts.clone());
            if !p.is_news(known) {
                known.extend(&p.facts);
                continue;
            }
        }
        let r = road(&p.text);
        let told = match r {
            Road::Owner => {
                warn.push(p.text.as_str());
                true
            }
            Road::Diary => diary(&format!("⚠️ Canali: {}", p.text), true),
        };
        if told {
            let said = memory.lines.entry(k).or_insert_with(|| Said { road: r, text: p.text.clone(), facts: None, gone_since: None });
            said.road = r;
            said.facts.get_or_insert_with(BTreeSet::new).extend(&p.facts);
            memory.all_clear_owed.insert(r);
        } else {
            ok = false;
        }
    }
    // una riga sparita: al proprietario il ✅ va al primo giro, perché è lui che ricollega e deve sapere sia che è tornato sia
    // che è ricaduto; nel diario si ricorda un'ora, contata dal primo giro in cui manca (un Mac in stop non la fa scadere)
    let present: BTreeSet<String> = problems.iter().map(|p| key(&p.text)).collect();
    // the owner's lines close one by one, each with its own words: a Mac back must not read «WhatsApp di nuovo
    // collegato», and a WhatsApp back must not wait for the Mac
    let closed = |line: &str| memory.lines.get(&key(line)).is_some_and(|s| s.road == Road::Owner) && !present.contains(&key(line));
    let (whatsapp_back, mac_back) = (closed(OFFLINE), closed(MAC_SILENT));
    memory.lines.retain(|k, said| present.contains(k) || (said.road == Road::Diary && now - *said.gone_since.get_or_insert(now) < FORGET_MS));
    // il ✅ va per la strada dell'avviso che chiude, quando lì non resta niente da ricordare
    let mut back_online = false;
    for r in memory.all_clear_owed.clone() {
        if memory.lines.values().any(|s| s.road == r) {
            continue;
        }
        let told = match r {
            Road::Owner => {
                back_online = true;
                true
            }
            Road::Diary => diary(ALL_CLEAR, false),
        };
        if told {
            memory.all_clear_owed.remove(&r);
        } else {
            ok = false;
        }
    }
    // prima si dice e poi si ricorda: un giro interrotto in mezzo dà un doppione, non un buco
    if !warn.is_empty() {
        say(&format!("⚠️ Canali: {}", warn.join("; ")));
    }
    // an owed ✅ with no line behind it (a file of before) still closes as WhatsApp, as it always did
    if whatsapp_back || (back_online && !mac_back) {
        say(BACK_ONLINE);
    }
    if mac_back {
        say(MAC_BACK);
    }
    memory.save(&path) && ok
}

/// A mano (una verifica, un agente): il quadro di adesso, exit 1 se c'è un problema. Non tocca `health.txt`: il 06/11
/// alle 23:24 un `jc health` di verifica si è preso il cambio, e il job non ha più mandato la correzione del falso
/// «WhatsApp scollegato» delle 23:20.
pub fn check(home: &Path) -> i32 {
    match problems(home, crate::store::now_ms()) {
        Ok(p) if p.is_empty() => {
            println!("✅ Canali a posto.");
            0
        }
        Ok(p) => {
            println!("⚠️ Canali: {}", p.join("; "));
            1
        }
        Err(e) => {
            eprintln!("{e}");
            1
        }
    }
}

/// Il diario dell'hub, con il programma indicato da `JARVIS_CHANNELS_DIARIO` (nessuno = nessun diario, niente si scrive);
/// riceve il testo e `--source`/`--outcome` (la prova del binario intero, che non deve mai scrivere nel diario vero). Vero se la
/// riga è scritta.
pub fn hub_diary(text: &str, problem: bool) -> bool {
    // no program configured: there is no hub diary on this installation, so nothing is written
    let Some(program) = crate::envvar::var_os("JARVIS_CHANNELS_DIARIO") else { return false };
    let mut cmd = Command::new(program);
    cmd.arg(text).args(["--source", "salute-canali"]);
    if problem {
        // «error» mette la riga fra i Problemi del diario, dove un agente la trova
        cmd.args(["--outcome", "error"]);
    }
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success())
}

/// Nella stessa chat c'è un turno prima di questo ancora aperto: questo aspetta che finisca.
fn queued_behind(c: &rusqlite::Connection, id: i64, key: &str) -> bool {
    c.query_row("SELECT COUNT(*) FROM turns WHERE key = ?1 AND id < ?2 AND status = 'pending'", (key, id), |r| r.get::<_, i64>(0)).unwrap_or(0) > 0
}
