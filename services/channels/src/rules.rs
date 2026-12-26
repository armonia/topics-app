// Chi entra e con che cosa: elenchi dei DM, gruppi e canali ammessi, menzioni, istruzioni per chat,
// modello per chat e associazione chat → agente. Porta channels.*, bindings e modelByChannel di OpenClaw.

use crate::channel::Inbound;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Group {
    pub channel: String,
    // l'account che riceve (i due bot Discord); None = qualunque
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    // il server Discord; None = qualunque
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(alias = "spazio")]
    pub space: Option<String>,
    // id della chat o del canale, "*" = tutti quelli dello spazio
    pub chat: String,
    #[serde(alias = "attivo")]
    pub active: bool,
    #[serde(alias = "menzione")]
    pub mention: bool,
    // nei thread aperti da un bot; None = come `menzione`
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(alias = "menzione_nei_thread")]
    pub mention_in_threads: Option<bool>,
    // mittenti ammessi nel gruppo; vuoto = tutti quelli della chat
    #[serde(skip_serializing_if = "Vec::is_empty")]
    #[serde(alias = "mittenti")]
    pub senders: Vec<String>,
    // un messaggio che menziona qualcun altro e non noi non è per noi (canali di Visione)
    #[serde(alias = "ignora_menzioni_altrui")]
    pub ignore_other_mentions: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[serde(alias = "sistema")]
    pub system: Option<String>,
    // strumenti tolti al motore in questa chat (es. "group:memory")
    #[serde(skip_serializing_if = "Vec::is_empty")]
    #[serde(alias = "negati")]
    pub denied: Vec<String>,
    // server MCP remoti dati ai turni murati di questa chat (nome → server), solo da qui: mai dall'input di chi scrive.
    // Vuoto = nessun MCP, come in ogni altro gruppo. Il motore li valida (`engine::mcp_config`), wall.mjs ammette solo i loro strumenti.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub mcp: BTreeMap<String, McpServer>,
    // cartelle in più per i turni murati di questa chat (es. "~/Projects/Clienti/gestionale"), oltre alla cartella di
    // lavoro del gruppo che il motore crea: fuori da queste l'ospite non legge né scrive niente
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub paths: Vec<String>,
}

/// Un server MCP remoto per i turni murati: solo `http` (Streamable HTTP) su https. Un server stdio girerebbe fuori dal sandbox.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct McpServer {
    #[serde(rename = "type")]
    pub kind: String,
    pub url: String,
    // the OAuth tokens of this server in the service's state (`mcp_auth`, `<secrets>/mcp-oauth/<id>.json`), by id: the
    // engine renews the access token and hands it to claude as a variable, never in the prompt nor to the guest
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oauth: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AgentBinding {
    pub channel: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat: Option<String>,
    #[serde(alias = "agente")]
    pub agent: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Rules {
    // "canale:id": il proprietario lavora senza muri e col modello suo
    #[serde(alias = "proprietari")]
    pub owners: Vec<String>,
    // how the owner is called in the `PER <NAME>:` marker and in labels; empty = generic wording
    pub owner_name: String,
    #[serde(alias = "fiducia")]
    pub trusted: Vec<String>,
    // canale → mittenti ammessi in privato
    pub dm: HashMap<String, Vec<String>>,
    #[serde(alias = "gruppi")]
    pub groups: Vec<Group>,
    // canale → (chat o mittente → modello), "*" = predefinito del canale
    #[serde(alias = "modelli")]
    pub models: HashMap<String, HashMap<String, String>>,
    #[serde(alias = "agenti")]
    pub agents: Vec<AgentBinding>,
    // altri bot: passano solo se menzionano il nostro
    #[serde(alias = "bot_solo_con_menzione")]
    pub bots_need_mention: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Admitted {
    pub owner: bool,
    pub trusted: bool,
    pub agent: String,
    pub model: Option<String>,
    pub system: Option<String>,
    pub denied: Vec<String>,
    // server MCP della regola del gruppo, solo per un turno murato (vedi `Group::mcp`)
    pub mcp: BTreeMap<String, McpServer>,
    // cartelle in più della regola del gruppo, solo per un turno murato (vedi `Group::paths`)
    pub paths: Vec<String>,
    // turno di gruppo di un ospite: il motore lavora dentro i muri
    pub walled: bool,
    // parte solo ciò che l'agente manda con `jarvis-channels send`: solo per gli ospiti dentro il muro.
    // Il 03/11 valeva in ogni gruppo, e le risposte del motore Topics al proprietario finivano scartate (restava la spunta).
    pub explicit_send_only: bool,
}

/// `chat` di una regola che vale per i privati degli invitati, non per un gruppo
pub const DM_GUEST: &str = "dm";
/// `chat` di una regola che vale per tutti i canali di una categoria Discord: «categoria:<id>»
pub const CATEGORY_PREFIX: &str = "categoria:";

pub(crate) fn norm(id: &str) -> String {
    id.trim().trim_start_matches('+').split('@').next().unwrap_or("").to_lowercase()
}

pub(crate) fn in_list(list: &[String], channel: &str, id: &str) -> bool {
    let want = norm(id);
    list.iter().any(|x| match x.split_once(':') {
        Some((c, v)) => c == channel && (v == "*" || norm(v) == want),
        None => x == "*" || norm(x) == want,
    })
}

impl Rules {
    fn group(&self, m: &Inbound) -> Option<&Group> {
        let fits = |g: &&Group| {
            g.channel == m.channel
                && g.account.as_deref().is_none_or(|a| a == m.account)
                && g.space.as_deref().is_none_or(|s| m.space.as_deref() == Some(s))
        };
        // Le regole di un bot sostituiscono quelle generali, come in OpenClaw (account.guilds sopra guilds):
        // chat e bot, poi «*» del bot, poi chat generica, poi «*» generico.
        // Il 03/11 la regola generica di #zeno-growth (menzione obbligatoria) batteva quella di Visione (senza menzione).
        // Fra chat e «*» sta la categoria Discord del canale (15/11: i #nome-con-jarvis nascono dopo la regola).
        // si scrive «categoria:<id>»: un id nudo il recupero lo leggerebbe come canale
        let in_category = |g: &Group| g.chat.strip_prefix(CATEGORY_PREFIX).is_some_and(|c| m.category.as_deref() == Some(c));
        let rank = |g: &Group| (g.account.is_none(), if g.chat == m.chat { 0 } else if in_category(g) { 1 } else { 2 });
        self.groups.iter().filter(fits).filter(|g| g.chat != DM_GUEST).filter(|g| g.chat == m.chat || g.chat == "*" || in_category(g)).min_by_key(|g| rank(g))
    }

    /// La regola dei privati di chi Jarvis ha invitato (`chat: "dm"`): prompt e strumenti tolti, come in un gruppo.
    fn dm_guest(&self, m: &Inbound) -> Option<&Group> {
        let fits = |g: &&Group| g.channel == m.channel && g.chat == DM_GUEST && g.active && g.account.as_deref().is_none_or(|a| a == m.account);
        self.groups.iter().filter(fits).min_by_key(|g| g.account.is_none())
    }

    fn agent(&self, m: &Inbound) -> String {
        let fits = |a: &&AgentBinding| {
            a.channel == m.channel && a.account.as_deref().is_none_or(|x| x == "*" || x == m.account) && a.chat.as_deref().is_none_or(|c| c == m.chat)
        };
        // la più precisa vince: prima con la chat, poi con l'account, poi il canale
        let mut hits: Vec<_> = self.agents.iter().filter(fits).collect();
        hits.sort_by_key(|a| (a.chat.is_none(), a.account.as_deref().is_none_or(|x| x == "*")));
        hits.first().map_or("main".into(), |a| a.agent.clone())
    }

    fn model(&self, m: &Inbound) -> Option<String> {
        let t = self.models.get(&m.channel)?;
        t.iter().find(|(k, _)| *k != "*" && (norm(k) == norm(&m.chat) || norm(k) == norm(&m.user))).or_else(|| t.get_key_value("*")).map(|(_, v)| v.clone())
    }

    /// L'account di `m` è legato per nome a questa chat in `agents`: il canale è suo (i canali di Visione).
    pub fn binds_chat(&self, m: &Inbound) -> bool {
        self.agents.iter().any(|a| a.channel == m.channel && a.chat.as_deref() == Some(m.chat.as_str()) && a.account.as_deref() == Some(m.account.as_str()))
    }

    /// `agents` binds this chat to one precise account, whichever it is: the chat belongs to an agent («*» is nobody).
    pub fn chat_is_bound(&self, m: &Inbound) -> bool {
        self.agents.iter().any(|a| a.channel == m.channel && a.chat.as_deref() == Some(m.chat.as_str()) && a.account.as_deref().is_some_and(|x| x != "*"))
    }

    pub fn is_owner(&self, m: &Inbound) -> bool {
        in_list(&self.owners, &m.channel, &m.user)
    }

    /// The chat is the direct chat of an owner, read from the address alone: a WhatsApp number or `<n>@lid`, a Discord
    /// `user:<id>`, a Telegram private chat (its id is the user's). A WhatsApp group (`@g.us`) never is. A Discord DM
    /// channel has an id of its own: the address does not say whose it is (see `turn::owner_direct_chat`).
    pub fn is_owner_chat(&self, channel: &str, chat: &str) -> bool {
        let base = channel.split(':').next().unwrap_or(channel);
        !chat.ends_with("@g.us") && in_list(&self.owners, base, chat.strip_prefix("user:").unwrap_or(chat))
    }

    /// Decide se il messaggio diventa un turno. Err = il motivo, finisce nel registro.
    pub fn admit(&self, m: &Inbound) -> Result<Admitted, &'static str> {
        self.admit_invited(m, false)
    }

    /// Come `admit`, sapendo se Jarvis ha invitato chi scrive a farlo in privato (04/11: un cliente a cui Jarvis aveva
    /// chiesto di scrivere in privato si è visto scartare due messaggi). L'invitato entra, ma dentro i muri come
    /// un ospite di gruppo (e come lui risponde solo con `invia`), a meno che non sia di fiducia.
    pub fn admit_invited(&self, m: &Inbound, invited: bool) -> Result<Admitted, &'static str> {
        let owner = in_list(&self.owners, &m.channel, &m.user);
        let trusted = !owner && in_list(&self.trusted, &m.channel, &m.user);
        if m.from_bot && (!self.bots_need_mention || !m.mentioned) {
            return Err("bot_senza_menzione");
        }
        let base = Admitted {
            owner,
            trusted,
            agent: self.agent(m),
            model: self.model(m),
            system: None,
            denied: vec![],
            mcp: BTreeMap::new(),
            paths: vec![],
            walled: false,
            explicit_send_only: false,
        };
        if m.chat_type == "dm" {
            let ok = owner || self.dm.get(&m.channel).is_some_and(|l| in_list(l, &m.channel, &m.user));
            if ok {
                return Ok(base);
            }
            if !invited {
                return Err("dm_non_ammesso");
            }
            // l'ospite invitato riceve il prompt della regola «dm» (15/11: gli esterni della squadra che rispondono in privato)
            let rule = self.dm_guest(m).filter(|_| !trusted);
            return Ok(Admitted {
                walled: !trusted,
                explicit_send_only: !trusted,
                system: rule.and_then(|g| g.system.clone()),
                denied: rule.map(|g| g.denied.clone()).unwrap_or_default(),
                ..base
            });
        }
        let Some(g) = self.group(m) else { return Err("gruppo_non_ammesso") };
        if !g.active {
            return Err("gruppo_spento");
        }
        if !g.senders.is_empty() && !owner && !in_list(&g.senders, &m.channel, &m.user) {
            return Err("mittente_non_ammesso");
        }
        let mention = if m.thread.is_some() { g.mention_in_threads.unwrap_or(g.mention) } else { g.mention };
        if mention && !m.mentioned {
            return Err("senza_menzione");
        }
        if g.ignore_other_mentions && m.mentions_others && !m.mentioned {
            return Err("menziona_altri");
        }
        let walled = !owner && !trusted;
        Ok(Admitted {
            system: g.system.clone(),
            denied: g.denied.clone(),
            // proprietario e fiducia lavorano sul motore di Topics, che non legge questo campo: lì resta vuoto
            mcp: if walled { g.mcp.clone() } else { BTreeMap::new() },
            paths: if walled { g.paths.clone() } else { vec![] },
            walled,
            explicit_send_only: !owner && !trusted,
            ..base
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(channel: &str, account: &str, chat: &str, user: &str, kind: &'static str) -> Inbound {
        Inbound {
            channel: channel.into(),
            account: account.into(),
            space: Some("g1".into()),
            chat: chat.into(),
            user: user.into(),
            chat_type: kind,
            text: "ciao".into(),
            ..Default::default()
        }
    }

    fn rules() -> Rules {
        Rules {
            owners: vec!["whatsapp:+39331".into(), "discord:921".into()],
            dm: HashMap::from([("whatsapp".into(), vec!["+39555".into()])]),
            groups: vec![
                Group { channel: "discord".into(), space: Some("g1".into()), chat: "*".into(), active: true, mention: true, ..Default::default() },
                Group { channel: "discord".into(), space: Some("g1".into()), chat: "c-spento".into(), active: false, ..Default::default() },
                Group {
                    channel: "discord".into(),
                    space: Some("g1".into()),
                    chat: "c-libero".into(),
                    active: true,
                    mention: false,
                    denied: vec!["group:memory".into()],
                    ..Default::default()
                },
                Group {
                    channel: "whatsapp".into(),
                    chat: "1@g.us".into(),
                    active: true,
                    senders: vec!["+39777".into()],
                    system: Some("Qui scrivi a colleghi".into()),
                    ..Default::default()
                },
            ],
            models: HashMap::from([("whatsapp".into(), HashMap::from([("*".into(), "sonnet".into()), ("+39331".into(), "opus".into())]))]),
            agents: vec![
                AgentBinding { channel: "discord".into(), account: Some("*".into()), agent: "main".into(), ..Default::default() },
                AgentBinding { channel: "discord".into(), account: Some("visione".into()), chat: Some("c-gtm".into()), agent: "gtm".into() },
            ],
            bots_need_mention: true,
            ..Default::default()
        }
    }

    /// Barra: chi Jarvis ha invitato in privato entra, ma murato; chi non è stato invitato resta fuori.
    #[test]
    fn a_stranger_jarvis_invited_to_write_privately_gets_in_walled() {
        let r = rules();
        let m = msg("discord", "default", "dm-1", "77", "dm");
        assert_eq!(r.admit(&m), Err("dm_non_ammesso"));
        assert_eq!(r.admit_invited(&m, false), Err("dm_non_ammesso"));
        let a = r.admit_invited(&m, true).unwrap();
        assert!(a.walled && !a.owner && a.explicit_send_only, "ospite: dentro i muri, parte solo ciò che manda con `invia`");
        // un invito non apre i gruppi: lì decidono le regole del gruppo
        assert_eq!(r.admit_invited(&msg("discord", "default", "c-altro", "77", "group"), true), Err("senza_menzione"));
    }

    /// Barra (15/11): un canale nato dopo la regola, dentro la categoria della squadra, prende il prompt della categoria;
    /// il suo canale con una regola propria la batte, e fuori dalla categoria resta la «*».
    #[test]
    fn a_channel_born_later_in_the_category_gets_the_category_rule() {
        let mut r = rules();
        let squadra = |chat: &str, mention: bool, system: &str| Group {
            channel: "discord".into(),
            space: Some("g1".into()),
            chat: chat.into(),
            active: true,
            mention,
            system: Some(system.into()),
            denied: vec!["group:memory".into()],
            ..Default::default()
        };
        r.groups.push(squadra("categoria:cat-squadra", false, "esterni"));
        r.groups.push(squadra("c-report", true, "report"));
        let mut nuovo = msg("discord", "default", "mario-con-jarvis", "5", "group");
        nuovo.category = Some("cat-squadra".into());
        let a = r.admit(&nuovo).unwrap();
        assert_eq!((a.system.as_deref(), a.denied.as_slice()), (Some("esterni"), &["group:memory".to_string()][..]));
        let mut report = msg("discord", "default", "c-report", "5", "group");
        report.category = Some("cat-squadra".into());
        assert_eq!(r.admit(&report), Err("senza_menzione"), "la regola del canale batte quella della categoria");
        let mut fuori = msg("discord", "default", "c-altro", "5", "group");
        fuori.category = Some("cat-interna".into());
        assert_eq!(r.admit(&fuori), Err("senza_menzione"), "fuori dalla categoria vale la «*»");
        // l'id nudo della categoria non è una regola di categoria (il recupero lo leggerebbe come canale)
        r.groups.push(squadra("cat-interna", false, "sbagliata"));
        assert_eq!(r.admit(&fuori), Err("senza_menzione"));
    }

    /// Barra (15/11): l'esterno invitato in privato riceve il prompt della regola «dm»; chi non è invitato resta fuori.
    #[test]
    fn an_invited_guest_in_private_gets_the_dm_rule_prompt() {
        let mut r = rules();
        let m = msg("discord", "default", "dm-9", "77", "dm");
        assert_eq!(r.admit_invited(&m, true).unwrap().system, None, "senza regola «dm» niente prompt, come prima");
        r.groups.push(Group { channel: "discord".into(), chat: DM_GUEST.into(), active: true, system: Some("esterni".into()), denied: vec!["group:memory".into()], ..Default::default() });
        let a = r.admit_invited(&m, true).unwrap();
        assert!(a.walled && a.explicit_send_only);
        assert_eq!((a.system.as_deref(), a.denied.len()), (Some("esterni"), 1));
        assert_eq!(r.admit_invited(&m, false), Err("dm_non_ammesso"), "la regola non apre i privati a chi non è invitato");
        // il proprietario in privato resta senza muri e senza prompt da esterni
        let own = r.admit(&msg("discord", "default", "dm-1", "921", "dm")).unwrap();
        assert!(own.owner && own.system.is_none() && own.denied.is_empty());
        // la regola «dm» non vale nei gruppi
        assert_eq!(r.admit(&msg("discord", "default", "dm", "5", "group")).unwrap_err(), "senza_menzione");
    }

    #[test]
    fn dm_only_from_list_and_owner_gets_own_model() {
        let r = rules();
        let a = r.admit(&msg("whatsapp", "default", "39331@s.whatsapp.net", "39331@s.whatsapp.net", "dm")).unwrap();
        assert!(a.owner && !a.walled && !a.explicit_send_only);
        assert_eq!(a.model.as_deref(), Some("opus"));
        assert_eq!(r.admit(&msg("whatsapp", "default", "39555@s.whatsapp.net", "39555@s.whatsapp.net", "dm")).unwrap().model.as_deref(), Some("sonnet"));
        assert_eq!(r.admit(&msg("whatsapp", "default", "39999@s.whatsapp.net", "39999@s.whatsapp.net", "dm")), Err("dm_non_ammesso"));
    }

    #[test]
    fn the_exact_channel_beats_the_generic_one() {
        let r = rules();
        assert_eq!(r.admit(&msg("discord", "default", "c-spento", "5", "group")), Err("gruppo_spento"));
        assert_eq!(r.admit(&msg("discord", "default", "c-altro", "5", "group")), Err("senza_menzione"));
        let a = r.admit(&msg("discord", "default", "c-libero", "5", "group")).unwrap();
        assert!(a.walled && a.explicit_send_only);
        assert_eq!(a.denied, ["group:memory"]);
    }

    #[test]
    fn the_bot_rules_replace_the_generic_ones() {
        let g = |account: Option<&str>, chat: &str, active: bool, mention: bool| Group {
            channel: "discord".into(),
            account: account.map(Into::into),
            chat: chat.into(),
            active,
            mention,
            ..Default::default()
        };
        // ordine voluto peggiore: la generica della chat prima di quella del bot
        let r = Rules {
            groups: vec![g(None, "*", true, true), g(None, "growth", true, true), g(Some("visione"), "*", false, false), g(Some("visione"), "growth", true, false)],
            ..Default::default()
        };
        let mut m = msg("discord", "visione", "growth", "5", "group");
        m.space = None;
        assert!(r.admit(&m).is_ok(), "Visione in #growth risponde senza menzione");
        m.account = "default".into();
        assert_eq!(r.admit(&m), Err("senza_menzione"));
        let mut other = msg("discord", "visione", "samplecorp", "5", "group");
        other.space = None;
        assert_eq!(r.admit(&other), Err("gruppo_spento"), "Visione resta spento fuori dai suoi canali");
    }

    #[test]
    fn in_a_whatsapp_group_only_admitted_senders_pass_with_the_instructions() {
        let r = rules();
        assert_eq!(r.admit(&msg("whatsapp", "default", "1@g.us", "39888@s.whatsapp.net", "group")), Err("mittente_non_ammesso"));
        let a = r.admit(&msg("whatsapp", "default", "1@g.us", "39777@s.whatsapp.net", "group")).unwrap();
        assert_eq!(a.system.as_deref(), Some("Qui scrivi a colleghi"));
        // il proprietario nel gruppo lavora senza muri anche se non è nell'elenco del gruppo
        let a = r.admit(&msg("whatsapp", "default", "1@g.us", "39331@s.whatsapp.net", "group")).unwrap();
        // e la sua risposta parte: il 03/11 sei risposte al proprietario sono rimaste nel registro
        assert!(!a.walled && !a.explicit_send_only);
        assert_eq!(r.admit(&msg("whatsapp", "default", "2@g.us", "39777@s.whatsapp.net", "group")), Err("gruppo_non_ammesso"));
    }

    /// 16/11: il proprietario ha messo un ospite «in god mode» a voce nel gruppo; la regola che lo rende vero è `trusted`. Chi ne fa parte
    /// lavora senza muro e la sua risposta parte, non è proprietario; chi non c'è resta un ospite.
    #[test]
    fn a_trusted_sender_in_a_group_works_without_walls_but_is_not_the_owner() {
        let mut r = rules();
        r.trusted = vec!["whatsapp:39777".into()];
        let a = r.admit(&msg("whatsapp", "default", "1@g.us", "39777@s.whatsapp.net", "group")).unwrap();
        assert!(!a.walled && !a.explicit_send_only && a.trusted && !a.owner);
        r.trusted.clear();
        let a = r.admit(&msg("whatsapp", "default", "1@g.us", "39777@s.whatsapp.net", "group")).unwrap();
        assert!(a.walled && a.explicit_send_only && !a.trusted);
    }

    #[test]
    fn where_asked_ignores_who_mentions_others() {
        let mut r = rules();
        r.groups[2].ignore_other_mentions = true;
        let mut m = msg("discord", "default", "c-libero", "5", "group");
        m.mentions_others = true;
        assert_eq!(r.admit(&m), Err("menziona_altri"));
        m.mentioned = true;
        assert!(r.admit(&m).is_ok());
    }

    #[test]
    fn a_bot_passes_only_if_it_mentions() {
        let r = rules();
        let mut m = msg("discord", "default", "c-libero", "bot9", "group");
        m.from_bot = true;
        assert_eq!(r.admit(&m), Err("bot_senza_menzione"));
        m.mentioned = true;
        assert!(r.admit(&m).is_ok());
    }

    #[test]
    fn visione_takes_its_channels_and_jarvis_the_rest() {
        let r = rules();
        let mut m = msg("discord", "visione", "c-gtm", "5", "group");
        m.mentioned = true;
        assert_eq!(r.admit(&m).unwrap().agent, "gtm");
        m.account = "default".into();
        assert_eq!(r.admit(&m).unwrap().agent, "main");
    }

    #[test]
    fn an_owner_chat_is_read_from_the_address() {
        let r = Rules { owners: vec!["whatsapp:+390000000001".into(), "whatsapp:1000000000001".into(), "discord:100000000000000001".into(), "telegram:100000001".into()], ..Default::default() };
        assert!(r.is_owner_chat("whatsapp", "390000000001"), "the main chat of the jobs");
        assert!(r.is_owner_chat("whatsapp", "1000000000001@lid"));
        assert!(r.is_owner_chat("discord", "user:100000000000000001"));
        assert!(r.is_owner_chat("telegram", "100000001"));
        assert!(!r.is_owner_chat("whatsapp", "1000000000001@g.us"), "a group is never a direct chat");
        assert!(!r.is_owner_chat("discord", "200000000000000001"), "a server channel");
        assert!(!r.is_owner_chat("telegram", "390000000001"), "the number of another channel");
    }

    /// Il CRM solo nel suo canale: la regola con `mcp` lo dà al turno murato dell'ospite; gli altri gruppi, il proprietario
    /// e la fiducia restano senza MCP. Il campo si legge dalla configurazione con la forma di Claude Code (`type`, `url`).
    #[test]
    fn group_mcp_reaches_only_the_walled_turn_of_its_chat() {
        let mut r = rules();
        r.trusted = vec!["discord:42".into()];
        let g: Group = serde_json::from_str(r#"{"channel":"discord","chat":"c-crm","active":true,"mcp":{"crm":{"type":"http","url":"https://crm.example/mcp"}}}"#).unwrap();
        assert_eq!(g.mcp["crm"], McpServer { kind: "http".into(), url: "https://crm.example/mcp".into(), oauth: None });
        r.groups.push(g);
        let guest = r.admit(&msg("discord", "default", "c-crm", "5", "group")).unwrap();
        assert!(guest.walled);
        assert_eq!(guest.mcp.keys().collect::<Vec<_>>(), ["crm"]);
        assert!(r.admit(&msg("discord", "default", "c-libero", "5", "group")).unwrap().mcp.is_empty(), "un altro gruppo resta senza MCP");
        assert!(r.admit(&msg("discord", "default", "c-crm", "921", "group")).unwrap().mcp.is_empty(), "il proprietario non lo riceve da qui");
        assert!(r.admit(&msg("discord", "default", "c-crm", "42", "group")).unwrap().mcp.is_empty(), "nemmeno la fiducia");
        // una regola senza `mcp` si riscrive senza il campo: config.json non cambia forma
        assert!(!serde_json::to_string(&r.groups[0]).unwrap().contains("mcp"));
    }

    /// Le cartelle in più di un gruppo arrivano solo al turno murato di quella chat, come `mcp`.
    #[test]
    fn group_paths_reach_only_the_walled_turn_of_its_chat() {
        let mut r = rules();
        let g: Group = serde_json::from_str(r#"{"channel":"discord","chat":"c-q","active":true,"paths":["~/Projects/Clienti/gestionale"]}"#).unwrap();
        r.groups.push(g);
        assert_eq!(r.admit(&msg("discord", "default", "c-q", "5", "group")).unwrap().paths, ["~/Projects/Clienti/gestionale"]);
        assert!(r.admit(&msg("discord", "default", "c-libero", "5", "group")).unwrap().paths.is_empty());
        assert!(r.admit(&msg("discord", "default", "c-q", "921", "group")).unwrap().paths.is_empty(), "il proprietario non ne ha bisogno");
        assert!(!serde_json::to_string(&r.groups[0]).unwrap().contains("paths"));
    }
}
