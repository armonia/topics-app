// Due nostri bot nello stesso canale: un messaggio, un agente solo (08/11, thread «Video Zeno» in #zeno-marketing).
// I casi sono quelli veri del DB: 990943/990944 (un messaggio del proprietario, un turno a Jarvis e uno a Visione) e
// 990960 → 990961 (Visione nomina Jarvis, il passaggio voluto che diventa la «Richiesta del gruppo»).
// Ogni caso gira con le regole della sera dell'08/11 e con quelle di `config.json` dalle 23:16 (Jarvis su
// #zeno-marketing solo se lo taggano), che sono quelle che girano dopo il riavvio.

use async_trait::async_trait;
use jarvis_channels::channel::{Channel, Inbound, SendResult};
use jarvis_channels::outbox::Outbox;
use jarvis_channels::route::Identities;
use jarvis_channels::rules::{AgentBinding, Group, Rules};
use jarvis_channels::store::{self, Db};
use jarvis_channels::turn::{TurnConfig, TurnQueue};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;

const BIN: &str = env!("CARGO_BIN_EXE_jarvis-channels");
// gli id veri: il proprietario, il bot di Jarvis, il bot di Visione, il canale #zeno-marketing e il thread
const OWNER_ID: &str = "100000000000000005";
const JARVIS: &str = "1000000000000000000";
const VISIONE: &str = "1000000000000000010";
const CHAT: &str = "1000000000000000001";
const THREAD: &str = "1000000000000000002";
const TG_OWNER: &str = "502955633";

#[derive(Default)]
struct Fake {
    sent: Mutex<Vec<String>>,
}

#[async_trait]
impl Channel for Fake {
    fn name(&self) -> &str {
        "discord"
    }
    async fn start(&self, _: UnboundedSender<Inbound>) -> Result<(), String> {
        Ok(())
    }
    async fn send(&self, _chat: &str, text: &str, _: Option<&str>) -> SendResult {
        let mut s = self.sent.lock().unwrap();
        s.push(text.into());
        SendResult::ok_id(format!("out-{}", s.len()))
    }
    async fn stop(&self) {}
}

#[derive(Debug, Clone, Copy)]
enum Era {
    /// la sera dell'08/11: Jarvis legge #zeno-marketing senza menzione (decisione del 05/11)
    Before,
    /// `config.json` dalle 23:16: Jarvis su #zeno-marketing solo se lo taggano, anche nei thread
    Now,
}
const ERAS: [Era; 2] = [Era::Before, Era::Now];

/// Le regole di `config.json` per quel canale: Visione è la proprietaria e non risponde a chi nomina altri.
fn rules(era: Era) -> Rules {
    let p = |chat: &str, account: Option<&str>, active: bool, mention: bool, in_threads: bool, ignore: bool| Group {
        channel: "discord".into(),
        account: account.map(Into::into),
        chat: chat.into(),
        active,
        mention,
        mention_in_threads: Some(in_threads),
        ignore_other_mentions: ignore,
        ..Default::default()
    };
    let jarvis_here = match era {
        Era::Before => p(CHAT, None, true, false, false, false),
        Era::Now => p(CHAT, None, true, true, true, false),
    };
    let tg = Group { channel: "telegram".into(), chat: "*".into(), active: true, mention: true, senders: vec![format!("telegram:{TG_OWNER}")], ..Default::default() };
    Rules {
        owners: vec![format!("discord:{OWNER_ID}"), format!("telegram:{TG_OWNER}")],
        groups: vec![p("*", None, true, false, false, false), jarvis_here, p("*", Some("visione"), false, false, false, false), p(CHAT, Some("visione"), true, false, false, true), tg],
        agents: vec![
            AgentBinding { channel: "discord".into(), account: Some("visione".into()), chat: Some(CHAT.into()), agent: "gtm".into() },
            AgentBinding { channel: "discord".into(), account: Some("*".into()), chat: None, agent: "main".into() },
        ],
        bots_need_mention: true,
        ..Default::default()
    }
}

fn identities() -> Arc<Identities> {
    let ours = Arc::new(Identities::default());
    ours.register("discord", "default", JARVIS, &[regex::Regex::new(r"(?:<@&1000000000000000003>|@Jarvis\b)").unwrap()]);
    ours.register("discord", "visione", VISIONE, &[]);
    ours
}

struct H {
    db: Db,
    queue: Arc<TurnQueue>,
    ch: Arc<Fake>,
    outbox: Arc<Outbox>,
}

fn harness(engine_says: &str, ours: Arc<Identities>) -> H {
    harness_with(engine_says, ours, rules(Era::Before))
}

fn harness_with(engine_says: &str, ours: Arc<Identities>, rules: Rules) -> H {
    build(store::open(":memory:").unwrap(), vec![BIN.into(), "fake-engine".into(), engine_says.into()], ours, rules)
}

fn build(db: Db, cmd: Vec<String>, ours: Arc<Identities>, rules: Rules) -> H {
    let ch = Arc::new(Fake::default());
    let channels: HashMap<String, Arc<dyn Channel>> =
        HashMap::from([("discord", ch.clone()), ("discord:visione", ch.clone()), ("telegram", ch.clone())].map(|(k, c)| (k.to_string(), c as Arc<dyn Channel>)));
    let outbox = Arc::new(Outbox::new(db.clone(), channels, None));
    let cfg = TurnConfig { cmd, max_seconds: 10 };
    let queue = TurnQueue::new(db.clone(), outbox.clone(), cfg, rules);
    queue.set_identities(ours);
    // nei test chi cede non riprende da solo, salvo dove lo si prova
    queue.set_yield_grace(Duration::from_secs(3600));
    H { db, queue, ch, outbox }
}

/// Un motore che fa quello che faceva Jarvis nei passaggi veri: annuncia con `jc s` («ci lavoro»), poi manda l'esito con
/// `jc s`, poi chiude col testo finale. Il binario vero, su un DB su file: `send` gira come in produzione.
fn harness_announcing(tag: &str, ours: Arc<Identities>) -> (H, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!("jc-risposte-doppie-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let db = store::open(dir.join("channels.sqlite").to_str().unwrap()).unwrap();
    let script = format!(
        "export JARVIS_CHANNELS_HOME='{d}'; '{b}' send 'Ci lavoro, ti dico appena ho finito.' >/dev/null; '{b}' send 'Fatto: la musica e rifatta.' >/dev/null; echo 'Fatto: la musica e rifatta.'",
        d = dir.display(),
        b = BIN
    );
    (build(db, vec!["sh".into(), "-c".into(), script], ours, rules(Era::Now)), dir)
}

/// Lo stesso messaggio come lo vede l'account `account`: `mentioned` e `mentions_others` li calcola il canale per sé.
/// Come Discord, la risposta a un messaggio mette il suo autore fra le menzioni.
fn seen_by(account: &str, author: &str, text: &str, msg_id: &str, mentions: &[&str], reply_to: Option<&str>) -> Inbound {
    let own = if account == "visione" { VISIONE } else { JARVIS };
    let mut mentions: Vec<String> = mentions.iter().map(|s| s.to_string()).collect();
    if let Some(r) = reply_to.filter(|r| !mentions.iter().any(|m| m == r)) {
        mentions.insert(0, r.into());
    }
    let pattern = account == "default" && text.contains("@Jarvis");
    Inbound {
        channel: "discord".into(),
        account: account.into(),
        space: Some("100000000000000009".into()),
        chat: CHAT.into(),
        thread: Some(THREAD.into()),
        user: author.into(),
        user_name: Some(if author == VISIONE { "Visione" } else { "Owner" }.into()),
        chat_title: Some("#Video Zeno: musica e voce da rifare".into()),
        chat_type: "group",
        text: text.into(),
        mentioned: mentions.iter().any(|m| m == own) || reply_to == Some(own) || pattern,
        mentions_others: mentions.iter().any(|m| m != own),
        from_bot: author == VISIONE || author == JARVIS,
        own: author == own,
        mention_ids: mentions,
        reply_to: reply_to.map(Into::into),
        msg_id: Some(msg_id.into()),
        ..Default::default()
    }
}

/// (chiave, agente) dei turni, in ordine.
fn turns(db: &Db) -> Vec<(String, String)> {
    let c = db.lock().unwrap();
    let mut q = c.prepare("SELECT key, meta FROM turns ORDER BY id").unwrap();
    q.query_map([], |r| {
        let meta: String = r.get(1)?;
        let v: serde_json::Value = serde_json::from_str(&meta).unwrap();
        Ok((r.get(0)?, v["agent"].as_str().unwrap_or("").to_string()))
    })
    .unwrap()
    .filter_map(Result::ok)
    .collect()
}

fn agents(db: &Db) -> Vec<String> {
    turns(db).into_iter().map(|(_, a)| a).collect()
}

/// Turni 990943/990944: «api non è ancora inglese..» senza nominare nessuno arrivava a tutti e due. Va a Visione,
/// la proprietaria del canale, qualunque account lo riceva per primo.
#[tokio::test]
async fn a_message_of_owner_naming_nobody_goes_to_the_owner_of_the_channel_only() {
    for era in ERAS {
        for order in [["default", "visione"], ["visione", "default"]] {
            let h = harness_with("ok", identities(), rules(era));
            for a in order {
                h.queue.receive(&seen_by(a, OWNER_ID, "api non è ancora inglese.. deve essere tipo \"epiai\" no?", "1000000000000000004", &[], None));
            }
            h.queue.idle().await;
            assert_eq!(agents(&h.db), vec!["gtm"], "un turno solo, di Visione ({era:?}, arrivo {order:?})");
        }
    }
}

/// The chat is bound to Visione, which is off there, and Jarvis wants the tag.
fn rules_jarvis_alone() -> Rules {
    let mut r = rules(Era::Now);
    r.groups.retain(|g| !(g.chat == CHAT && g.account.as_deref() == Some("visione")));
    r
}

/// @covers CHANNELS-UNTAGGED-01
/// No other agent takes the untagged message of the owner in a bound chat: Jarvis does, once.
#[tokio::test]
async fn an_untagged_message_of_owner_nobody_would_take_goes_to_jarvis() {
    for order in [["default", "visione"], ["visione", "default"]] {
        let h = harness_with("ok", identities(), rules_jarvis_alone());
        for a in order {
            h.queue.receive(&seen_by(a, OWNER_ID, "mandala ora", "p1", &[], None));
        }
        h.queue.idle().await;
        assert_eq!(agents(&h.db), vec!["main"], "arrivo {order:?}");
    }
}

/// @covers CHANNELS-UNTAGGED-01
/// Both want the tag: one answers, the owner of the chat. With Visione down Jarvis answers.
#[tokio::test]
async fn when_every_agent_wants_the_tag_only_one_takes_it() {
    let mut r = rules(Era::Now);
    for g in r.groups.iter_mut().filter(|g| g.chat == CHAT) {
        (g.mention, g.mention_in_threads) = (true, Some(true));
    }
    for (visione_up, want) in [(true, "gtm"), (false, "main")] {
        let ours = identities();
        ours.set_alive("discord", "visione", visione_up);
        let h = harness_with("ok", ours, r.clone());
        for a in if visione_up { vec!["default", "visione"] } else { vec!["default"] } {
            h.queue.receive(&seen_by(a, OWNER_ID, "??", "p2", &[], None));
        }
        h.queue.idle().await;
        assert_eq!(agents(&h.db), vec![want], "Visione collegata: {visione_up}");
    }
}

/// @covers CHANNELS-UNTAGGED-01
/// Still left out: a colleague without the tag, the owner naming or answering a person, a role that is not ours,
/// @everyone, and a WhatsApp group.
#[tokio::test]
async fn the_tag_still_counts_for_others_and_for_people() {
    const PERSON: &str = "100000000000000077";
    let mut r = rules_jarvis_alone();
    r.owners.push("whatsapp:+39331".into());
    r.groups.push(Group { channel: "whatsapp".into(), chat: "1@g.us".into(), active: true, mention: true, ..Default::default() });
    let h = harness_with("ok", identities(), r);
    let mut quiet_reply = seen_by("default", OWNER_ID, "va bene", "q3", &[], Some(PERSON));
    (quiet_reply.mention_ids, quiet_reply.mentions_others) = (vec![], false);
    let wa = Inbound { channel: "whatsapp".into(), space: None, chat: "1@g.us".into(), thread: None, user: "39331@s.whatsapp.net".into(), ..seen_by("default", OWNER_ID, "ciao a tutti", "q4", &[], None) };
    let to_others = [("<@&1000000000000000099> ci siete?", "q5"), ("@everyone riunione", "q6"), ("riunione, @here", "q7")].map(|(text, id)| seen_by("default", OWNER_ID, text, id, &[], None));
    let to_people = [seen_by("default", PERSON, "io ci sono", "q1", &[], None), seen_by("default", OWNER_ID, "<@100000000000000077> ci sei?", "q2", &[PERSON], None), quiet_reply, wa];
    for m in to_people.into_iter().chain(to_others) {
        assert!(!h.queue.receive(&m), "{}", m.text);
    }
    h.queue.idle().await;
    assert!(agents(&h.db).is_empty());
}

/// @covers CHANNELS-UNTAGGED-01
/// Chat bound to nobody: there the tag separates the agents from the people, and the owner writing to a colleague opens
/// no turn. The same message in the bound chat is taken by exactly one agent, whichever account hears it first.
#[tokio::test]
async fn in_a_chat_bound_to_nobody_the_tag_is_still_needed() {
    for (bound, want) in [(false, vec![]), (true, vec!["main"])] {
        for order in [["default", "visione"], ["visione", "default"]] {
            let mut r = rules_jarvis_alone();
            if !bound {
                r.agents.retain(|a| a.chat.is_none());
            }
            let h = harness_with("ok", identities(), r);
            for a in order {
                h.queue.receive(&seen_by(a, OWNER_ID, "ci vediamo alle tre", "u1", &[], None));
            }
            h.queue.idle().await;
            assert_eq!(agents(&h.db), want, "bound: {bound}, order {order:?}");
        }
    }
}

/// @covers CHANNELS-UNTAGGED-01
/// Answering an old message of our agent that is off, or naming it, is not talking to a person: Jarvis takes it. The
/// account is off by rule (still connected) or down.
#[tokio::test]
async fn a_reply_to_our_agent_that_is_off_goes_to_the_one_left() {
    for visione_up in [true, false] {
        for (text, mentions, reply_to) in [("va bene, procedi", vec![], Some(VISIONE)), ("<@1000000000000000010> procedi", vec![VISIONE], None)] {
            let ours = identities();
            ours.set_alive("discord", "visione", visione_up);
            let h = harness_with("ok", ours, rules_jarvis_alone());
            for a in if visione_up { vec!["visione", "default"] } else { vec!["default"] } {
                h.queue.receive(&seen_by(a, OWNER_ID, text, "u2", &mentions, reply_to));
            }
            h.queue.idle().await;
            assert_eq!(agents(&h.db), vec!["main"], "{text}, connected: {visione_up}");
        }
    }
}

/// Nominato Jarvis (menzione o «@Jarvis» scritto): lo prende lui solo, anche dove Visione non vede la menzione altrui.
#[tokio::test]
async fn a_message_naming_jarvis_goes_to_jarvis_only() {
    for era in ERAS {
        for (text, mentions) in [("<@1000000000000000000> controlla il PC", vec![JARVIS]), ("@Jarvis controlla il PC", vec![])] {
            let h = harness_with("ok", identities(), rules(era));
            for a in ["visione", "default"] {
                h.queue.receive(&seen_by(a, OWNER_ID, text, "m1", &mentions, None));
            }
            h.queue.idle().await;
            assert_eq!(agents(&h.db), vec!["main"], "{era:?}: {text}");
        }
    }
}

/// Rispondere a un messaggio di un agente lo chiama in causa: la risposta a Jarvis va a Jarvis (che ha il lavoro
/// aperto nel thread), quella a Visione a Visione.
#[tokio::test]
async fn a_reply_goes_to_the_agent_it_answers() {
    for era in ERAS {
        for (to, want) in [(JARVIS, "main"), (VISIONE, "gtm")] {
            let h = harness_with("ok", identities(), rules(era));
            for a in ["default", "visione"] {
                h.queue.receive(&seen_by(a, OWNER_ID, "si perfetto ma la musica ancora non va bene", "m2", &[], Some(to)));
            }
            h.queue.idle().await;
            assert_eq!(agents(&h.db), vec![want], "{era:?}");
        }
    }
}

/// Il tag batte la risposta: il proprietario risponde a un messaggio di Visione taggando Jarvis («<@Jarvis> rifai tu la
/// musica»). Discord mette Visione fra le menzioni (è l'autore a cui risponde), ma l'ordine è per Jarvis.
#[tokio::test]
async fn a_reply_to_visione_that_tags_jarvis_goes_to_jarvis() {
    for era in ERAS {
        for order in [["default", "visione"], ["visione", "default"]] {
            let h = harness_with("ok", identities(), rules(era));
            for a in order {
                h.queue.receive(&seen_by(a, OWNER_ID, "<@1000000000000000000> rifai tu la musica", "p1", &[JARVIS], Some(VISIONE)));
            }
            h.queue.idle().await;
            assert_eq!(agents(&h.db), vec!["main"], "{era:?}, arrivo {order:?}");
        }
    }
}

/// Visione caduta (lo shard non è più collegato): Jarvis non le cede niente. Il messaggio senza nomi delle regole
/// di prima, e il tag a tutti e due delle regole di adesso, arrivano solo a Jarvis e li prende lui subito.
#[tokio::test]
async fn nothing_is_yielded_to_a_bot_that_is_down() {
    for (era, text, mentions) in [(Era::Before, "e la musica?", vec![]), (Era::Now, "<@1000000000000000000> <@1000000000000000010> e la musica?", vec![JARVIS, VISIONE])] {
        let ours = identities();
        ours.set_alive("discord", "visione", false);
        let h = harness_with("ok", ours, rules(era));
        h.queue.receive(&seen_by("default", OWNER_ID, text, "p2", &mentions, None));
        h.queue.idle().await;
        assert_eq!(agents(&h.db), vec!["main"], "{era:?}");
    }
}

/// Visione risulta collegata ma il messaggio non le arriva (caduta senza che lo shard lo dica): chi ha ceduto, passato
/// `yield_grace` senza che un agente l'abbia preso, lo prende lui. Se poi arriva a Visione (il recupero del buco), lei cede.
#[tokio::test]
async fn a_yielded_message_nobody_took_is_taken_back() {
    for (era, text, mentions) in [(Era::Before, "e la musica?", vec![]), (Era::Now, "<@1000000000000000000> <@1000000000000000010> e la musica?", vec![JARVIS, VISIONE])] {
        let h = harness_with("ok", identities(), rules(era));
        h.queue.set_yield_grace(Duration::from_millis(50));
        h.queue.receive(&seen_by("default", OWNER_ID, text, "p2b", &mentions, None));
        h.queue.idle().await;
        assert!(turns(&h.db).is_empty(), "prima cede a Visione ({era:?})");
        tokio::time::sleep(Duration::from_millis(300)).await;
        h.queue.idle().await;
        assert_eq!(agents(&h.db), vec!["main"], "poi lo riprende ({era:?})");
        h.queue.receive(&seen_by("visione", OWNER_ID, text, "p2b", &mentions, None));
        h.queue.idle().await;
        assert_eq!(agents(&h.db), vec!["main"], "Visione in ritardo non fa il doppio ({era:?})");
    }
}

/// Visione lo prende davvero: chi ha ceduto, passato `yield_grace`, non lo riprende.
#[tokio::test]
async fn a_yielded_message_taken_by_the_other_is_not_taken_back() {
    let h = harness("ok", identities());
    h.queue.set_yield_grace(Duration::from_millis(50));
    for a in ["default", "visione"] {
        h.queue.receive(&seen_by(a, OWNER_ID, "e la musica?", "p2c", &[], None));
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    h.queue.idle().await;
    assert_eq!(agents(&h.db), vec!["gtm"]);
}

/// Turni 990960 → 990961: Visione scrive «<@Jarvis> il proprietario approva la voce, rifai la musica». È il passaggio voluto:
/// Jarvis risponde UNA volta, col lavoro senza muro («Richiesta del gruppo … scritta da Visione»). Il turno murato
/// non parte: prima scriveva il suo «ci lavoro» e poi la riga `PER JARVIS:` apriva il turno vero, due risposte
/// a 11-16 s l'una dall'altra (4 passaggi su 4: 990945/990949, 990960/990961, 990813/990818, 990037/990039).
#[tokio::test]
async fn the_handoff_from_visione_naming_jarvis_gets_one_answer() {
    // il motore risponde sempre «PER JARVIS: …» + ciò che riceve: il turno murato, se partisse, aprirebbe il lavoro
    for era in ERAS {
        let h = harness_with("PER JARVIS: rifai la musica e manda solo l'audio. ", identities(), rules(era));
        let text = "<@1000000000000000000> Owner approva la voce, ma la musica ancora non va. Rifai la musica.";
        for a in ["visione", "default"] {
            h.queue.receive(&seen_by(a, VISIONE, text, "1000000000000000005", &[JARVIS], None));
        }
        h.queue.idle().await;
        let t = turns(&h.db);
        assert_eq!(t.len(), 1, "un turno solo, quello senza muro ({era:?}): {t:?}");
        assert_eq!(t[0], (format!("jarvis:discord:{CHAT}:{THREAD}"), "main".into()));
        h.outbox.tick().await;
        let sent = h.ch.sent.lock().unwrap().clone();
        assert_eq!(sent.len(), 1, "una risposta sola di Jarvis ({era:?}): {sent:?}");
        assert!(sent[0].contains("Richiesta del gruppo") && sent[0].contains("scritta da Visione") && sent[0].contains("rifai la musica"), "{sent:?}");
    }
}

/// I quattro passaggi veri dell'08/11 di fila nello stesso thread: ognuno un turno e una risposta, mai due.
#[tokio::test]
async fn four_handoffs_in_a_row_get_four_answers() {
    let h = harness("fatto. ", identities());
    for (i, id) in ["990945", "990960", "990813", "990037"].iter().enumerate() {
        let text = format!("<@1000000000000000000> passaggio {i}: rifai la musica");
        for a in ["visione", "default"] {
            h.queue.receive(&seen_by(a, VISIONE, &text, id, &[JARVIS], None));
        }
        h.queue.idle().await;
        h.outbox.tick().await;
    }
    assert_eq!(turns(&h.db).len(), 4, "{:?}", turns(&h.db));
    let sent = h.ch.sent.lock().unwrap().clone();
    assert_eq!(sent.len(), 4, "{sent:?}");
}

/// La rete `#agenti` non dipende da come l'account ha letto il canale: uno dà come `chat` il canale, l'altro l'id del
/// thread. Prima la chiave conteneva la chat e i due messaggi sembravano diversi.
#[tokio::test]
async fn the_net_between_agents_ignores_how_the_account_read_the_chat() {
    let mut r = rules(Era::Before);
    r.groups.insert(0, Group { channel: "discord".into(), account: Some("visione".into()), chat: THREAD.into(), active: true, ..Default::default() });
    let h = harness_with("ok", Arc::new(Identities::default()), r);
    h.queue.receive(&seen_by("default", OWNER_ID, "e la musica?", "m9", &[], None));
    h.queue.receive(&Inbound { chat: THREAD.into(), ..seen_by("visione", OWNER_ID, "e la musica?", "m9", &[], None) });
    h.queue.idle().await;
    assert_eq!(turns(&h.db).len(), 1, "{:?}", turns(&h.db));
}

/// Un messaggio di Visione che non nomina Jarvis non gli apre un turno, nemmeno se risponde a un suo messaggio (e
/// Discord mette Jarvis fra le menzioni): prima la risposta valeva come menzione e i due bot si rimbalzavano il thread.
#[tokio::test]
async fn a_message_of_our_other_bot_that_does_not_name_jarvis_opens_nothing() {
    for era in ERAS {
        let h = harness_with("ok", identities(), rules(era));
        h.queue.receive(&seen_by("default", VISIONE, "Fatto, ho girato la nota.", "m3", &[], Some(JARVIS)));
        h.queue.idle().await;
        assert!(turns(&h.db).is_empty(), "{era:?}: {:?}", turns(&h.db));
    }
}

/// Un messaggio partito dalla nostra coda (l'id è nella outbox) è nostro anche quando il bot che l'ha scritto non si è
/// ancora registrato (Visione non ancora pronta dopo un riavvio). È il turno 990945.
#[tokio::test]
async fn a_message_sent_by_our_queue_comes_back_as_ours() {
    let only_jarvis = Arc::new(Identities::default());
    only_jarvis.register("discord", "default", JARVIS, &[]);
    let h = harness("ok", only_jarvis);
    h.db.lock()
        .unwrap()
        .execute(
            "INSERT INTO outbox (channel, chat, thread, text, origin, status, next_at, created, remote_id) VALUES ('discord:visione', ?1, ?2, 'x', 'turno:990944', 'sent', 0, 0, '1000000000000000006')",
            (CHAT, THREAD),
        )
        .unwrap();
    h.queue.receive(&seen_by("default", VISIONE, "ok, lo giro", "1000000000000000006", &[], Some(JARVIS)));
    h.queue.idle().await;
    assert!(turns(&h.db).is_empty());
}

/// Su Telegram gli id dei messaggi ripartono da capo in ogni chat: un privato del proprietario con l'id di un nostro invio
/// in un gruppo non è un nostro messaggio.
#[tokio::test]
async fn a_private_message_with_the_id_of_one_of_our_sends_elsewhere_is_not_ours() {
    let h = harness("ok", identities());
    h.db.lock()
        .unwrap()
        .execute("INSERT INTO outbox (channel, chat, text, origin, status, next_at, created, remote_id) VALUES ('telegram', '-100123', 'x', 'turno:1', 'sent', 0, 0, '60')", [])
        .unwrap();
    let m = Inbound { channel: "telegram".into(), chat: TG_OWNER.into(), user: TG_OWNER.into(), chat_type: "dm", text: "ci sei?".into(), msg_id: Some("60".into()), ..Default::default() };
    h.queue.receive(&m);
    h.queue.idle().await;
    assert_eq!(agents(&h.db), vec!["main"]);
}

/// Due account legati alla stessa chat: tutti e due vedono lo stesso proprietario e uno solo lo prende, invece di
/// cedere ciascuno all'altro.
#[tokio::test]
async fn two_owners_of_the_same_chat_do_not_yield_to_each_other() {
    let mut r = rules(Era::Before);
    r.groups.push(Group { channel: "discord".into(), account: Some("terzo".into()), chat: CHAT.into(), active: true, ..Default::default() });
    r.agents.insert(0, AgentBinding { channel: "discord".into(), account: Some("terzo".into()), chat: Some(CHAT.into()), agent: "terzo".into() });
    let ours = identities();
    ours.register("discord", "terzo", "42", &[]);
    for order in [["terzo", "visione"], ["visione", "terzo"]] {
        let h = harness_with("ok", ours.clone(), r.clone());
        for a in order {
            h.queue.receive(&Inbound { account: a.into(), ..seen_by("visione", OWNER_ID, "e la musica?", "m5", &[], None) });
        }
        h.queue.idle().await;
        assert_eq!(turns(&h.db).len(), 1, "arrivo {order:?}: {:?}", turns(&h.db));
    }
}

/// La rete sotto la scelta: senza le identità (un bot non ancora pronto) i due account si credono scelti tutti e due;
/// il secondo trova il messaggio già preso fra gli agenti e cede.
#[tokio::test]
async fn without_identities_the_second_account_finds_the_message_taken() {
    let h = harness("ok", Arc::new(Identities::default()));
    for a in ["default", "visione"] {
        h.queue.receive(&seen_by(a, OWNER_ID, "e la musica?", "m4", &[], None));
    }
    h.queue.idle().await;
    assert_eq!(turns(&h.db).len(), 1);
}

/// Il caso vero dei 4 passaggi (990945, 990960, 990813, 990037): Jarvis annunciava con `jc s` e poi mandava l'esito, due
/// messaggi a 11-16 s l'uno dall'altro. Col motore che fa lo stesso, il canale riceve UN solo messaggio per passaggio:
/// l'annuncio col testo viene rifiutato, l'esito parte dal testo finale.
#[tokio::test]
async fn a_handoff_whose_agent_announces_then_reports_sends_one_message() {
    let (h, dir) = harness_announcing("annuncio", identities());
    for id in ["990945", "990960", "990813", "990037"] {
        let text = format!("<@{JARVIS}> passaggio {id}: rifai la musica");
        for a in ["visione", "default"] {
            h.queue.receive(&seen_by(a, VISIONE, &text, id, &[JARVIS], None));
        }
        h.queue.idle().await;
        let before = h.ch.sent.lock().unwrap().len();
        h.outbox.tick().await;
        let sent = h.ch.sent.lock().unwrap().clone();
        assert_eq!(sent.len() - before, 1, "passaggio {id}: {sent:?}");
        assert!(sent.last().unwrap().contains("rifatta"), "{sent:?}");
        assert!(!sent.iter().any(|s| s.contains("Ci lavoro")), "l'annuncio non deve partire: {sent:?}");
    }
    let _ = std::fs::remove_dir_all(dir);
}

/// Un file col suo testo è la risposta: una volta, poi `invia` è chiuso e il testo finale non si aggiunge.
#[tokio::test]
async fn a_single_reply_turn_may_send_one_file_and_nothing_else() {
    let db = store::open(":memory:").unwrap();
    let meta = serde_json::json!({ "single_reply": true }).to_string();
    db.lock().unwrap().execute("INSERT INTO turns (id, key, channel, chat, chat_type, text, status, created, meta) VALUES (7, 'jarvis:k', 'discord', ?1, 'group', 't', 'pending', 0, ?2)", (CHAT, meta)).unwrap();
    let home = std::env::temp_dir();
    let send = |text: &'static str, file: Option<&'static str>| {
        let db = db.clone();
        let home = home.clone();
        async move { jarvis_channels::turn::send_explicit(&home, &db, "discord", CHAT, None, "7", text, file).await }
    };
    assert!(send("annuncio", None).await[0].starts_with("non mandato"), "il testo con invia non parte");
    assert!(send("ecco l'audio", Some("/tmp/a.ogg")).await[0].starts_with("in coda"), "il primo file parte");
    assert!(send("ecco un altro audio", Some("/tmp/b.ogg")).await[0].starts_with("non mandato"), "il secondo no");
    let n: i64 = db.lock().unwrap().query_row("SELECT COUNT(*) FROM outbox WHERE origin = 'invio:7'", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 1);
}

/// Un turno senza chat (Topics, cron privati: canale «-») non accoda niente con `invia`: la riga finiva «failed, canale -
/// assente» e restava per sempre fra i non consegnati (10/11, invio:991607).
#[tokio::test]
async fn a_turn_without_a_chat_does_not_queue_a_dead_message() {
    let db = store::open(":memory:").unwrap();
    let out = jarvis_channels::turn::send_explicit(&std::env::temp_dir(), &db, "-", "-", None, "9", "presa in carico", None).await;
    assert!(out[0].starts_with("non mandato"), "{out:?}");
    let n: i64 = db.lock().unwrap().query_row("SELECT COUNT(*) FROM outbox", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 0);
}

/// Un turno qualunque (non a risposta sola) manda con `invia` quanto vuole: il tetto è solo del passaggio.
#[tokio::test]
async fn an_ordinary_turn_keeps_sending_freely() {
    let db = store::open(":memory:").unwrap();
    db.lock().unwrap().execute("INSERT INTO turns (id, key, channel, chat, chat_type, text, status, created, meta) VALUES (8, 'k', 'discord', ?1, 'group', 't', 'pending', 0, '{}')", [CHAT]).unwrap();
    for t in ["uno", "due", "tre"] {
        let out = jarvis_channels::turn::send_explicit(&std::env::temp_dir(), &db, "discord", CHAT, None, "8", t, None).await;
        assert!(out[0].starts_with("in coda"), "{out:?}");
    }
}

/// Jarvis che nomina Visione non apre un lavoro senza muro per l'agente di Visione: il passaggio è solo Visione → Jarvis.
/// Resta il turno murato di Visione, com'era.
#[tokio::test]
async fn jarvis_naming_visione_stays_a_walled_turn_of_visione() {
    for era in ERAS {
        let h = harness_with("ok", identities(), rules(era));
        let text = format!("<@{VISIONE}> fai tu il montaggio?");
        for a in ["visione", "default"] {
            h.queue.receive(&seen_by(a, JARVIS, &text, "m20", &[VISIONE], None));
        }
        h.queue.idle().await;
        let c = h.db.lock().unwrap();
        let rows: Vec<(String, String)> = c.prepare("SELECT key, meta FROM turns").unwrap().query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().filter_map(Result::ok).collect();
        for (key, meta) in &rows {
            let v: serde_json::Value = serde_json::from_str(meta).unwrap();
            assert!(!key.starts_with("jarvis:"), "{era:?}: nessun lavoro senza muro per Visione: {rows:?}");
            assert_eq!(v["walled"], true, "{era:?}: {rows:?}");
            assert_ne!(v["single_reply"], true, "{rows:?}");
        }
        assert!(rows.len() <= 1, "{era:?}: {rows:?}");
    }
}

/// Gli allegati di Visione (un audio) arrivano al lavoro di Jarvis come in un turno normale.
#[tokio::test]
async fn the_handoff_carries_the_attachments_of_the_message() {
    let h = harness("ok", identities());
    let text = format!("<@{JARVIS}> ascolta e rifai la musica");
    for a in ["visione", "default"] {
        h.queue.receive(&Inbound { media: vec!["/tmp/voce.ogg".into()], ..seen_by(a, VISIONE, &text, "m21", &[JARVIS], None) });
    }
    h.queue.idle().await;
    let meta: String = h.db.lock().unwrap().query_row("SELECT meta FROM turns", [], |r| r.get(0)).unwrap();
    let v: serde_json::Value = serde_json::from_str(&meta).unwrap();
    assert_eq!(v["media"], serde_json::json!(["/tmp/voce.ogg"]));
    assert_eq!(v["single_reply"], true);
}
