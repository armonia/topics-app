## Purpose

Cosa succede alle chat che il riavvio del server ha interrotto a metà frase.
Nessuno le ha fermate: le ha fermate la macchina, e la macchina se ne fa carico.

## Background

DUE DESTINI OPPOSTI PER LO STESSO GESTO. Un turno di un provider a riga di
comando gira in un processo FIGLIO che lo spegnimento non tocca: al riavvio
viene ritrovato e riadottato, e chi guardava vede una pausa. Un turno del
runtime interno vive DENTRO il server: quando il processo muore non resta niente
da riadottare, e la chat resta ferma per sempre. Stessa applicazione, stesso
gesto di chi la usa — salvare un file — e nessuno dei due destini scelto da chi
lo subisce.

E QUELLO BRUTTO NON LO DICEVA NEMMENO. Fino al 18/08/2026 il riavvio azzerava il
turno senza scrivere niente nel filo: si vedeva solo un cartello dentro il blocco
dell'attrezzo, non un messaggio leggibile.

PERCHÉ UN BOTTONE NON BASTA. «Riprova» compare solo quando il turno non ha
prodotto NIENTE — ed è giusto così, rimandare un messaggio a cui l'agente ha già
risposto in parte è un modo di perdere lavoro. Ma la chat interrotta a metà frase
cade proprio fuori da quel caso, quindi il bottone non c'era e il cartello ne
prometteva uno.

## Requirements

### Requirement: RESUME-01 — Si riprende solo ciò che ha interrotto LA MACCHINA

Un turno SHALL essere ripreso da solo quando a fermarlo è stata una decisione
della MACCHINA: lo spegnimento del server, un cane da guardia, un limite di
tempo.

Un turno fermato da una PERSONA NON SHALL essere ripreso, mai. E un turno
annullato senza una causa registrata NON SHALL essere ripreso: senza sapere
perché si è fermato, riprenderlo è indovinare al posto di chi lo ha fermato.

Un turno finito BENE, o finito con un errore vero, NON SHALL essere ripreso: non
c'è niente da riprendere.

Una chat inesistente, o ARCHIVIATA da una persona e da allora senza messaggi, NON
SHALL ricevere niente: non si scrive dove la persona non guarda. Una chat che ha
ricevuto un messaggio DOPO l'archiviazione è viva (le chat dei canali si
archiviano per toglierle dalla barra e si usano ogni giorno): un riavvio SHALL
tenerne il turno in volo, o riprenderlo, come per una chat aperta.

Se qualcuno sta GIÀ parlando in quella chat, la ripresa NON SHALL accavallarsi.

Una ripresa SHALL avvenire UNA volta sola. Due avvii di fila NON SHALL riprendere
due volte lo stesso turno.

Un messaggio della persona rimasto SENZA RISPOSTA — nessuna riga di risposta
dopo di lui, nessun turno vivo su quella chat, più vecchio dei due minuti che
un turno vivo impiega a scrivere la propria riga — SHALL contare come
interruzione della MACCHINA: prima il cartello nel filo (RESUME-02), poi il
rimando, con la stessa finestra e lo stesso tetto. Una chat che appartiene a
una card della board NON SHALL essere ripresa da qui: la riprende il dispatcher.

#### Scenario: fermato da una persona
- **GIVEN** un turno interrotto da chi lo stava guardando
- **THEN** NON SHALL essere ripreso

#### Scenario: un messaggio senza risposta
- **GIVEN** una chat la cui ultima riga è della persona, da più di due minuti, senza turno vivo
- **THEN** SHALL comparire il cartello nel filo e il messaggio SHALL essere rimandato una volta

#### Scenario: due riavvii di fila
- **GIVEN** un turno già ripreso a un avvio precedente
- **THEN** NON SHALL essere ripreso di nuovo

Il verdetto di interruzione SHALL leggersi dal TESTO del cartello OPPURE dalla
CAUSA scritta sul blocco (`cause`): le cause nostre, il limite dell'API e il
tetto dei giri di tool si riprendono; lo stop di una persona e un guasto vero
no. Il taglio dello sweeper dei flussi fermi («Risposta interrotta: nessuna
attività per…») SHALL essere fra i cartelli riconosciuti: fino al 05/09/2026
non lo era, e nessuna chat chiusa dallo sweeper è mai stata ripresa. Quando lo
sweeper chiude un flusso, il giro di ripresa SHALL partire entro pochi secondi,
non al prossimo tick dei cinque minuti, e il cartello SHALL dirlo.

#### Scenario: il taglio dello sweeper si riprende, dal testo o dalla causa
- **GIVEN** una chat la cui ultima riga porta il cartello dello sweeper, oppure un blocco `error` con causa `watchdog` e una frase che nessuna lista conosce
- **THEN** SHALL essere ripresa come ogni altra interruzione nostra
- **AND** un blocco con causa `user` NON SHALL esserlo, qualunque frase porti

#### Scenario: la chat archiviata di un canale, tagliata da un riavvio
- **GIVEN** una chat archiviata da una persona, che dopo ha ricevuto un messaggio a cui sta rispondendo
- **WHEN** il server riparte
- **THEN** il turno SHALL essere riadottato se il suo processo è vivo, altrimenti ripreso una volta, senza che la persona scriva di nuovo
- **AND** se l'archiviazione è arrivata dopo quel messaggio, la chat NON SHALL ricevere niente

### Requirement: RESUME-02 — Prima si SPIEGA, poi si riprende — e senza spiegazione non si riprende

Quando l'avvio azzera un turno rimasto a metà, SHALL scrivere nel filo un
messaggio LEGGIBILE, non solo uno stato dentro il blocco di un attrezzo.

La ripresa SHALL essere subordinata alla spiegazione: **senza il cartello scritto
nel filo la ripresa NON SHALL scattare.** È l'ordine che chiude il buco del
20/08 — una chat ripresa senza che nessuno abbia spiegato perché si era fermata
lascia chi guarda a chiedersi cosa sia successo.

Il cartello SHALL essere riconosciuto camminando il FILO, non solo interrogando
la tabella, e SHALL essere abbastanza specifico: un cartello generico NON SHALL
bastare a far scattare una ripresa. I testi VERI presi dall'archivio NON SHALL
farla scattare per caso.

Ogni sessione azzerata nello stesso avvio SHALL ricevere il PROPRIO messaggio, e
il messaggio NON SHALL toccare le altre sessioni. La sua posizione nel filo SHALL
essere l'ultima; su una sessione vuota SHALL essere la prima.

Il contenuto SHALL cominciare con il segno che l'interfaccia riconosce per
mostrare l'avviso e l'azione di ripresa.

#### Scenario: nessuna spiegazione scritta
- **GIVEN** un turno morto e nessun cartello nel filo
- **THEN** la ripresa NON SHALL scattare

#### Scenario: due sessioni azzerate insieme
- **GIVEN** due sessioni resettate nello stesso avvio
- **THEN** ciascuna SHALL ricevere il proprio messaggio

### Requirement: RESUME-03 — In dubbio si TIENE, e non si risponde a una domanda di ieri

La decisione fra tenere e azzerare SHALL basarsi sul fatto che il processo figlio
sia ancora vivo. Quando l'elenco dei figli vivi NON è confermato, TUTTO SHALL
essere tenuto: è il ripiego sicuro, perché azzerare un turno vivo distrugge
lavoro mentre tenerne uno morto costa soltanto un cartello in più.

La ripresa SHALL avere una FINESTRA di tempo: non si risponde a una domanda di
ieri. Fuori dalla finestra il turno resta com'è.

Se l'ULTIMA parola nel filo è della persona, la ripresa NON SHALL scattare: ha
già ripreso lei.

In assenza dei dati su cui decidere, NON SHALL essere deciso niente.

Una sessione senza nessun turno a metà NON SHALL subire nessun cambiamento.

#### Scenario: elenco dei figli vivi non confermato
- **GIVEN** un avvio in cui non si riesce a sapere quali figli siano vivi
- **THEN** nessun turno SHALL essere azzerato

#### Scenario: la persona ha già scritto
- **GIVEN** un turno interrotto seguito da un messaggio della persona
- **THEN** NON SHALL essere ripreso

### Requirement: RESUME-04 — Il limite del piano è un'interruzione della MACCHINA, e ha un'ora

Un turno finito perché il limite di richieste dell'API è rimasto saturo per
tutti i tentativi (429 / sovraccarico, dopo i ritentativi del runtime) SHALL
contare come interruzione della MACCHINA: in chat SHALL restare un cartello
riconosciuto dalla ripresa, non il testo grezzo dell'errore, e il turno SHALL
essere ripreso con la stessa finestra e lo stesso tetto delle altre
interruzioni. Su una card della board quel turno NON SHALL consumare un
tentativo.

Quando il 429 coincide con una finestra di utilizzo del piano ESAURITA (5 ore
o settimanale, letta dall'endpoint di utilizzo), il runtime NON SHALL spendere
i ritentativi: SHALL chiudere il turno subito, con l'ora del reset nel
cartello, e SHALL registrare un «hold» per tutto il server fino a quell'ora.
Finché l'hold è in forza, il dispatcher NON SHALL avviare turni Claude nuovi (MP-DISPATCH-01), lo
sweep di ripresa NON SHALL rimandare niente, e ogni client SHALL vederlo (anche
chi si connette dopo). Una richiesta accettata dal provider SHALL sciogliere
l'hold prima dell'ora.

L'hold SHALL sopravvivere a un riavvio del server: il memo SHALL essere
specchiato su disco nella cartella di stato e riadottato al boot se non è
ancora scaduto (un memo scaduto o illeggibile SHALL essere rimosso, non
adottato). Fino al 05/09/2026 era solo in memoria: un hot-reload a metà di una
finestra esaurita lo dimenticava, e il processo nuovo ripartiva con le card e
lo sweep dritto nello stesso muro, pagando di nuovo i ritentativi prima di
imparare ciò che il processo precedente sapeva già.

#### Scenario: riavvio a metà di una finestra esaurita
- **GIVEN** un hold in forza fino alle 20:49 e un riavvio del server alle 19:30
- **THEN** il processo nuovo SHALL ripartire con lo stesso hold, e dispatcher e sweep SHALL aspettare fino alle 20:49

#### Scenario: 429 per tutti i tentativi, finestra non esaurita
- **GIVEN** un turno che finisce con il testo del rate limit dell'API dopo i ritentativi
- **THEN** in chat SHALL comparire il cartello ⚠️ riconosciuto dalla ripresa, e il turno SHALL essere ripreso

#### Scenario: finestra di 5 ore esaurita
- **GIVEN** un 429 mentre l'endpoint di utilizzo dice che la finestra di 5 ore è al 100% con reset alle 20:49
- **THEN** il turno SHALL chiudersi al primo tentativo con «fino alle 20:49» nel cartello, il dispatcher NON SHALL avviare card e lo sweep SHALL rinviarsi fino a quell'ora

#### Scenario: un turno passa prima dell'ora
- **GIVEN** un hold in forza e una richiesta che il provider accetta
- **THEN** l'hold SHALL essere sciolto e il dispatch SHALL riprendere

### Requirement: BOOTSCAN-01 — Il setaccio dell'avvio non si carica il database per trovare quattro righe

La ricerca degli strumenti rimasti «in corso» dopo un riavvio SHALL SCORRERE le
righe invece di materializzarle tutte: misurato sul database di produzione,
caricare trenta giorni di messaggi significa 8.354 righe per 706 MB di
contenuto, per trovarne quattro.

Scorrendo SHALL essere trovato ESATTAMENTE ciò che si trovava caricando tutto —
o il risparmio ha cambiato la risposta.

Le righe SCARTATE NON SHALL essere trattenute: ciò che sopravvive SHALL essere
proporzionale ai TROVATI, non agli esaminati. Un database senza strumenti in
corso NON SHALL trattenere niente.

Lo stato SHALL essere visto anche quando sta dentro un blocco COMPRESSO, e SHALL
essere riconosciuto OGNI stato «in corso», non solo il più comune: un solo stato
riconosciuto lascia gli altri appesi per sempre.

#### Scenario: un database senza strumenti in corso
- **GIVEN** nessuna riga da finalizzare
- **THEN** NON SHALL essere trattenuto niente

#### Scenario: uno stato dentro un blob compresso
- **GIVEN** una riga compressa che porta uno stato in corso
- **THEN** SHALL essere trovata


### Requirement: BOOTSCAN-02 — Il setaccio dell'avvio legge solo dove un orfano può stare

Un tool rimasto «in corso» in una riga chiusa lo produce un turno vivo allo spegnimento precedente, e ogni avvio chiude tutti quelli che trova. Il setaccio dei tool orfani SHALL quindi leggere soltanto le righe scritte dall'avvio precedente (lo `startedAt` dello stato del daemon, che il server nuovo riscrive solo dopo essersi messo in ascolto) meno un margine, più tutte le righe delle sessioni che questo avvio vede a metà turno, a qualunque età; senza un avvio precedente noto legge i trenta giorni di prima. Prima leggeva sempre trenta giorni interi prima di aprire la porta: 66.072 righe e 365 MB il 05/12/2026, 8,5 dei 10,5 secondi in cui il server restava sordo a ogni riavvio.

#### Scenario: Una riga vecchia di una sessione ferma
- **GIVEN** un tool «in corso» in una riga di tre giorni fa, di una sessione che l'avvio non vede a metà turno, e un avvio precedente di ieri
- **WHEN** il setaccio gira
- **THEN** quella riga non viene letta, mentre una riga di due ore fa e ogni riga di una sessione a metà turno sì

### Requirement: RESUME-05 — Una sessione Claude sopravvive alla pulizia dei transcript della CLI

Claude Code cancella i transcript delle sessioni CLI ferme da 30 giorni
(`cleanupPeriodDays`), e le sessioni che lancia Topics non ne sono esenti. Il
22/10/2026 è sparito così il transcript della chat «Regia Claude · Backlog
Topics», e il boot successivo ha dimenticato la sessione.

Topics SHALL tenere un secondo nome (`<data>/claude-transcripts/<id>.jsonl`) del
transcript di ogni sessione che può ancora riprendere — chat non archiviate e
tab di terminale con un id di ripresa — e SHALL rimetterlo dove `--resume` lo
cerca prima di giudicare la sessione: sweep di boot, spawn della chat,
riconciliazione e rilancio delle tab. Una sessione col transcript rimesso NON
SHALL essere dimenticata, e il turno dopo SHALL riprenderla con lo stesso id.

Il secondo nome di una sessione che Topics non riprenderà più SHALL sparire alla
passata dopo.

#### Scenario: la CLI pulisce, il server riparte
- **GIVEN** una chat legata a un progetto, ferma da più di 30 giorni, il cui transcript la CLI ha cancellato
- **WHEN** il server riparte
- **THEN** la sessione SHALL restare, il transcript SHALL tornare intero e il turno dopo SHALL partire con `--resume` sullo stesso id

#### Scenario: un turno a metà durante il riavvio
- **GIVEN** un turno in corso quando il server riceve SIGTERM
- **WHEN** il server riparte
- **THEN** il turno SHALL finire, con la stessa sessione e lo stesso transcript

### Requirement: RESUME-06 — Un riavvio non taglia i turni del motore nativo

Un turno del motore nativo (`topics`, il predefinito per chat e card) SHALL girare in
un processo suo sotto il broker AI (il binario Rust `native/turn-host`, id
`native:<sessione>`), così che un SIGTERM del server non lo tocchi. Il server che
riparte SHALL ritrovarlo dal diario del broker e seguirlo fino in fondo: la chat
nella stessa riga, la card sulla stessa sessione dal ramo `live` del dispatcher,
la domanda aperta con il suo pannello. Il modello NON SHALL essere richiamato per
un giro già servito, e nessuno SHALL vedere «Turno interrotto» o Riprova.

Con `TOPICS_NATIVE_DETACHED=0` (o il broker spento) il turno gira nel server come
prima, e allora una card nativa SHALL trattenere il riavvio come prima.

#### Scenario: tre turni nativi in volo durante un riavvio
- **GIVEN** una chat a metà di una risposta lunga, una card dispacciata a metà turno e una chat con `ask_user_question` aperta
- **WHEN** il server riceve SIGTERM e riparte
- **THEN** il server SHALL rispondere a `/__daemon/healthz` entro 5 s, la bolla SHALL essere la stessa riga con ogni pezzo una volta e in ordine, ogni giro del modello SHALL essere servito una volta sola, la card SHALL finire sulla stessa sessione senza consumare un tentativo, e la risposta data dopo il riavvio SHALL arrivare al modello come `tool_result` dello stesso `tool_use_id`

#### Scenario: una finestra legge il turno riadottato prima che il replay lo raggiunga
- **GIVEN** un turno riadottato dopo un riavvio, con la riga che tiene ancora il corpo scritto prima
- **WHEN** una finestra si riaggancia o ricarica la cronologia a replay in corso
- **THEN** SHALL ricevere solo ciò che il replay ha già riemesso, e nessun pezzo SHALL comparire due volte
