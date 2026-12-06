//! Una chiamata WhatsApp con Jarvis: la voce di chi chiama va a Gemini Live solo quando parla (il silenzio si
//! pagherebbe), la voce di Gemini torna nel telefono un fotogramma ogni 60 ms. Gemini genera 3-5 volte più in fretta
//! del tempo reale, quindi l'interruzione si decide qui: 240 ms di voce mentre Jarvis parla bastano a zittirlo.
//! Ciò che Gemini da solo non sa fare lo passa a Jarvis come un messaggio WhatsApp del proprietario; la risposta
//! arriva in chat come sempre e, se la chiamata è ancora aperta, Gemini la riferisce a voce.

use super::gemini::{self, Cmd, Event, Usage};
use super::pcm::{FRAME, FRAME_MS, Gate, Playout, Rechunk, Resampler, Vad};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedReceiver;

/// Squilli senza risposta (in uscita): poi si lascia perdere.
pub const RING_MAX: Duration = Duration::from_secs(45);
/// Tetto di una chiamata: oltre, quasi certo un telefono dimenticato acceso.
pub const MAX_CALL: Duration = Duration::from_secs(30 * 60);
/// Nessuno parla da tanto: si chiude (con un lavoro affidato in corso si aspetta di più, il risultato può arrivare).
pub const IDLE: Duration = Duration::from_secs(3 * 60);
pub const IDLE_WAITING: Duration = Duration::from_secs(10 * 60);
/// Voce di fila che interrompe Jarvis mentre parla (4 × 60 ms): meno, e un colpo di tosse o un'eco lo zittiscono.
const BARGE_FRAMES: u32 = 4;
/// Dopo questo silenzio senza risposta parte un intercalare: la mediana delle risposte è 0,9 s, le lente 1,6-1,8.
const FILLER_AFTER: Duration = Duration::from_millis(1300);
/// Col cervello la risposta arriva dopo 2-4 s di sicuro: «Ok, dammi un attimo» parte prima, come farebbe una persona.
const ACK_AFTER: Duration = Duration::from_millis(1600);
/// Il cervello pensa ancora: «ancora un secondo», una volta per domanda.
const STILL_THINKING: Duration = Duration::from_secs(6);
/// Un passo del lavoro detto a voce non più spesso di così, e non prima che il lavoro sia partito da un po'.
const PROGRESS_EVERY: Duration = Duration::from_secs(8);
const PROGRESS_FROM: Duration = Duration::from_secs(4);
/// Un passo non parte se lui ha parlato da meno di così: nelle pause dentro una frase la linea sembra libera.
const STEP_GAP: Duration = Duration::from_millis(1500);
/// Gli intercalari da qui in poi dicono che ci sta pensando (service.rs, FILLER_LINES).
pub const ACK_FROM: usize = 4;
/// Quanta voce sopra Jarvis serve a whisper per dire se sono parole; e quanto si aspetta la sua risposta.
const CHECK_AUDIO_MS: u64 = 700;
const CHECK_MAX: Duration = Duration::from_millis(2500);
/// Dopo un suono che non era voce (musica), per un po' un altro suono forte non mette in pausa: si verifica e basta.
/// quanto si tiene l'inizio di una risposta aspettando whisper: arriva di solito 0,1-0,5 s dopo il primo audio
/// silenzio dopo cui whisper parte già (6 × 60 ms): prima del gate (1 s) e della risposta di Gemini (0,7 s)
const EARLY_QUIET: u32 = 6;
const EAR_WAIT: Duration = Duration::from_millis(700);
/// quanto aspetta un'azione di Gemini il verdetto di whisper
const ACTION_WAIT: Duration = Duration::from_millis(1500);
/// nessun evento da Gemini per tanto mentre «sta generando»: il turno non si chiuderà più
const GEMINI_MUTE: Duration = Duration::from_secs(5);
/// una frase finita senza risposta: dopo tanto le si manda il testo di whisper
const ANSWER_MISSING: Duration = Duration::from_millis(3500);
const MUSIC_HOLD: Duration = Duration::from_secs(5);
/// In uscita Jarvis saluta dopo il «Pronto?» dell'altro: quando ha taciuto per GREET_QUIET, o dopo GREET_SILENT se non
/// dice niente, e comunque entro GREET_MAX (un rumore di fondo non lo deve tenere zitto).
const GREET_QUIET: Duration = Duration::from_millis(400);
const GREET_SILENT: Duration = Duration::from_millis(1500);
const GREET_MAX: Duration = Duration::from_secs(4);
/// Quanto della voce detta sopra a Jarvis si tiene da parte, in attesa di capire se è un'interruzione (2,4 s).
const HELD_MAX: usize = 40;

pub enum Control {
    /// l'altro ha risposto (chiamata in uscita)
    Answered,
    /// la chiamata è finita da fuori: ha riattaccato, ha rifiutato, l'audio si è chiuso
    Ended(String),
    /// la risposta di Jarvis a un lavoro affidato da questa chiamata
    Reply(String),
    /// i passi del lavoro affidato in corso (una riga per strumento, dall'inizio del turno di Jarvis)
    Progress(Vec<String>),
}

#[derive(Clone, Debug)]
pub enum Direction {
    Incoming,
    Outgoing { reason: String },
    /// Jarvis chiama un contatto per conto del proprietario (sua madre, per dire) e gli porta un messaggio. Con lui
    /// niente affida_a_jarvis: chi non è proprietario non dà compiti a Jarvis, nemmeno a voce.
    /// `callback`: è lui che richiama dopo una chiamata per conto (persa o no): la chiamata è già aperta.
    OnBehalf { callee: String, message: String, callback: bool },
}

pub struct Call {
    pub id: String,
    /// come chiamarlo a voce: «il proprietario»
    pub name: String,
    pub direction: Direction,
    pub key: String,
    pub model: String,
    /// dove registrare la chiamata (le due voci in un WAV mono); None = non si registra
    pub record: Option<std::path::PathBuf>,
    /// chiamata di gruppo (il proprietario ha aggiunto Jarvis a una chiamata con altri): Jarvis parla solo se chiamato
    pub group: bool,
    /// velocità della voce (1 = quella di Gemini); si cambia a voce durante la chiamata
    pub speed: f32,
    /// intercalari già pronti con la stessa voce, PCM a 16 kHz: coprono un'attesa lunga prima della risposta
    pub fillers: Vec<Vec<i16>>,
    /// chiave Groq per la seconda opinione di whisper sulle frasi capite male; None = niente controllo
    pub stt_key: Option<String>,
}

/// In gruppo le persone parlano fra loro e Gemini risponderebbe a ogni frase: la sua risposta si sente solo se nella
/// frase c'è il nome, o se arriva entro FOLLOW_UP dall'ultima volta che Jarvis ha parlato (la conversazione con lui
/// continua). La trascrizione arriva un po' dopo l'audio: la risposta aspetta il nome fino a NAME_WAIT, poi si butta.
const FOLLOW_UP: Duration = Duration::from_secs(8);
const NAME_WAIT: Duration = Duration::from_millis(900);

/// Il nome come lo trascrive Gemini dal telefono: «Jarvis», «Giarvis», «Jervis», «Yarvis», «Jarbis»...
pub fn names_jarvis(text: &str) -> bool {
    let t: String = text.to_lowercase().chars().filter(|c| c.is_alphabetic()).collect();
    ["arvis", "ervis", "jarv", "giarv", "arbis", "arviz"].iter().any(|n| t.contains(n))
}

/// In gruppo «Jarvis, chiudi la chiamata» detto due volte e Gemini rispondeva «Arrivederci» senza chiamare
/// chiudi_chiamata (12/11, quattro richieste e Jarvis ancora dentro): la richiesta di uscire si riconosce anche qui.
pub fn asks_to_leave(text: &str) -> bool {
    let t = text.to_lowercase();
    [
        "chiudi la chiamata", "chiudi la call", "chiudi la conversazione", "esci dalla chiamata", "esci dalla call", "esci pure", "lascia la chiamata", "disconnett",
        "vattene", "chiuditi", "chiudi pure", "puoi chiudere", "riattacca",
    ]
        .iter()
        .any(|p| t.contains(p))
}

fn group_prompt(name: &str) -> String {
    format!(
        "È una chiamata di gruppo: {name} ti ha aggiunto a una chiamata con altre persone, che parlano anche fra loro. \
         Ti rivolgono la parola chiamandoti «Jarvis»: rispondi a chi ti ha chiamato, in breve. I compiti da passare a Jarvis \
         (affida_a_jarvis) solo se li chiede {name}; se li chiede un altro, di' che lo deve chiedere {name}. \
         Chiudi (chiudi_chiamata) solo se ti salutano o ti chiedono di uscire dalla chiamata."
    )
}

/// I due capi dell'audio della libreria: ciò che dice chi chiama, e dove mettere ciò che dice Jarvis.
pub struct Io {
    pub from_peer: whatsapp_rust::async_channel::Receiver<Vec<i16>>,
    pub to_peer: whatsapp_rust::async_channel::Sender<Vec<i16>>,
}

#[derive(Debug, Default)]
pub struct Outcome {
    pub reason: String,
    /// la chiude Jarvis: tocca a noi dirlo al telefono dell'altro (`terminate`)
    pub ours: bool,
    pub answered: bool,
    pub talk_s: u64,
    pub turns: u32,
    pub handoffs: u32,
    pub usage: Usage,
    /// chiamata per conto: l'esito che Gemini ha dato chiudendo (cosa ha risposto, messaggi per il proprietario)
    pub report: Option<String>,
    /// tutto ciò che ha detto l'altro, trascritto: l'esito di riserva se la chiamata cade prima del saluto
    pub heard: String,
    /// la registrazione (WAV), se c'era e qualcuno ha risposto
    pub recording: Option<std::path::PathBuf>,
    /// la velocità a fine chiamata: se l'ha cambiata a voce, resta per le prossime
    pub speed: f32,
    /// la spesa già contata da chi ha condotto la chiamata (Topics); None = quella di `usage`
    pub usd: Option<f64>,
}

impl Outcome {
    pub fn usd(&self) -> f64 {
        self.usd.unwrap_or_else(|| self.usage.usd())
    }
}

/// Passa un compito a Jarvis (un messaggio del proprietario nella sua chat). Err = non è partito.
pub type Handoff = Box<dyn Fn(&str) -> Result<(), String> + Send + Sync>;
/// Una riga nel registro della chiamata.
pub type Log = Box<dyn Fn(&str, Value) + Send + Sync>;

/// L'audio del telefono è scarso: una frase corta e italiana («cosa sai fare?») Gemini la capiva «pasa a cerrar», tre
/// volte su tre, e due volte chiudeva la chiamata (10/11). Meglio una domanda in più che un'azione su una frase capita male.
const PHONE: &str = "L'audio del telefono è scarso e chi ti parla parla sempre italiano: se senti parole di un'altra lingua \
     o una frase che non torna, hai capito male: chiedi semplicemente di ripetere (senza nominare la lingua) e non agire su quella frase. \
     Rispondi sempre in italiano.";

pub fn system_prompt(name: &str, dir: &Direction, now: &str) -> String {
    if let Direction::OnBehalf { callee, message, .. } = dir {
        // tz-fixed: casa, la telefonata a un contatto segue l'ora dove vive lui (la stringa `now` è già di Roma)
        let zone = "ora di Roma";
        return format!(
            "Sei Jarvis, l'assistente personale di {name}. Stai telefonando su WhatsApp a {callee} per conto di {name}. \
             Non sei {name}: appena risponde ti presenti come il suo assistente. Parli italiano. Adesso è {now} ({zone}).\n\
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
    format!(
        "Sei Jarvis, l'assistente personale di {name}, al telefono con lui su WhatsApp. Parli italiano e gli dai del tu. Adesso è {now} (ora locale, quella del suo telefono).\n\
         È una telefonata: risposte brevi e naturali, una o due frasi, senza elenchi né simboli. Se non hai capito, chiedi di ripetere.\n\
         {PHONE}\n\
         Quello che sai già (conti, fatti noti, spiegazioni, consigli) rispondilo subito tu.\n\
         Per ciò che da solo non puoi fare (mail, calendario, file, messaggi da mandare, ricerche sul web, dati di oggi, codice, \
         lavori lunghi) chiama affida_a_jarvis col compito spiegato per intero, con tutto il contesto della telefonata: di' in \
         poche parole che ci stai lavorando. Il risultato arriva dopo, anche minuti: quando arriva riferiscilo in breve. \
         Jarvis glielo scrive comunque anche su WhatsApp.\n\
         Se ti chiede di passare il lavoro a Jarvis o a Claude, chiama sempre affida_a_jarvis.\n\
         Se la risposta sta già in un risultato che hai riferito in questa telefonata, rispondi tu: non riaffidarlo.\n\
         Non inventare pareri: se ti chiede se una cosa è fatta bene e non l'hai davanti con i dettagli, non dire «credo \
         sia completo»: passala a Jarvis con affida_a_jarvis perché la valuti davvero, e di' che te la fai controllare.\n\
         Non dire mai che non hai accesso o non hai informazioni: Jarvis vede il Mac, le sessioni, i lavori in corso, la \
         posta e i file. Ciò che riguarda il computer, i lavori o lo stato di qualcosa lo passi a lui con affida_a_jarvis.\n\
         Se corregge qualcosa che Jarvis ha fatto o detto (un risultato, una mail, una cosa già fatta), passa la correzione \
         a Jarvis con affida_a_jarvis: tu non la ricordi oltre questa telefonata, lui sì.\n\
         Se ti chiede di chiamare qualcuno per conto suo, passalo a Jarvis con affida_a_jarvis: chi chiamare e il messaggio \
         esatto da portare (Jarvis la fa partire con `jarvis-channels chiama <nome> \"<messaggio>\"`, e chiama solo i contatti \
         che {name} ha autorizzato). Di' che la chiamata parte appena chiudete questa e che l'esito gli arriva su WhatsApp.\n\
         Quando la telefonata è finita (si salutano, «ciao», «a dopo», «basta così»), saluta in breve e chiama chiudi_chiamata."
    )
}

/// Con il cervello acceso (`VOCE_CERVELLO`) Gemini non decide niente: saluti, «sì», «ripeti» li dice lui, tutto il resto
/// lo passa a chiedi_a_jarvis e dice la risposta. È il proprietario al telefono, in entrata o in uscita.
pub fn voice_prompt(name: &str, now: &str) -> String {
    // il 13/11 a «Sì, grazie» Gemini ha risposto da solo «farò passare l'idea» e non l'ha passata: niente promesse sue
    let wait = if gemini::speaks_while_thinking() {
        ": mentre Jarvis pensa di' subito tre o quattro parole che dicono cosa stai facendo («Vediamo le mail», «Un attimo, \
         ci penso», «Controllo subito»), mai una risposta"
    } else {
        ", senza dire niente prima"
    };
    let s = format!(
        "Sei la voce di Jarvis, l'assistente personale di {name}, al telefono con lui su WhatsApp. Parli italiano e gli dai del tu. Adesso è {now} (ora locale, quella del suo telefono).\n\
         {PHONE}\n\
         Tu non ragioni, non decidi e non prometti niente: a pensare è Jarvis. Da solo rispondi soltanto a un saluto iniziale, e \
         chiedi di ripetere se non hai sentito. Per tutto il resto, anche «sì», «ok», «grazie» e le risposte alle domande di \
         Jarvis, chiama subito chiedi_a_jarvis con la sua frase{wait}, e poi di' la risposta che ti torna così com'è, con \
         naturalezza, senza aggiungere né togliere. Non dire mai numeri, nomi, fatti o pareri tuoi: \
         solo quelli che ti dà Jarvis o che stanno in un risultato.\n\
         Quando arriva il risultato di un lavoro, riferiscilo in breve.\n\
         Quando la telefonata è finita (si salutano, «ciao», «a dopo», «basta così», «chiudi»), saluta in breve e chiama chiudi_chiamata."
    );
    s
}

/// Chi è la voce al telefono. Senza, alla domanda «che modello sei?» Gemini rispondeva «Claude, l'ultima versione»
/// e insisteva (10/11): inventava.
pub fn identity(model: &str) -> String {
    format!(
        "Chi sei: la voce al telefono è {model}, un modello di Google (Gemini Live); i lavori che passi a Jarvis li fa Jarvis \
         con Claude di Anthropic. Se ti chiedono che modello sei, rispondi così. Non inventare fatti che non sai: dillo, o \
         passalo a Jarvis."
    )
}

/// Gli strumenti della voce col cervello acceso: chiedi_a_jarvis al posto di affida_a_jarvis (i lavori li affida il cervello).
pub fn voice_tools() -> Value {
    let mut t = tools(&Direction::Incoming);
    if let Some(list) = t[0]["functionDeclarations"].as_array_mut() {
        list.retain(|f| f["name"] != "affida_a_jarvis");
        list.insert(0, json!({
            "name": "chiedi_a_jarvis",
            "description": "Passa a Jarvis la frase che ti ha appena detto e ti torna la risposta da dire, in 2-3 secondi. Per tutto ciò che non è il saluto iniziale o una richiesta di ripetere.",
            "parameters": { "type": "OBJECT", "properties": { "frase": { "type": "STRING", "description": "La sua frase, come l'hai sentita" } }, "required": ["frase"] }
        }));
        if gemini::speaks_while_thinking() {
            list[0]["behavior"] = json!("NON_BLOCKING");
        }
    }
    t
}

pub fn tools(dir: &Direction) -> Value {
    if matches!(dir, Direction::OnBehalf { .. }) {
        return json!([{ "functionDeclarations": [{
            "name": "chiudi_chiamata",
            "description": "Chiude la telefonata dopo che hai salutato. Solo quando l'altro ha salutato o ha detto chiaramente che ha finito («ciao», «a dopo», «basta così»): mai per una frase che non hai capito bene.",
            "parameters": { "type": "OBJECT", "properties": { "esito": { "type": "STRING", "description": "Per il proprietario, in una o due frasi: cosa ha risposto e gli eventuali messaggi per lui, con le sue parole dove contano. Solo ciò che ha detto lei o lui: niente del messaggio che hai portato tu e niente che non abbia detto (saluti, baci, affetto aggiunti di tuo). Se qualcosa non era chiaro, dillo invece di interpretarlo" } }, "required": ["esito"] }
        }] }]);
    }
    json!([{ "functionDeclarations": [
        {
            "name": "affida_a_jarvis",
            "description": "Passa a Jarvis, l'agente con Claude e i suoi strumenti, un lavoro che da solo non puoi fare: mail, calendario, file, messaggi, ricerche sul web, dati di oggi, codice. Non per domande a cui sai rispondere. Il risultato arriva più tardi, anche minuti.",
            "parameters": { "type": "OBJECT", "properties": { "compito": { "type": "STRING", "description": "Il compito completo, con tutto il contesto che serve" } }, "required": ["compito"] }
        },
        {
            "name": "chiudi_chiamata",
            "description": "Chiude la telefonata dopo che hai salutato. Solo quando l'altro ha salutato o ha detto chiaramente che ha finito («ciao», «a dopo», «basta così»): mai per una frase che non hai capito bene.",
            "parameters": { "type": "OBJECT", "properties": {} }
        },
        {
            "name": "velocita",
            "description": "Cambia la velocità della tua voce, quando te lo chiede («parla più veloce», «più piano», «normale»). Vale da subito e resta per le prossime chiamate.",
            "parameters": { "type": "OBJECT", "properties": { "valore": { "type": "NUMBER", "description": "1 = normale; ogni «più veloce» +0,15, ogni «più lento» -0,15; da 0,8 a 1,6" } }, "required": ["valore"] }
        }
    ] }])
}

/// Il primo turno, appena la chiamata è aperta e Gemini è pronto: Jarvis parla per primo, come chi risponde al telefono.
pub fn opening(name: &str, d: &Direction) -> String {
    match d {
        Direction::Incoming => format!("[{name} ti ha chiamato e hai appena risposto. Di' solo un saluto brevissimo, per esempio «Ciao {name}, dimmi».]"),
        Direction::Outgoing { reason } if !reason.trim().is_empty() => {
            // il motivo tra virgolette e da dire così: riformulato, il 13/11 «chiedimi le mail» è diventato «mi servirebbero
            // le mail», e il proprietario ha chiuso al saluto («capisco che c'è qualcosa che non va»)
            format!("[Hai chiamato tu {name} e ha appena risposto. Il motivo, già rivolto a lui: «{}». Salutalo e diglielo con queste parole, senza cambiarne il senso né chi fa cosa. Non dire «Pronto?»: l'ha appena detto lui.]", reason.trim())
        }
        Direction::Outgoing { .. } => format!("[Hai chiamato tu {name}, perché te l'ha chiesto, e ha appena risposto. Salutalo e chiedigli cosa gli serve. Non dire «Pronto?»: l'ha appena detto lui.]"),
        Direction::OnBehalf { callee, callback: false, .. } => {
            // il messaggio va nella prima battuta: con Mario (12/11) Jarvis si è solo presentato e ha aspettato, e il
            // messaggio è arrivato dopo la sua prima risposta
            format!("[{callee} ha appena risposto. In un'unica battuta, senza aspettare che parli: saluta, presentati come Jarvis, l'assistente di {name}, e porta subito il messaggio. Non dire «Pronto?»: l'ha appena detto {callee}.]")
        }
        Direction::OnBehalf { callee, callback: true, .. } => format!(
            "[{callee} ha richiamato il numero da cui l'avevi chiamato per conto di {name}, e hai risposto. In un'unica battuta: saluta, \
             presentati come Jarvis, l'assistente di {name}, di' in mezza frase che l'avevi chiamato tu per lui, e porta subito il messaggio.]"
        ),
    }
}

/// La stessa frase richiesta a meno di 10 s dalla risposta del cervello: la risposta già pensata, non un pensiero nuovo.
fn repeated_question(last: Option<&(String, String, Instant)>, phrase: &str, now: Instant) -> Option<String> {
    let (p, say, at) = last?;
    (p.trim() == phrase.trim() && now.duration_since(*at) < Duration::from_secs(10)).then(|| {
        format!("Questa è la risposta di Jarvis che hai già: «{say}». Se non l'hai ancora detta, dilla adesso così; se l'hai detta, non dire niente.")
    })
}

pub fn reply_text(t: &str) -> String {
    let t: String = t.chars().take(3000).collect();
    format!("[Risultato del lavoro affidato a Jarvis, che glielo ha anche scritto su WhatsApp]\n{t}\n\nRiferiscilo ora a voce in due o tre frasi: prima ciò che aspetta una sua decisione, poi l'essenziale (esito, numeri, nomi, scadenze); il resto in mezza frase («il resto è minore, lo trovi su WhatsApp»). Niente link, codici o elenchi letti per intero.")
}

/// L'ora che il modello crede di avere. Con il proprietario al telefono è la sua ora locale (il fuso del Mac, che viaggia con lui);
/// per conto suo, a un contatto, resta quella di casa, dove vivono i contatti.
fn now_text(dir: &Direction) -> String {
    let tz = match dir {
        // tz-fixed: casa, i contatti chiamati per conto del proprietario stanno in Italia
        Direction::OnBehalf { .. } => crate::fuso::Zone::Named(chrono_tz::Europe::Rome),
        _ => crate::fuso::Zone::Device,
    };
    tz.format(chrono::Utc::now(), "%A %d/%m/%Y, %H:%M")
}

pub async fn run(call: Call, io: Io, mut ctl: UnboundedReceiver<Control>, handoff: Handoff, log: Log) -> Outcome {
    let now_rome = now_text(&call.direction);
    // il cervello vale col proprietario al telefono da solo: per conto e in gruppo Gemini resta com'era
    let brain = (!call.group && matches!(call.direction, Direction::Incoming | Direction::Outgoing { .. }))
        .then(super::brain::Brain::from_env)
        .flatten()
        .map(std::sync::Arc::new);
    let brain_system = super::brain::system(&call.name, &now_rome);
    let mut dialog = super::brain::Dialog::default();
    // le domande al cervello in volo, e quelle superate da una frase nuova: la risposta vecchia non si dice. Il 13/11
    // «Vabbè» e «questo è un problema», pezzi della stessa frase, sono partiti come due domande e Jarvis ha detto due
    // risposte di fila
    // la domanda in volo: id dello strumento, generazione, frase, frase di whisper a cui si riferisce. Una nuova domanda
    // chiude la vecchia subito; una trascrizione più lunga della stessa frase la rifà con lo stesso id (13/11: partita
    // con «va bene», whisper 0,3 s dopo diceva «questo è un problema, quindi pure la conversazione»)
    let mut asking: Option<(String, u32, String, u32)> = None;
    let mut asked_at = Instant::now();
    // la «bocca»: stessa voce, seconda sessione, dice le frasi della voce veloce (riconoscimento e passi del lavoro).
    // mouth_live = l'audio che arriva da lei si sente; si spegne quando parla la sessione principale o la interrompono
    let mouth = brain.as_ref().map(|_| gemini::spawn(gemini::Session { key: call.key.clone(), model: call.model.clone(), system: super::brain::MOUTH.into(), tools: json!([]) }));
    let (mut mouth_tx, mut mouth_rx) = match mouth {
        Some((t, r)) => (Some(t), Some(r)),
        None => (None, None),
    };
    let (mut mouth_live, mut mouth_ready, mut mouth_rs, mut mouth_stretch) = (false, false, Resampler::new(), super::natural::Stretch::new(call.speed));
    // il riconoscimento mandato alla bocca per la domanda `round`: diventa «detto» al primo audio
    let mut mouth_wait: Option<(u32, Instant)> = None;
    // la frase a tono della voce veloce per la domanda `round`; poi i passi del lavoro
    let (qtx, mut qrx) = tokio::sync::mpsc::unbounded_channel::<(u32, Option<String>, u64)>();
    let (ptx, mut prx) = tokio::sync::mpsc::unbounded_channel::<Option<String>>();
    let (mut acked_round, mut still_round) = (0u32, 0u32);
    let (mut ack_line, mut step_line): (Option<(u32, String)>, Option<(String, Instant)>) = (None, None);
    let (mut steps_seen, mut progress_said, mut progress_asking) = (0usize, Instant::now(), false);
    let (mut job_task, mut job_at, mut last_step_line) = (String::new(), Instant::now(), String::new());
    let mut ask_gen = 0u32;
    // l'ultima risposta del cervello: Gemini a volte richiama lo strumento con la stessa frase invece di dirla
    let mut last_thought: Option<(String, String, Instant)> = None;
    let (ttx, mut trx) = tokio::sync::mpsc::unbounded_channel::<(String, u32, String, Result<super::brain::Thought, String>, u64)>();
    let mut system = match &brain {
        Some(_) => voice_prompt(&call.name, &now_rome),
        None => format!("{}\n{}", system_prompt(&call.name, &call.direction, &now_rome), identity(&call.model)),
    };
    if !matches!(call.direction, Direction::OnBehalf { .. }) {
        system.push_str(&format!("\nLa tua voce oggi va a velocità {:.2}: se ti chiede di parlare più veloce o più piano chiama velocita, e poi conferma in due parole.", call.speed));
    }
    if call.group {
        system.push('\n');
        system.push_str(&group_prompt(&call.name));
    }
    let gem_tools = if brain.is_some() { voice_tools() } else { tools(&call.direction) };
    let (gem, mut gev) = gemini::spawn(gemini::Session { key: call.key.clone(), model: call.model.clone(), system, tools: gem_tools });
    let send = |c: Cmd| {
        let _ = gem.send(c);
    };
    let mut tick = tokio::time::interval(Duration::from_millis(FRAME_MS));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Burst);
    let start = Instant::now();
    let mut answered_at = matches!(call.direction, Direction::Incoming | Direction::OnBehalf { callback: true, .. }).then(Instant::now);
    let mut opened = false;
    // chi risponde parla per primo: Jarvis quando lo chiamano (anche quando richiamano lui), l'altro quando chiama Jarvis
    let speaks_first = matches!(call.direction, Direction::Incoming | Direction::OnBehalf { callback: true, .. });
    let mut heard_after_answer = false;
    // in uscita il saluto si genera mentre squilla e parte dopo il suo «Pronto?»: released = si sente Jarvis e Gemini
    // sente l'altro. Aspettare Gemini dopo il «Pronto?» lasciava un secondo di silenzio, e l'altro ridiceva «Pronto?»
    let mut released = false;
    // finché il saluto non è detto tutto la voce dell'altro non lo interrompe: un «Pronto?» detto sopra lo troncava (10/11)
    let mut greeted = false;
    // in gruppo: fin quando le risposte di Gemini si sentono senza il nome; la risposta in attesa del nome; il turno
    // che abbiamo chiesto noi (saluto, risultato di un lavoro), che si sente sempre
    let mut addressed_until: Option<Instant> = None;
    let mut name_wait: Option<(Instant, Vec<i16>)> = None;
    let mut text_turn = false;
    // la risposta in corso è a una frase col nome (o è un turno nostro): solo questa apre il seguito senza nome.
    // Prima il seguito si rinnovava a ogni frase di Jarvis, anche di un seguito: in gruppo rispondeva a tutto ciò che si
    // dicevano fra loro («Capisco il vostro punto di vista», «può ripetere?» a frasi non sue, 12/11)
    let (mut named, mut play_named) = (false, false);
    let (mut vad, mut rs, mut play) = (Vad::new(), Resampler::new(), Playout::default());
    let mut chunks = Rechunk::default();
    let mut stretch = super::natural::Stretch::new(call.speed);
    let mut amb = super::natural::Ambience::default();
    // la frase che sta dicendo, come va a Gemini: a frase finita la sente anche whisper
    let mut utt: Vec<i16> = vec![];
    let (wtx, mut wrx) = tokio::sync::mpsc::unbounded_channel::<(u32, String)>();
    // l'ultimo turno chiuso: whisper risponde anche dopo che Gemini ha finito
    let (mut prev_heard, mut prev_said) = (String::new(), String::new());
    // fine dell'ultima frase mandata a Gemini e quanto era lunga: l'intercalare copre un'attesa lunga
    let mut end_at: Option<(Instant, u64, u32)> = None;
    let mut filler_at: Option<Instant> = None;
    let mut filler_n = 0usize;
    // un intercalare solo dopo una risposta vera di Gemini: due «Un attimo» di fila senza niente in mezzo (12/11)
    let mut filler_armed = true;
    // ogni frase mandata a Gemini ha un numero; whisper dice se era voce (parole) o no: l'intercalare solo dopo voce
    // vera. Senza, con la musica accesa partivano «Allora… Dunque…» a vuoto, e il telefono glieli rimandava (12/11)
    let (mut utt_seq, mut utt_voice) = (0u32, 0u32);
    // la frase a cui sta rispondendo Gemini: se parte mentre l'altro parla ancora (il nostro gate chiude dopo il suo),
    // è quella in corso, non l'ultima chiusa. Confrontare la risposta con il whisper della frase prima faceva
    // correzioni finte che tagliavano risposte giuste (12/11 sera, 4 su 7)
    let mut answer_seq = 0u32;
    // la risposta corrente ha già fissato la sua frase: la trascrizione di Gemini (Said) arriva a volte prima dell'audio
    let mut anchored = false;
    // la frase in corso quando Gemini ha cominciato a rispondere fa parte del turno a cui risponde: il turno si
    // svuota dopo che è finita, non prima (sennò whisper di «Dimmi | tutto» sentirebbe solo «tutto»)
    let mut clear_after_end = false;
    // l'inizio della risposta tenuto un attimo finché whisper non dice cosa ha detto lui: se Gemini ha capito male si
    // butta prima che si senta. Senza, si sentiva «Non ho capito, puoi ripetere?» e poi la risposta giusta (13/11,
    // 12 scenari su 21). Al più EAR_WAIT, poi parte comunque
    let mut ear_wait: Option<(Instant, Vec<i16>)> = None;
    let mut ear_checked = 0u32;
    // azioni di Gemini arrivate prima di whisper: aspettano il suo verdetto («esofagite eosinofila» affidata come
    // compito, 13/11). Tornano nel giro degli eventi da qui
    let (re_tx, mut re_rx) = tokio::sync::mpsc::unbounded_channel::<Event>();
    let mut deferred: Vec<(Instant, Event)> = vec![];
    let mut deferred_ids: std::collections::HashSet<String> = Default::default();
    // una frase finita a cui Gemini non risponde: dopo ANSWER_MISSING le si manda il testo di whisper. E un Gemini che
    // non chiude il turno dopo un'interruzione tiene «generating» acceso per sempre: niente risultati, niente risposte
    // (13/11, una chiamata di prova muta per 20 s)
    let mut await_answer: Option<(Instant, u32)> = None;
    let mut last_gemini = Instant::now();
    // whisper parte dopo EARLY_QUIET di silenzio, non a fine frase: il gate chiude dopo 1 s, Gemini risponde dopo 0,7,
    // e whisper arrivava quasi sempre dopo l'inizio della risposta (13/11: 40 attese su 46 scadute). Se lui non riprende
    // a parlare, a fine frase non si rifà
    let (mut early_seq, mut voiced_after_early) = (0u32, false);
    // interruzione da confermare: un suono forte mentre Jarvis parla lo mette in pausa subito (come chi esita), e lo
    // zittisce solo se whisper ci sente parole che non sono la sua eco. La musica a volume di voce lo zittiva (12/11)
    let (btx, mut brx) = tokio::sync::mpsc::unbounded_channel::<(u32, Result<Option<String>, ()>)>();
    let mut check: Option<(u32, Instant, bool)> = None;
    let mut check_seq = 0u32;
    let mut paused = false;
    let mut music_until: Option<Instant> = None;
    // l'ha chiesto lui di chiudere: i suoi «ciao, a te» dopo non annullano più la chiusura (12/11: quattro giri di
    // saluti e alla fine «chiudi la chiamata», perché ogni sua parola la annullava)
    let mut leave = false;
    // l'ultima frase come l'ha sentita whisper, e l'ultima per cui si è già corretto Gemini
    let mut wtext: Option<(u32, String)> = None;
    let mut hinted = 0u32;
    // tutte le frasi come le ha sentite whisper: nell'esito per conto valgono più di quelle di Gemini, che sbaglia
    // proprio ciò che conta («che il proprietario mi paghi» → «che ti lo mi paghi», Mario, 12/11)
    let mut whispered: Vec<(u32, String)> = vec![];
    // voce detta sopra a Jarvis, tenuta finché non si capisce se è un'interruzione o un'eco
    let mut held: Vec<Vec<i16>> = vec![];
    let mut barged = false;
    // dopo un'interruzione il resto della risposta che Gemini sta ancora generando non va detto
    let (mut generating, mut drop_rest) = (false, false);
    let mut pending_frame: Option<Vec<i16>> = None;
    let mut last_voice = Instant::now();
    // l'ultimo fotogramma con voce di chi chiama, e quando Gemini ha finito l'ultima risposta: la latenza si misura
    // dalla fine della domanda al primo audio della risposta
    let mut spoke_at: Option<Instant> = None;
    let mut answer_done_at = Instant::now();
    // i risultati dei lavori affidati aspettano un momento di silenzio: un testo mandato a Gemini mentre Jarvis parla
    // lo interrompe a metà frase
    let mut replies: std::collections::VecDeque<String> = Default::default();
    // da quando il primo risultato in coda aspetta: il 12/11 uno è partito 30 s dopo, senza un perché nel registro
    let mut reply_since: Option<Instant> = None;
    // tutto ciò che ha detto dall'ultima risposta di Gemini: il gate spezza «Dimmi tutto» in due pezzi sotto i 400 ms,
    // e whisper sul pezzo solo non partiva mai (12/11). Gemini sente il turno intero, whisper deve sentire lo stesso
    let mut turn_pcm: Vec<i16> = Vec::new();
    // di che turno è ogni frase mandata a whisper: nel resoconto resta solo la trascrizione più lunga di ogni turno
    let (mut turn_id, mut turn_of): (u32, Vec<(u32, u32)>) = (0, vec![]);
    // chiudi_chiamata: Gemini può chiamarlo prima o dopo il saluto. Si chiude a turno finito e saluto detto (o dopo 8 s)
    let mut hangup_asked: Option<Instant> = None;
    let mut hangup_when_said = false;
    let mut waiting_jobs = 0u32;
    let (mut heard, mut said) = (String::new(), String::new());
    let mut out = Outcome { speed: call.speed, ..Default::default() };
    let silence = vec![0i16; FRAME];
    let mut rec = call.record.as_deref().and_then(|p| match super::record::Recorder::create(p) {
        Ok(r) => Some(r),
        Err(e) => {
            log("registrazione_fallita", json!({ "errore": e.to_string() }));
            None
        }
    });
    let mut open_text = if call.group {
        format!("[{} ti ha aggiunto a una chiamata di gruppo e hai appena risposto. Di' solo un saluto brevissimo a tutti, per esempio «Ciao a tutti, sono Jarvis».]", call.name)
    } else {
        opening(&call.name, &call.direction)
    };
    if rec.is_some() && matches!(call.direction, Direction::OnBehalf { .. }) {
        // chi non sa di parlare con un assistente registrato lo sente subito, non lo scopre dopo
        open_text.push_str(&format!(" [La chiamata è registrata per {}: diglielo in mezza frase subito dopo esserti presentato, poi il messaggio, tutto nella stessa battuta.]", call.name));
    }

    // Jarvis tace davvero: ciò che resta della risposta si butta, e la voce tenuta da parte va a Gemini
    macro_rules! cut {
        ($ev:literal) => {{
            barged = true;
            check = None;
            paused = false;
            let ms = play.clear() as u64 / 16 + if pending_frame.take().is_some() { FRAME_MS } else { 0 };
            stretch.reset();
            mouth_live = false;
            mouth_stretch.reset();
            drop_rest = generating;
            let (db, floor) = vad.levels_db();
            log($ev, json!({ "ms_non_detti": ms, "db": db.round(), "fondo": floor.round() }));
            // il saluto interrotto non l'ha sentito: chiudere adesso vorrebbe dire chiudergli in faccia
            if !call.group && !leave && hangup_asked.take().is_some() {
                hangup_when_said = false;
                log("chiusura_annullata", json!({}));
            }
            for h in held.drain(..) {
                utt.extend_from_slice(&h);
                send(Cmd::Audio(h))
            }
        }};
    }

    // Gemini chiede di ripetere una frase che whisper ha capito: lo si ferma e gli si passa la trascrizione. Si guarda
    // quando Gemini comincia a rispondere, non quando arriva whisper: whisper arriva spesso dopo l'inizio della
    // risposta, e il 12/11 «tu devi assegnare un compito a me» (per Gemini «Tú debes leer completamente») passava
    macro_rules! anchor {
        () => {{
            if !anchored {
                anchored = true;
                answer_seq = if utt.is_empty() { utt_seq } else { utt_seq + 1 };
                if !utt.is_empty() {
                    clear_after_end = true;
                } else if !turn_pcm.is_empty() {
                    turn_pcm.clear();
                    turn_id += 1;
                }
            }
        }};
    }

    macro_rules! ask {
        ($id:expr, $phrase:expr, $heard:expr) => {{
            if let Some(b) = brain.clone() {
                ask_gen += 1;
                let (id, round, phrase): (String, u32, String) = ($id, ask_gen, $phrase);
                let user = super::brain::user_turn(&dialog, &call.name, &phrase, $heard);
                let (tx, sys) = (ttx.clone(), brain_system.clone());
                if asking.is_none() {
                    asked_at = Instant::now();
                    if let Some(k) = call.stt_key.clone().filter(|_| mouth_tx.is_some()) {
                        let (tx, p) = (qtx.clone(), phrase.clone());
                        tokio::spawn(async move {
                            let t0 = Instant::now();
                            let a = super::brain::quick(&k, super::brain::ack_prompt(&p)).await;
                            let _ = tx.send((round, a, t0.elapsed().as_millis() as u64));
                        });
                    }
                }
                asking = Some((id.clone(), round, phrase.clone(), answer_seq));
                await_answer = None;
                tokio::spawn(async move {
                    let t0 = Instant::now();
                    let r = super::brain::think(&b, &sys, &user).await;
                    let _ = tx.send((id, round, phrase, r, t0.elapsed().as_millis() as u64));
                });
            }
        }};
    }

    macro_rules! try_hint {
        () => {{
            if let Some((seq, w)) = wtext.as_ref()
                && *seq == answer_seq
                && hinted != *seq
                && !call.group
                && hangup_asked.is_none()
            {
                // due casi: Gemini chiede di ripetere (la sua trascrizione può essere già passata in prev_heard), oppure
                // sta già rispondendo a una frase che whisper ha sentito diversa. Il secondo si giudica solo a risposta
                // partita, quando la trascrizione di Gemini è intera: una a metà («Cosa») sembrerebbe sbagliata.
                // Il 12/11 «Dimmi tutto» → «Happy minute» → risposta a vuoto, 3 volte su 3 anche fuori dalla chiamata
                let asks_repeat = ["ripet", "non ho capito", "non ti sento", "in italiano", "sentito male"]
                    .iter()
                    .any(|p| (if said.trim().is_empty() { &prev_said } else { &said }).to_lowercase().contains(p));
                let answering = !text_turn && (!said.trim().is_empty() || ear_wait.is_some()) && !heard.trim().is_empty();
                let g = if heard.trim().is_empty() { prev_heard.clone() } else { heard.clone() };
                // col cervello la frase gli arriva già come l'ha sentita whisper: correggere Gemini rilanciava la stessa
                // domanda, e Jarvis diceva due risposte di fila («Scusa, non ho capito bene: Scusa…», 13/11)
                if (asks_repeat || answering) && brain.is_none() && super::natural::misheard(&g, w) {
                    hinted = *seq;
                    let w = w.clone();
                    if ear_wait.take().is_some() {
                        log("risposta_buttata", json!({}));
                    }
                    play.clear();
                    stretch.reset();
                    drop_rest = generating;
                    log("capito_male", json!({ "gemini": g.trim(), "whisper": w }));
                    text_turn = true;
                    send(Cmd::Text(format!(
                        "[Al telefono hai capito male la sua ultima frase. Ha detto: «{w}». Rispondi a questo: non chiedergli di ripetere e non scusarti a lungo.]"
                    )));
                }
            }
        }};
    }

    let (reason, ours) = loop {
        tokio::select! {
            _ = tick.tick() => {
                let now = Instant::now();
                let Some(at) = answered_at else {
                    if now - start > RING_MAX { break ("nessuna risposta".into(), true) }
                    continue;
                };
                // salutare appena risponde finiva sopra il suo «Pronto?», che interrompeva il saluto: tre chiamate in
                // uscita su tre il 10/11, con «cosa?» e «non ti sento» subito dopo
                if opened && !released {
                    let quiet = now - last_voice >= GREET_QUIET;
                    let waited = now - at;
                    if (heard_after_answer && quiet) || (!heard_after_answer && waited >= GREET_SILENT) || waited >= GREET_MAX {
                        released = true;
                        vad.close_gate();
                        log("saluto", json!({ "dopo_ms": waited.as_millis() as u64, "ha_detto_pronto": heard_after_answer, "pronto_ms": play.queued_ms() }));
                    }
                }
                // un fotogramma a ogni scatto, voce o silenzio: il telefono dell'altro si aspetta un flusso continuo
                let f = if released && !paused { pending_frame.take().or_else(|| play.next_frame()) } else { None };
                // whisper non risponde: si fa come prima, l'interruzione vale
                if check.is_some_and(|(_, at, _)| now - at > CHECK_MAX) {
                    cut!("verifica_scaduta");
                }
                let voiced = f.is_some();
                let frame = match f {
                    Some(f) => f,
                    // al telefono il silenzio digitale suona come linea caduta; in gruppo il fondo non si aggiunge. Niente
                    // più tasti mentre Jarvis lavora: «il suono di digitazione è fastidioso» (il proprietario, 13/11)
                    None if released && !call.group => amb.frame(FRAME, false),
                    None => silence.clone(),
                };
                let copy = rec.is_some().then(|| frame.clone());
                match io.to_peer.try_send(frame) {
                    Ok(()) => if let (Some(r), Some(c)) = (rec.as_mut(), copy) {
                        let _ = r.said(&c);
                    },
                    Err(whatsapp_rust::async_channel::TrySendError::Full(f)) => if voiced { pending_frame = Some(f) },
                    Err(whatsapp_rust::async_channel::TrySendError::Closed(_)) => break ("audio chiuso".into(), false),
                }
                let speaking = play.is_playing() || pending_frame.is_some();
                if call.group && speaking && (named || text_turn || play_named) {
                    addressed_until = Some(now + FOLLOW_UP);
                }
                if !speaking && !generating {
                    play_named = false;
                }
                if name_wait.as_ref().is_some_and(|(t, _)| now - *t > NAME_WAIT) {
                    let (_, buf) = name_wait.take().unwrap();
                    drop_rest = true;
                    log("non_per_jarvis", json!({ "sentito": heard.trim(), "ms_non_detti": buf.len() as u64 / 16 }));
                }
                if released && !greeted && out.turns > 0 && !speaking && !generating {
                    greeted = true;
                }
                let free = !speaking && !generating && !vad.is_open() && replies.is_empty() && !leave && hangup_asked.is_none() && mouth_ready;
                if let (Some((r, _)), Some(m)) = (ack_line.as_ref(), mouth_tx.as_ref()) && free {
                    let (r, l) = (*r, ack_line.take().unwrap().1);
                    if asking.as_ref().is_some_and(|(_, g, ..)| *g == r) && acked_round != r {
                        mouth_live = true;
                        mouth_wait = Some((r, now));
                        filler_armed = false;
                        filler_at = Some(now);
                        end_at = None;
                        log("voce_veloce_detta", json!({ "dopo_ms": (now - asked_at).as_millis() as u64, "frase": l }));
                        let _ = m.send(Cmd::Text(l));
                    }
                }
                // un passo pronto mentre lui parla è già vecchio: magari sta correggendo proprio quel lavoro. Il 14/11 sul banco
                // «sto leggendo l'ultima mail della tua posta» detto nella pausa di «No, … non è nella posta», 3 su 3
                if let Some((_, t)) = step_line.as_ref() && (now - *t > Duration::from_secs(6) || last_voice > *t) {
                    log("passo_saltato", json!({ "frase": step_line.take().map(|s| s.0) }));
                }
                // i passi raccontati ripartivano da zero a ogni affido: dopo «non è nella posta, è su Beeper» Jarvis diceva
                // ancora «sto cercando la mail nelle tue caselle» (13/11). Si conta solo la lista che cresce o un turno nuovo
                if let (Some(_), Some(m)) = (step_line.as_ref(), mouth_tx.as_ref()) && free && waiting_jobs > 0 && asking.is_none() && now - job_at >= PROGRESS_FROM
                    && now - last_voice >= STEP_GAP
                    // la sua ultima frase non l'ha ancora presa nessuno: fra la fine della frase e la domanda al cervello
                    // passano ~0,7 s, e lì entrava il passo vecchio (banco 14/11, Mac carico). 6 s = era rumore, non una frase
                    && (answer_seq >= utt_seq || now - last_voice > Duration::from_secs(6))
                {
                    let l = step_line.take().unwrap().0;
                    mouth_live = true;
                    progress_said = now;
                    log("passo_detto", json!({ "frase": l }));
                    last_step_line = l.clone();
                    let _ = m.send(Cmd::Text(l));
                }
                // il cervello pensa ancora dopo STILL_THINKING: «ancora un secondo», con la bocca, una volta per domanda
                if let (Some((_, round, ..)), Some(m)) = (asking.as_ref(), mouth_tx.as_ref())
                    && still_round != *round && now - asked_at >= STILL_THINKING && !speaking && !generating && !vad.is_open() && replies.is_empty()
                {
                    still_round = *round;
                    mouth_live = true;
                    let _ = m.send(Cmd::Text("Ancora un secondo, ci sto ragionando.".into()));
                    log("ancora_un_secondo", json!({}));
                }
                // la voce veloce non ha detto niente entro ACK_AFTER: «Ok, dammi un attimo» registrato, uno per domanda.
                // Prima c'era anche il limite di uno ogni 8 s, e una domanda subito dopo un «Allora…» restava muta (13/11)
                if let Some((_, round, ..)) = asking.as_ref()
                    && acked_round != *round && now - asked_at >= ACK_AFTER && greeted && !speaking && !generating && !vad.is_open()
                    && mouth_wait.is_none_or(|(r, t)| r != *round || now - t >= ACK_AFTER / 2)
                    && call.fillers.len() > ACK_FROM && replies.is_empty() && !leave && hangup_asked.is_none()
                {
                    acked_round = *round;
                    ack_line = None;
                    // la bocca è arrivata tardi: il suo audio non si sente più sopra il registrato
                    mouth_live = false;
                    mouth_wait = None;
                    end_at = None;
                    filler_armed = false;
                    filler_at = Some(now);
                    let acks = &call.fillers[ACK_FROM..];
                    play.push(&acks[filler_n % acks.len()]);
                    play.turn_done = true;
                    filler_n += 1;
                    log("intercalare", json!({ "dopo_ms": (now - asked_at).as_millis() as u64, "cervello": true }));
                }
                // risposta in ritardo: un «Mmh…» come farebbe una persona, non più di uno ogni 8 s
                if let Some((t, ms, seq)) = end_at
                    && !call.group && greeted && !speaking && !generating && ms >= 600 && now - t >= FILLER_AFTER && utt_voice == seq
                    && filler_at.is_none_or(|f| now - f > Duration::from_secs(8))
                    && !call.fillers.is_empty()
                    && filler_armed
                    // col cervello che pensa c'è già il riconoscimento: «Mmh» più «Ok, dammi un attimo» di fila (13/11)
                    && asking.is_none()
                    // un risultato pronto si dice, non si copre con un «Allora…»; e dopo «chiudi» niente intercalari
                    && replies.is_empty()
                    && !leave
                    && hangup_asked.is_none()
                {
                    end_at = None;
                    filler_armed = false;
                    filler_at = Some(now);
                    let short = &call.fillers[..call.fillers.len().min(ACK_FROM)];
                    play.push(&short[filler_n % short.len()]);
                    play.turn_done = true;
                    filler_n += 1;
                    log("intercalare", json!({ "dopo_ms": (now - t).as_millis() as u64 }));
                }
                if let Some((t, buf)) = ear_wait.take_if(|(t, _)| now - *t > EAR_WAIT) {
                    log("attesa_whisper_scaduta", json!({ "ms": (now - t).as_millis() as u64 }));
                    play.push(&buf);
                }
                if deferred.first().is_some_and(|(t, _)| now - *t > ACTION_WAIT) {
                    for (_, e) in deferred.drain(..) {
                        let _ = re_tx.send(e);
                    }
                }
                // mentre il cervello pensa Gemini aspetta la risposta allo strumento: non è muto e non ha mancato niente.
                // Spinto a rispondere da solo, inventava («ho fissato il prezzo a cinquemila euro», 13/11)
                if (generating || drop_rest) && !speaking && asking.is_none() && now - last_gemini > GEMINI_MUTE {
                    generating = false;
                    drop_rest = false;
                    anchored = false;
                    log("gemini_muto", json!({ "s": (now - last_gemini).as_secs() }));
                }
                if let Some((t, seq)) = await_answer
                    && now - t > ANSWER_MISSING && !generating && !speaking && !vad.is_open() && !call.group && asking.is_none()
                {
                    await_answer = None;
                    if let Some((_, w)) = wtext.as_ref().filter(|(s, _)| *s == seq) && hinted != seq {
                        hinted = seq;
                        text_turn = true;
                        log("risposta_mancata", json!({ "whisper": w }));
                        send(Cmd::Text(format!("[Al telefono ha appena detto: «{w}». Non hai risposto: rispondigli ora.]")));
                    }
                }
                if hangup_asked.is_some_and(|t| now - t > Duration::from_secs(8)) { hangup_when_said = true }
                if hangup_when_said && !speaking && !generating { break ("chiusa da Jarvis".into(), true) }
                if now - at > MAX_CALL { break ("durata massima".into(), true) }
                if !speaking && !generating && !vad.is_open() && let Some(t) = replies.pop_front() {
                    text_turn = true;
                    log("risultato_a_gemini", json!({ "attesa_ms": reply_since.map_or(0, |r| (now - r).as_millis() as u64) }));
                    reply_since = if replies.is_empty() { None } else { Some(now) };
                    send(Cmd::Text(reply_text(&t)));
                }
                let idle = if waiting_jobs > 0 { IDLE_WAITING } else { IDLE };
                if !speaking && now - last_voice > idle { break ("silenzio".into(), true) }
            }
            f = io.from_peer.recv() => {
                let Ok(f) = f else { break ("audio chiuso".into(), false) };
                if answered_at.is_none() { continue }
                for f in chunks.push(&f) {
                    if let Some(r) = rec.as_mut() {
                        r.heard(&f);
                    }
                    let speaking = play.is_playing() || pending_frame.is_some();
                    if !speaking && !barged && !held.is_empty() {
                        // Jarvis ha finito mentre l'altro parlava ancora: quello tenuto da parte era voce vera
                        for h in held.drain(..) {
                            utt.extend_from_slice(&h);
                            send(Cmd::Audio(h))
                        }
                    }
                    let gate = vad.push(f);
                    if vad.voiced_run > 0 && early_seq == utt_seq + 1 {
                        voiced_after_early = true;
                    }
                    if !speaking && vad.is_open() && vad.quiet() == EARLY_QUIET && !utt.is_empty() && !call.group
                        && let Some(key) = call.stt_key.clone()
                    {
                        let mut pcm = turn_pcm.clone();
                        pcm.extend_from_slice(&utt);
                        if pcm.len() as u64 / 16 >= 400 {
                            let (tx, seq) = (wtx.clone(), utt_seq + 1);
                            (early_seq, voiced_after_early) = (seq, false);
                            turn_of.push((seq, turn_id));
                            tokio::spawn(async move {
                                let t = match super::natural::whisper(&key, &pcm).await { Ok(Some(t)) => t, Ok(None) => String::new(), Err(()) => "\0".into() };
                                let _ = tx.send((seq, t));
                            });
                        }
                    }
                    if vad.voiced_run > 0 {
                        last_voice = Instant::now();
                        spoke_at = Some(last_voice);
                        heard_after_answer = true;
                    }
                    // prima del saluto la sua voce («Pronto?») non va a Gemini: risponderebbe al posto del saluto
                    if !released {
                        continue;
                    }
                    // dopo chiudi_chiamata l'altro parla ancora (finisce la frase, «aspetta, un'altra cosa»): non si chiude
                    // in faccia. Se la conversazione è davvero finita, Gemini chiude di nuovo dopo avergli risposto
                    // in gruppo gli altri parlano sempre fra loro: lì la loro voce non annulla l'uscita (12/11, annullata così)
                    if !call.group && !leave && hangup_asked.is_some() && vad.barges(BARGE_FRAMES) {
                        hangup_asked = None;
                        hangup_when_said = false;
                        log("chiusura_annullata", json!({}));
                    }
                    if speaking && !barged && greeted && check.is_none() && vad.barges(BARGE_FRAMES) {
                        if call.stt_key.is_none() || call.group {
                            cut!("interrotto");
                        } else {
                            check_seq += 1;
                            check = Some((check_seq, Instant::now(), false));
                            paused = !music_until.is_some_and(|t| Instant::now() < t);
                            let (db, floor) = vad.levels_db();
                            log("forse_interrotto", json!({ "db": db.round(), "fondo": floor.round(), "in_pausa": paused }));
                        }
                    }
                    if let Some((seq, at, false)) = check
                        && held.len() as u64 * FRAME_MS >= CHECK_AUDIO_MS
                        && let Some(key) = call.stt_key.clone()
                    {
                        check = Some((seq, at, true));
                        let audio: Vec<i16> = held.concat();
                        let tx = btx.clone();
                        tokio::spawn(async move {
                            let _ = tx.send((seq, super::natural::whisper(&key, &audio).await));
                        });
                    }
                    let hold = speaking && !barged;
                    match gate {
                        Gate::Closed => {}
                        Gate::Send(frames) => for fr in frames {
                            if hold {
                                held.push(fr);
                                if held.len() > HELD_MAX { held.remove(0); }
                            } else {
                                utt.extend_from_slice(&fr);
                                send(Cmd::Audio(fr));
                            }
                        },
                        Gate::End(fr) => {
                            // Gemini risponde dopo 0,9 s di silenzio, il nostro gate chiude più tardi: la frase cominciata
                            // prima che Jarvis parlasse (utt non vuoto) è vera anche se finisce mentre lui risponde.
                            // Prima si buttava come eco, e whisper non la sentiva mai (12/11, «Dimmi tutto»)
                            let answered = hold;
                            if hold {
                                // la coda tenuta da parte: eco o rumore mentre Jarvis parlava. Si registra: una frase breve
                                // detta piano sopra la fine del saluto sparisce così, senza traccia (13/11, scenario muto)
                                if utt.is_empty() && check.is_none() && !held.is_empty() {
                                    let (db, _) = vad.levels_db();
                                    log("scartato_mentre_parlava", json!({ "ms": held.len() as u64 * FRAME_MS, "db": db.round() }));
                                }
                                held.clear();
                                if check.take().is_some() {
                                    paused = false;
                                    log("ripreso", json!({ "perche": "suono breve" }));
                                }
                            } else {
                                utt.extend_from_slice(&fr);
                                send(Cmd::Audio(fr));
                                send(Cmd::StreamEnd);
                                barged = false;
                            }
                            if utt.is_empty() { continue }
                            let phrase = std::mem::take(&mut utt);
                            let ms = phrase.len() as u64 / 16;
                            utt_seq += 1;
                            // già risposto: l'intercalare non ha niente da coprire
                            end_at = if answered { None } else { Some((Instant::now(), ms, utt_seq)) };
                            // mentre il cervello pensa la risposta c'è già, in arrivo: niente «non hai risposto»
                            if !answered && asking.is_none() { await_answer = Some((Instant::now(), utt_seq)) }
                            turn_pcm.extend_from_slice(&phrase);
                            let phrase = turn_pcm.clone();
                            log("fine_frase", json!({ "ms": ms, "turno_ms": phrase.len() as u64 / 16 }));
                            let early_done = early_seq == utt_seq && !voiced_after_early;
                            if let Some(key) = call.stt_key.clone().filter(|_| !call.group && !early_done && phrase.len() as u64 / 16 >= 400) {
                                let (tx, seq) = (wtx.clone(), utt_seq);
                                turn_of.push((seq, turn_id));
                                tokio::spawn(async move {
                                    // vuoto = nessuna parola, «\0» = whisper non ha risposto: arrivano lo stesso, per il registro
                                    let t = match super::natural::whisper(&key, &phrase).await { Ok(Some(t)) => t, Ok(None) => String::new(), Err(()) => "\0".into() };
                                    let _ = tx.send((seq, t));
                                });
                            }
                            if std::mem::take(&mut clear_after_end) {
                                turn_pcm.clear();
                                turn_id += 1;
                            }
                        },
                    }
                }
            }
            e = async { match re_rx.try_recv() { Ok(e) => Some(e), Err(_) => gev.recv().await } } => match { last_gemini = Instant::now(); if std::env::var_os("VOCE_DEBUG").is_some() { log("dbg_gemini", json!({ "ev": format!("{:?}", e.as_ref().map(|e| match e { Event::Audio(a) => format!("Audio({})", a.len()), o => format!("{o:?}").chars().take(80).collect() })), "gen": generating, "drop": drop_rest, "mouth": mouth_live })) } e } {
                None => break ("gemini chiusa".into(), true),
                Some(Event::Gone(why)) => break (format!("gemini: {why}"), true),
                Some(Event::Ready { resumed }) => {
                    log("gemini_pronto", json!({ "ripresa": resumed }));
                    if !opened && (answered_at.is_some() || !speaks_first) {
                        opened = true;
                        text_turn = true;
                        send(Cmd::Text(open_text.clone()));
                        if speaks_first {
                            released = true;
                            vad.close_gate();
                        }
                    }
                }
                Some(Event::Audio(a)) => {
                    if drop_rest { continue }
                    if mouth_live {
                        mouth_live = false;
                        mouth_wait = None;
                        mouth_stretch.reset();
                    }
                    if !generating {
                        generating = true;
                        play_named = false;
                        if let Some(t) = spoke_at.take().filter(|t| *t > answer_done_at) {
                            log("latenza", json!({ "ms": t.elapsed().as_millis() as u64 }));
                        }
                    }
                    if !play.is_playing() { barged = false }
                    end_at = None;
                    await_answer = None;
                    filler_armed = true;
                    anchor!();
                    let pcm = stretch.push(&rs.push(&a));
                    let open = !call.group || text_turn || addressed_until.is_some_and(|t| Instant::now() < t);
                    let pending = call.stt_key.is_some() && !call.group && !text_turn && answer_seq > 0
                        && wtext.as_ref().is_none_or(|(s, _)| *s < answer_seq);
                    match name_wait.as_mut() {
                        Some((_, buf)) => buf.extend(pcm),
                        None if !open => name_wait = Some((Instant::now(), pcm)),
                        None => match ear_wait.as_mut() {
                            Some((_, buf)) => buf.extend(pcm),
                            None if pending && ear_checked != answer_seq => {
                                ear_checked = answer_seq;
                                ear_wait = Some((Instant::now(), pcm));
                            }
                            None => {
                                ear_checked = answer_seq;
                                play.push(&pcm)
                            }
                        },
                    }
                }
                Some(Event::Interrupted) => {
                    ear_wait = None;
                    let n = play.clear();
                    stretch.reset();
                    pending_frame = None;
                    name_wait = None;
                    generating = false;
                    drop_rest = false;
                    anchored = false;
                    log("interrotto_da_gemini", json!({ "ms_non_detti": n as u64 / 16 }));
                }
                // la risposta è tutta arrivata: la coda esce e Jarvis torna libero (risultati, «un attimo», la frase
                // dopo) senza aspettare il turnComplete, che Google manda solo a riproduzione finita secondo i suoi conti
                Some(Event::GenerationDone) => {
                    let tail = stretch.flush();
                    if !drop_rest && !tail.is_empty() {
                        match name_wait.as_mut() {
                            Some((_, buf)) => buf.extend(tail),
                            None => match ear_wait.as_mut() {
                                Some((_, buf)) => buf.extend(tail),
                                None => play.push(&tail),
                            },
                        }
                    }
                    play.turn_done = true;
                    generating = false;
                }
                Some(Event::TurnComplete) => {
                    // la coda della risposta rallentata o accelerata esce prima della fine del turno
                    let tail = stretch.flush();
                    if !drop_rest && !tail.is_empty() {
                        match name_wait.as_mut() {
                            Some((_, buf)) => buf.extend(tail),
                            None => play.push(&tail),
                        }
                    }
                    play_named = named || text_turn;
                    named = false;
                    play.turn_done = true;
                    hangup_when_said |= hangup_asked.is_some();
                    generating = false;
                    answer_done_at = Instant::now();
                    drop_rest = false;
                    text_turn = false;
                    out.turns += 1;
                    if !heard.trim().is_empty() || !said.trim().is_empty() {
                        log("turno", json!({ "sentito": heard.trim(), "detto": said.trim() }));
                    }
                    if !heard.trim().is_empty() {
                        out.heard.push_str(heard.trim());
                        out.heard.push(' ');
                        if brain.is_some() {
                            let w = wtext.as_ref().filter(|(s, _)| *s == answer_seq).map_or(heard.trim(), |(_, w)| w.as_str());
                            dialog.push(&call.name, w);
                        }
                    }
                    if brain.is_some() {
                        dialog.push("Jarvis", &said);
                    }
                    prev_heard = std::mem::take(&mut heard);
                    prev_said = std::mem::take(&mut said);
                    anchored = false;
                }
                // la domanda arriva prima dell'audio di Gemini: senza fissare qui la frase a cui risponde, al cervello andava
                // la frase di prima («vedi l'ultima mail» al posto di «qual è il prezzo?», 13/11)
                Some(Event::ToolCall { id, name, args }) if name == "chiedi_a_jarvis" && brain.is_some() && !anchored && !text_turn => {
                    anchor!();
                    let _ = re_tx.send(Event::ToolCall { id, name, args });
                }
                Some(Event::ToolCall { id, name, args }) if ["affida_a_jarvis", "chiedi_a_jarvis", "velocita", "chiudi_chiamata"].contains(&name.as_str())
                    && !text_turn && !leave && call.stt_key.is_some() && !call.group && !deferred_ids.contains(&id)
                    && answer_seq > 0 && wtext.as_ref().is_none_or(|(s, _)| *s < answer_seq) =>
                {
                    log("azione_in_attesa", json!({ "strumento": name }));
                    deferred_ids.insert(id.clone());
                    deferred.push((Instant::now(), Event::ToolCall { id, name, args }));
                }
                // la frase va al cervello come l'ha sentita whisper (Gemini sbaglia proprio le parole che contano); la
                // risposta torna a Gemini quando arriva, e intanto copre l'intercalare
                Some(Event::ToolCall { id, name, args }) if name == "chiedi_a_jarvis" && brain.is_some() => {
                    let fallback = args["frase"].as_str().unwrap_or("").trim().to_string();
                    let phrase = wtext.as_ref().filter(|(s, _)| *s == answer_seq).map(|(_, w)| w.clone())
                        .or_else(|| (!fallback.is_empty()).then(|| fallback.clone()))
                        .unwrap_or_else(|| heard.trim().to_string());
                    if let Some((old, ..)) = asking.take() {
                        log("pensiero_superato", json!({}));
                        send(Cmd::ToolResponse { id: old, name: name.clone(), result: "Superata da una sua frase nuova: non dire niente.".into() });
                    }
                    // 13/11: la stessa frase richiesta 1 s dopo la risposta → secondo «ok, ci penso» e secondo pensiero, e
                    // il proprietario sentiva Jarvis ripetersi
                    if let Some(result) = repeated_question(last_thought.as_ref(), &phrase, Instant::now()) {
                        log("domanda_doppia", json!({ "frase": phrase }));
                        send(Cmd::ToolResponse { id, name, result });
                        continue;
                    }
                    log("chiesto", json!({ "frase": phrase, "sentito": heard.trim() }));
                    let h = if heard.trim().is_empty() { fallback.clone() } else { heard.clone() };
                    ask!(id, phrase, &h);
                }
                Some(Event::ToolCall { id, name, args }) => {
                    let for_jarvis = !call.group || text_turn || addressed_until.is_some_and(|t| Instant::now() < t);
                    let result = match name.as_str() {
                        // in gruppo una frase detta fra loro («mandami la mail») non è un compito per Jarvis
                        "affida_a_jarvis" | "chiudi_chiamata" if !for_jarvis || drop_rest && call.group => {
                            log("strumento_ignorato", json!({ "strumento": name, "sentito": heard.trim() }));
                            "Non era rivolto a te: non fare niente e non dire niente.".to_string()
                        }
                        // un'azione su una frase capita male: «ma lo sta già gestendo Jarvis?» era diventata «rilancia i
                        // lavori sul PC» (12/11). Se whisper sente un'altra cosa, l'azione si ferma e Gemini riceve la frase
                        "affida_a_jarvis" | "velocita" | "chiudi_chiamata" if !text_turn && !leave && wtext.as_ref().is_some_and(|(seq, w)| {
                            *seq == answer_seq && !heard.trim().is_empty() && super::natural::misheard(&heard, w)
                        }) => {
                            let w = wtext.as_ref().map(|(_, w)| w.clone()).unwrap_or_default();
                            hinted = answer_seq;
                            log("azione_fermata", json!({ "strumento": name, "gemini": heard.trim(), "whisper": w }));
                            format!("Fermo: hai capito male. Ha detto: «{w}». Non fare l'azione che avevi capito: rispondi a questa frase.")
                        }
                        "affida_a_jarvis" => {
                            let compito = args["compito"].as_str().unwrap_or("").trim().to_string();
                            out.handoffs += 1;
                            match handoff(&compito) {
                                Ok(()) => {
                                    waiting_jobs += 1;
                                    log("affidato", json!({ "compito": compito }));
                                    (job_task, job_at, step_line) = (compito.clone(), Instant::now(), None);
                                    "Passato a Jarvis, il risultato arriva più tardi. Se hai già detto che ci guardi non aggiungere altro, sennò dillo in tre parole.".to_string()
                                }
                                Err(e) => {
                                    log("affido_fallito", json!({ "compito": compito, "errore": e }));
                                    format!("Non è partito ({e}). Dillo in breve.")
                                }
                            }
                        }
                        // la chiusura arriva con una risposta che lui ha appena interrotto (10/11: «Sì, ma puoi fare tutto
                        // in questo…» e la chiamata chiusa in silenzio): vale ciò che sta dicendo, non quella risposta
                        "chiudi_chiamata" if drop_rest && !leave => {
                            log("chiusura_ignorata", json!({}));
                            "Non chiudere: ti ha interrotto mentre rispondevi. Ascolta cosa dice e rispondigli.".to_string()
                        }
                        "chiudi_chiamata" => {
                            hangup_asked.get_or_insert_with(Instant::now);
                            if let Some(e) = args["esito"].as_str().map(str::trim).filter(|e| !e.is_empty()) {
                                out.report = Some(e.chars().take(1000).collect());
                            }
                            log("chiude_jarvis", json!({ "esito": out.report }));
                            "Ok, la chiamata si chiude appena hai finito di parlare.".to_string()
                        }
                        "velocita" => {
                            let v = super::natural::clamp_speed(args["valore"].as_f64().unwrap_or(1.0));
                            stretch.rate = v;
                            mouth_stretch.rate = v;
                            out.speed = v;
                            log("velocita", json!({ "valore": v }));
                            format!("Velocità {v:.2}, già attiva e salvata per le prossime chiamate. Conferma in due parole.")
                        }
                        other => format!("strumento sconosciuto: {other}"),
                    };
                    send(Cmd::ToolResponse { id, name, result });
                }
                Some(Event::Heard(t)) => {
                    heard.push_str(&t);
                    let open = addressed_until.is_some_and(|t| Instant::now() < t);
                    if (!call.group || names_jarvis(&heard) || open) && asks_to_leave(&heard) && !leave {
                        leave = true;
                        hangup_asked.get_or_insert_with(Instant::now);
                        log("esce_su_richiesta", json!({ "sentito": heard.trim() }));
                    }
                    if call.group && names_jarvis(&heard) {
                        named = true;
                        addressed_until = Some(Instant::now() + FOLLOW_UP);
                        if let Some((_, buf)) = name_wait.take() {
                            play.push(&buf);
                        }
                    }
                }
                Some(Event::Said(t)) => {
                    said.push_str(&t);
                    if !text_turn { anchor!(); }
                    try_hint!();
                }
                Some(Event::Usage(u)) => out.usage.add(&u),
            },
            Some((seq, w)) = brx.recv() => {
                if check.is_some_and(|(c, _, _)| c == seq) {
                    match w {
                        Ok(Some(w)) if !super::natural::echo_of(&said, &w) && !super::natural::echo_of(&prev_said, &w) => {
                            log("voce_confermata", json!({ "whisper": w }));
                            cut!("interrotto");
                        }
                        Err(()) => cut!("interrotto"),
                        other => {
                            check = None;
                            paused = false;
                            held.clear();
                            music_until = Some(Instant::now() + MUSIC_HOLD);
                            log("non_era_voce", json!({ "whisper": other.ok().flatten() }));
                        }
                    }
                }
            }
            Some((seq, w)) = wrx.recv() => {
                if w.is_empty() || w == "\0" {
                    log("whisper_vuoto", json!({ "frase": seq, "errore": !w.is_empty() }));
                    continue;
                }
                if w.split_whitespace().count() >= 2 {
                    utt_voice = utt_voice.max(seq);
                }
                log("whisper", json!({ "frase": seq, "risposta_a": answer_seq, "testo": w, "detto": said.trim(), "sentito": heard.trim() }));
                // lo stesso pezzo sentito due volte (presto e a fine frase): vale l'ultima
                if whispered.last().is_some_and(|(s, _)| *s == seq) { whispered.pop(); }
                whispered.push((seq, w.clone()));
                if let Some((id, _, p, s)) = asking.clone()
                    && s == seq && w.trim() != p.trim() && w.chars().count() > p.chars().count()
                {
                    log("richiesto", json!({ "frase": w }));
                    ask!(id, w.clone(), "");
                }
                // «chiudi pure la conversazione» detto sopra la fine di una risposta: Gemini ne sentiva solo «Vabbè» e
                // la chiamata restava aperta (13/11, scenario mail, 3 giri su 3). whisper l'ha sentita intera
                if !call.group && !leave && asks_to_leave(&w) {
                    leave = true;
                    hangup_asked.get_or_insert_with(Instant::now);
                    log("esce_su_richiesta", json!({ "whisper": w }));
                }
                wtext = Some((seq, w));
                try_hint!();
                if let Some((t, buf)) = ear_wait.take() {
                    log("attesa_whisper", json!({ "ms": t.elapsed().as_millis() as u64 }));
                    play.push(&buf);
                }
                for (_, e) in deferred.drain(..) {
                    let _ = re_tx.send(e);
                }
            }
            Some((id, round, phrase, r, ms)) = trx.recv() => {
                last_gemini = Instant::now();
                // già risposta (superata) o rifatta con una trascrizione più lunga: questa non vale più
                if asking.as_ref().is_none_or(|(_, g, ..)| *g != round) {
                    log("pensiero_scartato", json!({ "ms": ms }));
                    continue;
                }
                asking = None;
                // la risposta è arrivata: Gemini la sta per dire, la guardia «non hai risposto» la doppierebbe (13/11,
                // prima chiamata col cervello: «risposta_mancata» nello stesso secondo di «pensato»)
                await_answer = None;
                let name = "chiedi_a_jarvis".to_string();
                let result = match r {
                    Ok(t) => {
                        log("pensato", json!({ "ms": ms, "di": t.say, "affida": t.task, "chiudi": t.close }));
                        last_thought = (!t.say.is_empty()).then(|| (phrase.clone(), t.say.clone(), Instant::now()));
                        if !t.task.is_empty() {
                            out.handoffs += 1;
                            match handoff(&t.task) {
                                Ok(()) => {
                                    waiting_jobs += 1;
                                    log("affidato", json!({ "compito": t.task }));
                                    (job_task, job_at, step_line) = (t.task.clone(), Instant::now(), None);
                                }
                                Err(e) => log("affido_fallito", json!({ "compito": t.task, "errore": e })),
                            }
                        }
                        if t.close {
                            hangup_asked.get_or_insert_with(Instant::now);
                            log("chiude_jarvis", json!({ "esito": null }));
                        }
                        if t.say.is_empty() {
                            "Jarvis non ha niente da aggiungere: non dire niente.".to_string()
                        } else {
                            format!("Jarvis risponde: «{}». Dillo adesso così, con naturalezza, senza aggiungere altro.", t.say)
                        }
                    }
                    // il cervello non risponde: la frase va alla chat di Jarvis, che ha tempo e strumenti
                    Err(e) => {
                        log("pensiero_fallito", json!({ "ms": ms, "errore": e }));
                        let task = format!("Al telefono {} ti ha chiesto: «{phrase}». Rispondigli.", call.name);
                        out.handoffs += 1;
                        if handoff(&task).is_ok() {
                            waiting_jobs += 1;
                            log("affidato", json!({ "compito": task }));
                            (job_task, job_at, step_line) = (task.clone(), Instant::now(), None);
                        }
                        "Jarvis ci deve guardare: di' in tre parole che ci guardi e che ti fai sentire.".to_string()
                    }
                };
                send(Cmd::ToolResponse { id, name, result });
            }
            m = async { match mouth_rx.as_mut() { Some(r) => r.recv().await, None => std::future::pending().await } } => match m {
                None | Some(Event::Gone(_)) => {
                    // senza bocca resta il registrato: la chiamata va avanti uguale
                    log("bocca_chiusa", json!({}));
                    (mouth_rx, mouth_tx, mouth_ready, mouth_live) = (None, None, false, false);
                }
                Some(Event::Ready { .. }) => mouth_ready = true,
                Some(Event::Audio(a)) if mouth_live && !generating => {
                    if let Some((r, t)) = mouth_wait.take() {
                        acked_round = r;
                        log("riconosciuto", json!({ "dopo_ms": (Instant::now() - asked_at).as_millis() as u64, "bocca_ms": t.elapsed().as_millis() as u64 }));
                    }
                    play.push(&mouth_stretch.push(&mouth_rs.push(&a)));
                }
                Some(Event::GenerationDone | Event::TurnComplete) => {
                    if mouth_live {
                        play.push(&mouth_stretch.flush());
                        play.turn_done = true;
                    }
                    mouth_live = false;
                }
                _ => {}
            },
            // le frasi della voce veloce aspettano un momento libero (lui che parla ancora, Jarvis che dice altro): buttarle
            // lasciava la chiamata muta per 24 s su un lavoro di posta (13/11, «sto aspettando, non mi torni su nulla»)
            q = qrx.recv() => if let Some((round, line, ms)) = q {
                log("voce_veloce", json!({ "ms": ms, "frase": line }));
                if let Some(l) = line { ack_line = Some((round, l)) }
            },
            p = prx.recv() => if let Some(p) = p {
                progress_asking = false;
                match p {
                    Some(l) if l != last_step_line => step_line = Some((l, Instant::now())),
                    l => log("passo_saltato", json!({ "frase": l })),
                }
            },
            c = ctl.recv() => match c {
                Some(Control::Answered) => if answered_at.is_none() {
                    answered_at = Some(Instant::now());
                    last_voice = Instant::now();
                    log("risposto", json!({ "squilli_ms": start.elapsed().as_millis() as u64 }));
                },
                Some(Control::Reply(t)) => {
                    waiting_jobs = waiting_jobs.saturating_sub(1);
                    log("risultato", json!({ "testo": t.chars().take(300).collect::<String>() }));
                    dialog.push("[Risultato di un lavoro affidato a Jarvis]", &t.chars().take(1500).collect::<String>());
                    replies.push_back(t);
                    reply_since.get_or_insert_with(Instant::now);
                }
                Some(Control::Progress(steps)) => {
                    // lista più corta = è partito un turno nuovo di Jarvis
                    if steps.len() < steps_seen {
                        steps_seen = 0;
                    }
                    let now = Instant::now();
                    if steps.len() > steps_seen && waiting_jobs > 0 && mouth_ready && !progress_asking
                        && now - progress_said >= PROGRESS_EVERY && now - job_at >= PROGRESS_FROM
                        && let Some(k) = call.stt_key.clone()
                    {
                        let new: Vec<String> = steps[steps_seen.max(steps.len().saturating_sub(4))..].to_vec();
                        steps_seen = steps.len();
                        progress_asking = true;
                        let (tx, task, name) = (ptx.clone(), job_task.clone(), call.name.clone());
                        tokio::spawn(async move {
                            let _ = tx.send(super::brain::quick(&k, super::brain::progress_prompt(&name, &task, &new)).await);
                        });
                    }
                }
                Some(Control::Ended(why)) => break (why, false),
                None => break ("servizio fermo".into(), true),
            },
        }
    };
    drop(gem);
    drop(mouth_tx);
    // ciò che l'altro stava dicendo quando la chiamata è caduta, senza un turno chiuso
    if !heard.trim().is_empty() {
        out.heard.push_str(heard.trim());
    }
    out.heard = out.heard.trim().to_string();
    // per conto: l'esito riporta le parole di whisper. Si aspettano quelle in volo e l'ultima frase rimasta a metà
    // (Mario ha riattaccato mentre parlava), al più 3 s
    if matches!(call.direction, Direction::OnBehalf { .. }) && let Some(key) = call.stt_key.clone() {
        if utt.len() >= 16000 * 4 / 10 {
            turn_pcm.extend_from_slice(&utt);
            turn_of.push((utt_seq + 1, turn_id));
            let (tx, seq, phrase) = (wtx.clone(), utt_seq + 1, std::mem::take(&mut turn_pcm));
            tokio::spawn(async move {
                if let Ok(Some(t)) = super::natural::whisper(&key, &phrase).await {
                    let _ = tx.send((seq, t));
                }
            });
        }
        drop(wtx);
        let until = Instant::now() + Duration::from_secs(3);
        while let Ok(Some(w)) = tokio::time::timeout(until.saturating_duration_since(Instant::now()), wrx.recv()).await {
            if !w.1.is_empty() && w.1 != "\0" {
                whispered.push(w);
            }
        }
        if !whispered.is_empty() {
            whispered.sort_by_key(|(s, _)| *s);
            let turn = |s: u32| turn_of.iter().find(|(q, _)| *q == s).map(|(_, t)| *t);
            // whisper del turno intero: la frase dopo, nello stesso turno, contiene già quella prima
            let next: Vec<Option<u32>> = whispered.iter().skip(1).map(|(s, _)| turn(*s)).chain([None]).collect();
            whispered = whispered.into_iter().zip(next).filter(|((s, _), n)| n.is_none() || turn(*s) != *n).map(|(w, _)| w).collect();
            out.heard = whispered.into_iter().map(|(_, w)| w).collect::<Vec<_>>().join(" ");
        }
    }
    // senza risposta non c'è niente da sentire: il file vuoto si toglie
    out.recording = rec.and_then(|r| r.finish().ok()).and_then(|p| {
        if answered_at.is_some() {
            Some(p)
        } else {
            let _ = std::fs::remove_file(&p);
            None
        }
    });
    out.reason = reason;
    out.ours = ours;
    out.answered = answered_at.is_some();
    out.talk_s = answered_at.map(|a| a.elapsed().as_secs()).unwrap_or(0);
    log("fine", json!({ "motivo": out.reason, "secondi": out.talk_s, "turni": out.turns, "affidati": out.handoffs, "usd": (out.usage.usd() * 10000.0).round() / 10000.0 }));
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_request_to_leave_is_recognised_without_gemini() {
        for t in ["Vabbè, Jarvis, chiudi la chiamata.", "Jarvis, disconnettiti.", "Esci dalla chiamata.", "Jarvis esci pure", "Va bene, chiuditi.", "ok, puoi chiudere"] {
            assert!(asks_to_leave(t), "{t}");
        }
        for t in ["Ok, ma un consulente può prendersi la responsabilità?", "non chiudere ancora", "Jarvis, ci senti?"] {
            assert!(!asks_to_leave(t), "{t}");
        }
    }

    #[test]
    fn the_name_is_heard_however_the_phone_mangles_it() {
        for t in ["Ehi Jarvis, quanto fa?", "giarvis senti", "Jervis!", "ok Yarvis", "Jarbis, mandami la mail"] {
            assert!(super::names_jarvis(t), "{t}");
        }
        for t in ["Ciao Mario, come stai?", "pasa a cerrar", "il servizio è pronto", "Owner, dimmi"] {
            assert!(!super::names_jarvis(t), "{t}");
        }
    }

    use super::*;

    #[test]
    fn jarvis_opens_the_call_with_the_reason_it_called_for() {
        assert!(opening("Owner", &Direction::Incoming).contains("Ciao Owner, dimmi"));
        let o = opening("Owner", &Direction::Outgoing { reason: "la riunione delle 15 è spostata alle 16".into() });
        assert!(o.contains("la riunione delle 15 è spostata alle 16"));
        assert!(opening("Owner", &Direction::Outgoing { reason: " ".into() }).contains("cosa gli serve"));
    }

    fn names(t: Value) -> Vec<String> {
        t[0]["functionDeclarations"].as_array().unwrap().iter().map(|f| f["name"].as_str().unwrap().to_string()).collect()
    }

    #[test]
    fn the_tools_are_the_handoff_and_the_hang_up() {
        assert_eq!(names(tools(&Direction::Incoming)), ["affida_a_jarvis", "chiudi_chiamata", "velocita"]);
        assert!(system_prompt("Owner", &Direction::Incoming, "martedì").contains("chiudi_chiamata"));
    }

    #[test]
    fn the_voice_says_which_model_it_is() {
        let i = identity("gemini-3.8-live");
        assert!(i.contains("gemini-3.8-live") && i.contains("Google") && i.contains("Claude di Anthropic"));
    }

    #[test]
    fn whoever_jarvis_calls_on_behalf_cannot_give_it_tasks_and_hears_who_is_calling() {
        let d = Direction::OnBehalf { callee: "Mamma".into(), message: "chiedile come sta".into(), callback: false };
        assert_eq!(names(tools(&d)), ["chiudi_chiamata"]);
        let p = system_prompt("Owner", &d, "martedì");
        assert!(p.contains("per conto di Owner") && p.contains("chiedile come sta") && !p.contains("affida_a_jarvis"));
        assert!(opening("Owner", &d).contains("l'assistente di Owner"));
    }

    #[test]
    fn the_same_question_right_after_the_answer_gets_the_same_answer() {
        // la chiamata del 13/11 sera: «Tu ti sei ripetuto…» richiesta da Gemini 1 s dopo la risposta
        let t0 = Instant::now();
        let last = ("Tu ti sei ripetuto.".to_string(), "Hai ragione, scusa.".to_string(), t0);
        let r = repeated_question(Some(&last), "Tu ti sei ripetuto. ", t0 + Duration::from_secs(1)).unwrap();
        assert!(r.contains("«Hai ragione, scusa.»"));
        // un'altra frase, o la stessa ma molto dopo, va pensata di nuovo
        assert!(repeated_question(Some(&last), "E il preventivo?", t0 + Duration::from_secs(1)).is_none());
        assert!(repeated_question(Some(&last), "Tu ti sei ripetuto.", t0 + Duration::from_secs(11)).is_none());
        assert!(repeated_question(None, "Tu ti sei ripetuto.", t0).is_none());
    }

    #[test]
    fn a_long_result_is_cut_before_it_reaches_the_voice() {
        let r = reply_text(&"x".repeat(10_000));
        assert!(r.chars().count() < 3500);
    }
}
