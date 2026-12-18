//! Le persone nominate per nome in un messaggio per un canale Discord diventano menzioni, perché ricevano la notifica
//! (16/11, il proprietario: «dovrebbe taggare sempre le persone a cui si riferisce»). Si riconosce solo chi ha scritto in quella
//! chat negli ultimi due giorni (`chat_log`, che ha nome e id), per il primo nome e alla prima occorrenza; i nostri bot no
//! (un tag li sveglierebbe), chi è già menzionato no. Discord mostra la menzione col nome, quindi il testo si legge uguale.
use crate::route::Identity;
use crate::store::Db;

/// Il testo nomina con una menzione uno dei nostri bot (`<@id>` o `<@!id>`)? Una modifica di un messaggio non fa suonare
/// nessuno: la risposta che passa il lavoro a un nostro bot deve partire come messaggio nuovo (19/11: la risposta finale
/// editava il messaggio di avanzamento e il bot menzionato non si svegliava).
pub fn mentions_our_bot(ours: &[Identity], text: &str) -> bool {
    ours.iter().any(|i| !i.id.is_empty() && (text.contains(&format!("<@{}>", i.id)) || text.contains(&format!("<@!{}>", i.id))))
}

pub fn tag_named(db: &Db, channel: &str, chat: &str, text: &str) -> String {
    let people: Vec<(String, String)> = {
        let c = db.lock().unwrap();
        let Ok(mut q) = c.prepare("SELECT who FROM chat_log WHERE channel = ?1 AND chat = ?2 AND who <> 'Jarvis' GROUP BY who ORDER BY MAX(t) DESC") else {
            return text.to_string();
        };
        q.query_map([channel, chat], |r| r.get::<_, String>(0)).map(|m| m.flatten().filter_map(|w| person_of(&w)).collect()).unwrap_or_default()
    };
    if people.is_empty() {
        return text.to_string();
    }
    let ours: Vec<String> = crate::route::OURS.of(channel.split(':').next().unwrap_or("discord")).into_iter().map(|i| i.id).collect();
    let mut out = text.to_string();
    let mut done: Vec<String> = Vec::new();
    for (name, id) in people {
        if ours.contains(&id) || done.contains(&id) || out.contains(&format!("<@{id}>")) || out.contains(&format!("<@!{id}>")) {
            continue;
        }
        // due persone con lo stesso nome nella chat: non si indovina chi
        if done.iter().any(|d| d == &name) {
            continue;
        }
        if let Some(at) = name_at(&out, &name) {
            out.replace_range(at..at + name.len(), &format!("<@{id}>"));
            done.push(id);
            done.push(name);
        }
    }
    out
}

/// «un ospite (1000000000000000005) proprietario» → («un ospite», id). Solo il primo nome, di almeno 3 lettere e maiuscolo: «Marco
/// Caravano» in chat si scrive «Marco»; un nome senza id Discord non serve a menzionare nessuno.
fn person_of(who: &str) -> Option<(String, String)> {
    if who.ends_with(" bot") {
        return None;
    }
    let (name, rest) = who.split_once(" (")?;
    let id = rest.split(')').next()?;
    let first = name.split_whitespace().next()?;
    let ok = id.len() > 3 && id.chars().all(|c| c.is_ascii_digit()) && first.chars().count() >= 3 && first.chars().next()?.is_uppercase() && first.chars().all(char::is_alphabetic);
    ok.then(|| (first.to_string(), id.to_string()))
}

/// Dove compare `name` come parola intera, fuori dal codice (`…`) e dai link, non già preceduto da @.
fn name_at(text: &str, name: &str) -> Option<usize> {
    let mut start = 0;
    while let Some(i) = text[start..].find(name).map(|i| i + start) {
        let in_code = text[..i].matches('`').count() % 2 == 1;
        let before = text[..i].chars().next_back();
        let after = text[i + name.len()..].chars().next();
        let word = before.is_none_or(|c| !c.is_alphanumeric() && !matches!(c, '@' | '/' | '_' | '-' | '.'))
            && after.is_none_or(|c| !c.is_alphanumeric() && !matches!(c, '_' | '-' | '/'));
        let in_link = text[..i].rsplit(char::is_whitespace).next().is_some_and(|w| w.contains("://"));
        if word && !in_code && !in_link {
            return Some(i);
        }
        start = i + name.len();
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_of_people_in_the_chat_become_mentions_once() {
        let db = crate::store::open(":memory:").unwrap();
        crate::store::chat_said(&db, "discord", "c1", None, "Ugo (1500)", "ciao");
        crate::store::chat_said(&db, "discord", "c1", None, "Pino Rossi (2600) proprietario", "ok");
        crate::store::chat_said(&db, "discord", "c1", None, "Al (3700)", "x");
        crate::store::chat_said(&db, "discord", "c2", None, "Gino (4800)", "x");
        // ogni nome alla prima occorrenza; «Al» troppo corto; Gino è di un'altra chat
        assert_eq!(tag_named(&db, "discord", "c1", "Ugo, chiedi a Pino. Ugo ha ragione. Al e Gino no."), "<@1500>, chiedi a <@2600>. Ugo ha ragione. Al e Gino no.");
        // già menzionato, dentro una parola, nel codice, in un link o già con @: resta com'è
        assert_eq!(tag_named(&db, "discord", "c1", "<@1500> fatto"), "<@1500> fatto");
        assert_eq!(tag_named(&db, "discord", "c1", "Ugone e `Ugo` e https://x.it/Ugo e @Ugo"), "Ugone e `Ugo` e https://x.it/Ugo e @Ugo");
        // Jarvis stesso e un nome senza id non si toccano
        crate::store::chat_said(&db, "discord", "c1", None, "Jarvis", "Ugo, ecco");
        crate::store::chat_said(&db, "discord", "c1", None, "Mario", "x");
        assert_eq!(tag_named(&db, "discord", "c1", "Mario e Jarvis"), "Mario e Jarvis");
        // un bot che scrive nella chat (Visione) non si menziona: lo sveglierebbe
        crate::store::chat_said(&db, "discord", "c1", None, "Visione (5900) bot", "x");
        assert_eq!(tag_named(&db, "discord", "c1", "chiedo a Visione"), "chiedo a Visione");
    }
}
