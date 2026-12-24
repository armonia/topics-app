## ADDED Requirements

### Requirement: CHAT-USAB-01 — La testata del turno dice chi, cosa, quanto ed esito

Ogni turno dell'assistente SHALL avere una testata su una riga con: l'agente (nome leggibile, mai l'id grezzo), il modello come etichetta con il nome commerciale (mai a capo, mai l'id `claude-…`), cosa è stato il turno (titolo del lavoro), la durata e l'esito. Quando lo spazio manca, ciò che non entra SHALL cadere in un ordine dichiarato e restare leggibile all'hover o al tap.

#### Scenario: Testata completa a 1440
- **GIVEN** un turno finito di Claude Code, agente «Claude Code», modello Opus 5, durato 4 minuti e 12 secondi, con 6 azioni
- **WHEN** la chat è aperta a 1440 px
- **THEN** la testata del turno mostra «Claude Code», «Opus 5», il titolo del lavoro, «4m 12s» e l'esito riuscito sulla stessa riga
- **AND** il riepilogo delle azioni resta accessibile dalla stessa testata

#### Scenario: Testata a 375 senza perdere informazioni
- **GIVEN** lo stesso turno
- **WHEN** la chat è aperta a 375 px
- **THEN** la testata non va a capo e mostra almeno agente, durata ed esito
- **AND** un tap sulla testata mostra anche modello e titolo

### Requirement: CHAT-USAB-02 — Il comando di shell sta in cima alla riga e si spiega all'hover

Una riga Shell SHALL mostrare il comando eseguito (senza il `cd` iniziale) come testo principale, monospaziato, con la descrizione dell'agente come testo secondario. All'hover o al focus sul comando SHALL aprirsi un riquadro tipo IntelliSense che spiega il programma, le opzioni riconosciute, la cartella di lavoro e il codice d'uscita.

#### Scenario: Comando visibile senza aprire la riga
- **GIVEN** una chiamata Bash con comando `rg -n "MessageHeader|turnMeta" client/src/components/Chat | head -20` e descrizione «Cerca dove nasce la testata del turno»
- **WHEN** il riepilogo delle azioni è aperto
- **THEN** la riga mostra `rg -n "MessageHeader|turnMeta" client/src/components/Chat | head -20` come testo principale
- **AND** la descrizione compare come testo secondario

#### Scenario: Spiegazione all'hover
- **GIVEN** la stessa riga
- **WHEN** il puntatore resta sul comando, o il comando riceve il focus da tastiera
- **THEN** si apre un riquadro che dice che `rg` cerca un'espressione nei file, che `-n` stampa il numero di riga, e mostra cartella di lavoro e codice d'uscita
- **AND** il riquadro si chiude con Esc o uscendo con il puntatore

### Requirement: CHAT-USAB-03 — Un percorso di file in chat ha anteprima, «apri» e «vai alla cartella»

Ogni percorso di file in una riga di strumento (Read, Edit, Write, Grep, riepilogo dei file) SHALL essere interattivo: all'hover o al focus SHALL aprire un'anteprima del contenuto con le azioni «Apri» (in una tab, FILES-USAB-01) e «Vai alla cartella» (nel file explorer). Su touch le stesse azioni SHALL essere raggiungibili con un tap.

#### Scenario: Anteprima all'hover di un Read
- **GIVEN** una riga Read su `app.ts`
- **WHEN** il puntatore resta sul percorso
- **THEN** compare l'anteprima con le prime righe di `app.ts` e i pulsanti «Apri» e «Vai alla cartella»

#### Scenario: Apri e vai alla cartella
- **GIVEN** l'anteprima aperta
- **WHEN** si sceglie «Apri»
- **THEN** `app.ts` si apre in una tab
- **WHEN** si sceglie invece «Vai alla cartella»
- **THEN** il file explorer si apre con `app.ts` selezionato

### Requirement: CHAT-USAB-04 — Il ragionamento si mostra subito, aperto, al suo posto

Il ragionamento del modello SHALL comparire nella posizione cronologica in cui è avvenuto (prima delle
azioni che ha motivato), aperto, allineato a sinistra come il resto del turno, senza un clic per
leggerlo. Il pulsante «Originale» / «Tradotto» SHALL comparire solo all'hover o al focus del
ragionamento (su touch: al tap). Oggi il ragionamento del primo turno compare dopo le 6 azioni, anche
se è venuto prima (riquadro P3).

#### Scenario: Ordine cronologico
- **GIVEN** un turno i cui blocchi sono, in ordine: ragionamento, Bash, Read, testo, sotto-agente
- **WHEN** il turno è mostrato
- **THEN** il ragionamento compare prima della riga Bash
- **AND** è aperto senza nessun clic

#### Scenario: «Originale» solo all'hover
- **GIVEN** un ragionamento tradotto
- **WHEN** il puntatore non è sul ragionamento
- **THEN** il pulsante «Originale» non è visibile
- **WHEN** il puntatore entra nel ragionamento
- **THEN** il pulsante «Originale» compare

### Requirement: CHAT-USAB-05 — La riga di stato del messaggio dice poche cose, e il consumo in quota

La riga di stato di un messaggio finito SHALL mostrare a riposo ora, durata e consumo, ciascuno con la sua icona (per il consumo il marchio di chi ha fatto il modello) e separati solo da spazio, senza hover, focus o tap, su desktop e touch. Al passaggio o al focus SHALL comparire sulla stessa riga modello, token letti, token prodotti e velocità, senza cambiare altezza né spostare niente. Un clic sui numeri SHALL aprire il dettaglio, che sul telefono è un foglio. La riga SHALL offrire la copia solo sui messaggi senza barra delle azioni (i raggruppati), dove niente altro copia.

Il consumo SHALL essere la percentuale stimata della settimana di un account; senza storico della quota SHALL essere in token; solo su una chiave API a consumo SHALL essere in valuta. L'unità SHALL sceglierla un componente solo (`UsageAmount`). La quota di un messaggio SHALL essere i punti persi dagli account in quell'ora per il suo peso diviso il peso di tutta l'ora; nell'ora in corso SHALL valere il rapporto delle ultime 24 ore. Senza letture non c'è numero: un'ora in cui nessun account Claude è stato letto, la prima dopo un buco e quella in cui un account torna letto dopo ore SHALL restare senza quota; un'ora letta senza salita SHALL usare il rapporto delle ultime 24 ore, mai zero. Un endpoint diretto a consumo SHALL NOT contare nella settimana di un account, qualunque modello serva.

#### Scenario: Riga di stato a riposo
- **GIVEN** un turno finito in 5,3s che ha preso lo 0,31% della settimana di un account
- **WHEN** il messaggio è mostrato, senza che il puntatore lo tocchi, a 1440 e a 375 di larghezza
- **THEN** la riga è alta 14 px e mostra ora, «5,3s» e «≈0,31% sett.», senza «·» e senza dollari
- **AND** a 375 nessuna voce esce dal bordo della finestra

#### Scenario: Passaggio e clic
- **GIVEN** la stessa riga, con 88k token letti di cui 87k da cache e 1,4k prodotti
- **WHEN** il puntatore ci passa sopra
- **THEN** compaiono modello, «88 k token letti», «1,4 k token prodotti», e nessuna voce a riposo si sposta
- **WHEN** si clicca sui numeri
- **THEN** il dettaglio scorpora i token freschi, quelli riletti dalla cache, quelli scritti in cache e quelli prodotti

#### Scenario: Unità del consumo
- **WHEN** la quota stimata è 0,04 · 1 · 12,34
- **THEN** la riga e il dettaglio dicono «≈0,04% sett.» · «≈1,0% sett.» · «≈12,3% sett.»
- **WHEN** è sotto 0,01
- **THEN** dicono «<0,01% sett.»
- **WHEN** il messaggio non ha storico della quota, o il modello non è di un account Claude
- **THEN** la riga conta i token, mai i dollari
- **WHEN** la chat usa una chiave API a consumo
- **THEN** la riga mostra la spesa in valuta

#### Scenario: Stessa unità ovunque
- **WHEN** un'altra superficie mostra un consumo che conosce solo a listino (azioni, card, tetti, dashboard, account, progetti)
- **THEN** lo scrive in quota coi punti per dollaro misurati sugli ultimi 7 giorni, e senza storico in token o con un trattino
- **AND** il denaro resta solo per le chiavi API a consumo, i crediti API prepagati e i server a noleggio, e un test fallisce se compare altrove
- **AND** le etichette sopra quei valori dicono quota o consumo, mai costo o spesa

#### Scenario: Le frasi scritte dal server
- **GIVEN** un tetto salvato in centesimi che ferma una card, la coda, un progetto o un sotto-agente
- **WHEN** il server scrive la frase sulla card, nell'avviso o alla chat madre
- **THEN** consumo e tetto sono in quota con lo stesso formato del client, e la soglia salvata non cambia
- **WHEN** il rapporto punti per dollaro manca
- **THEN** la frase dice i token, e senza token dice solo che il tetto è passato, mai la valuta

#### Scenario: Il rapporto punti per dollaro
- **GIVEN** uno storico della quota con salite negli ultimi 7 giorni
- **WHEN** una superficie chiede il rapporto, anche come prima richiesta dopo un avvio
- **THEN** la rotta aspetta la prima lettura e risponde i punti persi diviso il listino degli stessi 7 giorni
- **WHEN** lo storico manca, è vuoto o ha solo salite più vecchie di 7 giorni
- **THEN** risponde `null`, mai zero

#### Scenario: Le scelte del limite al telefono
- **GIVEN** il menu di un progetto a 375 px
- **THEN** le scelte del limite stanno su due righe e nessuna è troncata

#### Scenario: Un tetto si legge in quota e non si sposta da solo
- **GIVEN** un tetto salvato in centesimi e un rapporto punti per dollaro che cambia
- **WHEN** la casella mostra la quota e si esce senza scrivere
- **THEN** il tetto salvato resta identico
- **WHEN** si scrive una quota diversa
- **THEN** il tetto viene salvato in centesimi al rapporto di quel momento

#### Scenario: Senza letture la riga tace
- **GIVEN** uno storico appena nato, con le sole letture di Codex, o con le letture ferme da ore
- **WHEN** un messaggio Claude cade in un'ora non letta, o nella prima dopo il buco
- **THEN** la riga dice i token, mai «<0,01% sett.» né i punti di tutto il buco

#### Scenario: La riga da tastiera
- **WHEN** Tab porta il fuoco sui numeri della riga
- **THEN** compaiono le voci del passaggio, Invio apre il dettaglio, Esc lo chiude e il fuoco torna sui numeri

#### Scenario: Le quote di un'ora tornano
- **GIVEN** più messaggi Claude nella stessa ora, anche di chat senza transcript collegato
- **WHEN** gli account hanno perso 4 punti in quell'ora
- **THEN** le quote dei messaggi e delle altre chiamate dell'ora sommano a 4

#### Scenario: Una sola locale
- **GIVEN** l'interfaccia in italiano
- **WHEN** la riga mostra durata, token e velocità
- **THEN** ogni decimale usa il separatore della locale dell'interfaccia

#### Scenario: Velocità in tok/s
- **GIVEN** l'ultimo turno di una sessione con una velocità in tok/s
- **WHEN** si legge il title della voce
- **THEN** dice che è la risposta prodotta divisa per il tempo di generazione
- **AND** la voce è verde solo se i token vengono dall'usage del provider

### Requirement: CHAT-USAB-07 — Il sotto-agente mostra la sua linea di lavoro

Una riga di sotto-agente (Task / Agent) SHALL mostrare senza hover il tipo di agente, la descrizione, la durata, i token e l'esito, e aperta SHALL mostrare il modello e la sua linea di lavoro: le azioni in ordine cronologico, con la stessa riga delle azioni del turno principale, su una linea verticale che le lega alla riga del sotto-agente.

#### Scenario: Sotto-agente con le sue azioni
- **GIVEN** un sotto-agente Explore «Trova i test della testata», durato 1m 01s, 18 400 token, che ha fatto Grep e Read
- **WHEN** la riga è mostrata
- **THEN** si leggono «Explore», la descrizione, «1m 01s», «18,4k token» e l'esito senza hover
- **AND** aprendo la riga si vedono le azioni Grep e Read in ordine, su una linea che parte dalla riga del sotto-agente

### Requirement: CHAT-USAB-08 — Il riepilogo dei file modificati dice rispetto a cosa e cosa farne

Il riepilogo dei file toccati da un turno o da una sessione SHALL dire rispetto a cosa sono modificati (ramo o worktree e sua base, oppure l'inizio del turno), con un'etichetta leggibile al posto di un percorso temporaneo nudo, e SHALL offrire le azioni che quella base permette: vedere il diff, unire nella base, scartare.

#### Scenario: Base dichiarata in una worktree
- **GIVEN** un turno che ha modificato `app.ts` in una worktree del ramo `claude/notte` nata da `main`
- **WHEN** il riepilogo è mostrato
- **THEN** si legge «1 file su claude/notte, rispetto a main»
- **AND** ci sono le azioni «Vedi diff», «Unisci in main» e «Scarta»

#### Scenario: Base dichiarata senza worktree
- **GIVEN** un turno che ha modificato `app.ts` direttamente nella cartella del progetto
- **WHEN** il riepilogo è mostrato
- **THEN** si legge «1 file, rispetto all'inizio del turno» e l'azione «Vedi diff»

### Requirement: CHAT-USAB-09 — Il primo clic sul riepilogo delle azioni lo apre

Un clic sul riepilogo delle azioni di un turno («N azioni») SHALL aprirlo al primo colpo. Lo stato
aperto SHALL sopravvivere al ricaricamento dei dati del messaggio (lettura completa delle uscite,
aggiornamenti del turno): la bolla non si rimonta perdendo lo stato. Oggi il primo clic va perso
perché la bolla si rimonta (misurato: dopo il clic il riepilogo cliccato diventa invisibile e ne
compare uno nuovo chiuso; serve un secondo clic) (riquadro D1).

#### Scenario: Apertura al primo clic
- **GIVEN** un turno chiuso con «6 azioni» appena caricato
- **WHEN** si fa un solo clic sul riepilogo
- **THEN** il riepilogo ha `aria-expanded="true"` e le righe delle azioni sono visibili
- **AND** esiste un solo riepilogo per quel turno nel DOM visibile

### Requirement: CHAT-USAB-10 — La chat parla una lingua sola

Ogni etichetta della chat SHALL passare dall'i18n e seguire la lingua dell'interfaccia: separatore del giorno, etichetta e conteggio del ragionamento, ora relativa, token, nomi delle righe di strumento. In italiano: «Oggi», «Ragionamento (227 caratteri)», «38 min fa», «15k token», «Comando», «Sotto-agente», «Lettura», «Modifica», «Elenco».

#### Scenario: Interfaccia in italiano
- **GIVEN** l'interfaccia in italiano e un turno con ragionamento, Bash e sotto-agente
- **WHEN** la chat è mostrata
- **THEN** nessuna delle stringhe «TODAY», «Thinking», «chars», «ago», «tokens», «Sub-agent» compare nel testo visibile
- **AND** compaiono «Oggi», «Ragionamento», «caratteri», «fa», «token», «Sotto-agente»

### Requirement: CHAT-USAB-11 — Un turno ha una durata sola

La durata di un turno SHALL essere una sola grandezza con un significato dichiarato (dalla richiesta
all'ultima uscita del turno) e la stessa cifra SHALL comparire in testata, nel riepilogo e nella barra
dei metadati. Se serve mostrare anche il tempo speso negli strumenti, SHALL avere un'etichetta che lo
distingue («di cui 1m 21s in strumenti»). Oggi il riepilogo dice «1m 21s» e la barra «4m 12s» per lo
stesso turno, senza dire cosa misurano (riquadro D3).

#### Scenario: Stessa durata ovunque
- **GIVEN** un turno di 4m 12s le cui azioni sommano 1m 21s
- **WHEN** il turno è mostrato
- **THEN** testata e barra dei metadati dicono «4m 12s»
- **AND** «1m 21s», se compare, è preceduto da «in strumenti»

### Requirement: CHAT-USAB-12 — La toolbar del messaggio non copre il turno

Le azioni di un messaggio (rispondi, copia, fissa, traduci, rigenera, elimina) SHALL comparire dentro
il perimetro del messaggio a cui appartengono, allineate alla sua testata, e SHALL NOT coprire né
sovrapporsi al messaggio precedente o alla testata del turno. Oggi la toolbar fluttua nello spazio fra
il messaggio dell'utente e la testata del turno, sopra a entrambi (riquadro D4).

#### Scenario: Toolbar nel suo perimetro
- **GIVEN** un turno dell'assistente dopo un messaggio dell'utente
- **WHEN** il puntatore è sul turno
- **THEN** il rettangolo della toolbar sta dentro il rettangolo del turno
- **AND** non interseca il rettangolo del messaggio dell'utente

### Requirement: CHAT-USAB-13 — Le azioni del turno stanno su un livello solo, in ordine

Aprendo il riepilogo delle azioni di un turno, le azioni SHALL comparire in una sola lista
cronologica, senza sottogruppi annidati («3 azioni» dentro «6 azioni»). Un raggruppamento di azioni
consecutive dello stesso tipo SHALL essere permesso solo se dice cosa contiene («3 letture») ed è
allo stesso livello delle altre righe. Oggi le ultime tre azioni sono richiuse in un gruppo «3 azioni
· Edit · Shell · Todo» dentro il riepilogo (riquadro D5).

#### Scenario: Nessun gruppo annidato
- **GIVEN** un turno con 6 azioni di tipi diversi
- **WHEN** il riepilogo è aperto
- **THEN** si vedono 6 righe, una per azione, nello stesso ordine in cui sono avvenute

### Requirement: CHAT-USAB-14 — Il riepilogo dei file si apre verso il basso

La striscia dei file modificati SHALL aprirsi verso il basso: il pulsante con il conteggio resta in
cima e l'elenco compare sotto, come ogni altro elemento a fisarmonica della chat. Oggi l'elenco
compare sopra il pulsante, che scende (riquadro D6).

#### Scenario: Apertura verso il basso
- **GIVEN** la striscia «1 file» chiusa
- **WHEN** la si apre
- **THEN** il pulsante resta nella stessa posizione verticale
- **AND** l'elenco dei file compare sotto il pulsante

### Requirement: CHAT-USAB-15 — A 375 durate e costi delle righe non escono dal bordo

A 375 px le righe di strumento SHALL tenere durata e costo dentro la colonna della chat: il testo della
riga si tronca prima, durata e costo restano interi. Oggi «$0.0900» e la durata di «3 azioni» sono
tagliati dal bordo destro (riquadro D7, 375).

#### Scenario: Riga intera a 375
- **GIVEN** la riga del sotto-agente con durata «1m 01s» e costo «0,09 $»
- **WHEN** la chat è aperta a 375 px
- **THEN** «1m 01s» e «0,09 $» sono interamente dentro la larghezza della colonna

### Requirement: CHAT-USAB-16 — Il pulsante «vai in fondo» non copre il testo

Il pulsante per tornare in fondo alla chat SHALL stare sopra il composer, in una fascia che non
contiene testo leggibile, e SHALL NOT coprire righe di testo del messaggio. Oggi a 375 copre il
ragionamento a metà riga (riquadro D8, 375).

#### Scenario: Pulsante fuori dal testo
- **GIVEN** una chat più lunga dello schermo, scorsa verso l'alto, a 375 px
- **WHEN** compare il pulsante «vai in fondo»
- **THEN** il suo rettangolo non interseca il rettangolo di nessuna riga di testo visibile

### Requirement: CHAT-USAB-17 — A 375 il composer non va a capo e mostra modello e modalità

A 375 px il segnaposto del composer SHALL stare su una riga (una versione breve, es. «Messaggio…»,
con il suggerimento «@ per citare un file» solo dove entra) e la scelta del modello SHALL mostrare un
nome leggibile o un'icona con il nome completo al tap, non «Automatico…» troncato. Oggi il segnaposto
occupa due righe e il modello è troncato (riquadro D9, 375).

#### Scenario: Composer a 375
- **GIVEN** la chat aperta a 375 px
- **WHEN** il composer è vuoto
- **THEN** il segnaposto occupa una riga
- **AND** il selettore del modello non è troncato con l'ellissi

### Requirement: CHAT-USAB-18 — I numeri dicono cosa misurano

Token, cache e costi nella barra dei metadati SHALL avere un'etichetta che dice cosa contano
(«15k token in uscita», «40k letti dalla cache», «8k nuovi») e i costi SHALL usare la valuta e i
decimali della lingua (al massimo due decimali, «0,41 $»), con il dettaglio completo all'hover. Oggi
compaiono «15k tokens», «$0.0593 cache» e «$0.4100», senza dire se la cache è un costo, un risparmio o
una quantità (riquadro D10).

#### Scenario: Metadati leggibili
- **GIVEN** un turno con 48 210 token in ingresso, 40 100 dalla cache, 3 120 in uscita e costo 0,41 $
- **WHEN** la barra dei metadati è visibile
- **THEN** ogni cifra ha un'etichetta che dice cosa conta
- **AND** il costo è scritto con al massimo due decimali
