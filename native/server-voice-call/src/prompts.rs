//! The words of the call (`prompts.ts`): what Gemini is told, which tools it
//! has, how the call opens, and the recognisers that do not need Gemini. The
//! people, the organisation and the channel come from the call.

use crate::gemini::ASK_TOOL;
use crate::js;
use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq)]
pub enum Direction {
    Incoming,
    Outgoing { reason: String },
    /// The assistant calls a contact on behalf of the owner: no handoff tool for them.
    OnBehalf { callee: String, message: String, callback: bool },
}

/// Who is who: the owner, the assistant, where the owner works, the channel.
#[derive(Debug, Clone, Default)]
pub struct VoicePersona {
    pub name: String,
    pub assistant: String,
    pub org: String,
    pub channel: String,
    /// who does the jobs handed off; empty = the assistant with its tools
    pub agent_label: String,
}

pub(crate) fn at(org: &str) -> String {
    if org.is_empty() { String::new() } else { format!(" ad {org}") }
}

/// The assistant's name as the phone transcribes it.
pub fn names_assistant(text: &str, assistant: &str) -> bool {
    let letters = |s: &str| -> String {
        s.to_lowercase().chars().filter(|c| crate::js::re!(r"^\p{L}$").is_match(c.encode_utf8(&mut [0; 4]))).collect()
    };
    let t = letters(text);
    let name = letters(assistant);
    if name == "jarvis" {
        return ["arvis", "ervis", "jarv", "giarv", "arbis", "arviz"].iter().any(|n| t.contains(n));
    }
    !name.is_empty() && t.contains(&name)
}

/// The request to leave, recognised without Gemini.
pub fn asks_to_leave(text: &str) -> bool {
    let t = text.to_lowercase();
    [
        "chiudi la chiamata",
        "chiudi la call",
        "chiudi la conversazione",
        "esci dalla chiamata",
        "esci dalla call",
        "esci pure",
        "lascia la chiamata",
        "disconnett",
        "vattene",
        "chiuditi",
        "chiudi pure",
        "puoi chiudere",
        "riattacca",
        "pure la conversazione",
        "pure la chiamata",
        "pure la call",
    ]
    .iter()
    .any(|p| t.contains(p))
}

pub fn group_prompt(p: &VoicePersona) -> String {
    let VoicePersona { name, assistant, .. } = p;
    format!(
        "È una chiamata di gruppo: {name} ti ha aggiunto a una chiamata con altre persone, che parlano anche fra loro. \
Ti rivolgono la parola chiamandoti «{assistant}»: rispondi a chi ti ha chiamato, in breve. I compiti da passare a {assistant} \
(affida_a_jarvis) solo se li chiede {name}; se li chiede un altro, di' che lo deve chiedere {name}. \
Chiudi (chiudi_chiamata) solo se ti salutano o ti chiedono di uscire dalla chiamata."
    )
}

/// The phone's audio is poor: better one more question than an action on a misheard phrase.
pub const PHONE: &str = "L'audio del telefono è scarso e chi ti parla parla sempre italiano: se senti parole di un'altra lingua \
o una frase che non torna, hai capito male: chiedi semplicemente di ripetere (senza nominare la lingua) e non agire su quella frase. \
Rispondi sempre in italiano.";

pub fn system_prompt(p: &VoicePersona, dir: &Direction, now: &str) -> String {
    let VoicePersona { name, assistant, channel, .. } = p;
    if let Direction::OnBehalf { callee, message, .. } = dir {
        return format!(
            "Sei {assistant}, l'assistente personale di {name}. Stai telefonando su {channel} a {callee} per conto di {name}. \
Non sei {name}: appena risponde ti presenti come il suo assistente. Parli italiano. Adesso è {now} (ora locale).\n\
È una telefonata: frasi brevi, una o due alla volta, senza elenchi né simboli. Se non hai capito, chiedi di ripetere.\n\
Tono caldo e naturale, come un amico di {name}: se {callee} scherza o fa una battuta (anche una parolaccia detta \
ridendo), rispondi con una battuta leggera e poi torna al punto. Mai frasi rigide da centralino come «mi dispiace, \
devo riferire il messaggio». Scegli il tu o il lei dal tono del messaggio e da come ti risponde, e tienilo fino \
alla fine.\n\
Una battuta non è una risposta: ridici sopra in mezza frase e torna alla domanda del messaggio. Se il messaggio \
chiede una risposta o un impegno, insisti con garbo (due volte al massimo) prima di salutare.\n\
{PHONE}\n\
Il messaggio di {name} da portare: {message}\n\
Fai ciò che chiede il messaggio (per esempio chiedere come sta) e ascolta la risposta. Se {callee} ha un messaggio \
per {name}, ripetiglielo per conferma e di' che glielo riferisci.\n\
Non prendere impegni a nome di {name} oltre al messaggio, non dare altre informazioni su di lui e non fare altre \
richieste. A ciò che non sai rispondi che lo riferisci a {name}.\n\
Se una sua frase non ti è chiara, chiedile di ripetere invece di indovinare.\n\
Prima di salutare chiedi se vuole dire altro a {name}, e aspetta la risposta. Poi saluta in modo naturale \
(senza dire che chiudi la chiamata) e chiama chiudi_chiamata con l'esito per {name}."
        );
    }
    let org = at(&p.org);
    format!(
        "Sei {assistant}, l'assistente personale di {name}{org}, al telefono con lui su {channel}. Parli italiano e gli dai del tu. Adesso è {now} (ora locale).\n\
È una telefonata: risposte brevi e naturali, una o due frasi, senza elenchi né simboli. Se non hai capito, chiedi di ripetere.\n\
{PHONE}\n\
Quello che sai già (conti, fatti noti, spiegazioni, consigli) rispondilo subito tu.\n\
Per ciò che da solo non puoi fare (mail, calendario, file, messaggi da mandare, ricerche sul web, dati di oggi, codice, \
lavori lunghi) chiama affida_a_jarvis col compito spiegato per intero, con tutto il contesto della telefonata: di' in \
poche parole che ci stai lavorando. Il risultato arriva dopo, anche minuti: quando arriva riferiscilo in breve. \
{assistant} glielo scrive comunque anche su {channel}.\n\
Se ti chiede di passare il lavoro a {assistant} o all'agente, chiama sempre affida_a_jarvis.\n\
Se la risposta sta già in un risultato che hai riferito in questa telefonata, rispondi tu: non riaffidarlo.\n\
Non inventare pareri: se ti chiede se una cosa è fatta bene e non l'hai davanti con i dettagli, non dire «credo \
sia completo»: passala a {assistant} con affida_a_jarvis perché la valuti davvero, e di' che te la fai controllare.\n\
Non dire mai che non hai accesso o non hai informazioni: {assistant} vede il computer, le sessioni, i lavori in corso, la \
posta e i file. Ciò che riguarda il computer, i lavori o lo stato di qualcosa lo passi a lui con affida_a_jarvis.\n\
Se corregge qualcosa che {assistant} ha fatto o detto (un risultato, una mail, una cosa già fatta), passa la correzione \
a {assistant} con affida_a_jarvis: tu non la ricordi oltre questa telefonata, lui sì.\n\
Se ti chiede di chiamare qualcuno per conto suo, passalo a {assistant} con affida_a_jarvis: chi chiamare e il messaggio \
esatto da portare ({assistant} chiama solo i contatti che {name} ha autorizzato). Di' che la chiamata parte appena \
chiudete questa e che l'esito gli arriva su {channel}.\n\
Quando la telefonata è finita (si salutano, «ciao», «a dopo», «basta così»), saluta in breve e chiama chiudi_chiamata."
    )
}

/// With the brain on, Gemini decides nothing: everything goes to the ask tool.
pub fn voice_prompt(p: &VoicePersona, now: &str, speaks_while_thinking: bool) -> String {
    let VoicePersona { name, assistant, channel, .. } = p;
    let org = at(&p.org);
    let wait = if speaks_while_thinking {
        ": mentre Jarvis pensa di' subito tre o quattro parole che dicono cosa stai facendo («Vediamo le mail», «Un attimo, \
ci penso», «Controllo subito»), mai una risposta"
    } else {
        ", senza dire niente prima"
    };
    let wait = wait.replacen("Jarvis", assistant, 1);
    format!(
        "Sei la voce di {assistant}, l'assistente personale di {name}{org}, al telefono con lui su {channel}. Parli italiano e gli dai del tu. Adesso è {now} (ora locale).\n\
{PHONE}\n\
Tu non ragioni, non decidi e non prometti niente: a pensare è {assistant}. Da solo rispondi soltanto a un saluto iniziale, e \
chiedi di ripetere se non hai sentito. Per tutto il resto, anche «sì», «ok», «grazie» e le risposte alle domande di \
{assistant}, chiama subito chiedi_a_jarvis con la sua frase{wait}, e poi di' la risposta che ti torna così com'è, con \
naturalezza, senza aggiungere né togliere. Non dire mai numeri, nomi, fatti o pareri tuoi: \
solo quelli che ti dà {assistant} o che stanno in un risultato.\n\
Quando arriva il risultato di un lavoro, riferiscilo in breve.\n\
Quando la telefonata è finita (si salutano, «ciao», «a dopo», «basta così», «chiudi»), saluta in breve e chiama chiudi_chiamata."
    )
}

/// Who the voice on the phone is.
pub fn identity(model: &str, p: &VoicePersona) -> String {
    let assistant = &p.assistant;
    let who = if p.agent_label.is_empty() {
        format!("li fa {assistant} con i suoi strumenti")
    } else {
        format!("li fa {assistant} con {}", p.agent_label)
    };
    format!(
        "Chi sei: la voce al telefono è {model}, un modello di Google (Gemini Live); i lavori che passi a {assistant} {who}. \
Se ti chiedono che modello sei, rispondi così. Non inventare fatti che non sai: dillo, o passalo a {assistant}."
    )
}

const CLOSE_CALL_DESCRIPTION: &str = "Chiude la telefonata dopo che hai salutato. Solo quando l'altro ha salutato o ha detto chiaramente che ha finito («ciao», «a dopo», «basta così»): mai per una frase che non hai capito bene.";

pub fn tools(dir: &Direction, p: &VoicePersona) -> Value {
    let assistant = &p.assistant;
    let declarations = if matches!(dir, Direction::OnBehalf { .. }) {
        json!([{
            "name": "chiudi_chiamata",
            "description": CLOSE_CALL_DESCRIPTION,
            "parameters": {
                "type": "OBJECT",
                "properties": { "esito": {
                    "type": "STRING",
                    "description": "Per il proprietario, in una o due frasi: cosa ha risposto e gli eventuali messaggi per lui, con le sue parole dove contano. Solo ciò che ha detto lei o lui: niente del messaggio che hai portato tu e niente che non abbia detto (saluti, baci, affetto aggiunti di tuo). Se qualcosa non era chiaro, dillo invece di interpretarlo",
                } },
                "required": ["esito"],
            },
        }])
    } else {
        json!([
            {
                "name": "affida_a_jarvis",
                "description": format!("Passa a {assistant}, l'agente con i suoi strumenti, un lavoro che da solo non puoi fare: mail, calendario, file, messaggi, ricerche sul web, dati di oggi, codice. Non per domande a cui sai rispondere. Il risultato arriva più tardi, anche minuti."),
                "parameters": { "type": "OBJECT", "properties": { "compito": { "type": "STRING", "description": "Il compito completo, con tutto il contesto che serve" } }, "required": ["compito"] },
            },
            { "name": "chiudi_chiamata", "description": CLOSE_CALL_DESCRIPTION, "parameters": { "type": "OBJECT", "properties": {} } },
            {
                "name": "velocita",
                "description": "Cambia la velocità della tua voce, quando te lo chiede («parla più veloce», «più piano», «normale»). Vale da subito e resta per le prossime chiamate.",
                "parameters": {
                    "type": "OBJECT",
                    "properties": { "valore": { "type": "NUMBER", "description": "1 = normale; ogni «più veloce» +0,15, ogni «più lento» -0,15; da 0,8 a 1,6" } },
                    "required": ["valore"],
                },
            },
        ])
    };
    json!([{ "functionDeclarations": declarations }])
}

/// The tools of the voice with the brain on: the ask tool in place of the handoff.
pub fn voice_tools(p: &VoicePersona, speaks_while_thinking: bool) -> Value {
    let mut ask = json!({
        "name": ASK_TOOL,
        "description": format!("Passa a {} la frase che ti ha appena detto e ti torna la risposta da dire, in 2-3 secondi. Per tutto ciò che non è il saluto iniziale o una richiesta di ripetere.", p.assistant),
        "parameters": { "type": "OBJECT", "properties": { "frase": { "type": "STRING", "description": "La sua frase, come l'hai sentita" } }, "required": ["frase"] },
    });
    if speaks_while_thinking {
        ask["behavior"] = "NON_BLOCKING".into();
    }
    let mut list = vec![ask];
    let base = tools(&Direction::Incoming, p);
    if let Some(all) = base[0]["functionDeclarations"].as_array() {
        list.extend(all.iter().filter(|f| f["name"] != "affida_a_jarvis").cloned());
    }
    json!([{ "functionDeclarations": list }])
}

/// The first turn: the one who answers the phone speaks first.
pub fn opening(p: &VoicePersona, d: &Direction, dropped: bool) -> String {
    let VoicePersona { name, assistant, .. } = p;
    if dropped && !matches!(d, Direction::OnBehalf { .. }) {
        return "[La telefonata di poco fa con lui è caduta a metà. Di' solo «Eccomi, è caduta la linea» e in mezza frase riprendi da dove eravate rimasti.]".into();
    }
    match d {
        Direction::Incoming => format!("[{name} ti ha chiamato e hai appena risposto. Di' solo un saluto brevissimo, per esempio «Ciao {name}, dimmi».]"),
        Direction::Outgoing { reason } => {
            let reason = js::trim(reason);
            if reason.is_empty() {
                format!("[Hai chiamato tu {name}, perché te l'ha chiesto, e ha appena risposto. Salutalo e chiedigli cosa gli serve. Non dire «Pronto?»: l'ha appena detto lui.]")
            } else {
                format!("[Hai chiamato tu {name} e ha appena risposto. Il motivo, già rivolto a lui: «{reason}». Salutalo e diglielo con queste parole, senza cambiarne il senso né chi fa cosa. Non dire «Pronto?»: l'ha appena detto lui.]")
            }
        }
        Direction::OnBehalf { callee, callback: false, .. } => format!(
            "[{callee} ha appena risposto. In un'unica battuta, senza aspettare che parli: saluta, presentati come {assistant}, l'assistente di {name}, e porta subito il messaggio. Non dire «Pronto?»: l'ha appena detto {callee}.]"
        ),
        Direction::OnBehalf { callee, .. } => format!(
            "[{callee} ha richiamato il numero da cui l'avevi chiamato per conto di {name}, e hai risposto. In un'unica battuta: saluta, \
presentati come {assistant}, l'assistente di {name}, di' in mezza frase che l'avevi chiamato tu per lui, e porta subito il messaggio.]"
        ),
    }
}

/// The opening of a group call.
pub fn group_opening(p: &VoicePersona) -> String {
    format!("[{} ti ha aggiunto a una chiamata di gruppo e hai appena risposto. Di' solo un saluto brevissimo a tutti, per esempio «Ciao a tutti, sono {}».]", p.name, p.assistant)
}

/// The last answer of the brain.
#[derive(Debug, Clone)]
pub struct LastThought {
    pub phrase: String,
    pub say: String,
    pub at: f64,
}

/// The same phrase asked less than 10 s after the brain's answer.
pub fn repeated_question(last: Option<&LastThought>, phrase: &str, now: f64, assistant: &str) -> Option<String> {
    let last = last?;
    if js::trim(&last.phrase) != js::trim(phrase) || now - last.at >= 10_000.0 {
        return None;
    }
    Some(format!("Questa è la risposta di {assistant} che hai già: «{}». Se non l'hai ancora detta, dilla adesso così; se l'hai detta, non dire niente.", last.say))
}

pub fn reply_text(t: &str, p: &VoicePersona) -> String {
    let cut = js::take_chars(t, 3000);
    let assistant = &p.assistant;
    format!(
        "[Risultato del lavoro affidato a {assistant}]\n{cut}\n\n\
Riferiscilo ora a voce in due o tre frasi, usando solo ciò che il risultato dice: esito, numeri, nomi, scadenze. \
Comincia con un breve raccordo parlato («Allora,», «Dunque,», «Senti,», una parola sola) e poi i fatti, sempre brevi: mai attaccare di botto con un dato. \
Se un attimo fa hai detto altro (una domanda, «scusa, non ho capito»), aggancia: «Intanto è arrivato il risultato:» o «Tornando alla mail,». \
Una decisione solo se il risultato ne chiede una esplicitamente. Non aggiungere frasi tue: niente «il resto è minore», \
niente rimandi a dove trovare altro, niente consigli. Se hai detto tutto, fermati. Niente link, codici o elenchi letti per intero."
    )
}

/// What a recorded call on behalf tells the callee.
pub fn recorded_notice(p: &VoicePersona) -> String {
    format!(" [La chiamata è registrata per {}: diglielo in mezza frase subito dopo esserti presentato, poi il messaggio, tutto nella stessa battuta.]", p.name)
}
