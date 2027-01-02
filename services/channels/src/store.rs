use rusqlite::Connection;
use std::sync::{Arc, Mutex};

// Un solo file: coda di consegna e turni. Il lucchetto non si tiene mai attraverso un await.
pub type Db = Arc<Mutex<Connection>>;

pub fn open(path: &str) -> rusqlite::Result<Db> {
    let c = Connection::open(path)?;
    c.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = FULL;
         CREATE TABLE IF NOT EXISTS outbox (
           id INTEGER PRIMARY KEY, channel TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT, text TEXT NOT NULL,
           origin TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
           created INTEGER NOT NULL, error TEXT);
         CREATE INDEX IF NOT EXISTS outbox_due ON outbox(status, next_at);
         CREATE TABLE IF NOT EXISTS turns (
           id INTEGER PRIMARY KEY, key TEXT NOT NULL, channel TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT,
           chat_type TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, meta TEXT);
         CREATE TABLE IF NOT EXISTS log (t INTEGER NOT NULL, what TEXT NOT NULL, detail TEXT);
         CREATE TABLE IF NOT EXISTS cron_runs (
           id INTEGER PRIMARY KEY, job TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER, status TEXT NOT NULL, error TEXT);
         CREATE INDEX IF NOT EXISTS cron_runs_job ON cron_runs(job, start);
         CREATE INDEX IF NOT EXISTS log_t ON log(t);
         CREATE INDEX IF NOT EXISTS cron_runs_open ON cron_runs(job) WHERE end IS NULL;
         CREATE INDEX IF NOT EXISTS turns_key_status ON turns(key, status);
         CREATE INDEX IF NOT EXISTS outbox_origin ON outbox(origin);
         CREATE TABLE IF NOT EXISTS seen (channel TEXT NOT NULL, msg_id TEXT NOT NULL, t INTEGER NOT NULL, PRIMARY KEY (channel, msg_id));
         CREATE INDEX IF NOT EXISTS seen_t ON seen(channel, t);
         CREATE TABLE IF NOT EXISTS promises (
           id INTEGER PRIMARY KEY, channel TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT, text TEXT NOT NULL,
           created INTEGER NOT NULL, closed INTEGER, closed_text TEXT);
         CREATE INDEX IF NOT EXISTS promises_open ON promises(chat) WHERE closed IS NULL;
         CREATE TABLE IF NOT EXISTS invites (channel TEXT NOT NULL, user TEXT NOT NULL, t INTEGER NOT NULL, PRIMARY KEY (channel, user));
         CREATE TABLE IF NOT EXISTS skipped (
           channel TEXT NOT NULL, chat TEXT NOT NULL, msg_id TEXT NOT NULL, since INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 1,
           PRIMARY KEY (channel, msg_id));
         -- i lavori in background lanciati da un turno (06/11): destinazione e Meta sono copiati dal turno alla
         -- registrazione, così il rientro non dipende dalla riga in `turns` (che il prune toglie dopo 30 giorni).
         -- AUTOINCREMENT: un id cancellato non torna a un lavoro nuovo, così le sue note non si attaccano a un altro.
         -- «jobs» è dei cron, da qui il nome. topic_id vale '' per ciò che Topics non conosce (pid, lavori a mano):
         -- una colonna senza NULL, perché in un UNIQUE i NULL sono tutti diversi e il doppio start farebbe due righe.
         CREATE TABLE IF NOT EXISTS bg_jobs (
           id INTEGER PRIMARY KEY AUTOINCREMENT, turn_id INTEGER NOT NULL, key TEXT NOT NULL, channel TEXT NOT NULL, chat TEXT NOT NULL,
           thread TEXT, chat_type TEXT NOT NULL, topic_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL, ref TEXT NOT NULL,
           label TEXT NOT NULL, eta_min INTEGER, meta TEXT NOT NULL, wakes INTEGER NOT NULL DEFAULT 1, started INTEGER NOT NULL,
           ended INTEGER, exit_code INTEGER, state TEXT NOT NULL DEFAULT 'running', notified INTEGER NOT NULL DEFAULT 0,
           wake_msg TEXT, result TEXT, registered INTEGER, UNIQUE (topic_id, ref));
         CREATE INDEX IF NOT EXISTS bg_jobs_state ON bg_jobs(state);
         -- una riga per ogni avviso già accodato di un lavoro (partenza, 15, 45, 90, esito…): il tick non lo ripete
         CREATE TABLE IF NOT EXISTS bg_notes (job_id INTEGER NOT NULL, mark TEXT NOT NULL, PRIMARY KEY (job_id, mark));
         -- un giro in più chiesto all'agente per un lavoro (tick.rs, ask_with): la riga c'è finché il giro non finisce, così
         -- un riavvio a metà lo rifà con lo stesso testo (Topics lo riconosce dalla chiave e non rifà niente) invece di perderlo
         CREATE TABLE IF NOT EXISTS bg_rounds (
           id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL, mark TEXT NOT NULL, failure INTEGER NOT NULL, text TEXT,
           before_id INTEGER, started INTEGER, created INTEGER NOT NULL);
         -- gli agenti chiusi perché fermi che hanno già avuto il giro di ripresa dal padre (tick.rs, `stale_prompt`): un
         -- `send_to_agent` rimette lo stesso agente in registro con la riga nuova, e il conto della catena si perderebbe
         CREATE TABLE IF NOT EXISTS bg_stale_asked (topic_id TEXT NOT NULL, ref TEXT NOT NULL, at INTEGER NOT NULL);
         -- ciò che resta da fare a un turno già chiuso (turn.rs, after_close): registrare i lavori lanciati, il giro in più
         -- per l'ospite rimasto senza risposta, quello per il lavoro staccato. `stage` è il prossimo passo: un riavvio a metà
         -- riprende da lì (il giro in più, nel muro, si riaggancia al giro staccato) invece di perdere tutto (09/11)
         CREATE TABLE IF NOT EXISTS turn_after (
           turn_id INTEGER PRIMARY KEY, stage INTEGER NOT NULL, stopped INTEGER NOT NULL, failed INTEGER NOT NULL,
           ask_again INTEGER NOT NULL, text TEXT NOT NULL, row_text TEXT NOT NULL);
         -- le chiavi già accodate una volta (outbox.rs, enqueue_keyed): la risposta di un turno, l'uscita di un giro cron.
         -- Scritte insieme alle righe: un riavvio che rifà la chiusura del lavoro non rimanda ciò che è già in coda
         CREATE TABLE IF NOT EXISTS outbox_once (key TEXT PRIMARY KEY, t INTEGER NOT NULL);
         -- Claude senza quota (quota.rs): un blocco per percorso del motore, con l'ora del ritorno e se è già stato detto
         CREATE TABLE IF NOT EXISTS probes (
           id INTEGER PRIMARY KEY, t INTEGER NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL, ok INTEGER NOT NULL,
           latency_ms INTEGER NOT NULL, cause TEXT, detail TEXT);
         CREATE INDEX IF NOT EXISTS probes_target ON probes(target, kind, id);
         CREATE TABLE IF NOT EXISTS quota (
           path TEXT PRIMARY KEY, since INTEGER NOT NULL, until INTEGER NOT NULL, known INTEGER NOT NULL, why TEXT,
           told INTEGER NOT NULL DEFAULT 0);",
    )?;
    // colonne aggiunte dopo: su un file vecchio l'ALTER passa una volta, poi fallisce in silenzio
    let _ = c.execute("ALTER TABLE outbox ADD COLUMN media TEXT", []);
    // la ricevuta di ogni invio (05/11): dei 567 messaggi mandati dal 03/11 non restava né id né ora, il testo si
    // toglie a invio riuscito. remote_id lo dà il canale, sent_at è l'ora dell'invio, le altre due vengono dalle ricevute
    for col in ["remote_id TEXT", "sent_at INTEGER", "delivered_at INTEGER", "read_at INTEGER"] {
        let _ = c.execute(&format!("ALTER TABLE outbox ADD COLUMN {col}"), []);
    }
    // fingerprint of the delivered text (outbox::text_digest): the text is emptied on success, the duplicate check
    // of the final answer (turn.rs final_is_report) compares against this instead
    let _ = c.execute("ALTER TABLE outbox ADD COLUMN digest TEXT", []);
    let _ = c.execute("CREATE INDEX IF NOT EXISTS outbox_remote ON outbox(channel, remote_id) WHERE remote_id IS NOT NULL", []);
    // cosa ha detto il giro: serve a giudicare se un job è utile, anche quando non consegna a nessuno (05/11)
    let _ = c.execute("ALTER TABLE cron_runs ADD COLUMN output TEXT", []);
    // la cartella del giro staccato di un job a comando (detach_run.rs): il servizio che riparte lo adotta invece di rifarlo
    let _ = c.execute("ALTER TABLE cron_runs ADD COLUMN dir TEXT", []);
    // l'occorrenza che un giro a orario ha servito: l'istante (ms) e l'ora a muro nel fuso di quel momento. Dopo un
    // viaggio verso ovest la stessa ora a muro torna più tardi, e senza saperlo il job girava due volte (28/11)
    let _ = c.execute("ALTER TABLE cron_runs ADD COLUMN due INTEGER", []);
    let _ = c.execute("ALTER TABLE cron_runs ADD COLUMN slot TEXT", []);
    // perché un turno è fallito: la ripresa distingue il guasto passeggero da ciò che rifatto darebbe lo stesso esito (05/11)
    let _ = c.execute("ALTER TABLE turns ADD COLUMN error TEXT", []);
    // chi sta eseguendo il turno (pid): `resume` da riga di comando lo esegue nel suo processo e, se muore, il turno resta «pending» (05/11, turno 990388)
    let _ = c.execute("ALTER TABLE turns ADD COLUMN runner INTEGER", []);
    // set to 'voluto' by a turn that ended in a silence it chose (NO_REPLY): a quiet end without it counts as lost in health
    let _ = c.execute("ALTER TABLE turns ADD COLUMN silence TEXT", []);
    // quando il lavoro è entrato nel registro, cioè a fine del turno che l'ha lanciato: serve a dire se è finito prima o dopo di lui
    let _ = c.execute("ALTER TABLE bg_jobs ADD COLUMN registered INTEGER", []);
    // il pid del processo di un comando, letto da Topics finché lo vede: se poi sparisce dall'elenco, un processo ancora vivo non è perso (08/11)
    let _ = c.execute("ALTER TABLE bg_jobs ADD COLUMN pid INTEGER", []);
    // la catena dei ritentativi (08/11): la radice è il primo lavoro (se stesso, o la radice di chi l'ha rilanciato dopo un guasto),
    // `attempt` il numero d'ordine. Il testo del giro sul guasto si decide guardando solo questi due.
    let _ = c.execute("ALTER TABLE bg_jobs ADD COLUMN root_job_id INTEGER", []);
    let _ = c.execute("ALTER TABLE bg_jobs ADD COLUMN attempt INTEGER NOT NULL DEFAULT 1", []);
    let _ = c.execute("UPDATE bg_jobs SET root_job_id = id WHERE root_job_id IS NULL", []);
    // l'ultimo passo del lavoro già detto in chat e quando (08/11): un avviso che lo ritrova uguale dice «nessun passo nuovo»
    // invece di ripeterlo. Il lavoro 53 ha dato tre righe «ancora in corso, N min» vuote e poi più niente per ore
    let _ = c.execute("ALTER TABLE bg_jobs ADD COLUMN card TEXT", []);
    let _ = c.execute("ALTER TABLE bg_jobs ADD COLUMN card_project TEXT", []);
    let _ = c.execute("ALTER TABLE bg_jobs ADD COLUMN last_step TEXT", []);
    // promesse verso il proprietario (19/11): `owner` = l'ha ricevuta lui, `nudges` = battiti già dati (chat_beat.rs)
    let _ = c.execute("ALTER TABLE promises ADD COLUMN owner INTEGER NOT NULL DEFAULT 0", []);
    let _ = c.execute("ALTER TABLE promises ADD COLUMN nudges INTEGER NOT NULL DEFAULT 0", []);
    // attesa senza modello: comando che dà lo stato aspettato, ultimo stato visto, ultimo controllo e cambio non ancora detto
    // all'agente (chat_beat.rs)
    let _ = c.execute("ALTER TABLE promises ADD COLUMN watch_cmd TEXT", []);
    let _ = c.execute("ALTER TABLE promises ADD COLUMN watch_state TEXT", []);
    let _ = c.execute("ALTER TABLE promises ADD COLUMN watch_checked INTEGER NOT NULL DEFAULT 0", []);
    let _ = c.execute("ALTER TABLE promises ADD COLUMN watch_change TEXT", []);
    // the time promised to the owner («entro le 15:40»), in ms; NULL = no time. `due_beaten`: the beat at that time already ran (chat_beat.rs)
    let _ = c.execute("ALTER TABLE promises ADD COLUMN due_at INTEGER", []);
    let _ = c.execute("ALTER TABLE promises ADD COLUMN due_beaten INTEGER NOT NULL DEFAULT 0", []);
    let _ = c.execute("ALTER TABLE bg_jobs ADD COLUMN last_step_at INTEGER", []);
    // l'ultima volta che si è letto il passo (anche senza riga): la cadenza lo rilegge ogni ora, ma un passo fermo si
    // ridice solo a intervalli che raddoppiano (`tick::due`), invece di 14 righe uguali al giorno
    let _ = c.execute("ALTER TABLE bg_jobs ADD COLUMN step_checked INTEGER", []);
    // l'ultima volta che Topics ha visto il lavoro in corso (il tick lo scrive a ogni giro): la salute non conta fra i
    // «lavori aperti da ore» quelli che Topics vede vivi e che hanno dato un passo da poco
    let _ = c.execute("ALTER TABLE bg_jobs ADD COLUMN alive_at INTEGER", []);
    // l'ultimo segno di vita letto di un sottoagente (l'ora del suo ultimo messaggio, `Probe::agent_last_activity`): il fermo
    // si decide da qui, non dalla frase di live-work, e si rilegge solo quando sono passate due ore anche da questo
    let _ = c.execute("ALTER TABLE bg_jobs ADD COLUMN activity_at INTEGER", []);
    // The work as the person sees it (18/12, Consorzio thread): every sub-job and every new task handed to the same agent was
    // a fresh row, so the ⏳ line restarted at «15 min» and lost the estimate («stima non data» in 35 of 87 lines). A job that
    // joins a work in progress carries its start, its name and its estimate (`bg::register_in_chain`); `said_*` is what the
    // last ⏳ line of that work told the chat, so a later line can say «stima rivista» or skip a repeat (`tick::progress_text`).
    for col in ["work_started INTEGER", "work_label TEXT", "eta_inherited INTEGER", "said_eta INTEGER", "said_left INTEGER", "said_at INTEGER"] {
        let _ = c.execute(&format!("ALTER TABLE bg_jobs ADD COLUMN {col}"), []);
    }
    // ciò che si vede in una chat, da chiunque arrivi (16/11): l'ospite nel muro, i turni del proprietario e il lavoro di Jarvis
    // hanno sessioni diverse nella stessa chat e non si vedevano. In #owner-with-jarvis il muro non sapeva che il proprietario
    // aveva autorizzato un ospite e ha taciuto al suo «fammi sapere». Il testo resta qui due giorni, non oltre
    let _ = c.execute_batch(
        "CREATE TABLE IF NOT EXISTS delivery_times (channel TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT, turn_id INTEGER, t INTEGER NOT NULL, due INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS chat_log (channel TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT, t INTEGER NOT NULL, who TEXT NOT NULL, text TEXT NOT NULL);
         CREATE INDEX IF NOT EXISTS chat_log_chat ON chat_log(channel, chat, t);",
    );
    // One-off data fixes, each run once per database: the row in `once_done` is the marker.
    let _ = c.execute("CREATE TABLE IF NOT EXISTS once_done (name TEXT PRIMARY KEY, t INTEGER NOT NULL)", []);
    // The lost jobs the code before the self-relaunch already handled (told, or closed in silence: `notified` other than 1)
    // must not get the new one line: with no round in their past it would read a false «non sono riuscito a rilanciarlo».
    // A lost job still waiting for its round (`notified = 1`) gets the new flow like any later loss.
    // Marker and fix in one transaction: a fix that fails or is cut short leaves no marker, and the next start runs it.
    if let Ok(tx) = c.unchecked_transaction() {
        let first = tx.execute("INSERT OR IGNORE INTO once_done (name, t) VALUES ('lost_told_backfill', ?1)", [now_ms()]).unwrap_or(0) == 1;
        if first && tx.execute("INSERT OR IGNORE INTO bg_notes (job_id, mark) SELECT id, 'lost_told' FROM bg_jobs WHERE state = 'lost' AND COALESCE(notified, 0) <> 1", []).is_ok() {
            let _ = tx.commit();
        }
    }
    // i thread aperti per un discorso nuovo (threads.rs, 09/11)
    crate::threads::init(&c);
    // the owner's Discord mentions, read by local apps (mentions.rs)
    crate::mentions::init(&c);
    crate::card_reply::init(&c)?;
    crate::quiet::init(&c)?;
    crate::retro::init(&c)?;
    index_idle_lookups(&c)?;
    Ok(Arc::new(Mutex::new(c)))
}

/// Indexes for the lookups the idle loops repeat. Status dots ask, for every thread they know and every few seconds,
/// what is moving in it (`coalesce(thread, chat)`) and which of our messages are service lines (`remote_id`): with no
/// index each question read whole tables from disk, and the service never rested (card 495b8957).
fn index_idle_lookups(c: &Connection) -> rusqlite::Result<()> {
    c.execute_batch(
        "CREATE INDEX IF NOT EXISTS turns_place ON turns(coalesce(thread,chat), channel);
         CREATE INDEX IF NOT EXISTS turns_status ON turns(status);
         CREATE INDEX IF NOT EXISTS turns_chat ON turns(chat, created);
         CREATE INDEX IF NOT EXISTS bg_jobs_place ON bg_jobs(coalesce(thread,chat), channel);
         CREATE INDEX IF NOT EXISTS outbox_place ON outbox(coalesce(thread,chat), channel);
         CREATE INDEX IF NOT EXISTS outbox_remote_id ON outbox(remote_id) WHERE remote_id IS NOT NULL;",
    )
}

/// Quanto resta nel registro della chat (`chat_log`): serve al turno dopo, non alla storia.
pub const CHAT_LOG_KEEP_MS: i64 = 2 * 86_400_000;

/// Una riga visibile nella chat: un messaggio arrivato (`who` = nome e id di chi scrive) o uno partito (`who` = «Jarvis»).
pub fn chat_said(db: &Db, channel: &str, chat: &str, thread: Option<&str>, who: &str, text: &str) {
    let text = text.trim();
    if text.is_empty() || channel == "-" {
        return;
    }
    let text: String = text.chars().take(1500).collect();
    let now = now_ms();
    let c = db.lock().unwrap();
    let _ = c.execute("DELETE FROM chat_log WHERE t < ?1", [now - CHAT_LOG_KEEP_MS]);
    let _ = c.execute("INSERT INTO chat_log (channel, chat, thread, t, who, text) VALUES (?1, ?2, ?3, ?4, ?5, ?6)", (channel, chat, thread.filter(|t| !t.is_empty()), now, who, text));
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

pub fn note(db: &Db, what: &str, detail: &str) {
    note_max(db, what, detail, 200);
}

/// Come `note`, con un tetto più largo: gli scarti tengono il testo di chi ha scritto (04/11: due messaggi privati di
/// un cliente sono spariti e non si è più saputo cosa dicevano).
pub fn note_max(db: &Db, what: &str, detail: &str, max: usize) {
    let detail: String = detail.chars().take(max).collect();
    let _ = db.lock().unwrap().execute("INSERT INTO log (t, what, detail) VALUES (?1, ?2, ?3)", (now_ms(), what, detail));
}

/// Storico oltre `keep_days` giorni: via registro, giri dei cron, turni chiusi e messaggi già consegnati o persi.
/// Ciò che è ancora in corso (turni e invii in attesa) non si tocca mai. Torna le righe tolte.
pub fn prune(db: &Db, keep_days: i64) -> usize {
    let cut = now_ms() - keep_days * 86_400_000;
    let c = db.lock().unwrap();
    [
        // gli avvii restano: il recupero dei cron sa da quando il servizio è vivo (cron::missed)
        "DELETE FROM log WHERE t < ?1 AND what <> 'avvio'",
        "DELETE FROM cron_runs WHERE start < ?1 AND end IS NOT NULL",
        "DELETE FROM turns WHERE created < ?1 AND status <> 'pending'",
        // una promessa aperta da oltre `keep_days` giorni non la guarda più nessuno: il Punto la legge molto prima
        "DELETE FROM promises WHERE created < ?1",
        "DELETE FROM outbox WHERE created < ?1 AND status IN ('sent', 'failed', 'ombra')",
        "DELETE FROM outbox_once WHERE t < ?1",
        // un lavoro ancora in corso resta, a chiuderlo (o a perderlo) ci pensa il tick; le sue note vanno con lui
        "DELETE FROM bg_jobs WHERE started < ?1 AND state <> 'running'",
    ]
    .iter()
    .map(|q| c.execute(q, [cut]).unwrap_or(0))
    .sum::<usize>()
        // le note dei lavori appena tolti: nessun parametro, quindi fuori dall'elenco qui sopra
        + c.execute("DELETE FROM bg_notes WHERE job_id NOT IN (SELECT id FROM bg_jobs)", []).unwrap_or(0)
}

/// Quanto restano i messaggi visti: il recupero del buco sa dire «già arrivato» solo fin qui (discord.rs, `recover_from`).
pub const SEEN_KEEP_MS: i64 = 2 * 86_400_000;

/// Un messaggio in arrivo si annota una volta sola: false se l'id era già stato visto su questo account.
/// Il recupero del buco di Discord rilegge la storia dei canali, e ciò che era già arrivato non deve fare un secondo turno.
pub fn first_seen(db: &Db, channel: &str, msg_id: &str) -> bool {
    let c = db.lock().unwrap();
    // si tengono due giorni, e il più recente di ogni account anche oltre: senza, dopo due giorni di Mac spento il primo
    // messaggio di un altro canale toglieva l'ultimo visto di Discord e il recupero del buco non partiva, in silenzio
    let _ = c.execute("DELETE FROM seen WHERE t < ?1 AND t < (SELECT max(l.t) FROM seen AS l WHERE l.channel = seen.channel)", [now_ms() - SEEN_KEEP_MS]);
    c.execute("INSERT OR IGNORE INTO seen (channel, msg_id, t) VALUES (?1, ?2, ?3)", (channel, msg_id, now_ms())).map(|n| n == 1).unwrap_or(true)
}

/// Quando è arrivato l'ultimo messaggio su questo account: da lì riparte il recupero del buco.
pub fn last_seen(db: &Db, channel: &str) -> Option<i64> {
    db.lock().unwrap().query_row("SELECT max(t) FROM seen WHERE channel = ?1", [channel], |r| r.get(0)).ok().flatten()
}

/// Quante volte un recupero può lasciare indietro lo stesso messaggio prima di rinunciarci (con una traccia).
pub const SKIP_MAX_TRIES: i64 = 5;

/// Un messaggio recuperato che non si è potuto prendere (non se ne conosce il server) e va riprovato.
#[derive(Clone, Debug, PartialEq)]
pub struct Skipped {
    pub chat: String,
    pub msg_id: String,
    // istante appena prima del messaggio: da lì il recupero seguente deve ripartire per rileggerlo
    pub since: i64,
    pub tries: i64,
}

/// Annota (o rinnova, contando un tentativo in più) un messaggio lasciato indietro. `last_seen` misura quando è arrivato
/// l'ultimo messaggio qualunque: bastava un altro messaggio perché la finestra del recupero superasse questo e lo
/// perdesse. Così invece il recupero seguente riparte al più da `since`.
pub fn skip(db: &Db, channel: &str, chat: &str, msg_id: &str, since: i64) {
    let _ = db.lock().unwrap().execute(
        "INSERT INTO skipped (channel, chat, msg_id, since, tries) VALUES (?1, ?2, ?3, ?4, 1)
         ON CONFLICT (channel, msg_id) DO UPDATE SET tries = tries + 1",
        (channel, chat, msg_id, since),
    );
}

/// La riga di `skipped` che non è un messaggio: su questo account c'è un recupero non ancora finito.
pub const UNREAD: &str = "recupero";

/// Un recupero comincia dal punto `since`. Finché non ha letto tutto (`read_through`) il segno tiene indietro la finestra
/// del prossimo, anche se intanto arriva altro (che sposta `last_seen`) o il servizio riparte a metà. Vale il primo segno:
/// uno più recente non accorcia la finestra. Non si abbandona a tentativi, solo a età (`expire_skipped`).
pub fn mark_unread(db: &Db, channel: &str, since: i64) {
    let _ = db.lock().unwrap().execute("INSERT OR IGNORE INTO skipped (channel, chat, msg_id, since, tries) VALUES (?1, '', ?2, ?3, 1)", (channel, UNREAD, since));
}

/// Come comincia, nel registro, la riga `recupero_incompleto` dei canali non letti: `read_through` la ritrova da qui.
pub fn unread_prefix(channel: &str) -> String {
    format!("{channel} non letti ")
}

/// Il recupero ha letto tutto: il segno si toglie, e ciò che era «non letto» da un recupero di prima non manca più.
pub fn read_through(db: &Db, channel: &str) {
    let c = db.lock().unwrap();
    let _ = c.execute("DELETE FROM skipped WHERE channel = ?1 AND msg_id = ?2", (channel, UNREAD));
    let _ = c.execute(
        "UPDATE log SET what = 'recupero_ripreso' WHERE what = 'recupero_incompleto' AND t > ?1 AND detail LIKE ?2",
        (now_ms() - 2 * 86_400_000, format!("{}%", unread_prefix(channel))),
    );
}

/// Il messaggio è stato preso (o deciso): non si riprova più. Vero se c'era una riga.
pub fn unskip(db: &Db, channel: &str, msg_id: &str) -> bool {
    db.lock().unwrap().execute("DELETE FROM skipped WHERE channel = ?1 AND msg_id = ?2", (channel, msg_id)).map(|n| n > 0).unwrap_or(false)
}

pub fn is_skipped(db: &Db, channel: &str, msg_id: &str) -> bool {
    db.lock().unwrap().query_row("SELECT 1 FROM skipped WHERE channel = ?1 AND msg_id = ?2", (channel, msg_id), |_| Ok(())).is_ok()
}

/// Il più vecchio fra i messaggi lasciati indietro: il recupero non parte mai dopo questo.
pub fn oldest_skipped(db: &Db, channel: &str) -> Option<i64> {
    db.lock().unwrap().query_row("SELECT min(since) FROM skipped WHERE channel = ?1", [channel], |r| r.get(0)).ok().flatten()
}

/// I canali da rileggere perché c'è un messaggio lasciato indietro.
pub fn skipped_chats(db: &Db, channel: &str) -> Vec<String> {
    db.lock()
        .unwrap()
        .prepare("SELECT DISTINCT chat FROM skipped WHERE channel = ?1")
        .and_then(|mut q| q.query_map([channel], |r| r.get::<_, String>(0))?.collect())
        .unwrap_or_default()
}

/// Rinuncia ai messaggi lasciati indietro troppe volte, o troppo vecchi perché il recupero li raggiunga ancora
/// (`since < oldest_readable`): li toglie e li torna, perché chi chiama li metta nel registro.
pub fn expire_skipped(db: &Db, channel: &str, oldest_readable: i64) -> Vec<Skipped> {
    let c = db.lock().unwrap();
    let gone: Vec<Skipped> = c
        .prepare("SELECT chat, msg_id, since, tries FROM skipped WHERE channel = ?1 AND (tries >= ?2 OR since < ?3) ORDER BY since")
        .and_then(|mut q| q.query_map((channel, SKIP_MAX_TRIES, oldest_readable), |r| Ok(Skipped { chat: r.get(0)?, msg_id: r.get(1)?, since: r.get(2)?, tries: r.get(3)? }))?.collect())
        .unwrap_or_default();
    for g in &gone {
        let _ = c.execute("DELETE FROM skipped WHERE channel = ?1 AND msg_id = ?2", (channel, &g.msg_id));
    }
    gone
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ReceiptKind {
    Delivered,
    Read,
}

/// Una ricevuta del canale su un nostro messaggio: la prima ora resta, una ripetizione non la sposta, e una lettura
/// che arriva prima della consegna dà anche la consegna. Vero se l'id è un nostro invio.
/// `channel` è il nome nella coda, uguale a quello della riga (oggi le ricevute le dà solo «whatsapp»).
pub fn receipt(db: &Db, channel: &str, remote_id: &str, kind: ReceiptKind, t: i64) -> bool {
    let sql = match kind {
        ReceiptKind::Delivered => "UPDATE outbox SET delivered_at = COALESCE(delivered_at, ?1) WHERE channel = ?2 AND remote_id = ?3",
        ReceiptKind::Read => "UPDATE outbox SET read_at = COALESCE(read_at, ?1), delivered_at = COALESCE(delivered_at, ?1) WHERE channel = ?2 AND remote_id = ?3",
    };
    db.lock().unwrap().execute(sql, (t, channel, remote_id)).map(|n| n > 0).unwrap_or(false)
}

/// Quanto vale l'invito a scrivere in privato: due giorni.
pub const INVITE_TTL_MS: i64 = 2 * 86_400_000;

/// Jarvis ha invitato `user` a scrivergli in privato su questo account: da ora quel privato è ammesso (dentro i muri).
pub fn invite(db: &Db, channel: &str, user: &str) {
    let _ = db.lock().unwrap().execute("INSERT OR REPLACE INTO invites (channel, user, t) VALUES (?1, ?2, ?3)", (channel, crate::rules::norm(user), now_ms()));
}

pub fn invited(db: &Db, channel: &str, user: &str) -> bool {
    db.lock()
        .unwrap()
        .query_row("SELECT 1 FROM invites WHERE channel = ?1 AND user = ?2 AND t > ?3", (channel, crate::rules::norm(user), now_ms() - INVITE_TTL_MS), |_| Ok(()))
        .is_ok()
}

/// Questo messaggio è già passato di qui? Sola lettura: `first_seen` lo annota, questo no.
pub fn already_seen(db: &Db, channel: &str, msg_id: &str) -> bool {
    db.lock().unwrap().query_row("SELECT 1 FROM seen WHERE channel = ?1 AND msg_id = ?2", (channel, msg_id), |_| Ok(())).is_ok()
}

/// I privati già visti su questo account (turni e scarti): Discord non li elenca a un bot, quindi il recupero del buco
/// riparte da questi. Il canale del registro è `canale:account:chat`, come lo scrive `receive`.
pub fn dm_chats(db: &Db, channel: &str) -> Vec<String> {
    let c = db.lock().unwrap();
    let mut out: Vec<String> = c
        .prepare("SELECT DISTINCT chat FROM turns WHERE channel = ?1 AND chat_type = 'dm'")
        .and_then(|mut q| q.query_map([channel], |r| r.get::<_, String>(0))?.collect())
        .unwrap_or_default();
    let stopped: Vec<String> = c
        .prepare("SELECT DISTINCT detail FROM log WHERE what = 'fermato:dm_non_ammesso'")
        .and_then(|mut q| q.query_map([], |r| r.get::<_, String>(0))?.collect())
        .unwrap_or_default();
    for d in stopped {
        let mut p = d.splitn(3, ':');
        let (Some(ch), Some(acc), Some(rest)) = (p.next(), p.next(), p.next()) else { continue };
        if crate::channel::send_key(ch, acc) == channel {
            out.extend(rest.split_whitespace().next().map(str::to_string));
        }
    }
    out.sort();
    out.dedup();
    out
}

/// Quanto dopo la chiusura un turno presta ancora la sua chat a `jc s -t` e `cron add -t`: un agente risvegliato da
/// Topics (fine di un comando o di un sottoagente) scrive ore dopo che il turno è chiuso, e prima usciva con 2.
pub const TURN_DEST_MAX_AGE_MS: i64 = 24 * 3_600_000;

/// Dove risponde un turno: canale (con l'account), chat e thread.
#[derive(Debug, Clone, PartialEq)]
pub struct TurnDest {
    pub channel: String,
    pub chat: String,
    pub thread: Option<String>,
}

/// Un turno com'è su disco, per chi ne copia la destinazione (invio, promemoria, lavori in background).
#[derive(Debug, Clone, PartialEq)]
pub struct TurnRow {
    pub dest: TurnDest,
    pub key: String,
    pub chat_type: String,
    /// Il Meta così com'è salvato (JSON), senza interpretarlo.
    pub meta: Option<String>,
}

/// The turn that took the message of turn `id`, or `id` itself when the row was not joined to another one. A merged row
/// never runs, so whoever names it («jc s -t N» with the number of the latest message) means the turn that answers it.
/// Merged while queued it says which one (`turno:N`); joined into the turn in flight (`steer:…`) it is the last row of
/// the same conversation before it that was not joined itself. 29/12: the answer to turn 1003555, joined to 1003554
/// six minutes before, was refused as «does not exist» and lost.
pub fn taking_turn(db: &Db, id: &str) -> String {
    let c = db.lock().unwrap();
    let mut id = id.to_string();
    // a chain only goes back to earlier rows: the bound is for a damaged table
    for _ in 0..8 {
        let Ok((row, key, error)) = c.query_row("SELECT id, key, error FROM turns WHERE id = ?1 AND status = 'unito'", [&id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?))) else { break };
        let error = error.unwrap_or_default();
        let taker = match error.strip_prefix("turno:") {
            Some(n) => n.parse::<i64>().ok(),
            None if error.starts_with("steer:") => c.query_row("SELECT MAX(id) FROM turns WHERE key = ?1 AND id < ?2 AND status != 'unito'", (&key, row), |r| r.get::<_, Option<i64>>(0)).ok().flatten(),
            None => None,
        };
        match taker.filter(|t| *t < row) {
            Some(t) => id = t.to_string(),
            None => break,
        }
    }
    id
}

/// L'unico posto che risolve «il turno N»: vale per i turni in corso (sempre) e per quelli chiusi (fatti o falliti)
/// da non più di `max_age_ms`. `turn_dest` e la registrazione dei lavori passano di qui, la regola è una.
pub fn turn_row(db: &Db, id: &str, max_age_ms: i64) -> Option<TurnRow> {
    let id = taking_turn(db, id);
    db.lock()
        .unwrap()
        .query_row(
            "SELECT channel, chat, thread, key, chat_type, meta FROM turns WHERE id = ?1 AND (status = 'pending' OR (status IN ('done', 'failed') AND created > ?2))",
            (id, now_ms() - max_age_ms),
            |r| Ok(TurnRow { dest: TurnDest { channel: r.get(0)?, chat: r.get(1)?, thread: r.get(2)? }, key: r.get(3)?, chat_type: r.get(4)?, meta: r.get(5)? }),
        )
        .ok()
}

/// Dove risponde un turno, per l'invio e per i promemoria: il thread non si perde per strada.
pub fn turn_dest(db: &Db, id: &str, max_age_ms: i64) -> Option<TurnDest> {
    turn_row(db, id, max_age_ms).map(|t| t.dest)
}

/// How long after its creation a closed turn still takes a bare `jc s -t N` (turns have no end column: the age counts from
/// `created`, and a turn still running is never stale). Older than this, the send must name its destination: on 25/11 a
/// message about another job went to the Branding thread through a turn closed 19 hours before.
pub const TURN_SEND_MAX_IDLE_MS: i64 = 60 * 60_000;

/// A closed turn that no longer lends its chat to a bare `--turn` send, with what the refusal says about it.
#[derive(Debug, Clone, PartialEq)]
pub struct StaleTurn {
    /// Thread title (from the tracked threads, else the chat title in the turn Meta), if known.
    pub title: Option<String>,
    pub channel: String,
    pub chat: String,
    pub thread: Option<String>,
}

/// Is turn `id` closed for more than `TURN_SEND_MAX_IDLE_MS`? Exempt (None) when the send names a job of that turn (`job`),
/// or when the turn still has a job to deliver: running, or finished and not yet closed by its wake, or finished within the
/// last hour. That is the agent woken by Topics writing the outcome, the one legitimate late sender.
pub fn stale_turn(db: &Db, id: &str, job: Option<&str>, now: i64) -> Option<StaleTurn> {
    let c = db.lock().unwrap();
    let (channel, chat, thread, meta): (String, String, Option<String>, Option<String>) = c
        .query_row(
            "SELECT channel, chat, thread, meta FROM turns WHERE id = ?1 AND status IN ('done', 'failed') AND created <= ?2",
            (id, now - TURN_SEND_MAX_IDLE_MS),
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .ok()?;
    if let Some(j) = job {
        if c.query_row("SELECT 1 FROM bg_jobs WHERE id = ?1 AND turn_id = ?2", (j, id), |_| Ok(())).is_ok() {
            return None;
        }
    }
    let live = c
        .query_row(
            "SELECT 1 FROM bg_jobs WHERE turn_id = ?1 AND (state <> 'closed' OR COALESCE(ended, 0) > ?2) LIMIT 1",
            (id, now - TURN_SEND_MAX_IDLE_MS),
            |_| Ok(()),
        )
        .is_ok();
    if live {
        return None;
    }
    let title = thread
        .as_deref()
        .and_then(|t| c.query_row("SELECT title FROM threads WHERE channel = ?1 AND chat = ?2 AND thread = ?3", (&channel, &chat, t), |r| r.get::<_, String>(0)).ok())
        .filter(|t| !t.is_empty())
        .or_else(|| meta.and_then(|m| serde_json::from_str::<serde_json::Value>(&m).ok()).and_then(|m| m["chat_title"].as_str().map(str::to_string)));
    Some(StaleTurn { title, channel, chat, thread })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_invite_lasts_two_days_and_is_per_account() {
        let db = open(":memory:").unwrap();
        assert!(!invited(&db, "discord", "42"));
        invite(&db, "discord", "42");
        assert!(invited(&db, "discord", "42"));
        assert!(!invited(&db, "discord:visione", "42"), "l'invito vale per l'account che l'ha fatto");
        assert!(!invited(&db, "discord", "43"));
        db.lock().unwrap().execute("UPDATE invites SET t = ?1", [now_ms() - INVITE_TTL_MS - 1]).unwrap();
        assert!(!invited(&db, "discord", "42"), "scaduto");
    }

    #[test]
    fn private_chats_come_from_turns_and_stopped_messages() {
        let db = open(":memory:").unwrap();
        db.lock().unwrap().execute("INSERT INTO turns (key, channel, chat, chat_type, text, status, created) VALUES ('k', 'discord', '111', 'dm', '', 'done', 1), ('k2', 'discord', '222', 'group', '', 'done', 1)", []).unwrap();
        note(&db, "fermato:dm_non_ammesso", "discord:default:333 u1 «ciao»");
        note(&db, "fermato:dm_non_ammesso", "discord:visione:444 u2");
        assert_eq!(dm_chats(&db, "discord"), ["111", "333"]);
        assert_eq!(dm_chats(&db, "discord:visione"), ["444"]);
    }
}
