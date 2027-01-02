// Le promesse di Jarvis nei gruppi hanno un registro: aperte quando il messaggio parte, chiuse da un «fatto» dopo.
use async_trait::async_trait;
use jarvis_channels::channel::{Channel, Inbound, SendResult};
use jarvis_channels::outbox::{Message, Outbox};
use jarvis_channels::promises::{is_closure, is_promise};
use jarvis_channels::store::{self, Db};
use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use tokio::sync::mpsc::UnboundedSender;

struct Ok1;

#[async_trait]
impl Channel for Ok1 {
    fn name(&self) -> &str {
        "f"
    }
    async fn start(&self, _: UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _: &str, _: &str, _: Option<&str>) -> SendResult {
        SendResult::ok()
    }
    async fn stop(&self) {}
}

fn setup() -> (Db, Arc<Outbox>, Arc<AtomicI64>) {
    let db = store::open(":memory:").unwrap();
    let now = Arc::new(AtomicI64::new(1_000_000));
    let channels: HashMap<String, Arc<dyn Channel>> = HashMap::from([("f".to_string(), Arc::new(Ok1) as Arc<dyn Channel>)]);
    let outbox = Arc::new(Outbox::new(db.clone(), channels, Some(Arc::new(|| NOW.load(Ordering::SeqCst)))));
    (db, outbox, now)
}

async fn say(o: &Outbox, chat: &str, text: &str) {
    say_in(o, chat, None, text).await;
}

// ogni messaggio nasce un secondo dopo il precedente: la chiusura vale solo per ciò che è nato prima
async fn say_in(o: &Outbox, chat: &str, thread: Option<&str>, text: &str) {
    NOW.fetch_add(1000, Ordering::SeqCst);
    o.enqueue(Message { channel: "f", chat, thread, text, origin: "t", media: None });
    o.tick().await;
}

static NOW: AtomicI64 = AtomicI64::new(1_000_000);

fn open(db: &Db) -> Vec<(String, String)> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT chat, text FROM promises WHERE closed IS NULL ORDER BY id").unwrap();
    q.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().filter_map(Result::ok).collect()
}

fn logged(db: &Db, what: &str) -> i64 {
    db.lock().unwrap().query_row("SELECT COUNT(*) FROM log WHERE what = ?1", [what], |r| r.get(0)).unwrap()
}

#[test]
fn riconosce_le_frasi_di_promessa() {
    for t in ["Ti scrivo appena è online.", "ti avviso appena finisco", "Vi faccio sapere domani", "ok, TI FACCIO SAPERE", "Ti scrivo non appena è online", "Ti scriverò appena è su", "Vi aggiorno appena finisco", "Le faccio sapere"] {
        assert!(is_promise(t), "{t}");
    }
    for t in ["ti ho scritto ieri", "ecco il file", "faccio sapere a tutti che ", "Ti faccio sapere che da domani il sito è in manutenzione", ""] {
        assert!(!is_promise(t), "{t}");
    }
}

// 02/12: «… ti porto il confronto qui verso le 23:25» (01/12 22:58) non era una promessa, e nessuno l'ha sollecitata
#[test]
fn a_commitment_with_a_time_is_a_promise() {
    for t in ["Ho fatto partire lo studio: ti porto il confronto qui verso le 23:25.", "Entro le 18 te lo mando qui", "ti scrivo l'esito per le 17:30", "Vi mando la bozza entro le 9"] {
        assert!(is_promise(t), "{t}");
    }
    for t in ["La riunione è per le 15.", "ti ho mandato il file alle 15", "Il negozio apre verso le 9", "ti do ragione per le 3 cose che dici", "Ti porto il file. La call è verso le 18"] {
        assert!(!is_promise(t), "{t}");
    }
}

#[test]
fn riconosce_le_parole_di_chiusura() {
    for t in ["Fatto!", "è online", "È uscito ora", "Ecco, provate", "la ricerca è online da stamattina"] {
        assert!(is_closure(t), "{t}");
    }
    // «di fatto», «fattori», «offline» non chiudono niente
    for t in ["di fatto non c'è", "i fattori sono tre", "il sito è offline", "non è ancora online", "stiamo lavorando",
        // frasi dell'italiano comune, e la promessa rifatta con altre parole, trovate dal verifier
        "Ci siamo quasi: appena è online vi scrivo", "Quando sarà online vi avviso", "Sarà online entro stasera", "Non l'ho ancora fatto, manca il deploy",
        "Il sito non è più online da stamattina", "Il fatto è che il server non risponde", "Ho fatto una verifica: il problema c'è ancora",
        "Avete già fatto il pagamento?", "Ecco perché non funziona", "Facciamo la riunione online alle 15?"] {
        assert!(!is_closure(t), "{t}");
    }
}

#[tokio::test]
async fn la_promessa_in_un_gruppo_si_registra_e_si_chiude() {
    let (db, o, _) = setup();
    say(&o, "1@g.us", "Ti scrivo appena la ricerca in Impersonifica è online").await;
    assert_eq!(open(&db), vec![("1@g.us".to_string(), "Ti scrivo appena la ricerca in Impersonifica è online".to_string())]);
    assert_eq!(logged(&db, "promessa"), 1);
    // un'altra chat non la chiude, né un messaggio senza parole di chiusura
    say(&o, "2@g.us", "fatto").await;
    say(&o, "1@g.us", "sto ancora lavorando").await;
    assert_eq!(open(&db).len(), 1);
    say(&o, "1@g.us", "Fatto, la ricerca è online").await;
    assert!(open(&db).is_empty());
    assert_eq!(logged(&db, "promessa_chiusa"), 1);
}

#[tokio::test]
async fn una_chat_privata_e_un_messaggio_non_partito_non_contano() {
    let (db, o, _) = setup();
    say(&o, "39333@s.whatsapp.net", "ti scrivo appena ho finito").await;
    assert!(open(&db).is_empty());
    // ombra: niente parte, niente promessa
    o.shadow.store(true, Ordering::SeqCst);
    say(&o, "1@g.us", "ti scrivo appena ho finito").await;
    assert!(open(&db).is_empty());
}

#[tokio::test]
async fn la_stessa_promessa_due_volte_resta_una_e_il_messaggio_che_promette_non_chiude() {
    let (db, o, _) = setup();
    say(&o, "1@g.us", "ti faccio sapere").await;
    say(&o, "1@g.us", "ti faccio sapere").await;
    assert_eq!(open(&db).len(), 1);
    // promette e dice «ecco» insieme: apre, non chiude
    say(&o, "1@g.us", "Ecco la bozza, ti avviso appena il resto è fatto").await;
    assert_eq!(open(&db).len(), 2);
}

#[tokio::test]
async fn un_gruppo_riconosciuto_dai_turni_conta_anche_senza_g_us() {
    let (db, o, _) = setup();
    db.lock()
        .unwrap()
        .execute("INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created) VALUES ('k', 'f', 'chan42', NULL, 'group', 'x', 'done', 1)", [])
        .unwrap();
    say(&o, "chan42", "ti avviso appena è pronto").await;
    assert_eq!(open(&db).len(), 1);
}

#[tokio::test]
async fn un_thread_non_chiude_la_promessa_di_un_altro() {
    let (db, o, _) = setup();
    say_in(&o, "1@g.us", Some("impersonifica"), "Ti scrivo appena la ricerca è online").await;
    say_in(&o, "1@g.us", Some("logo"), "Fatto, ho aggiornato il font").await;
    say_in(&o, "1@g.us", None, "Fatto!").await;
    assert_eq!(open(&db).len(), 1);
    // la stessa frase in un altro thread è un'altra promessa
    say_in(&o, "1@g.us", Some("logo"), "Ti scrivo appena la ricerca è online").await;
    assert_eq!(open(&db).len(), 2);
    say_in(&o, "1@g.us", Some("impersonifica"), "Fatto, la ricerca è online").await;
    assert_eq!(open(&db).len(), 1);
}

#[tokio::test]
async fn chi_mantiene_una_promessa_e_ne_fa_un_altra_chiude_la_vecchia() {
    let (db, o, _) = setup();
    say(&o, "1@g.us", "Ti scrivo appena la ricerca è online").await;
    say(&o, "1@g.us", "Fatto, la ricerca è online! Per il tasto elimina ti faccio sapere").await;
    assert_eq!(open(&db), vec![("1@g.us".to_string(), "Fatto, la ricerca è online! Per il tasto elimina ti faccio sapere".to_string())]);
}

#[test]
fn i_pezzi_di_un_testo_lungo_non_si_chiudono_fra_loro() {
    let db = store::open(":memory:").unwrap();
    // pezzo 0 con la promessa, pezzo 1 con «Ecco»: nati insieme, partiti uno dopo l'altro
    jarvis_channels::promises::record_sent(&db, "f", "1@g.us", None, "Ti scrivo appena è pronto", "t", 5_000, 5_100);
    jarvis_channels::promises::record_sent(&db, "f", "1@g.us", None, "Ecco intanto il dettaglio", "t", 5_000, 5_200);
    assert_eq!(open(&db).len(), 1);
    // un messaggio nato dopo la chiude
    jarvis_channels::promises::record_sent(&db, "f", "1@g.us", None, "Ecco, è pronto", "t", 6_000, 6_100);
    assert!(open(&db).is_empty());
}

// 19/11: gli impegni verso il proprietario («te lo scrivo qui», «ti aggiorno a…», «lancio… ti dico») sono promesse come «ti scrivo appena»
#[test]
fn riconosce_le_frasi_di_impegno_verso_il_proprietario() {
    for t in [
        "Ok, te lo scrivo qui", "Ti scrivo qui l'esito", "ti scriverò qui", "Vi scrivo qui quando è pronto",
        "L'esito te lo scrivo qui", "L'esito lo porto qui appena chiude", "l'esito lo scriverò qui",
        "Ti aggiorno qui", "Ti aggiorno a fine verifica", "ti aggiornerò a lavoro finito",
        "Lancio la verifica sui sottoagenti e ti dico com'è andata", "Ho lanciato i tre agenti, ti scrivo quando finiscono",
        "ho lanciato la build: ti dico il risultato",
    ] {
        assert!(is_promise(t), "{t}");
    }
    for t in [
        "Te lo avevo scritto qui ieri", "Ti ho scritto qui il link", "Ti scrivo il link", "scrivo qui il riepilogo",
        "Ti aggiorno sul punto della CI: è verde", "Ti aggiorno", "ti aggiornano domani", "L'esito è nel documento",
        "Lancio la build", "Ho lanciato la build e va tutto bene", "Ti dico com'è andata ieri",
        "Ti porto qui il file",
    ] {
        assert!(!is_promise(t), "{t}");
    }
}

fn owner_turn(db: &Db, chat: &str) {
    db.lock().unwrap().execute(
        "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES ('k', 'f', ?1, NULL, 'dm', 'x', 'done', 1, '{\"owner\":true}')",
        [chat],
    ).unwrap();
}

#[tokio::test]
async fn nella_chat_del_proprietario_la_promessa_si_apre_con_owner_e_si_chiude_con_un_esito_lungo() {
    let (db, o, _) = setup();
    owner_turn(&db, "39333@s.whatsapp.net");
    say(&o, "39333@s.whatsapp.net", "Ho lanciato i tre agenti, te lo scrivo qui").await;
    assert_eq!(open(&db).len(), 1);
    let owner: i64 = db.lock().unwrap().query_row("SELECT owner FROM promises", [], |r| r.get(0)).unwrap();
    assert_eq!(owner, 1);
    // un testo breve che non dice «fatto» non chiude; una riga lunga, un esito vero, sì
    say(&o, "39333@s.whatsapp.net", "Sto guardando").await;
    assert_eq!(open(&db).len(), 1);
    say(&o, "39333@s.whatsapp.net", &format!("Tutte e tre le verifiche sono finite. {}", "Il dettaglio dei risultati è nella card e nel log del progetto. ".repeat(4))).await;
    assert!(open(&db).is_empty());
    assert_eq!(logged(&db, "promessa_chiusa"), 1);
}

#[tokio::test]
async fn un_testo_lungo_non_chiude_la_promessa_di_un_cliente_in_un_gruppo() {
    let (db, o, _) = setup();
    say(&o, "1@g.us", "Ti scrivo appena la ricerca è online").await;
    say(&o, "1@g.us", &"Un messaggio lungo di cortesia che non dice fatto. ".repeat(6)).await;
    assert_eq!(open(&db).len(), 1, "nei gruppi ci vuole il «fatto» detto come tale");
}

#[tokio::test]
async fn una_chat_privata_di_un_ospite_non_apre_promesse() {
    let (db, o, _) = setup();
    db.lock().unwrap().execute(
        "INSERT INTO turns (key, channel, chat, thread, chat_type, text, status, created, meta) VALUES ('k', 'f', 'p1', NULL, 'dm', 'x', 'done', 1, '{\"owner\":false}')",
        [],
    ).unwrap();
    say(&o, "p1", "te lo scrivo qui").await;
    assert!(open(&db).is_empty());
}

// 23/11: il lavoro detto aperto con un tempo è una promessa. In 11 dei 22 «?» del proprietario dal 20 al 23/11 l'ultimo
// messaggio di Jarvis era così e il battito non partiva, perché il registro non lo riconosceva
#[test]
fn riconosce_il_lavoro_detto_aperto_con_un_tempo() {
    for t in [
        "<@1> Manca circa un'ora e mezza. Resta aperto: aspetto che finisca, poi ti mando qui il link.",
        "Mancano circa 3 ore, e prima ti devo dire una cosa",
        "Mancano ancora circa 20 minuti",
        "Non chiudere niente.\n\nResta aperto: aspetto la risposta di TikTok",
        "Non chiuderla: aspetta il foglio di novembre e la pubblicazione",
        "Rifaccio le catture, poi ti mando qui il link",
    ] {
        assert!(is_promise(t), "{t}");
    }
    for t in [
        "Manca il logo nella hero", "Mancano due cose: il test e la CI", "Resta aperto il ticket da ieri", "Non chiuderla",
        "Ti mando il link", "Poi tocca a te", "Ti porto qui il file",
    ] {
        assert!(!is_promise(t), "{t}");
    }
}

/// 10/12 at that wall time in the device zone: the texts say «15:40» and the promised time is read in that zone.
fn dec10(h: u32, m: u32) -> i64 {
    use chrono::TimeZone;
    chrono::Local.with_ymd_and_hms(2026, 12, 10, h, m, 0).unwrap().timestamp_millis()
}

fn due_at(db: &Db) -> Vec<Option<i64>> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT due_at FROM promises WHERE closed IS NULL ORDER BY id").unwrap();
    q.query_map([], |r| r.get(0)).unwrap().filter_map(Result::ok).collect()
}

// 10/12, 16:25: a long «not finished yet» closed three promises with a time, among them the one for 15:40
#[test]
fn a_long_text_does_not_close_a_promise_with_a_time() {
    let db = store::open(":memory:").unwrap();
    owner_turn(&db, "39333@s.whatsapp.net");
    let rec = |text: &str, at: i64| jarvis_channels::promises::record_sent(&db, "f", "39333@s.whatsapp.net", None, text, "invio:1", at, at);
    rec("Ho rifatto il modello: te la porto qui entro le 15:40.", dec10(15, 0));
    let not_yet = format!("Non è ancora finito: il render del collo gira da venti minuti. {}", "Il dettaglio dei passaggi è nella card del progetto. ".repeat(4));
    assert!(not_yet.chars().count() > jarvis_channels::promises::RESULT_CHARS);
    rec(&not_yet, dec10(16, 25));
    assert_eq!(open(&db).len(), 1, "a long text is not the promise kept");
    assert_eq!(due_at(&db), vec![Some(dec10(15, 40))]);
    // the «done» still closes it
    rec("Fatto: la nuova versione è nella card", dec10(16, 30));
    assert!(open(&db).is_empty());
}

// 01/01, a Discord thread: at 18:53 «non sono ancora online» closed the promise of 18:21 and left nothing open, so no
// beat would have come; at 19:18 the owner asked «??»
#[test]
fn a_long_not_yet_to_the_owner_leaves_one_promise_open() {
    let db = store::open(":memory:").unwrap();
    owner_turn(&db, "39333@s.whatsapp.net");
    let rec = |text: &str, at: i64| jarvis_channels::promises::record_sent(&db, "f", "39333@s.whatsapp.net", None, text, "invio:1", at, at);
    rec("Ora girano i controlli e poi ripubblico: 40-70 minuti. Resta aperto: aspetto questa pubblicazione.", dec10(18, 21));
    let not_yet = "Le correzioni alla pagina e ai documenti scaricati non sono ancora online: la correzione che sblocca la pubblicazione ha passato \
                   compilazione e test, mancano le due prove sulle schermate, una partita alle 18:51 e una in coda. Se sono verdi la unisco, \
                   e da lì servono circa 10 minuti per andare online.";
    assert!(not_yet.chars().count() > jarvis_channels::promises::RESULT_CHARS);
    rec(not_yet, dec10(18, 53));
    assert_eq!(open(&db), vec![("39333@s.whatsapp.net".to_string(), not_yet.to_string())], "the debt moves to the latest word");
    rec("Fatto: le correzioni alla pagina sono online", dec10(20, 36));
    assert!(open(&db).is_empty());
}

// 10/12: «arriva per le 18:00», then at 16:43 «slitta alle 18:45»: the second closed the first as a long text and left
// nothing open for 18:45
#[test]
fn a_new_time_moves_the_open_promise_instead_of_adding_one() {
    let db = store::open(":memory:").unwrap();
    owner_turn(&db, "39333@s.whatsapp.net");
    let rec = |text: &str, at: i64| jarvis_channels::promises::record_sent(&db, "f", "39333@s.whatsapp.net", None, text, "invio:1", at, at);
    rec("Il 3D arriva per le 18:00.", dec10(16, 0));
    let slip = "Il modello 3D slitta alle 18:45: la ricostruzione delle spalle ha richiesto un secondo passaggio, e il collo va riallineato \
                con la foto di riferimento prima di esportare. Intanto preparo le viste frontali e laterali per il confronto.";
    rec(slip, dec10(16, 43));
    assert_eq!(open(&db), vec![("39333@s.whatsapp.net".to_string(), slip.to_string())], "one promise, the latest time");
    assert_eq!(due_at(&db), vec![Some(dec10(18, 45))]);
    assert_eq!(logged(&db, "promessa_spostata"), 1);
}

// 22/12 21:27 and 23/12 23:49 (Discord): two delivery times that never became a deadline, one read as «l'01:00» and one
// said in the evening for the next morning
#[test]
fn a_time_said_in_the_evening_for_the_night_or_the_morning_is_a_deadline() {
    use chrono::TimeZone;
    let at = |d: u32, h: u32, m: u32| chrono::Local.with_ymd_and_hms(2026, 12, d, h, m, 0).unwrap().timestamp_millis();
    for (text, said, due) in [
        ("Te la consegno qui con il link entro l'01:00.", at(22, 21, 27), at(23, 1, 0)),
        ("ti porto qui la r50 entro le 9:00.", at(23, 23, 49), at(24, 9, 0)),
        ("Te la porto qui entro l'una", at(22, 21, 27), at(23, 1, 0)),
        ("Te la porto qui verso l’1", at(22, 21, 27), at(23, 1, 0)),
    ] {
        let db = store::open(":memory:").unwrap();
        owner_turn(&db, "39333@s.whatsapp.net");
        jarvis_channels::promises::record_sent(&db, "f", "39333@s.whatsapp.net", None, text, "invio:1", said, said);
        assert_eq!(due_at(&db), vec![Some(due)], "{text}");
    }
    // a time just gone is still no time, evening or not
    assert_eq!(jarvis_channels::promises::delivery_time("Te la porto qui entro le 23:30", at(23, 23, 49)), None);
    // «l'8» is a date, not a clock time
    assert!(!is_promise("Te lo mando entro l'8 gennaio"));
}
