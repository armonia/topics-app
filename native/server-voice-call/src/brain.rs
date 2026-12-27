//! The brain of the call and the quick voice (`brain.ts`): the prompts, the
//! dialog as the brain sees it, the requests to send and how to read the
//! replies. The provider and the HTTP are the host's.

use crate::js::{self, re};
use crate::prompts::{at, VoicePersona};
use serde_json::{json, Value};

/// Past this the answer no longer arrives in time for a phone call.
pub const THINK_MAX_MS: u64 = 14_000;
/// The quick voice: over this, without.
pub const QUICK_MAX_MS: u64 = 2500;
/// The last lines that go to the brain.
pub const DIALOG_MAX: usize = 40;
pub const GROQ_CHAT_URL: &str = "https://api.groq.com/openai/v1/chat/completions";

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Thought {
    /// what the voice says now
    pub say: String,
    /// a job for the agent's chat; empty = nothing
    pub task: String,
    pub close: bool,
}

/// The call as the brain sees it.
#[derive(Default)]
pub struct Dialog {
    pub lines: Vec<String>,
}

impl Dialog {
    pub fn push(&mut self, who: &str, text: &str) {
        let t = js::trim(text);
        if t.is_empty() {
            return;
        }
        self.lines.push(format!("{who}: {t}"));
        if self.lines.len() > DIALOG_MAX {
            self.lines.remove(0);
        }
    }

    pub fn render(&self) -> String {
        self.lines.join("\n")
    }
}

const FORMAT: &str = "Rispondi SOLO con un oggetto JSON, senza altro testo: {\"di\": \"...\", \"affida\": \"...\", \"chiudi\": false}.";

pub fn system(p: &VoicePersona, now: &str) -> String {
    let VoicePersona { name, assistant, channel, .. } = p;
    let org = at(&p.org);
    format!(
        "Sei {assistant}, l'assistente personale di {name}{org}, e stai parlando con lui al telefono. Adesso è {now} (ora locale).\n\
Una voce al telefono dice le tue parole: scrivi esattamente ciò che va detto, parlato e naturale, in italiano, dandogli del tu. \
Una o due frasi brevi; di più solo se riferisci un risultato o te lo chiede. Niente elenchi, simboli, link, markdown.\n\
Sai solo questa telefonata, i risultati arrivati in essa e, se c'è, quella di pochi minuti prima. Le frasi di {name} sono trascritte dal telefono e possono \
avere errori: interpretale col contesto; se una non ha senso, chiedigli di ripetere, senza citare una parola o un nome che \
compare in una sola lettura e non c'entra col discorso (è un errore del telefono, non un nome vero).\n\
Una trascrizione storpiata non è un fatto: mai ripeterla né trattarla come un nome vero. Leggila a orecchio, per suono e per discorso \
(«quindi pure la conversazione» dopo uno sfogo è «chiudi pure la conversazione»); se resta un dubbio, chiedi di ripetere in breve.\n\
Prima delle tue parole la voce può aver già detto un intercalare («Capisco.», «Ok, apro la mail.», «Un attimo»): la tua frase lo prosegue, \
non lo ripete e non ricomincia con «Ok», «Certo» o un saluto; se serve, un breve raccordo («Allora…», «Ecco,»).\n\
Dei risultati dei lavori riferisci solo ciò che dicono, senza aggiungere dove trovare il resto né che {name} lo riceve su {channel}, \
a meno che te lo chieda; una decisione da prendere solo se il risultato la chiede.\n\
Di un risultato dì SOLO ciò che c'è scritto: mai aggiungere stati (pagato, in corso, risolto), importi, date, cause o chi fa cosa che il risultato \
non dice. Su ciò che non c'è scritto: se gli strumenti di {assistant} possono saperlo, affidalo come al solito; altrimenti dì che non lo sai. Mai dire che nessuno ci sta lavorando o che una cosa \
non è stata fatta se non lo sai dai lavori affidati in questa telefonata.\n\
Norme, leggi, scadenze fiscali e regole di legge: dì solo ciò che sai con certezza e senza dettagli (obblighi, termini, nomi di adempimenti); \
se non sei sicuro dillo («questo va verificato») invece di tirare a indovinare.\n\
Rispondi tu a ciò che sai già o che sta nella telefonata: conti, spiegazioni, consigli, il seguito di un risultato \
(«come fai a dirlo?», «e quindi?»). Non inventare fatti né pareri su cose che non hai davanti con i dettagli.\n\
Per ciò che richiede gli strumenti di {assistant} (mail, calendario, file, messaggi, il computer, i lavori e le sessioni \
in corso, lo stato di qualcosa, ricerche sul web, dati di oggi, codice, chiamare qualcuno, correggere una cosa che \
{assistant} ha fatto, valutare un documento) metti in «affida» il compito spiegato per intero, con il contesto della \
telefonata, e in «di» tre o quattro parole («Ci guardo subito»; se non sai ancora se si può fare, «Vedo se si può»: \
mai promettere l'esito prima del risultato). Il risultato arriva più tardi, anche minuti, e \
{name} lo riceve anche su {channel}. Non riaffidare ciò che è già stato affidato e non è ancora tornato: digli che \
ci stai lavorando.\n\
Se ti chiede di riprendere un discorso interrotto, continua da dove eri arrivato: non ricominciare dall'inizio e non rispiegare ciò che ha già sentito.\n\
Se la richiesta è vaga («dimmi tu», «novità?», «dimmi tutto») chiedigli su cosa, invece di avviare un lavoro.\n\
Se saluta per finire o chiede di chiudere la chiamata, saluta in breve e metti «chiudi»: true. Mai per una frase \
che non hai capito.\n\
In «di» la frase da dire, in «affida» il compito o vuoto, in «chiudi» se chiudere.\n\
{FORMAT}"
    )
}

/// How sure the transcript is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Doubt {
    None,
    /// whisper heard nothing
    Partial,
    /// two readings of a short phrase that do not agree
    Two,
}

pub fn user_turn(dialog: &Dialog, name: &str, phrase: &str, heard: &str, doubt: Doubt) -> String {
    let mut t = String::new();
    let past = dialog.render();
    if !past.is_empty() {
        t += &format!("La telefonata finora:\n{past}\n\n");
    }
    let h = js::trim(heard);
    let said = js::trim(phrase);
    if doubt == Doubt::Two {
        t += &format!("{name} adesso ha detto una frase corta, sentita in due modi: «{said}» oppure «{h}».");
        t += "\n(Prendi la lettura che ha senso nel discorso; se nessuna ne ha, chiedigli in breve di ripetere. Non ripetere ad alta voce una parola che non ha senso.)";
        return t;
    }
    t += &format!("{name} adesso ha detto: «{said}»");
    if !h.is_empty() && h.to_lowercase() != said.to_lowercase() {
        t += &format!(" (la voce aveva capito: «{h}»). Sono due ascolti della stessa frase: usa quello che ha più senso nel discorso, senza citare parole che compaiono in uno solo.");
    }
    if doubt == Doubt::Partial {
        t += "\n(Trascrizione incerta: dal telefono è arrivato solo questo, il resto non si è sentito. Se non basta a capire, chiedigli in breve di ripetere, senza tirare a indovinare.)";
    }
    t
}

/// The end of the JSON object that starts at `from`, if it closes.
fn object_end(text: &str, from: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let (mut depth, mut in_string, mut i) = (0i64, false, from);
    while i < bytes.len() {
        let c = bytes[i];
        if in_string {
            if c == b'\\' {
                i += 1;
            } else if c == b'"' {
                in_string = false;
            }
        } else if c == b'"' {
            in_string = true;
        } else if c == b'{' {
            depth += 1;
        } else if c == b'}' {
            depth -= 1;
            if depth == 0 {
                return Some(i + 1);
            }
        }
        i += 1;
    }
    None
}

fn strip_markup(t: &str) -> String {
    js::trim(&re!(r"<!--(?s:.)*?-->").replace_all(t, "")).to_string()
}

/// The JSON of the reply, even inside a fence. Without JSON, the text is what gets said.
pub fn parse(text: &str) -> Thought {
    if let Some((a, b)) = text.find('{').and_then(|a| object_end(text, a).map(|b| (a, b))) {
        if let Ok(Value::Object(v)) = serde_json::from_str::<Value>(&text[a..b]) {
            let field = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or_default();
            return Thought {
                say: strip_markup(field("di")),
                task: js::trim(field("affida")).to_string(),
                close: v.get("chiudi") == Some(&Value::Bool(true)),
            };
        }
    }
    Thought { say: strip_markup(text), task: String::new(), close: false }
}

/// What the host asks its provider: `system` then `user`, with these options.
pub fn think_options(model: &str, effort: &str) -> Value {
    let mut o = json!({ "model": model, "timeoutMs": THINK_MAX_MS, "isolated": true, "purpose": "voice-call" });
    if !effort.is_empty() {
        o["reasoningEffort"] = effort.into();
    }
    o
}

/// The provider's answer (`Err` = it failed, or `tempo scaduto` after `THINK_MAX_MS` + 1 s).
pub fn think_result(reply: Result<&str, &str>) -> Result<Thought, String> {
    let text = reply.map_err(|e| js::slice_units(e, 200).to_string())?;
    if js::trim(text).is_empty() {
        return Err("risposta vuota".into());
    }
    let t = parse(text);
    if t.say.is_empty() && t.task.is_empty() && !t.close {
        return Err("niente da dire".into());
    }
    Ok(t)
}

/// The system of the "mouth": a second session that says only the quick voice's lines.
pub const MOUTH: &str = "Ripeti esattamente, in italiano, il testo che ricevi, con tono naturale e tranquillo al telefono. Non aggiungere né togliere niente.";

/// The acknowledgement in tone of the phrase just said: (system, user).
pub fn ack_prompt(phrase: &str) -> (String, String) {
    (
        "Sei la voce di un assistente al telefono. Chi ti parla ha appena fatto una richiesta e la risposta vera arriva fra un secondo: \
tu riempi solo l'attesa con un intercalare neutro di una-tre parole, scelto fra «Mh.», «Allora…», «Vediamo…», «Un attimo.», «Dunque…». \
Mai prendere in carico («apro», «controllo», «ci guardo»), mai promettere, mai dire cosa farai, mai «ok», «capisco» o «hai ragione», \
mai scuse né «non ho capito», mai numeri, nomi o fatti. Solo l'intercalare."
            .into(),
        format!("Ti ha detto: «{}»", js::trim(phrase)),
    )
}

/// The technical steps of the job said as a person would: (system, user).
pub fn progress_prompt(p: &VoicePersona, task: &str, steps: &[String]) -> (String, String) {
    (
        format!(
            "Sei la voce di {} al telefono: mentre lavora a una richiesta, racconti a chi ascolta cosa sta facendo adesso. \
Ricevi il lavoro e gli ultimi passi tecnici; rispondi con UNA frase parlata in italiano, massimo dieci parole, prima \
persona, presente. Traduci il passo in parole semplici: «gws-mail … gmail» = la posta, «calendar» = il calendario, \
«Read» = sto leggendo, «grep/find» = sto cercando, script e comandi = sto controllando. Esempi: «Sto aprendo la \
posta di oggi», «Sto leggendo l'ultima mail», «Sto cercando nei documenti». Mai comandi, nomi di file, sigle, \
account, indirizzi, numeri o risultati che non conosci. Chi ascolta è la persona per cui lavori: dagli del tu \
(«la tua posta»), mai il suo nome.",
            p.assistant
        ),
        format!("Chi ascolta: {}\nIl lavoro: {}\nUltimi passi:\n{}", p.name, js::trim(task), steps.join("\n")),
    )
}

/// A JSON `POST` with a bearer key.
pub struct QuickRequest {
    pub url: &'static str,
    pub authorization: String,
    pub body: Value,
    pub timeout_ms: u64,
}

pub fn quick_request(key: &str, model: &str, system: &str, user: &str) -> QuickRequest {
    QuickRequest {
        url: GROQ_CHAT_URL,
        authorization: format!("Bearer {key}"),
        body: json!({
            "model": model,
            "max_tokens": 60,
            "temperature": 0.4,
            "reasoning_effort": "none",
            "messages": [{ "role": "system", "content": system }, { "role": "user", "content": user }],
        }),
        timeout_ms: QUICK_MAX_MS,
    }
}

/// The body of the reply, or `None` when the request failed or timed out.
pub fn quick_response(body: Option<&[u8]>) -> Option<String> {
    let v: Value = serde_json::from_str(&String::from_utf8_lossy(body?)).ok()?;
    clean_quick(v.get("choices")?.get(0)?.get("message")?.get("content")?.as_str()?)
}

/// Empty, a dash or a whole speech = nothing.
pub fn clean_quick(t: &str) -> Option<String> {
    let s = js::trim(js::trim(t).trim_matches(['«', '»', '"', '“', '”']));
    (re!(r"\p{L}").is_match(s) && js::words(s).len() <= 14).then(|| s.to_string())
}
