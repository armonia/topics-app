// Chi dei nostri agenti prende un messaggio che più nostri bot ricevono.
//
// 08/11, thread «Video Zeno» in #zeno-marketing (canale di Visione): ogni messaggio del proprietario arrivava sia a Jarvis
// sia a Visione, ognuno col suo account Discord, e il doppione si scartava solo per account (`seen` per «discord»
// e per «discord:visione»): due turni per messaggio, due risposte. Il filtro a prompt («rispondi solo se ti
// nominano») non basta: l'agente con un lavoro aperto nel thread si sente sempre chiamato in causa.
//
// La regola, decisa qui nel codice e non nel prompt:
// - un messaggio scritto da uno dei nostri bot apre un turno per un altro nostro agente solo se lo nomina
//   esplicitamente (`<@id>`, il ruolo o «@Jarvis» dei suoi pattern). È il passaggio voluto Visione → Jarvis
//   («<@Jarvis> rifai la musica»). Rispondere a un suo messaggio non basta: due bot che si rispondono non si fermano;
// - un messaggio di una persona che più nostri agenti prenderebbero va a uno solo: chi è nominato in chiaro (`<@id>`
//   nel testo, ruolo, pattern); se nessuno, chi riceve la risposta (reply a un suo messaggio); se nessuno, il
//   proprietario del canale (l'agente legato a quella chat in `agents`), poi l'account «default». A parità vince il
//   primo in ordine alfabetico, uguale per tutti. Un lavoro aperto nel thread non basta: l'altro agente lo prende solo
//   se il messaggio gli risponde o lo nomina. Il tag batte la risposta perché Discord mette fra le menzioni anche
//   l'autore del messaggio a cui rispondi: «<@Jarvis> rifai tu» scritto in risposta a Visione è per Jarvis;
// - si cede solo a un bot collegato (`alive`); e chi cede, se dopo `yield_grace` nessun agente ha preso il messaggio
//   (il bot scelto è caduto senza dirlo, o il messaggio non gli è arrivato), lo prende lui (turn.rs);
// - i privati non si contendono: ogni bot ha la sua chat;
// - «solo se mi taggano» serve a lasciar rispondere l'altro nostro agente. Se non c'è nessun altro che prende il
//   messaggio del proprietario, il tag non serve: lo prende uno di quelli che l'avrebbero scartato (`Unclaimed`).
//   23/12, thread dei pagamenti in #quadra-growth: Visione lì è spenta e Jarvis voleva il tag, 12 messaggi del
//   proprietario in due giorni scartati senza dirlo a nessuno.
//
// La scelta la fa ogni account da solo, con le stesse regole e gli stessi dati: nessuno aspetta l'altro e il
// risultato non dipende da chi arriva prima. In più `turn.rs` annota il messaggio preso in `seen` per (canale, chat,
// id) fra tutti gli agenti: se due account si credessero scelti (uno dei due non ancora registrato), il secondo cede.

use crate::channel::Inbound;
use crate::rules::Rules;
use regex::Regex;
use std::sync::{Arc, LazyLock, Mutex};

/// Un nostro bot su un canale: l'id con cui scrive e i pattern che valgono come sua menzione.
#[derive(Debug, Clone)]
pub struct Identity {
    pub channel: String,
    pub account: String,
    pub id: String,
    pub patterns: Vec<Regex>,
    // collegato al canale: a un bot caduto non si cede niente. È lo stato dello shard (Discord `ready`/disconnessione):
    // un collegamento morto con heartbeat che falliscono ma lo shard ancora «connesso» non si vede (vedi `take_if_left`)
    pub alive: bool,
}

/// I nostri bot conosciuti: li registra ogni canale appena sa chi è (Discord al `ready`).
#[derive(Debug, Default)]
pub struct Identities(Mutex<Vec<Identity>>);

impl Identities {
    pub fn register(&self, channel: &str, account: &str, id: &str, patterns: &[Regex]) {
        let mut v = self.0.lock().unwrap();
        v.retain(|i| !(i.channel == channel && i.account == account));
        v.push(Identity { channel: channel.into(), account: account.into(), id: id.into(), patterns: patterns.to_vec(), alive: true });
    }

    /// Il collegamento di un account è caduto o tornato (Discord: lo stato dello shard).
    pub fn set_alive(&self, channel: &str, account: &str, alive: bool) {
        for i in self.0.lock().unwrap().iter_mut().filter(|i| i.channel == channel && i.account == account) {
            i.alive = alive;
        }
    }

    pub fn of(&self, channel: &str) -> Vec<Identity> {
        self.0.lock().unwrap().iter().filter(|i| i.channel == channel).cloned().collect()
    }
}

/// Quelli del processo: la coda dei turni li legge da qui, i test se ne danno di propri.
pub static OURS: LazyLock<Arc<Identities>> = LazyLock::new(Arc::default);

/// Nominato in chiaro: menzione scritta, ruolo o pattern del bot. La menzione che Discord aggiunge da sola all'autore
/// del messaggio a cui si risponde non conta: è una risposta, non un tag.
pub fn named_explicitly(i: &Identity, m: &Inbound) -> bool {
    let written = m.text.contains(&format!("<@{}>", i.id)) || m.text.contains(&format!("<@!{}>", i.id));
    let listed = m.mention_ids.iter().any(|x| *x == i.id) && m.reply_to.as_deref() != Some(i.id.as_str());
    written || listed || i.patterns.iter().any(|p| p.is_match(&m.text))
}

/// Nominato, o il messaggio risponde a un suo messaggio.
pub fn named(i: &Identity, m: &Inbound) -> bool {
    named_explicitly(i, m) || m.reply_to.as_deref() == Some(i.id.as_str())
}

#[derive(Debug, PartialEq)]
pub enum Route {
    /// tocca a chi l'ha ricevuto (le regole del gruppo decidono poi se diventa un turno)
    Mine,
    /// messaggio del proprietario senza tag che nessun nostro agente prenderebbe: tocca a chi l'ha ricevuto, anche se la
    /// sua regola chiede la menzione
    Unclaimed,
    /// lo prende un altro nostro account
    Yield(String),
    /// scritto da un altro nostro bot senza nominare questo
    FromOurBot,
}

/// Il messaggio come l'avrebbe ricevuto l'account di `i`.
fn as_seen_by(i: &Identity, m: &Inbound) -> Inbound {
    Inbound { account: i.account.clone(), mentioned: named(i, m), mentions_others: m.mention_ids.iter().any(|x| *x != i.id), ..m.clone() }
}

/// Il messaggio è del proprietario, fermato solo dal tag mancante, e nessun altro nostro bot collegato lo prende. Fra più
/// bot fermati allo stesso modo vince il proprietario del canale, poi «default»: uno solo, uguale per tutti.
/// Solo Discord: su WhatsApp e Telegram il tag separa Jarvis dalle persone del gruppo, non da un altro nostro agente.
fn unclaimed_is_mine(rules: &Rules, ours: &[Identity], m: &Inbound) -> bool {
    // una risposta a un'altra persona non è per noi, anche se Discord non ne ha messo l'autore fra le menzioni
    let to_a_person = m.reply_to.as_deref().is_some_and(|r| !ours.iter().any(|i| i.id == r));
    let stopped_by_tag = |v: &Inbound| !v.mentions_others && rules.admit(v) == Err("senza_menzione");
    if m.channel != "discord" || !rules.is_owner(m) || to_a_person || !stopped_by_tag(m) {
        return false;
    }
    let others: Vec<Inbound> = ours.iter().filter(|i| i.account != m.account && i.alive).map(|i| as_seen_by(i, m)).collect();
    if others.iter().any(|v| rules.admit(v).is_ok()) {
        return false;
    }
    let rank = |v: &Inbound| (!rules.binds_chat(v), v.account != "default", v.account.clone());
    others.iter().filter(|v| stopped_by_tag(v)).all(|v| rank(m) < rank(v))
}

/// Chi prende `m`. `ours` = i nostri bot sul canale di `m`; `from_ours` = l'ha scritto uno di loro.
pub fn route(rules: &Rules, ours: &[Identity], m: &Inbound, from_ours: bool) -> Route {
    let me = ours.iter().find(|i| i.account == m.account);
    if from_ours {
        // senza la propria identità vale la menzione calcolata dal canale
        let called = me.map_or(m.mentioned, |i| named_explicitly(i, m));
        return if called { Route::Mine } else { Route::FromOurBot };
    }
    if m.chat_type == "dm" {
        return Route::Mine;
    }
    if rules.admit(m).is_err() {
        return if unclaimed_is_mine(rules, ours, m) { Route::Unclaimed } else { Route::Mine };
    }
    // (account, nominato in chiaro, gli si risponde)
    let mut takers: Vec<(String, bool, bool)> = ours
        .iter()
        .filter(|i| i.account != m.account && i.alive)
        .map(|i| (i, as_seen_by(i, m)))
        .filter(|(_, v)| rules.admit(v).is_ok())
        .map(|(i, _)| (i.account.clone(), named_explicitly(i, m), m.reply_to.as_deref() == Some(i.id.as_str())))
        .collect();
    if takers.is_empty() {
        return Route::Mine;
    }
    takers.push(match me {
        Some(i) => (m.account.clone(), named_explicitly(i, m), m.reply_to.as_deref() == Some(i.id.as_str())),
        None => (m.account.clone(), m.mentioned, false),
    });
    // stesso ordine per tutti gli account, sennò due proprietari della stessa chat cederebbero l'uno all'altro
    takers.sort();
    let tier = |f: fn(&(String, bool, bool)) -> bool| -> Vec<&String> { takers.iter().filter(|t| f(t)).map(|t| &t.0).collect() };
    let mut pool = tier(|t| t.1);
    if pool.is_empty() {
        pool = tier(|t| t.2);
    }
    if pool.is_empty() {
        pool = takers.iter().map(|t| &t.0).collect();
    }
    let owns = |a: &String| rules.binds_chat(&Inbound { account: a.clone(), ..m.clone() });
    let winner = pool.iter().find(|a| owns(a)).or_else(|| pool.iter().find(|a| a.as_str() == "default")).unwrap_or(&pool[0]);
    if **winner == m.account { Route::Mine } else { Route::Yield((*winner).clone()) }
}
