//! Il cervello della telefonata. Gemini Live sente e parla bene ma ragiona poco (30% sui compiti con strumenti per
//! Artificial Analysis; il 13/11 «ma lo sta già gestendo Jarvis?» diventava «rilancia i lavori»): con `VOCE_CERVELLO`
//! acceso Gemini fa solo orecchio, voce e turni, e ogni frase vera la pensa Claude con la trascrizione della telefonata
//! (la frase come l'ha sentita whisper, che sbaglia meno di Gemini). Claude risponde in 2-3 s con un contesto corto;
//! i lavori con strumenti vanno ancora alla chat di Jarvis (`affida`), che ci mette 14-24 s.
//! È lo schema «chat-supervisor» di OpenAI (openai-realtime-agents): la voce veloce davanti, il modello forte dietro.

use std::time::Duration;

use serde_json::{Value, json};

/// Oltre, la risposta non arriva più in tempo per una telefonata: si passa il lavoro alla chat di Jarvis.
/// Il 13/11 Opus ha superato i 9 s su una frase lunga e la domanda è finita alla chat lenta (30 s): con «un attimo» e
/// «ancora un secondo» detti a voce, 14 s di Opus valgono più di una risposta dalla chat.
const THINK_MAX: Duration = Duration::from_secs(14);
/// La voce veloce (Groq): due o tre parole a tono subito, e i passi del lavoro raccontati. Sopra, si fa senza.
const QUICK_MAX: Duration = Duration::from_millis(2500);
pub const QUICK_MODEL: &str = "qwen/qwen3.8-27b";
/// Le ultime battute che vanno al cervello: bastano per il seguito, e tengono la risposta sotto i 3 s.
const DIALOG_MAX: usize = 40;

pub struct Brain {
    pub model: String,
    pub url: String,
    /// `VOCE_CERVELLO_EFFORT`: low = niente pensiero (~3 s, pareri più superficiali), vuoto = quello del modello
    pub effort: Option<String>,
}

impl Brain {
    /// `VOCE_CERVELLO=claude-opus-5-5`, o la stessa riga nel file `voce/cervello` della cartella del servizio (vale dalla
    /// chiamata dopo, senza riavvio né plist da ricaricare); vuoto o «0» = Gemini pensa da solo, come prima.
    pub fn from_env() -> Option<Brain> {
        let file = || {
            let home = crate::envvar::var("JARVIS_CHANNELS_HOME").ok()?;
            std::fs::read_to_string(std::path::Path::new(&home).join("voce/cervello")).ok()
        };
        let model = std::env::var("VOCE_CERVELLO").ok().or_else(file).map(|m| m.trim().to_string()).filter(|m| !m.is_empty() && m != "0")?;
        let url = std::env::var("VOCE_CERVELLO_URL").unwrap_or_else(|_| "http://127.0.0.1:3336/v1/messages".into());
        let effort = std::env::var("VOCE_CERVELLO_EFFORT").ok().filter(|e| !e.trim().is_empty());
        Some(Brain { model, url, effort })
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct Thought {
    /// ciò che la voce dice adesso
    pub say: String,
    /// un lavoro per la chat di Jarvis (strumenti, dati di oggi); vuoto = niente
    pub task: String,
    pub close: bool,
}

/// La telefonata come la vede il cervello: chi ha detto cosa, e i risultati arrivati.
#[derive(Default)]
pub struct Dialog(Vec<String>);

impl Dialog {
    pub fn push(&mut self, who: &str, text: &str) {
        let t = text.trim();
        if t.is_empty() {
            return;
        }
        self.0.push(format!("{who}: {t}"));
        if self.0.len() > DIALOG_MAX {
            self.0.remove(0);
        }
    }

    pub fn render(&self) -> String {
        self.0.join("\n")
    }
}

pub fn system(name: &str, now: &str) -> String {
    format!(
        "Sei Jarvis, l'assistente personale di {name}, e stai parlando con lui al telefono. Adesso è {now} (ora locale, quella del suo telefono).\n\
         Una voce al telefono dice le tue parole: scrivi esattamente ciò che va detto, parlato e naturale, in italiano, dandogli del tu. \
         Una o due frasi brevi; di più solo se riferisci un risultato o te lo chiede. Niente elenchi, simboli, link, markdown.\n\
         Sai solo questa telefonata e i risultati arrivati in essa. Le frasi di {name} sono trascritte dal telefono e possono \
         avere errori: interpretale col contesto; se una non ha senso, chiedigli di ripetere.\n\
         Rispondi tu a ciò che sai già o che sta nella telefonata: conti, spiegazioni, consigli, il seguito di un risultato \
         («come fai a dirlo?», «e quindi?»). Non inventare fatti né pareri su cose che non hai davanti con i dettagli.\n\
         Per ciò che richiede gli strumenti di Jarvis (mail, calendario, file, messaggi, il computer, i lavori e le sessioni \
         in corso, lo stato di qualcosa, ricerche sul web, dati di oggi, codice, chiamare qualcuno, correggere una cosa che \
         Jarvis ha fatto, valutare un documento) metti in «affida» il compito spiegato per intero, con il contesto della \
         telefonata, e in «di» tre o quattro parole («Ci guardo subito»). Il risultato arriva più tardi, anche minuti, e \
         {name} lo riceve anche su WhatsApp. Non riaffidare ciò che è già stato affidato e non è ancora tornato: digli che \
         ci stai lavorando.\n\
         Se la richiesta è vaga («dimmi tu», «novità?», «dimmi tutto») chiedigli su cosa, invece di avviare un lavoro.\n\
         Se saluta per finire o chiede di chiudere la chiamata, saluta in breve e metti «chiudi»: true. Mai per una frase \
         che non hai capito.\n\
         In «di» la frase da dire, in «affida» il compito o vuoto, in «chiudi» se chiudere."
    )
}

pub fn user_turn(dialog: &Dialog, name: &str, phrase: &str, heard: &str) -> String {
    let mut t = String::new();
    let past = dialog.render();
    if !past.is_empty() {
        t.push_str("La telefonata finora:\n");
        t.push_str(&past);
        t.push_str("\n\n");
    }
    t.push_str(&format!("{name} adesso ha detto: «{}»", phrase.trim()));
    let h = heard.trim();
    if !h.is_empty() && !h.eq_ignore_ascii_case(phrase.trim()) {
        t.push_str(&format!(" (la voce aveva capito: «{h}»)"));
    }
    t
}

/// Il JSON della risposta, anche dentro un blocco ```json o con testo attorno. Senza JSON, il testo è ciò che si dice.
pub fn parse(text: &str) -> Thought {
    let first = text.find('{').and_then(|a| serde_json::Deserializer::from_str(&text[a..]).into_iter::<Value>().next()?.ok());
    match first {
        Some(v) => from_input(&v),
        None => Thought { say: text.trim().to_string(), ..Default::default() },
    }
}

pub async fn think(brain: &Brain, system: &str, user: &str) -> Result<Thought, String> {
    // la risposta in uno schema JSON (output strutturato): scritto a mano nel testo usciva tagliato o doppio e la voce
    // leggeva le parentesi (13/11, 4 risposte su 17); lo strumento obbligato Opus 5.5 non lo accetta
    let mut config = json!({ "format": { "type": "json_schema", "schema": {
        "type": "object",
        "properties": { "di": { "type": "string" }, "affida": { "type": "string" }, "chiudi": { "type": "boolean" } },
        "required": ["di", "affida", "chiudi"],
        "additionalProperties": false
    } } });
    if let Some(e) = &brain.effort {
        config["effort"] = json!(e);
    }
    let body = json!({
        "model": brain.model,
        "max_tokens": 1200,
        "system": system,
        "messages": [{ "role": "user", "content": user }],
        "output_config": config,
    });
    let mut child = tokio::process::Command::new("/usr/bin/curl")
        .args(["-s", "--max-time", &THINK_MAX.as_secs().to_string(), &brain.url])
        .args(["-H", "content-type: application/json", "-H", "anthropic-version: 2023-06-01", "-H", "x-api-key: voce", "--data-binary", "@-"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| e.to_string())?;
    {
        use tokio::io::AsyncWriteExt;
        let mut stdin = child.stdin.take().ok_or("stdin")?;
        stdin.write_all(body.to_string().as_bytes()).await.map_err(|e| e.to_string())?;
    }
    let out = tokio::time::timeout(THINK_MAX + Duration::from_secs(1), child.wait_with_output())
        .await
        .map_err(|_| "tempo scaduto".to_string())?
        .map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_slice(&out.stdout).map_err(|_| format!("risposta non JSON ({} byte)", out.stdout.len()))?;
    let text: String = v["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect();
    if text.trim().is_empty() {
        return Err(v["error"]["message"].as_str().unwrap_or("risposta vuota").chars().take(200).collect());
    }
    let t = parse(&text);
    if t.say.is_empty() && t.task.is_empty() && !t.close {
        return Err("niente da dire".into());
    }
    Ok(t)
}

fn from_input(v: &Value) -> Thought {
    Thought {
        say: v["di"].as_str().unwrap_or("").trim().to_string(),
        task: v["affida"].as_str().unwrap_or("").trim().to_string(),
        close: v["chiudi"].as_bool().unwrap_or(false),
    }
}

/// Il sistema della «bocca»: una seconda sessione Gemini con la stessa voce, che dice solo le frasi della voce veloce.
/// Quella principale aspetta la risposta allo strumento e non può parlare (13/11: col NON_BLOCKING saltava le risposte)
pub const MOUTH: &str = "Ripeti esattamente, in italiano, il testo che ricevi, con tono naturale e tranquillo al telefono. \
    Non aggiungere né togliere niente.";

/// Il riconoscimento a tono della frase appena detta: «Ok, apro le mail». Mai la risposta.
pub fn ack_prompt(phrase: &str) -> (String, String) {
    (
        "Sei la voce di un assistente al telefono. Ti hanno appena chiesto qualcosa e ci devi pensare: di' in tre-sei parole \
         parlate, in prima persona, cosa stai per fare («Ok, apro le mail», «Vediamo, ci penso un attimo», «Controllo subito \
         il calendario»). Nomina solo ciò che la frase chiede in chiaro; se non è chiaro, una frase generica («Un attimo, \
         ci penso», «Hai ragione, vediamo»): mai inventare cosa controlli, mai ripetere una parola che non ha senso (è il \
         telefono che l'ha sentita male). Se si lamenta o aspetta, «Hai ragione, ci sto lavorando». Mai la risposta, mai \
         numeri, nomi o fatti. \
         Solo la frase."
            .into(),
        format!("Ti ha detto: «{}»", phrase.trim()),
    )
}

/// I passi tecnici del lavoro di Jarvis detti come li direbbe una persona: «Sto leggendo la posta di oggi».
pub fn progress_prompt(name: &str, task: &str, steps: &[String]) -> (String, String) {
    (
        // senza via di fuga: col «rispondi con un trattino se non c'è niente di nuovo» Qwen rispondeva sempre trattino (13/11)
        "Sei la voce di Jarvis al telefono: mentre lavora a una richiesta, racconti a chi ascolta cosa sta facendo adesso. \
         Ricevi il lavoro e gli ultimi passi tecnici; rispondi con UNA frase parlata in italiano, massimo dieci parole, prima \
         persona, presente. Traduci il passo in parole semplici: «gws-mail … gmail» = la posta, «calendar» = il calendario, \
         «Read» = sto leggendo, «grep/find» = sto cercando, script e comandi = sto controllando. Esempi: «Sto aprendo la \
         posta di oggi», «Sto leggendo l'ultima mail», «Sto cercando nei documenti». Mai comandi, nomi di file, sigle, \
         account, indirizzi, numeri o risultati che non conosci. Chi ascolta è la persona per cui lavori: dagli del tu \
         («la tua posta»), mai il suo nome."
            .into(),
        format!("Chi ascolta: {name}\nIl lavoro: {}\nUltimi passi:\n{}", task.trim(), steps.join("\n")),
    )
}

/// Una frase dalla voce veloce, entro QUICK_MAX; vuota, un trattino o troppo lunga = niente.
pub async fn quick(key: &str, (system, user): (String, String)) -> Option<String> {
    let body = json!({
        "model": QUICK_MODEL, "max_tokens": 60, "temperature": 0.4, "reasoning_effort": "none",
        "messages": [{ "role": "system", "content": system }, { "role": "user", "content": user }],
    });
    let mut child = tokio::process::Command::new("/usr/bin/curl")
        .args(["-s", "--max-time", "2", "https://api.groq.com/openai/v1/chat/completions", "-H", "content-type: application/json", "-H"])
        .arg(format!("Authorization: Bearer {key}"))
        .args(["--data-binary", "@-"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .ok()?;
    {
        use tokio::io::AsyncWriteExt;
        child.stdin.take()?.write_all(body.to_string().as_bytes()).await.ok()?;
    }
    let out = tokio::time::timeout(QUICK_MAX, child.wait_with_output()).await.ok()?.ok()?;
    let v: Value = serde_json::from_slice(&out.stdout).ok()?;
    clean_quick(v["choices"][0]["message"]["content"].as_str()?)
}

fn clean_quick(t: &str) -> Option<String> {
    let t = t.trim().trim_matches(['«', '»', '"', '“', '”']).trim();
    (t.chars().any(char::is_alphabetic) && t.split_whitespace().count() <= 14).then(|| t.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_json_even_with_a_fence_around() {
        let t = parse("```json\n{\"di\": \"Ci guardo subito\", \"affida\": \"Controlla la mail di Dario\", \"chiudi\": false}\n```");
        assert_eq!(t, Thought { say: "Ci guardo subito".into(), task: "Controlla la mail di Dario".into(), close: false });
    }

    #[test]
    fn two_objects_in_a_row_count_as_the_first() {
        let t = parse("{\"di\": \"Scusa\", \"affida\": \"\", \"chiudi\": false}\n\nCorreggo:\n{\"di\": \"Altro\"}");
        assert_eq!(t.say, "Scusa");
    }

    #[test]
    fn the_quick_voice_says_nothing_on_a_dash_or_a_speech() {
        assert_eq!(clean_quick("«Ok, apro le mail.»").as_deref(), Some("Ok, apro le mail."));
        assert_eq!(clean_quick(" - "), None);
        assert_eq!(clean_quick(&"parola ".repeat(20)), None);
    }

    #[test]
    fn plain_text_is_what_gets_said() {
        assert_eq!(parse("Sì, è giusto.").say, "Sì, è giusto.");
    }

    #[test]
    fn the_dialog_keeps_only_the_last_lines() {
        let mut d = Dialog::default();
        for i in 0..50 {
            d.push("Owner", &format!("frase {i}"));
        }
        d.push("Jarvis", "  ");
        assert_eq!(d.0.len(), DIALOG_MAX);
        assert!(d.render().starts_with("Owner: frase 10"));
    }

    #[test]
    fn the_turn_says_what_the_voice_misheard() {
        let u = user_turn(&Dialog::default(), "Owner", "Dimmi tutto.", "Happy minute");
        assert!(u.contains("«Dimmi tutto.»") && u.contains("«Happy minute»"));
    }
}
