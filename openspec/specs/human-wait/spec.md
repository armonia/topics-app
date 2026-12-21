## Purpose

Il momento in cui il lavoro si ferma ad aspettare una PERSONA — e tutto ciò che
non deve succedere mentre aspetta: nessuna rete di sicurezza che lo scambi per un
blocco, nessun orologio che gli addebiti l'attesa, nessun riavvio che gli passi
sopra.

## Background

TRE COSTI MISURATI, TUTTI DALLA STESSA CONFUSIONE fra «fermo» e «rotto».

Il 7 agosto: tre chiamate ferme e un pannello che invitava a un click che non
poteva più arrivare — la rete di sicurezza aveva ucciso il turno mentre una
persona lo stava guardando.

Un turno da otto secondi di lavoro archiviato come «43m 12s»: l'attesa della
persona addebitata al modello.

Il 18 agosto: il server di produzione si è riavviato **circa 1,4 volte al minuto**
sopra un turno di chat vivo da quattordici minuti, e non ha lasciato nemmeno una
riga a dirlo. Il 20 agosto un task è stato ucciso **TRE volte, a ventisette minuti
esatti l'una dall'altra** — 17:55, 18:22, 18:51, 19:18.

## Requirements

### Requirement: HOLD-01 — Una persona in mezzo è UN fatto solo, e le reti di sicurezza lo rispettano

«C'è una persona in mezzo su questa sessione» SHALL essere UN fatto solo,
calcolato in un punto solo, e SHALL essere vero sia per una DOMANDA a schermo sia
per un PERMESSO in attesa.

Il ramo del permesso NON SHALL mancare: è quello che, mancando, faceva uccidere
un turno mentre un pannello invitava a un click che non poteva più arrivare.

Un permesso SHALL SCADERE — oltre la scadenza le reti di sicurezza tornano ad
avere i denti, o un pannello dimenticato disarma il sistema per sempre. **Una
DOMANDA invece NON SHALL scadere**: chi risponde la mattina dopo la ritrova.

L'età dell'attesa SHALL essere quella della richiesta PIÙ VECCHIA: una richiesta
appena aperta NON SHALL rimettere a zero l'orologio di una vecchia, o l'esenzione
si riarma all'infinito.

Rilasciare SHALL chiudere ENTRAMBE le sorgenti: mezza porta chiusa lascia
qualcosa a interrogare a vuoto.

Con una sorgente sola presente SHALL comunque essere restituita quella; senza
nessuna, l'età SHALL essere assente e non un numero fantasma.

#### Scenario: pannello di permesso aperto
- **GIVEN** un permesso in attesa entro la scadenza
- **THEN** SHALL contare come persona in mezzo

Le reti di sicurezza che SHALL rispettare una domanda aperta sono TUTTE quelle che
possono chiudere un turno, e nessuna SHALL usare l'età della domanda come motivo:
il tetto di vita del figlio CLI, il reaper d'inattività, il watchdog del turno, il
giudice di stallo, lo spazzino degli stream fermi, il parcheggio delle PTY
inattive (anche quando la macchina a stati ha declassato l'attesa a `paused`), la
scadenza dei lavori delegati (il tempo della persona SHALL essere sottratto) e il
tetto del turno di Codex. Il trasporto che porta l'attesa (il timeout MCP della
CLI, il timeout per chiamata di Codex) SHALL stare al massimo che un timer
JavaScript regge, e oltre quello la domanda resta comunque sulla sua riga.

#### Scenario: una domanda aperta da venticinque ore
- **GIVEN** una domanda aperta da 25 ore su un figlio vivo
- **THEN** nessuna delle reti di sicurezza SHALL chiudere il turno
- **AND** la risposta SHALL arrivare al modello come risultato del tool

#### Scenario: una PTY con la domanda declassata a `paused`
- **GIVEN** una sessione terminale ferma su una domanda da più della soglia di parcheggio
- **THEN** la PTY NON SHALL essere parcheggiata

#### Scenario: un lavoro delegato che aspetta una persona
- **GIVEN** un turno delegato con una domanda aperta oltre la sua scadenza
- **THEN** il turno NON SHALL essere interrotto
- **AND** la scadenza SHALL spostarsi del tempo passato ad aspettare

#### Scenario: una domanda lasciata lì la sera
- **GIVEN** una domanda aperta da molte ore
- **THEN** SHALL contare ancora come attesa

### Requirement: HOLD-02 — L'inizio e la fine dell'attesa si ANNUNCIANO, e non si annuncia il nulla

Il passaggio in attesa e l'uscita dall'attesa SHALL essere ANNUNCIATI a chi
guarda, non lasciati da scoprire interrogando.

Una chiusura su una sessione che NON stava aspettando nessuno NON SHALL
annunciare niente: un rilascio fantasma rimette la scheda su «in corso» mentre
non lo è.

Con PIÙ pannelli aperti insieme SHALL esserci UN solo annuncio di attesa, e il
rilascio SHALL arrivare solo all'ULTIMO. La riga di comando emette più richieste
nello stesso messaggio — misurate a 170 ms di distanza — e tre annunci sarebbero
tre attese finte, mentre un rilascio anticipato direbbe «libero» con due pannelli
ancora a schermo.

Un turno INTERROTTO SHALL annunciare il rilascio, o la scheda resta ferma su
«aspetta te» per sempre. Anche una richiesta SCADUTA SHALL annunciarlo.

Un ascoltatore che fallisce NON SHALL impedire l'apertura del pannello: un
indicatore rotto non deve poter bloccare la cosa che indica.

#### Scenario: tre pannelli nello stesso messaggio
- **GIVEN** più richieste di permesso aperte insieme
- **THEN** SHALL esserci un solo annuncio di attesa, e il rilascio solo all'ultima chiusura

#### Scenario: chiusura di ciò che non aspettava
- **GIVEN** una chiusura su una sessione senza attese
- **THEN** NON SHALL essere annunciato niente

### Requirement: HOLD-03 — L'attesa umana si SOTTRAE dal tempo del turno

Il tempo passato ad aspettare una persona SHALL essere contato e SOTTRATTO dalla
durata attribuita al turno. Senza, un turno da otto secondi di lavoro finisce
archiviato come quarantatré minuti, e ogni misura costruita su quel numero mente.

Attese multiple nello stesso turno SHALL SOMMARSI; attese SOVRAPPOSTE SHALL
contare il tempo di ciascuna.

Riaprire un'attesa già aperta NON SHALL perderne l'inizio vero. Chiudere
un'attesa mai aperta NON SHALL inventare tempo. Chiudere due volte NON SHALL
contare due volte.

Un turno che finisce con un'attesa ANCORA APERTA SHALL vederla chiusa dalla
chiusura finale, e ripetere quella chiusura NON SHALL raddoppiare il totale.

Un orologio che va all'indietro SHALL dare ZERO, mai un pezzo negativo.

#### Scenario: due attese sovrapposte
- **GIVEN** due attese che si sovrappongono nel tempo
- **THEN** SHALL essere contato il tempo di ciascuna

#### Scenario: l'orologio torna indietro
- **GIVEN** una chiusura con un istante precedente all'apertura
- **THEN** il contributo SHALL essere zero

### Requirement: HOLD-04 — Lo stato «sta aspettando te» si legge da ciò che è SALVATO

Sapere se una chat sta aspettando una persona SHALL essere possibile leggendo lo
stato SALVATO, non la memoria del processo: dopo un riavvio la memoria non c'è
più, e la scheda direbbe «in corso» su qualcosa che aspetta da ore.

SHALL essere trovato sia nella forma vecchia sia in quella nuova: una chat che
porta la domanda solo nella timeline nuova non SHALL sfuggire.

Un'attesa senza istante dichiarato SHALL valere comunque come ATTESA, usando
l'ora che passa chi chiede — lo STATO non si perde per un istante mancante, e
l'istante non si inventa senza un ripiego esplicito.

Un contenuto illeggibile su una riga NON SHALL far fallire la lettura di tutte le
altre chat.

#### Scenario: la domanda vive solo nella forma nuova
- **GIVEN** una chat la cui attesa è registrata solo nella timeline nuova
- **THEN** SHALL essere riconosciuta come in attesa

#### Scenario: una riga corrotta
- **GIVEN** una riga con contenuto illeggibile
- **THEN** le altre chat SHALL essere lette lo stesso

### Requirement: HOLD-05 — Prima di riavviare si guarda in QUATTRO posti, e il tetto scade davvero

Prima di riavviare, «c'è ancora lavoro in volo?» SHALL essere chiesto a QUATTRO
sorgenti: le carte della board, le chat che stanno scrivendo IN QUESTO processo,
i turni visibili SOLO al ponte, e le chat ferme su una DOMANDA aperta. I buchi
storici sono esattamente tre di queste: una chat che scrive non era vista come
una carta, un turno adottato dopo un riavvio è invisibile a entrambe, e una chat
ferma su una domanda non sta LAVORANDO — quindi non compariva fra ciò che
trattiene, e il riavvio la tagliava.

Solo l'assenza in TUTTE E QUATTRO SHALL autorizzare il riavvio. Elenchi vuoti NON
SHALL contare come «qualcosa in volo».

Una domanda aperta SHALL trattenere il riavvio quanto una chat che torna — il
tetto breve, un minuto, per una risposta che si sta scrivendo — e poi il riavvio
SHALL partire. Fino all'11/10 lo rinviava senza tetto, perché il 28/08 un riavvio
aveva portato via un pannello col suo turno; dal 29/09 la domanda sopravvive al
riavvio sulla sua riga e la risposta arriva al modello come messaggio successivo
(ASK-11), quindi quel rinvio non proteggeva più niente e fermava ogni deploy
finché nessuno rispondeva: due ore su topic:18b232ac, l'11/10.

Una domanda aperta SHALL essere un fatto della RIGA e non della memoria del
processo: il registro in memoria si svuota a ogni riavvio, quindi da solo
proteggerebbe la prima domanda e nessuna di quelle sopravvissute a un riavvio
precedente.

Una domanda RISPOSTA, o aperta da più di un giorno, NON SHALL trattenere niente.
Il tetto è del riavvio e NON è la vita della domanda: una domanda non scade, e
sopravvive al riavvio sulla sua riga (ASK-11).
Una domanda il cui processo richiedente è già finito NON SHALL trattenere il
riavvio: nessun processo è fermo su di lei, e il riavvio non può toglierle niente.

Quando più sorgenti trattengono insieme, SHALL essere nominata la più economica e
più certa: il registro non deve costare più della decisione.

Il TETTO d'attesa SHALL essere DIVERSO secondo cosa si aspetta: una chat su un
provider che sa RIADOTTARE il proprio turno può essere interrotta presto, perché
lo ritrova; una carta o un turno non riadottabile SHALL avere il tetto lungo.

**Il tetto SHALL scadere DAVVERO.** Calcolarlo come «adesso più il tetto» a ogni
giro lo rinnova all'infinito: un ciclo con lavoro sempre presente non arriva mai
a scadenza. Il confine SHALL essere INCLUSO — AL tetto si scade, non un giro
dopo.

La promessa di riadozione SHALL essere verificata come CHIAMABILE, non come
presente: un campo che esiste ma non si può chiamare non è una promessa. Un
provider assente non promette niente.

#### Scenario: un ciclo che non si svuota mai
- **GIVEN** lavoro presente a ogni verifica
- **THEN** il tetto SHALL comunque scadere

#### Scenario: chat riadottabile contro carta
- **GIVEN** una chat riadottabile e una carta, entrambe in volo
- **THEN** SHALL essere applicato un tetto diverso a ciascuna

#### Scenario: una chat ferma su una domanda
- **GIVEN** una sessione con una domanda aperta e nient'altro in volo
- **THEN** il riavvio SHALL aspettare il tetto breve delle chat e poi partire
- **AND** la domanda SHALL restare aperta dopo il riavvio, e la sua risposta SHALL arrivare al modello

#### Scenario: una domanda senza più chi l'ha chiesta
- **GIVEN** una domanda aperta il cui turno è già finito (`askerGone`)
- **THEN** il riavvio NON SHALL essere trattenuto da quella domanda
- **AND** la domanda SHALL restare aperta dopo il riavvio

#### Scenario: la domanda è stata risposta
- **GIVEN** una sessione la cui domanda è già stata risposta
- **THEN** il riavvio NON SHALL essere trattenuto da quella domanda

### Requirement: HOLD-40 — Il riepilogo è spento finché il proprietario non sceglie le ore

`scheduledDelivery.digest.hours` SHALL accendere il riepilogo delle decisioni; senza ore valide (0-23) il riepilogo SHALL restare spento e nulla SHALL partire.

#### Scenario: nessuna ora
- **GIVEN** `scheduledDelivery` senza `digest`
- **WHEN** il battito gira
- **THEN** non parte nessun riepilogo

### Requirement: HOLD-41 — Un testo numerato con le decisioni prima

Il riepilogo SHALL numerare gruppi (G) e righe (G.K, K da 1 a 9), mostrare per prime al massimo `maxDecisions` card con opzioni e la consigliata, mettere il resto in coda col solo numero, dire in una riga le automazioni che falliscono e restare entro `maxLines`. Nella stessa giornata locale uno stesso elemento SHALL tenere lo stesso numero.

#### Scenario: un elemento nuovo alle 14
- **GIVEN** un riepilogo delle 9 che ha dato 1.1 a una card
- **WHEN** alle 14 arriva un elemento nuovo
- **THEN** la card resta 1.1 e il nuovo prende un numero mai usato quel giorno

### Requirement: HOLD-42 — Le risposte sono a forme chiuse

Una risposta SHALL essere `ok`, `ok ma N.N no`, oppure un elenco di `N.N ok|no[: motivo]|<numero opzione>|<parola>`. Un numero che il riepilogo non aveva SHALL essere nominato nell'errore; ogni altra forma SHALL essere rifiutata col motivo, mai indovinata.

#### Scenario: numero sconosciuto
- **GIVEN** un riepilogo con 1.1 e 1.2
- **WHEN** arriva «9.9 ok»
- **THEN** la risposta è rifiutata e l'errore nomina 9.9

### Requirement: HOLD-43 — Una risposta arriva alla card come un click

Una risposta a una card con domanda a opzioni SHALL passare dalla stessa rotta dei pulsanti della board, con `answerTo` uguale alla domanda; una card senza opzioni riceve un commento; chat, voci del registro e automazioni SHALL essere rimandate all'app. Un elemento cambiato dopo l'invio SHALL essere rifiutato.

#### Scenario: «ok» su una domanda aperta
- **GIVEN** una card con una domanda instradata aperta, nel riepilogo come 1.1
- **WHEN** arriva «ok» su `POST /api/digest/reply`
- **THEN** la risposta consigliata è consegnata alla domanda e la domanda si chiude

### Requirement: HOLD-45 — Un testo che non è una risposta lo dice, così il ponte lo lascia passare

La risposta di `POST /api/digest/reply` SHALL portare `understood`: falso quando non c'è un riepilogo inviato o il testo non ha nessuna forma chiusa, vero quando almeno una risposta è stata letta (anche se poi rifiutata). Un riepilogo inviato da più di tre ore SHALL non ricevere risposte, e un testo senza numeri (un «ok» o «vai» da solo) che non applica niente SHALL essere non letto: è un «ok» detto a un altro, non una seconda risposta. Il ponte WhatsApp SHALL girare alla rotta ogni messaggio privato del proprietario, rispondergli con l'esito solo se `understood`, e altrimenti lasciarlo arrivare come messaggio normale.

#### Scenario: una frase qualunque
- **GIVEN** un riepilogo inviato
- **WHEN** arriva «che ore sono?» su `POST /api/digest/reply`
- **THEN** `understood` è falso e nessuna card riceve un commento

#### Scenario: un «ok» ore dopo il riepilogo
- **GIVEN** un riepilogo inviato quattro ore prima, con una domanda ancora aperta
- **WHEN** arriva «ok» su `POST /api/digest/reply`
- **THEN** `understood` è falso e la domanda non riceve risposta

#### Scenario: un secondo «ok»
- **GIVEN** un riepilogo già risposto con «ok»
- **WHEN** arriva di nuovo «ok»
- **THEN** `understood` è falso, così il messaggio arriva a chi lo ascolta

### Requirement: HOLD-44 — Si invia all'ora, una volta, e non nelle ore di silenzio

Il riepilogo SHALL partire quando l'ultima ora configurata di oggi è passata e da allora non ne è partito un altro, se c'è qualcosa di nuovo (o è il primo del giorno con qualcosa dentro); mai nelle ore di silenzio, e solo dal server primario.

#### Scenario: niente di nuovo
- **GIVEN** un riepilogo delle 9 con gli stessi elementi di adesso
- **WHEN** sono le 14:05
- **THEN** non parte nulla

### Requirement: PRWAIT-01 — Una chat che aspetta un evento di una pull request viene svegliata una volta sola, senza turni del modello nel frattempo

Una chat dichiara `wait_for_pr(repo, number, until: merged|dequeued|checks_done, scadenza)`. Il server interroga GitHub a intervalli e, all'esito o alla scadenza, sveglia la chat UNA volta con l'esito e l'ultimo stato della coda. Una PR unita o chiusa chiude ogni attesa. Mentre aspetta, nessun turno del modello gira.

#### Scenario: una PR passa da QUEUED a MERGED
- **WHEN** la PR è in coda per cinque giri di controllo e poi risulta MERGED
- **THEN** la chat riceve un solo messaggio di risveglio con l'esito, e prima non è partito nessun turno
