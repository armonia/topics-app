# Delta: topics-check — Topics si accorge da solo quando non fa il suo lavoro

## ADDED Requirements

### Requirement: CHECK-01 — Un giro ogni 5 minuti misura le ore perse, senza modelli

Ogni 5 minuti il server SHALL campionare il proprio DB e tenere tre voci, ciascuna in ore perse:
card che non avanzano, posti dei nodi promessi e non usabili mentre c'è coda, automazioni
dichiarate che non superano la loro prova. Il giro SHALL NOT chiamare nessun modello. Ogni voce
rossa SHALL nominare la causa più probabile in una frase.

MISURA: `bun test server/services/topics-check.test.ts` con i casi del 21/11; zero chiamate a modelli in 288 giri.

#### Scenario: nodo che promette posti e non li dà
- **GIVEN** un nodo con 4 posti dichiarati, a 0 posti usabili per 9 ore su 12 con card in coda
- **THEN** la voce dei nodi SHALL essere rossa con «9 h» e la causa

#### Scenario: card che rimbalza
- **GIVEN** una card spostata 11 volte fra due macchine in 35 minuti
- **THEN** la voce delle card SHALL essere rossa e nominare i rimbalzi

#### Scenario: attesa voluta contro ore perse
- **GIVEN** card ferme oltre la soglia, lette con la ragione della coda della board (`queueReasonOf`)
- **THEN** un'attesa voluta (rinvio con data futura, bloccante vivo, genitore al lavoro, carico, coda che scorre) SHALL NOT contare
- **AND** piano esaurito, spesa, disco, tentativi esauriti, genitore in revisione, card senza progetto, nodo spento (anche con la corsa aperta) e catena ferma su una card in backlog SHALL contare, ciascuno con la sua causa
- **AND** l'età SHALL partire dall'ultimo ingresso in todo (evento di stato) o, per i rinvii di un nodo spento, dall'inizio della serie (`wait_since`)

### Requirement: CHECK-02 — Le prove delle automazioni sono configurazione

L'elenco delle automazioni da provare (nome, comando, giro) SHALL stare nelle impostazioni, con
default vuoto. Un comando che esce non zero o supera il suo tetto d'orologio SHALL rendere rossa
la voce delle automazioni. Senza elenco la voce SHALL essere verde e dirlo.

MISURA: test con un comando che esce 1 e uno che non finisce entro il tetto.

#### Scenario: nessuna prova dichiarata
- **GIVEN** impostazioni senza automazioni
- **THEN** la voce SHALL essere verde con «nessuna prova dichiarata»

### Requirement: CHECK-03 — Una causa nota si cura da sola, le altre aprono una card

Per ogni causa riconosciuta il giro SHALL applicare la sua cura reversibile e scriverla sulla
card o sul nodo toccato. Una causa senza cura, o una cura che non toglie il rosso al giro dopo,
SHALL aprire al massimo una card d'indagine per chiave di problema nella board scelta, entro il
tetto giornaliero. Senza board scelta SHALL NOT aprire card.

MISURA: `bun test server/services/topics-check-cures.test.ts`, una coppia di casi per cura; mutazione sulla chiave.

#### Scenario: tetto raggiunto
- **GIVEN** tetto 3 e tre card d'indagine già aperte oggi
- **THEN** il quarto problema SHALL NOT aprire una card e la riga SHALL dirlo

#### Scenario: card senza progetto
- **GIVEN** una card ferma in Todo perché non ha un progetto in cui girare
- **THEN** la Verifica SHALL contarla fra le card ferme e SHALL NOT aprire una card d'indagine: il progetto lo sceglie una persona

#### Scenario: attesa della card mentre il pavimento della macchina è attivo
- **GIVEN** una card in Todo con un motivo di coda registrato per la card, per esempio l'attesa di una macchina con uno strumento o di un pacchetto, mentre è attivo il pavimento di disco o RAM
- **THEN** la Verifica SHALL usare il motivo della card e SHALL NOT attribuirle la causa `resources`
- **AND** se il motivo è registrato dopo il campionamento, la cura SHALL rileggere la card e SHALL NOT aprire l'indagine `resources`
- **AND** una card ferma per il pavimento SHALL aprire l'indagine solo se la misura corrente conferma che il pavimento è ancora attivo

#### Scenario: la macchina è davvero a corto di memoria
- **GIVEN** una card ferma in attesa di memoria oltre la soglia
- **WHEN** il minimo di memoria libera degli ultimi 2 minuti (la lettura del freno) è sotto il pavimento del runtime, più il peso di un agente, più una riserva normale (circa 1 GB nel runtime nativo) per ogni agente al lavoro
- **THEN** la Verifica SHALL NOT aprire l'indagine `memory`, e una riga di servizio SHALL dire perché
- **AND** se la finestra di 2 minuti non è ancora piena, SHALL rimandare al giro dopo
- **AND** con memoria sopra quella linea, o non misurabile, SHALL aprirla come per ogni altra causa

#### Scenario: consegna che aspetta la CI
- **GIVEN** una card in corso con un'attesa della CI scritta che scade nel futuro
- **THEN** la Verifica SHALL NOT rimetterla in coda, parcheggiarla o aprire un'indagine
- **AND** passata la scadenza SHALL trattarla come ogni altra card

### Requirement: CHECK-04 — Una volta al giorno, gli stessi conti e una sola lettura AI

Una volta al giorno il giro SHALL ricalcolare le voci sulle 24 ore e fare una sola chiamata al
modello scelto con le firme d'errore nuove del giorno, le automazioni senza prova e le card
ferme. Il verdetto SHALL stare in una riga; un verdetto rosso SHALL aprire una card come CHECK-03.
Un modello non raggiungibile SHALL NOT fermare il giro dei 5 minuti.

MISURA: `bun test server/services/topics-check-daily.test.ts` con modello finto: una chiamata al giorno anche se il giro è chiamato due volte.

#### Scenario: firma d'errore già vista
- **GIVEN** una firma d'errore presente anche nei 7 giorni prima
- **THEN** SHALL NOT entrare nella lettura del giorno

#### Scenario: molti blocchi, nessun profilo pesante da solo
- **GIVEN** almeno 10 blocchi reali sopra 1 s nelle 24 ore, sparsi fra profili sotto soglia
- **WHEN** girano le voci di prestazione
- **THEN** SHALL uscire un solo ritrovamento `lag:stalls`


### Requirement: CHECK-05 — Una card verde non resta in review senza che nessuno la unisca

La voce delle card SHALL contare come ferma ogni card in review con i controlli verdi sul commit
consegnato, non ancora unita, senza ordine di unione e senza una domanda aperta a una persona,
passate più di `reviewStuckHours` (default 2) da quando è in review coi controlli verdi. Una
consegna che offre solo di unire SHALL NOT valere come domanda. Tutte queste card SHALL formare
un solo problema di CHECK-03.

MISURA: `bun test server/services/topics-check-green-review.test.ts`.

#### Scenario: verde da tre ore e nessuno la unisce
- **GIVEN** una card in review, controlli verdi sul commit consegnato da 3 ore, senza ordine di unione
- **THEN** la voce delle card SHALL essere rossa e dire quante card verdi aspettano l'unione

#### Scenario: in coda, o in attesa di una persona
- **GIVEN** una card verde con ordine di unione, oppure con una domanda aperta a una persona
- **THEN** SHALL NOT contare

#### Scenario: due card verdi ferme
- **GIVEN** due card verdi ferme e una board per le indagini
- **THEN** SHALL aprirsi una sola card d'indagine
