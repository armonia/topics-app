## Purpose

Gli strumenti che misurano e sorvegliano la bacheca: il banco che confronta il
lavoro dispacciato con quello fatto in chat, e il sorvegliante che dice quando
qualcosa si è incastrato.

## Background

UN BANCO CHE NON PUÒ DIVENTARE ROSSO NON MISURA NIENTE. Tre trappole, tutte
presenti: una prova che cerca l'ASSENZA di qualcosa dentro un elenco che si
accorcia da solo; un filtro che non seleziona nessun caso; e una REPLICA di
testo ricopiato da un sorgente privato, che smette di somigliare all'originale
senza che niente diventi rosso.

E UN SORVEGLIANTE CHE NON SA DIRE DI NO VIENE IGNORATO IN UN POMERIGGIO. Il
falso allarme è il difetto più probabile di un controllo proattivo, ed è quello
che nessun banco trova se si prova solo il caso che scatta.

## Requirements

### Requirement: BENCH-01 — La replica dell'envelope si àncora al sorgente VERO, e i cache-read restano fuori dal lavoro

La replica del messaggio di apertura usata dal banco è testo RICOPIATO da una
funzione privata: le sue frasi-ancora SHALL essere cercate nel SORGENTE vero. Se
l'originale cambia frase, la replica misura un messaggio che non esiste più, e il
numero di quel braccio diventa una finzione senza che niente diventi rosso.

Il conteggio del LAVORO SHALL comprendere ingresso, uscita e scrittura in
memoria, e SHALL LASCIARE FUORI le riletture dalla memoria. Sommarle «per
comodità» gonfia il totale di circa due volte e mezzo, e il confronto mente.

#### Scenario: il messaggio di apertura cambia frase
- **GIVEN** una frase-ancora non più presente nel sorgente
- **THEN** il banco SHALL fallire

#### Scenario: le riletture dalla memoria
- **GIVEN** un consumo che le comprende
- **THEN** NON SHALL entrare nel conteggio del lavoro

### Requirement: BENCH-02 — La statistica si verifica su valori calcolati A MANO

Le funzioni statistiche del confronto SHALL essere verificate contro valori
calcolati a mano, non contro sé stesse. Una mediana sbagliata o un intervallo
che si stringe da solo cambiano la CONCLUSIONE del confronto senza che nessuno se
ne accorga — ed è l'unico modo in cui un banco statistico può mentire restando
verde.

SHALL esistere un numero MINIMO di osservazioni sotto il quale una statistica di
costo NON SHALL essere dichiarata: una mediana su due campioni non è una
mediana.

Il confronto SHALL portare con sé un TIMBRO DI COMPARABILITÀ: due misure prese in
condizioni diverse non si sottraggono.

#### Scenario: troppo pochi campioni
- **GIVEN** meno osservazioni del minimo
- **THEN** la statistica NON SHALL essere dichiarata

#### Scenario: una mediana
- **GIVEN** un insieme di valori noti
- **THEN** il risultato SHALL coincidere col valore calcolato a mano

### Requirement: BENCH-03 — Le prove della matrice DEVONO poter diventare rosse

Una matrice di casi limite SHALL essere FALSIFICABILE, e le tre trappole che la
rendono un verde eterno SHALL essere pinzate da un banco proprio:

Un'asserzione che verifica l'ASSENZA di qualcosa dentro un elenco che si accorcia
da solo SHALL essere riconosciuta come tale: quando l'elenco si svuota
l'asserzione passa sempre.

Un filtro di selezione che NON seleziona NESSUN caso SHALL essere un errore, non
un successo con zero esecuzioni.

Un caso che nessuno esegue NON SHALL contare come superato.

#### Scenario: un filtro che non seleziona niente
- **GIVEN** un filtro senza corrispondenze
- **THEN** SHALL essere un errore

#### Scenario: un elenco che si è svuotato
- **GIVEN** un'asserzione di assenza su un elenco vuoto
- **THEN** NON SHALL contare come prova

### Requirement: BENCH-04 — Il confronto a bracci dichiara costo, azioni e fallimenti

Il confronto fra i modi di lavorare SHALL produrre, per ogni coppia, il COSTO
esatto e quello a fascia, le AZIONI PER CICLO, e l'elenco dei FALLIMENTI —
raccolti, non nascosti dietro una media.

L'aggregazione SHALL essere separata dalla valutazione del singolo caso: un
caso che non è stato valutato NON SHALL entrare nell'aggregato come se fosse
riuscito.

La VARIANZA fra i bracci SHALL essere letta e dichiarata: due bracci con la
stessa media e varianze diverse non sono la stessa cosa.

#### Scenario: un caso fallito
- **GIVEN** un caso che non è arrivato a termine
- **THEN** SHALL comparire fra i fallimenti, non nell'aggregato

#### Scenario: due bracci con la stessa media
- **GIVEN** varianze diverse
- **THEN** SHALL essere dichiarate

#### Scenario: un braccio di Terminal-Bench corso da solo
- **GIVEN** una cartella di risultati con il solo braccio jcode o Codex
- **THEN** l'aggregato SHALL riportare quel braccio sugli stessi compiti, senza
  inventare gli altri, e dichiarare i compiti mancanti

### Requirement: DOCTOR-01 — Per OGNI controllo, un caso che scatta E uno che NON scatta

Per OGNI controllo del sorvegliante SHALL esistere un caso che fa scattare il
rilievo E un caso che NON lo fa. La forma vale più dei singoli casi: un controllo
provato solo sul caso che scatta è un controllo che non sa dire di no, e un
sorvegliante che non sa dire di no viene ignorato in un pomeriggio.

Il caso che NON scatta SHALL essere costruito, dove è possibile, cambiando UN
SOLO campo rispetto a quello che scatta: così il banco dimostra che il rilievo
dipende DAVVERO da quel fatto e non da un dettaglio della finzione di prova.

#### Scenario: un controllo nuovo
- **GIVEN** un controllo con il solo caso positivo
- **THEN** SHALL essere considerato incompleto

#### Scenario: un campo solo di differenza
- **GIVEN** il caso negativo costruito cambiando un campo
- **THEN** il rilievo NON SHALL scattare

### Requirement: DOCTOR-02 — La sonda sa contare CINQUE e sa contare ZERO

Una sonda di anomalia SHALL essere provata su DUE istanti della stessa realtà:
quello in cui l'anomalia c'è, con il numero esatto, e quello dopo che è stata
risolta, con zero.

Una sonda che non sa tornare a ZERO è un allarme rotto: continuerebbe a suonare
su una cosa già sistemata, e verrebbe spenta. Una che non sa SALIRE al numero
giusto non è una sonda.

#### Scenario: l'anomalia risolta
- **GIVEN** lo stato dopo la correzione
- **THEN** la sonda SHALL restituire zero

#### Scenario: l'anomalia presente
- **GIVEN** lo stato in cui l'anomalia c'era
- **THEN** la sonda SHALL restituire il numero esatto

### Requirement: REVIEWPR-01 — The open-PR review command prepares prompts and fails loudly

`bun run review:open-prs` SHALL read the open pull requests with `gh`, keep a bare mirror that is only ever fetched, and write one review prompt per PR. It SHALL call the model only when `--run-haiku` is passed, and it SHALL exit non-zero when `gh`, `git`, a PR or the arguments fail.

#### Scenario: a tool fails
- **GIVEN** `gh` is missing or an argument is unknown
- **THEN** the command SHALL exit with code 1

#### Scenario: no model call by default
- **WHEN** the command runs without `--run-haiku`
- **THEN** it SHALL write the prompts and SHALL NOT call the model

### Requirement: BOARD-DEDUPE-01 — Una richiesta che ripete una card aperta viene assorbita da quella card

Creare una card con lo stesso titolo normalizzato di una card APERTA della stessa
board SHALL aggiungere un commento di servizio alla card esistente e rispondere
con l'id di quella, senza creare nulla. Una somiglianza solo parziale resta un
rifiuto con i candidati.

#### Scenario: lo stesso titolo due volte
- **WHEN** arriva una creazione con il titolo di una card aperta
- **THEN** la card esistente riceve un commento e nessuna card nuova esiste

### Requirement: BOARD-UNSTICK-01 — Una card ferma da un'ora senza un motivo leggibile ne riceve uno

Una card in coda ferma oltre la soglia, senza motivo leggibile, SHALL ricevere dal
sistema UNA nota di servizio col motivo calcolato; se la macchina assegnata non
risponde, la card SHALL tornare in coda su un'altra.

#### Scenario: la nota è una sola
- **WHEN** lo sweep gira due volte sulla stessa card ferma
- **THEN** esiste una sola nota

### Requirement: REVIEW-BUN-01 — Un check di review gira col Bun fissato dal repo, come la CI

Un check lanciato in una cartella con `.bun-version` SHALL vedere come `bun` il
binario di quella versione, se installato, messo per primo nel PATH del figlio.
Senza `.bun-version` o senza il binario il PATH SHALL restare quello del server
(il Bun globale serve gli altri progetti), e nel secondo caso una riga di log
SHALL dire che la versione manca.

#### Scenario: repo con versione fissata e binario presente
- **WHEN** un check gira in una cartella con `.bun-version` e il binario installato
- **THEN** `command -v bun` del figlio stampa quel binario

#### Scenario: nessuna versione fissata
- **WHEN** la cartella non ha `.bun-version`
- **THEN** il PATH del figlio non cambia

### Requirement: PREVIEW-DATA-01 — Ogni avvio dell'anteprima parte da un database nuovo

La cartella dati dell'anteprima di una card (`/tmp/topics-preview-<porta>/data`)
SHALL essere azzerata prima di lanciare il server, così che un database lasciato
da un'altra card su quella porta non raggiunga mai il server nuovo. Il bundle
del client nella stessa cartella radice NON è dati e SHALL restare in cache fra
un avvio e l'altro.

#### Scenario: la porta ha il database di un'altra card
- **WHEN** l'anteprima riparte su una porta la cui cartella dati contiene
  `topics.db` di un'altra card (con migration che questo ramo non ha)
- **THEN** quel file non esiste più quando il nuovo server legge la cartella

#### Scenario: il bundle resta
- **WHEN** l'anteprima riparte sulla stessa porta
- **THEN** il bundle già costruito nella cartella radice non viene toccato

### Requirement: PREVIEW-DEPS-01 — L'anteprima installa le dipendenze mancanti, root compresa

Una copia di lavoro senza `node_modules` (nata vuota o ripulita dallo svuotamento disco) deve poter avviare `preview:worktree`: il server importa dalla root, quindi si reinstalla la root prima del client, dalla cache del gestore di pacchetti.

#### Scenario: copia di lavoro nuda
- **WHEN** root e `client/` hanno un `package.json` ma nessun `node_modules`
- **THEN** l'elenco delle cartelle da installare è root poi `client/`, e si accorcia man mano che compaiono

### Requirement: GREP-GUARD-01 — Una ricerca ricorsiva su una cartella enorme viene respinta

L'hook Bash `scripts/guard-recursive-grep.ts` SHALL uscire non-zero (2) su un
`grep -r` la cui cartella supera 1 GB, indicando `memrecall`, e SHALL uscire 0
su ogni altro comando, `memrecall` incluso.

#### Scenario: grep ricorsivo sulla home
- **WHEN** il comando è `grep -r foo ~`
- **THEN** l'hook esce 2 con un messaggio che cita `memrecall`

#### Scenario: memrecall
- **WHEN** il comando è `memrecall foo`
- **THEN** l'hook esce 0

### Requirement: PREVIEW-VIEW-01 — L'anteprima mostra la vista toccata dal diff

La cattura dell'anteprima SHALL scegliere la vista da aprire dai file cambiati
(barra laterale, tab, board, chat). Se nessun file indica una vista, NON SHALL
scrivere una foto generica: dichiara che non c'è una foto pertinente.

#### Scenario: la card tocca la barra laterale
- **WHEN** il diff contiene file sotto `client/src/components/Sidebar`
- **THEN** la vista scelta è la barra laterale aperta

#### Scenario: il diff è solo server o documenti
- **WHEN** nessun file indica una vista
- **THEN** non c'è vista e l'anteprima non viene scattata

### Requirement: DESK-TOOLS-01 — Gli strumenti portati in `tools/` girano da soli e non portano dati di nessuno

Lo stimatore dei tempi, l'esportazione dello storico chiamate e i job del desk
(promemoria, agenda) SHALL stare in `tools/`, con ogni percorso e ogni account
preso dall'ambiente o da un file di configurazione, mai dal codice. Senza
configurazione l'agenda SHALL restare vuota invece di fallire.

#### Scenario: l'agenda senza fonti
- **WHEN** `desk_agenda.py` gira senza `agenda-sources.json`
- **THEN** scrive un `agenda.json` con zero eventi ed esce 0

#### Scenario: l'esportazione rifiuta un limite non numerico
- **WHEN** `export.sh` riceve un limite che non è un numero
- **THEN** esce 2 senza toccare il database

#### Scenario: la coda dei promemoria scarta le richieste non valide
- **WHEN** `reminders_act.py` trova in coda un id che non è un UUID e un `add` verso una lista sconosciuta
- **THEN** nessuna delle due arriva a `remindctl`, i file finiscono in `queue/failed` e la richiesta valida viene eseguita

### Requirement: HEAVY-REMOTE-01 — I check pesanti possono girare su un nodo remoto, con ricaduta in locale

Con `TOPICS_HEAVY_CHECK_QUEUE` impostato (modello con `{cwd}` e `{cmd}`), e2e e suite SHALL girare tramite quel comando; vuoto, tutto gira in locale. Un nodo che non risponde entro circa 30 secondi o un contatto che esce con errore SHALL far girare il check in locale. Un check fallito su un nodo che ha risposto SHALL restare fallito, senza rilancio. L'esito SHALL dire dove è girato.

#### Scenario: il contatto esce 255
- **WHEN** il comando di contatto esce 255
- **THEN** il check gira in locale e l'esito dice `local`

#### Scenario: il nodo non risponde
- **WHEN** il contatto non risponde entro il tempo breve
- **THEN** il check gira in locale entro quel tempo, non dopo il timeout del check

#### Scenario: il check fallisce sul nodo
- **WHEN** il nodo risponde e il check esce con errore
- **THEN** l'esito è fallito, `remote`, senza rilancio in locale

#### Scenario: un check mandato al nodo non aspetta la memoria del Mac
- **WHEN** la coda remota è impostata e il check è pesante
- **THEN** il check parte senza l'attesa della memoria locale; se ricade in locale, quell'attesa la paga

#### Scenario: un check remoto non abbassa la riserva della card
- **WHEN** un giro ha un check girato sul nodo
- **THEN** il picco del giro non viene registrato e la riserva resta quella misurata in locale

#### Scenario: una card i cui check pesanti vanno al nodo non si prezza come locale
- **WHEN** la coda remota è impostata e ogni check della board è una prova della CI o un check pesante mandato al nodo
- **THEN** la card è leggera e paga l'agente, non il listino dei check locali; una card segnata pesante paga sempre il listino

### Requirement: PERSON-COPY-01 — I commenti di sistema per le persone non portano hash, path, ore ISO né nomi di tool

I testi che il sistema scrive nel thread di una card per una persona dicono cosa è cambiato e cosa serve, in parole; gli identificativi restano nei campi del commento, non nella frase.

#### Scenario: un testo per persone con un hash, un path, un'ora ISO o un tool tra apici è rifiutato dal test
- **WHEN** un template di commento di sistema produce un testo con un hash esadecimale, un path assoluto, un'ora ISO o un nome di tool tra apici inversi
- **THEN** il test sui template inventariati fallisce

### Requirement: HEAVY-REMOTE-02 — Il contatto del check remoto può usare un comando leggero a parte

Con `TOPICS_HEAVY_CHECK_PROBE` impostato, il contatto SHALL usare quel comando invece del modello della coda; il comando vero resta quello del modello. Vuoto, il contatto resta quello di oggi.

#### Scenario: il comando vero è lento a partire
- **WHEN** il comando leggero risponde e il modello della coda impiegherebbe più del tempo di contatto a partire
- **THEN** il check pesante gira sul nodo e l'esito dice `remote`

### Requirement: CI-DYNAMIC-01 — Il secondo server della CI nasce con la coda lunga, dentro un budget mensile rigido

Il secondo server della CI SHALL essere creato solo quando l'attesa più lunga in coda di merge supera la soglia (45 minuti) o le PR in coda sono almeno `CI_DYNAMIC_QUEUE_DEPTH` (4), cancellato a coda vuota solo quando l'ora già pagata sta per finire, mai affiancato a un altro. Un solo budget mensile per i server a richiesta; la quota del giorno è il budget rimasto diviso i giorni che mancano, mai oltre il doppio della media, e il non speso passa ai giorni dopo. Ogni ora iniziata si conta intera, dal campo `created` e dal prezzo del tipo creato davvero, e le somme stanno in Hetzner, non in un file. Il tetto è rigido: si crea solo se un'altra ora sta nel mese e nel giorno, e un server acceso si cancella prima dell'ora che non ci starebbe. Quando l'ora successiva non ci sta, negli ultimi `CI_DYNAMIC_DRAIN_MIN` minuti (35) dell'ora pagata i suoi runner perdono le etichette: finiscono i lavori presi e non ne ricevono di nuovi, e la cancellazione resta allo stesso orario. Se il tipo preferito non è disponibile si prova il successivo. Alla cancellazione i runner si deregistrano e un errore avvisa. I runner hanno un prefisso proprio. Token, location, tipi e prezzi vengono dalla configurazione.

#### Scenario: attesa sotto e sopra soglia
- **WHEN** l'attesa più lunga è sotto, poi sopra la soglia
- **THEN** il server è creato solo nel secondo caso

#### Scenario: coda lunga
- **WHEN** 4 PR sono appena entrate in coda, poi solo 3
- **THEN** il server è creato subito solo nel primo caso, e mai oltre il budget

#### Scenario: coda vuota dentro l'ora pagata
- **WHEN** la coda si svuota con l'ora appena iniziata, poi l'ora sta per finire
- **THEN** il server resta nel primo caso e si cancella nel secondo

#### Scenario: tetto rigido e server già presente
- **WHEN** un'altra ora non sta nel budget del mese o nella quota del giorno, oppure un server esiste già
- **THEN** non si crea nulla; un server acceso si cancella prima dell'ora che non ci sta

#### Scenario: drenaggio prima dell'ultima ora
- **WHEN** l'ora successiva non ci sta e mancano 40, poi 30, poi 5 minuti alla fine di quella pagata
- **THEN** a 40 il server prende lavori, a 30 (e a ogni giro dopo) i suoi runner restano senza etichette e il server resta acceso, a 5 si cancella; il log dice motivo, minuti che mancano e lavori ancora in corso, e alla creazione dice fino a che ora prenderà lavori

#### Scenario: ripiego e cancellazione
- **WHEN** il tipo preferito non è disponibile, poi la coda si svuota e l'ora pagata sta per finire
- **THEN** si usa il tipo successivo col suo prezzo, e alla cancellazione si registra la spesa prima e si deregistrano i runner

#### Scenario: 403 resource_limit_exceeded
- **WHEN** Hetzner risponde 403 `resource_limit_exceeded` alla creazione (il progetto è al suo limite di server o di core)
- **THEN** il giro SHALL registrare l'avviso, scrivere nel file di stato (`CI_DYNAMIC_STATE_FILE`) lo stato `limit_reached` con motivo e ora, e finire con exit 0 senza eccezione; gli altri errori di creazione (500, 503, 401, 403 diverso) restano errori
- **WHEN** una creazione successiva riesce
- **THEN** il file di stato SHALL tornare a `ok`

#### Scenario: finestra di spegnimento, cancellazione fallita, runner e prezzi
- **WHEN** il giro dello scheduler è più lento del previsto, una cancellazione fallisce, un runner col prefisso è online, o nessun runner entra entro 30 minuti
- **THEN** la finestra segue il ritmo reale dei giri; il server resta nel conto finché Hetzner non lo conferma cancellato e si riprova; si deregistrano solo i runner offline col prefisso; senza runner online il server si cancella e si avvisa; i prezzi sono lordi con IPv4 da GET /pricing e lo scheduler vive su una macchina sempre accesa
