## Purpose

Le sessioni che vivono FUORI da Topics — Claude Code, Codex, jcode aperti a mano
in un terminale — trovate sul disco, censite, e adottabili dentro una chat senza
che chi le ha aperte debba ricominciare.

## Background

TRE PROVIDER, TRE MODI DI MENTIRE SU «È VIVA». Ognuno tiene le proprie sessioni
in un posto diverso e in un formato diverso, e il segnale di attività di ciascuno
è sbagliato in un modo tutto suo:

- il primo scrive in append su un file per sessione, e lì l'istante di ultima
  modifica del file È l'ultima attività — su ogni sessione recente lo scarto fra
  quell'istante e l'ultimo evento scritto dentro è zero;
- il secondo chiude i turni con un evento esplicito, quindi «il file è fresco»
  non basta: chiudere un turno e restare fermi conterebbe come «al lavoro» per un
  quarto d'ora;
- il terzo non tocca affatto il file mentre lavora. Misurato il 23/08: 1.375
  sessioni su disco, ZERO modificate negli ultimi quindici minuti, mentre sette
  processi erano vivi e uno stava macinando.

Ogni provider ha quindi il proprio criterio, e nessuno dei tre può prendere in
prestito quello di un altro.

## Requirements

### Requirement: EXTSESS-01 — Il censimento costa poco, e non legge quello che non gli serve

Il censimento SHALL rifiutare un file più vecchio della finestra PRIMA di
leggerlo, sulla base del solo istante di modifica. È ciò che tiene il costo basso
su un archivio di centinaia di conversazioni.

Delle sessioni recenti SHALL essere letta la CODA, non tutto il file: i campi che
servono stanno in fondo, e il resto è trascritto.

La testa letta SHALL essere abbastanza grande da contenere il blocco iniziale
INTERO. Con una testa troppo corta quel blocco arriva troncato e **ogni** sessione
di quel provider sparisce dal censimento SENZA nessun errore — un censimento
vuoto e un provider assente si assomigliano troppo.

Una riga corrotta, un file a metà scrittura, un file vuoto o una cartella che non
esiste NON SHALL far cadere lo scanner: il risultato SHALL essere zero sessioni,
mai un'eccezione. Un file parziale NON SHALL portarsi via le altre sessioni.

Un file che non è un trascritto NON SHALL essere letto.

La data della CARTELLA che contiene un file NON SHALL essere usata come data del
file: l'istante di modifica di una cartella non si muove quando un file dentro
viene riscritto, e una sessione aperta giorni fa e scritta oggi resta archiviata
sotto il giorno in cui è nata.

Il numero di sessioni lette SHALL avere un tetto.

#### Scenario: un file oltre la finestra
- **GIVEN** un trascritto più vecchio della finestra
- **THEN** SHALL essere saltato senza essere letto

#### Scenario: una cartella datata giorni prima
- **GIVEN** una sessione scritta oggi ma archiviata sotto una data vecchia
- **THEN** SHALL essere trovata

### Requirement: EXTSESS-02 — «Al lavoro» si decide col criterio di QUEL provider

Lo stato di una sessione SHALL essere deciso col segnale che quel provider
produce davvero, e i criteri NON SHALL essere condivisi fra provider.

Dove il file cresce mentre si lavora, l'istante di modifica SHALL bastare.

Dove esiste un evento di FINE TURNO, quell'evento SHALL avere la precedenza sulla
freschezza del file: un turno chiuso è fermo, anche se il file è appena stato
toccato.

Dove il file NON si muove durante il lavoro, lo stato SHALL richiedere che il
processo risponda ANCORA, che il provider dichiari la sessione attiva, e che ci
sia stato movimento recente — tutte e tre. Il processo da solo NON basta, perché
quel server è CONDIVISO fra sessioni: un identificativo di processo vivo le
farebbe risultare tutte al lavoro.

La verifica che un processo esista SHALL distinguere «non esiste» da «esiste e
non è mio»: il secondo conta come VIVO.

Una sessione vecchia ma dentro la finestra SHALL essere riportata come FERMA, mai
come assente: «vecchia» e «non c'è» sono due risposte diverse.

Le sessioni SHALL essere ordinate dalla più recente.

#### Scenario: turno chiuso, file fresco
- **GIVEN** una sessione il cui ultimo evento dichiara il turno concluso
- **THEN** NON SHALL risultare al lavoro

#### Scenario: processo di un altro utente
- **GIVEN** un processo che esiste ma appartiene a un altro utente
- **THEN** SHALL contare come vivo

### Requirement: EXTSESS-03 — Attribuire un progetto senza inventarlo, e senza rubarsi le sessioni

La cartella di lavoro di una sessione SHALL essere presa dall'ULTIMA riga che la
dichiara, non dalla prima: chi cambia cartella durante la sessione renderebbe
stantia quella iniziale.

L'attribuzione a un progetto SHALL scegliere la radice PIÙ LUNGA che contiene
quella cartella, e SHALL essere un confronto per SEGMENTI di percorso: una
cartella che condivide solo un prefisso di NOME non è dentro l'altra.

Una sessione la cui cartella non sta in nessun progetto noto SHALL essere
comunque RIPORTATA, senza progetto. Sparire è peggio che comparire senza
etichetta.

Una sessione senza cartella di lavoro SHALL essere SALTATA invece che attribuita
a una cartella inventata.

Le sessioni che Topics possiede già NON SHALL comparire fra quelle esterne, e
l'appartenenza SHALL essere riconosciuta per DUE vie: l'elenco delle sessioni
note, e la posizione sotto la radice delle cartelle di lavoro degli agenti — un
elenco perso non deve trasformare un agente in un estraneo. Una sessione di
terminale nuda su un checkout vero NON SHALL essere scambiata per nostra.

Il trascritto di un SOTTO-AGENTE NON SHALL contare come una sessione propria.

Lo stesso identificativo visto da due provider SHALL contare UNA volta sola, e un
provider che fallisce NON SHALL spegnere il censimento degli altri.

#### Scenario: due cartelle con un prefisso di nome in comune
- **GIVEN** una sessione in una cartella che condivide solo l'inizio del nome con un progetto
- **THEN** NON SHALL essere attribuita a quel progetto

#### Scenario: un provider che esplode
- **GIVEN** uno dei provider che solleva un errore
- **THEN** gli altri SHALL essere censiti lo stesso

### Requirement: EXTSESS-04 — Adottare una sessione la lega, ne importa la storia, e la chat resta VIVA

Adottare una sessione esterna SHALL legare il topic al progetto giusto e
IMPORTARNE la storia — messaggi e chiamate di attrezzi. Ripetere l'adozione NON
SHALL produrre doppioni.

Dopo l'adozione la chat NON SHALL essere una fotografia: i turni scritti nel
terminale sulla stessa sessione SHALL comparire in Topics. Il trascritto veniva
letto UNA volta e mai più, e la chat adottata restava ferma per sempre.

Quando il provider RIPARTE su un file NUOVO — ricopiandoci dentro la storia — la
chat adottata SHALL seguire il file nuovo. Il file vecchio non cresce più: chi
resta agganciato a quello smette di ricevere qualunque cosa, e la storia
ricopiata NON SHALL essere consegnata due volte.

Il passaggio che marca fermo un trascritto SHALL guardare solo quelli che NON si
muovono.

#### Scenario: un turno scritto nel terminale
- **GIVEN** una sessione adottata e un turno scritto fuori da Topics
- **THEN** SHALL comparire nella chat

#### Scenario: la sessione riparte su un file nuovo
- **GIVEN** una ripresa che forka il trascritto in un file nuovo
- **THEN** la chat SHALL seguire il file nuovo, senza raddoppiare la storia

### Requirement: EXTSESS-05 — Il censimento degli orfani non uccide nessuno, ed è generoso di proposito

Il censimento delle sessioni non più raggiungibili SHALL essere PURO: SHALL dire
chi SAREBBE orfano e NON SHALL agire. «Non referenziata» è un giudizio che
attraversa quattro strutture diverse, e chi agisce su un giudizio sbagliato
chiude una sessione che qualcuno stava usando.

L'ordine dei controlli SHALL mettere per primo ciò che è vero ADESSO — qualcuno
attaccato — e dopo ciò che potrebbe essere stantio. Una sessione appena aperta e
non ancora scritta nello stato dell'interfaccia SHALL essere salvata dal primo
controllo.

Un SOTTO-AGENTE NON SHALL mai essere un orfano: ha un padre, non una scheda.

Il riconoscimento di un identificativo dentro uno stato salvato SHALL essere
GENEROSO. I due errori non si equivalgono: un identificativo trovato per caso fa
risparmiare una sessione che forse era orfana, uno non trovato ne fa chiudere una
viva.

Zero orfani e zero sessioni esaminate SHALL essere distinguibili: «nessuna
orfana» e «non ho guardato» non sono la stessa risposta.

Un valore illeggibile SHALL dare nessun identificativo, mai un'eccezione.

#### Scenario: sessione attaccata ma non nello stato salvato
- **GIVEN** una sessione con qualcuno attaccato e assente dallo stato dell'interfaccia
- **THEN** NON SHALL essere dichiarata orfana

#### Scenario: nessuna sessione viva
- **GIVEN** nessuna sessione da esaminare
- **THEN** il risultato SHALL dire che zero sono state esaminate

### Requirement: EXTSESS-06 — Il livello di autonomia si scrive alla NASCITA, e un livello storto non concede niente

Un topic creato per farci lavorare un agente SHALL nascere con il proprio livello
di autonomia SCRITTO ESPLICITAMENTE, mai lasciato al ripiego della persistenza.
Correggere il livello DOPO non salva una sessione già viva: il processo figlio
nasce col regime che aveva in quel momento e ci resta fino alla propria morte.

La scrittura NON SHALL essere condizionata alla presenza di un'opzione: senza
opzione non scriveva niente e il livello cadeva su quello che ferma gli agenti,
bruciando i turni. Un chiamante SHALL comunque poter imporre un livello diverso.

Una chat UMANA NON SHALL ereditare quell'autonomia: resta il default interattivo.

Un topic creato senza rubare il fuoco NON SHALL annunciare un cambio di sessione,
e quando invece il fuoco si sposta l'ordine degli annunci SHALL essere prima la
creazione e poi lo spostamento — o l'interfaccia mette a fuoco una scheda che non
ha ancora.

Il passaggio a un topic ARCHIVIATO o INESISTENTE SHALL essere rifiutato con un
motivo distinto per i due casi.

Riconoscere una sessione come «libera» SHALL richiedere un livello NOTO: un
livello assente, vuoto o scritto storto NON SHALL mai valere come libero. Un
errore di battitura non deve poter concedere un permesso da solo.

Liberare una sessione SHALL scrivere il livello, salvarlo e ANNUNCIARLO — un
regime cambiato di nascosto lascia il selettore a schermo a dire il falso — e
SHALL toccare SOLO la sessione che l'ha chiesto. Su una sessione già libera SHALL
essere idempotente e NON SHALL fingere un cambio che non c'è stato. Senza topic
SHALL rispondere che non c'è nulla da cambiare: dire «fatto» sarebbe peggio di un
errore.

#### Scenario: un livello scritto storto
- **GIVEN** un livello di autonomia che assomiglia a quello libero ma non lo è
- **THEN** NON SHALL valere come libero

#### Scenario: liberare una sessione già libera
- **GIVEN** una sessione già al livello libero
- **THEN** NON SHALL essere salvata né annunciata di nuovo

### Requirement: EXTSESS-07 — Il trascritto si trova dove il provider lo scrive, e la ripresa può FORKARE

Il trascritto di una sessione SHALL essere localizzato costruendo il percorso
esattamente come lo costruisce il provider: OGNI carattere non alfanumerico della
cartella di lavoro SHALL diventare un separatore, uno per carattere. Non solo la
barra e il punto — anche il trattino basso, che la cartella temporanea di questo
sistema contiene: trascurarlo faceva leggere ZERO sessioni.

Cifre e maiuscole SHALL sopravvivere intatte.

Il trascritto è il registro DUREVOLE di una sessione: sopravvive al riavvio e
vive più a lungo della riga che la descrive. Quindi «questa sessione dormiente si
può ancora riprendere?» SHALL ridursi a «il suo trascritto esiste?».

Una sessione APPENA nata il cui trascritto non è ancora stato scritto SHALL
essere TENUTA: esiste una finestra di grazia, o si cancella ciò che sta per
nascere. Senza identificativo o senza cartella di lavoro la domanda è
indecidibile e la riga SHALL essere TENUTA.

**La ripresa può FORKARE.** Il provider può aprire un file NUOVO, ricopiarci
dentro la storia del precedente e proseguire lì: il vecchio smette di crescere e
chi lo segue resta fermo per sempre.

Il riaggancio SHALL avvenire sui DATI, non su una convenzione di nomi: il figlio
copia le righe del padre con i loro identificativi, quindi «il file che continua
questa sessione» è un trascritto PIÙ RECENTE, nella stessa cartella, che contiene
gli identificativi già consumati. Il punto in cui la copia finisce è il punto da
cui riprendere.

SHALL essere IGNORATO: un trascritto estraneo anche se è il più recente della
cartella; un file PIÙ VECCHIO anche se condivide gli identificativi; un
trascritto già seguito da un altro topic. Fra due candidati SHALL vincere quello
che ricopia DI PIÙ.

SHALL essere contato solo ciò che sta DENTRO i byte già consumati, e la riga
parziale in coda NON SHALL entrare nel punto di ripresa. Senza byte consumati non
c'è storia nota e NON SHALL essere agganciato niente; con il trascritto corrente
sparito NON SHALL essere indovinato niente.

La lettura SHALL FERMARSI dopo una lunga corsa di righe sconosciute — è
divergenza, non copia — e i candidati troppo grandi da scandire SHALL essere
scartati. Un candidato già rifiutato e non modificato NON SHALL essere
riesaminato.

#### Scenario: il trattino basso nel percorso
- **GIVEN** una cartella di lavoro che contiene un trattino basso
- **THEN** SHALL essere codificato come tutti gli altri caratteri non alfanumerici

#### Scenario: due candidati per la ripresa
- **GIVEN** due trascritti più recenti che ricopiano quantità diverse di storia
- **THEN** SHALL essere scelto quello che ricopia di più

### Requirement: EXTSESS-08 — La storia importata rimette insieme domanda, risposta e attrezzo

L'importazione della storia di una sessione adottata SHALL ricostruire i turni di
entrambe le parti, il ragionamento, e le chiamate di attrezzo CON il loro
risultato riappaiato.

Il riappaiamento SHALL funzionare anche quando chiamata e risultato cadono in
BLOCCHI DI LETTURA DIVERSI: il trascritto si legge a pezzi, e un attrezzo la cui
risposta arriva nel pezzo successivo resterebbe altrimenti senza esito per
sempre. Un risultato in ERRORE SHALL essere marcato tale, anche fra un blocco e
l'altro.

SHALL essere SCARTATO ciò che non è conversazione: le diramazioni dei
sotto-agenti, le righe di servizio, i tipi non riconosciuti e le righe vuote. Un
turno vuoto NON SHALL produrre una riga.

La catena dei messaggi SHALL partire dal punto indicato da chi importa; senza
indicazione il primo messaggio SHALL essere una radice.

La lettura SHALL essere PURA — testo in, righe fuori — così da essere verificabile
senza toccare il disco.

#### Scenario: attrezzo e risultato in blocchi diversi
- **GIVEN** una chiamata di attrezzo in un blocco e il suo risultato in quello dopo
- **THEN** SHALL essere riappaiati

#### Scenario: una diramazione di sotto-agente
- **GIVEN** righe appartenenti a una diramazione
- **THEN** NON SHALL entrare nella storia della chat

### Requirement: EXTSESS-09 — Una sessione adottata continua con i permessi che aveva

Adottando una sessione nata fuori da Topics, la topic nuova SHALL prendere il
livello di autonomia che corrisponde all'ultima modalità di permessi scritta nel
trascritto: `plan` → chiedi prima, `acceptEdits` → applica da sé,
`bypassPermissions` e `auto` → libera. Una modalità assente o sconosciuta SHALL
lasciare il default. Anche il messaggio automatico con cui la CLI apre un turno
da sola (`origin.kind = task-notification`) NON SHALL diventare un messaggio
dell'utente nella storia importata.

> **Perché.** Il 23/09 la sessione OpenBrowser, che nell'app desktop girava in
> `auto` e `bypassPermissions`, è stata adottata col default `auto-apply`: il suo
> primo `Bash` è rimasto fermo quattro minuti su un pannello di permesso che
> nessuno guardava, e la notifica di un task in background compariva come
> scritta da Attilio.

#### Scenario: sessione desktop in auto
- **GIVEN** un trascritto la cui ultima modalità è `auto`
- **WHEN** la sessione viene adottata
- **THEN** la topic nasce con autonomia `yolo` e il primo comando non chiede permesso

#### Scenario: nessuna modalità nel trascritto
- **THEN** la topic prende il default

### Requirement: CODEXSESS-01 — La sessione esterna si riconosce per CARTELLA e per ISTANTE, non a caso

La scoperta SHALL restituire NIENTE quando la radice delle sessioni non esiste.

SHALL corrispondere una sessione fresca per CARTELLA DI LAVORO, restituendone
l'identificativo, e SHALL IGNORARE quelle di una cartella diversa.

SHALL ignorare quelle scritte PRIMA dell'accensione, oltre uno scarto tollerato,
e SHALL tollerare un piccolo scarto NEGATIVO di orologio — un file marcato appena
prima è ancora nostro.

SHALL saltare le sessioni dei SOTTO-agenti e quelle di un'origine diversa da
quella attesa: sono sessioni vere di qualcun altro, e adottarle significa
mostrare la conversazione sbagliata.

Fra più candidate SHALL essere scelta la PIÙ NUOVA.

L'esistenza di una sessione SHALL essere vera quando un file con quel suffisso
c'è, e falsa per un identificativo sconosciuto e per uno vuoto.

#### Scenario: una sessione di un sottoagente
- **GIVEN** una registrazione marcata come sottoagente
- **THEN** SHALL essere saltata

#### Scenario: un file marcato appena prima dell'accensione
- **GIVEN** un piccolo scarto negativo di orologio
- **THEN** SHALL essere accettato

### Requirement: EXTPROXY-01 — Le sessioni aperte FUORI da Topics passano dal proxy di Topics, e se il motore degli account tace la app non resta senza rete

Con `TOPICS_EXTERNAL_PROXY_PORT` impostata il server SHALL aprire un listener
dedicato su 127.0.0.1 (mai la porta principale) che fa da proxy CONNECT per la app
Claude desktop, riavviata con `HTTPS_PROXY` e `NODE_EXTRA_CA_CERTS`. Senza la
variabile NON SHALL ascoltare niente.

`POST /v1/messages` e `/v1/messages/count_tokens` di api.anthropic.com SHALL andare
all'indirizzo che usa il motore nativo (`anthropicMessagesUrl`, quindi al motore
degli account), con corpo e intestazioni intatti; ogni altro percorso SHALL andare
ad Anthropic com'è, e ogni altro host SHALL passare in tunnel di byte senza essere
aperto. Le risposte, SSE comprese, SHALL arrivare a pezzi, nell'ordine in cui il
motore le scrive.

Un CONNECT verso questa macchina o verso reti locali SHALL essere rifiutato con 403
e non SHALL aprire alcuna connessione: loopback (127.0.0.0/8, ::1, `localhost` e
`*.localhost`; la porta principale di Topics si fida del loopback), indirizzi
privati (10/8, 172.16/12, 192.168/16, fc00::/7), link-local (169.254/16, fe80::/10),
la rete di Tailscale (100.64/10, fd7a:115c:a1e0::/48, nomi `*.ts.net`) e `0.0.0.0`,
anche nella forma IPv4-mappata, e ogni indirizzo assegnato a un'interfaccia di
questa macchina in quel momento. Un nome SHALL essere controllato su ciò che
RISOLVE, e la connessione SHALL aprirsi proprio su quella risposta.

Una richiesta di upgrade WebSocket verso api.anthropic.com SHALL ricevere il 101
solo se la stretta di mano con Anthropic è riuscita (altrimenti 502), e i messaggi,
testo e binari, SHALL passare nei due sensi. Un client che legge piano NON SHALL
perdere messaggi: il relay li trattiene fino a un tetto per connessione (64 MB,
SOLO nel verso Anthropic -> client), oltre il quale chiude con 1013 (1011 verso
Anthropic), mai con un buco nel mezzo.

Limiti del relay WebSocket: al massimo 16 relay aperti insieme, il 17o upgrade
SHALL ricevere 503 prima ancora di interpellare Anthropic, e il posto SHALL
tornare libero alla chiusura (o a un handshake fallito); un messaggio dal client
oltre 16 MB SHALL essere rifiutato con la chiusura 1009 e NON SHALL essere
inoltrato. Nel verso client -> Anthropic NON esiste un tetto in byte, ed è un
limite noto e non una scelta: il WebSocket client di Bun dà `bufferedAmount`
sempre 0 e non ha né evento di svuotamento né pausa, quindi il relay non può
sapere quanto sta in coda, e nemmeno il socket del client può essere messo in
pausa. La memoria di un relay è quindi al più 16 MB per ogni messaggio in volo,
SENZA tetto sul loro numero: la contiene solo chi può farlo (un processo di
questa macchina, perché il listener sta solo su 127.0.0.1), e al massimo 16
connessioni alla volta, ciascuna una sessione vera verso Anthropic. Un tetto
vero chiede un segnale di svuotamento dal runtime.

Il listener del proxy SHALL essere legato solo a 127.0.0.1: nessun altro
indirizzo di questa macchina (LAN, Tailscale) SHALL accettare una connessione
sulla sua porta, e l'indirizzo non è configurabile.
Il codice di chiusura SHALL passare uguale nei due sensi, con la reason dove il
socket la porta; una chiusura anomala di Anthropic (1006) SHALL arrivare al client
come 1011, mai come 1000, e un client sparito senza chiusura SHALL essere un
abbandono anche per Anthropic.

La sonda `/health` del motore NON SHALL seguire i redirect.

FAIL-OPEN: se il motore rifiuta la connessione, la chiude prima di rispondere, o
non dà intestazioni entro la soglia E ANCHE il suo `/health` tace, la richiesta
SHALL andare ad Anthropic con le intestazioni originali. Una risposta lenta con
`/health` vivo NON è un guasto e NON SHALL partire due volte. I log NON SHALL
contenere corpi, intestazioni, token, query né UUID.

La CA SHALL stare nella cartella di Topics (`~/.topics`, mai nel checkout; 0700, chiavi 0600), vincolata a
`api.anthropic.com`; host, porta e percorso della CA SHALL essere scritti in
`external-proxy.json` nella stessa cartella (accanto a `daemon-state.json`) e tolti allo spegnimento.

#### Scenario: il motore è giù
- **GIVEN** il motore non risponde
- **THEN** la richiesta SHALL andare ad Anthropic e il guasto SHALL essere annotato

#### Scenario: il motore è lento ma vivo
- **GIVEN** una risposta che tarda e un `/health` che risponde
- **THEN** SHALL essere attesa, senza un secondo invio

#### Scenario: un CONNECT verso il loopback
- **GIVEN** un CONNECT verso `127.0.0.1`, `localhost` o un indirizzo privato
- **THEN** SHALL rispondere 403 e non aprire niente

#### Scenario: un upgrade WebSocket
- **GIVEN** una richiesta di upgrade verso api.anthropic.com
- **THEN** SHALL passare il 101 di Anthropic, con il sottoprotocollo scelto da lei, e i messaggi nei due sensi

#### Scenario: un client lento
- **GIVEN** un client che smette di leggere per 4 secondi mentre Anthropic manda 160 messaggi da 256 KB
- **THEN** SHALL ricevere tutti e 160, in ordine

#### Scenario: un messaggio troppo grande
- **GIVEN** un messaggio dal client di 16 MB e poi uno di 16 MB più un byte
- **THEN** il primo SHALL arrivare ad Anthropic, il secondo SHALL chiudere la connessione con 1009 senza essere inoltrato

#### Scenario: troppi relay insieme
- **GIVEN** 16 relay WebSocket aperti
- **THEN** il 17o upgrade SHALL ricevere 503 senza che Anthropic sia interpellato, e dopo la chiusura di uno un nuovo upgrade SHALL riuscire

#### Scenario: il listener è solo sul loopback
- **GIVEN** il proxy acceso
- **THEN** una connessione alla sua porta da un altro indirizzo di questa macchina NON SHALL riuscire

#### Scenario: un CONNECT verso la tailnet
- **GIVEN** un CONNECT verso un indirizzo 100.64/10 o verso un nome `*.ts.net`
- **THEN** SHALL rispondere 403 e non aprire niente

### Requirement: TITLE-02 — Anche l'altro agente deriva il titolo dal messaggio VERO

Il titolo SHALL preferire l'ULTIMO messaggio pulito della persona — è il turno
corrente — e ripiegare sul primo quando ce n'è uno solo.

SHALL essere usata la forma di EVENTO e non la rappresentazione alternativa dello
stesso contenuto: sono due copie della stessa cosa e sceglierne una a caso
produce titoli diversi a parità di sessione.

La marcatura dell'ospite SHALL essere SALTATA, e il primo messaggio VERO SHALL
vincere su una marcatura che lo precede.

Gli spazi SHALL essere collassati e il titolo tagliato alla lunghezza dichiarata.
Registrazioni di soli metadati o inutilizzabili SHALL dare NIENTE, e le righe
malformate SHALL essere ignorate senza impedire di trovare un titolo.

La derivazione INCREMENTALE SHALL aggiornare il titolo su un messaggio aggiunto;
una riga finale non terminata SHALL essere usata in modo opportunistico e non
consumata; un file rimpicciolito SHALL essere riletto da zero; e un file assente
SHALL dare NIENTE.

#### Scenario: la rappresentazione alternativa
- **GIVEN** lo stesso contenuto in due forme
- **THEN** SHALL essere usata quella di evento

#### Scenario: un file ruotato
- **GIVEN** un file diventato più corto
- **THEN** SHALL essere riletto da zero

### Requirement: LIVETERM-01 — Ogni terminale acceso sul Mac si vede, si legge e si scrive dalla pagina Sistema

La pagina «Sistema» delle Impostazioni, a un clic dal menu utente, SHALL avere la parte «Terminali
vivi». SHALL elencare le PTY di Topics, i pane tmux e le tab di Terminal.app, un gruppo per origine.
Una sessione di Topics SHALL potersi aprire nella sua tab; ogni terminale SHALL aprire sul posto il
suo schermo attuale e un campo da cui scriverci, con Invio. L'elenco NON SHALL interrogare il server
mentre non è a schermo. Sul telefono SHALL essere raggiungibile senza pressione lunga.

#### Scenario: rispondere a un terminale tmux

- **GIVEN** una sessione tmux accesa sul Mac
- **WHEN** apro Sistema → «Terminali vivi», scelgo il suo pane e scrivo `echo ciao` con Invio
- **THEN** tmux esegue il comando e lo schermo nella pagina mostra `ciao`

### Requirement: LIVETERM-02 — L'elenco dei terminali non è un'opzione

La parte «Terminali vivi» SHALL esserci sempre: non costa niente finché non è a schermo, e l'opzione
che la accendeva nei menu è uscita con quei menu. Un valore salvato di quell'opzione NON SHALL avere
effetto e NON SHALL tornare al server.

#### Scenario: chi l'aveva spenta

- **GIVEN** un'installazione che aveva spento «Mostra i terminali vivi»
- **WHEN** apro la pagina Sistema
- **THEN** «Terminali vivi» c'è, e la pagina «Colonna e tab» non ha quell'interruttore

### Requirement: LIVETERM-03 — Gli agenti pilotano gli stessi terminali

`GET /api/live-terminals`, `GET /api/live-terminals/:id/screen` e `POST /api/live-terminals/:id/send`
SHALL esporre gli stessi terminali della tendina, e gli strumenti MCP `session_list`,
`session_read`, `session_send` SHALL usarli. Un id che non ha la forma della sua sorgente NON SHALL
raggiungere tmux né osascript. Un `tell application "Terminal"` NON SHALL partire se Terminal non è
già aperto. Un terminale che c'è ma non accetta quell'invio (Terminal.app senza Invio) SHALL rispondere
422 con il motivo: il 404 dice «sparito», e lì il terminale c'è.

#### Scenario: un id storto

- **WHEN** un client scrive a `tmux:-t`
- **THEN** la risposta è 404 e tmux non viene chiamato

#### Scenario: un terminale che c'è ma rifiuta l'invio

- **GIVEN** una tab di Terminal.app aperta
- **WHEN** un client scrive `ciao` senza Invio a `terminal:<tty>`
- **THEN** la risposta è 422 con il motivo, e non 404

### Requirement: TAILMEM-01 — La coda di un transcript si legge a finestre, mai tutta insieme

Il tracker delle sessioni SHALL leggere la coda di un transcript a finestre di al più 16 MB per passata,
contando l'offset in byte, e un arretrato si smaltisce in più passate. Una riga più larga di 256 MB
SHALL essere saltata con un avviso, non tenuta intera in memoria.

#### Scenario: un transcript cresciuto di centinaia di MB fra due giri

- **GIVEN** un transcript con un arretrato molto più grande della finestra
- **WHEN** il tracker legge la coda
- **THEN** ogni passata tiene al più una finestra in memoria e nessuna riga va persa

### Requirement: EXTLIMIT-01 — Una sessione da terminale ferma sul limite d'uso si riprende una volta, dopo il reset

Con `TOPICS_RESUME_EXTERNAL_LIMITS=1`, Topics SHALL riprendere con `claude -p --resume` una sessione da terminale
il cui ultimo messaggio è il limite d'uso, ferma da 20 minuti a 48 ore, solo dopo l'ora di reset scritta nel messaggio,
una volta per fermata e al più tre per giro. Un limite di spesa e le sessioni che Topics già possiede SHALL restare fuori.

#### Scenario: reset passato

- **GIVEN** un transcript da terminale che finisce su «You've hit your limit · resets 10am (UTC)» e sono le 12
- **WHEN** passa il giro di ripresa
- **THEN** la sessione è ripresa una volta, e al giro dopo no
