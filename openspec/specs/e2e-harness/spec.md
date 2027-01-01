## Purpose

Le invarianti del banco E2E stesso: isolamento fra run concorrenti, proprietà
della porta di test, e pulizia dei processi. Non descrive una funzionalità del
prodotto — descrive le condizioni senza le quali le misure del prodotto non
valgono niente.

## Background

Su questa macchina girano più agenti insieme, e più di una suite E2E può partire
nello stesso momento. La porta di test (`13334` per default) e il suo server sono
una risorsa condivisa: due run che la usano insieme si cancellano i dati a
vicenda e producono rossi mobili — il tipo di rosso che si insegue per un giorno
e il giorno dopo non c'è più.

## Requirements

### Requirement: E2E-LOCK-01 — Una run non tocca la porta di un'altra run

Il banco E2E SHALL proteggere la porta di test con un lock che nomina il PID e
la working directory di chi la sta usando. Una run che trova il lock tenuto da un
processo VIVO SHALL rifiutarsi di partire, dicendo di chi è la porta.

Lo smontaggio (`global-teardown`) SHALL verificare la proprietà della porta
**prima** di uccidere i processi che vi ascoltano. Il teardown gira sempre,
anche quando il setup ha rifiutato di partire: senza quella verifica, la run
respinta uccide il server della run che il lock stava proteggendo.

Un lock il cui PID è morto, assente o illeggibile NON SHALL bloccare la pulizia:
un lock rimasto per terra dopo un crash congelerebbe la porta per sempre e i
processi orfani si accumulerebbero. Il rimedio non deve essere peggiore del male.

Il lock di chi sta smontando NON SHALL proteggerlo da sé stesso: il caso normale
— la propria run che si chiude — deve pulire esattamente come prima.

> Scritto dal guasto, non dall'ipotesi. Il 25/08/2026 alle 01:37 una run respinta
> dal lock ha comunque stampato `Killed stale processes on port 13334: 45374`,
> facendo morire a metà corsa la suite di un altro agente. Il lock aveva fatto il
> suo lavoro; il teardown l'ha disfatto.

#### Scenario: una run respinta smonta senza uccidere

- **GIVEN** la porta di test è tenuta da un'altra run viva
- **WHEN** il global-teardown di una run respinta gira
- **THEN** non uccide nessun processo su quella porta
- **AND** dice di chi è la porta (PID e cwd)

#### Scenario: un lock morto non congela la porta

- **GIVEN** un lock il cui PID non esiste più
- **WHEN** il teardown gira
- **THEN** la pulizia procede normalmente

#### Scenario: il proprio lock non blocca la propria pulizia

- **GIVEN** il lock appartiene al processo che sta smontando
- **WHEN** il teardown gira
- **THEN** la pulizia procede normalmente

#### Scenario: un lock illeggibile non è un titolare

- **GIVEN** un file di lock scritto a metà
- **WHEN** il teardown lo legge
- **THEN** non lo tratta come una run viva e procede

### Requirement: E2E-GATE-01 — La superficie di test non esiste, fuori dal banco

Le rotte di test — quelle che fotografano e RIPRISTINANO il database riga per
riga, e quelle che seminano stato a cui le API pubbliche non arrivano — SHALL
esistere solo quando una variabile d'ambiente lo dichiara con un valore ESATTO.
Fuori da quel caso SHALL rispondere come rotte che non esistono: un 404, non un
403 e non una rotta disarmata.

Il riconoscimento SHALL essere per valore esatto: nessuna variabile, il valore
spento, una parola che «sembra» accesa, o un ambiente di test dichiarato per
altra via NON SHALL accendere niente. Un default «acceso quando non so»
riaprirebbe il buco senza che nessun test diventi rosso.

> Il difetto era reale e vissuto: una rotta di semina era registrata senza
> condizione, ed è stata l'unica superficie di test raggiungibile anche in
> produzione.

#### Scenario: nessuna variabile
- **GIVEN** un ambiente che non dichiara niente
- **THEN** le rotte di test NON SHALL esistere

#### Scenario: un valore che somiglia a un sì
- **GIVEN** la variabile impostata a una parola diversa dal valore esatto
- **THEN** le rotte di test NON SHALL esistere

### Requirement: E2E-GATE-02 — Il codice che va in produzione sta DENTRO i cancelli, e lo si prova eseguendoli

Ogni cartella il cui contenuto viene DISTRIBUITO SHALL essere compresa nei
programmi dei cancelli — tipi, lint, codice morto. Una suite di test verde su
quella cartella NON SHALL essere scambiata per copertura: i test giravano, e
intanto un errore di tipo, un export morto o una violazione di stile
arrivavano in produzione senza che niente diventasse rosso.

La prova SHALL ESEGUIRE i cancelli e confrontare l'elenco dei file che
dichiarano di aver letto con i file su disco. Verificare la CONFIGURAZIONE non
basta: un'inclusione che non combacia con nessun file, o un comando la cui
configurazione ignora la cartella, sono verdi — ed è esattamente lo stato che
questa regola esiste per rilevare.

Le SCADENZE di questa prova SHALL essere molto sopra il caso a macchina scarica.
È una prova che gira nella barra di review di OGNI card: con dieci agenti che
rivedono insieme, tre misure diventano trenta compilazioni in parallelo, e una
compilazione da tre secondi ne impiega più di sessanta. Un rosso da scadenza qui
non costa una card: costa N card e N agenti che lo rileggono ciascuno per conto
suo.

#### Scenario: una cartella distribuita fuori dai programmi
- **GIVEN** una cartella il cui codice viene distribuito e che nessun cancello legge
- **THEN** la prova SHALL fallire

#### Scenario: configurazione che non combacia
- **GIVEN** un'inclusione che non corrisponde a nessun file
- **THEN** SHALL essere rilevata, perché l'elenco letto è vuoto

### Requirement: E2E-UAT-01 — I video esistono già: quello che mancava era l'elenco, e un video non è un verde

La suite E2E SHALL poter essere GUARDATA senza riscrivere nessun test. Ciò che
serve al generatore della pagina di collaudo non è Gherkin: è un ELENCO dei
video prodotti, con titolo, percorso, esito e durata. La suite ne produce già
centinaia a ogni passata in modalità evidenza — mancava solo la lista.

Un file `.feature` NON SHALL essere richiesto per vedere le prove. Il testo
GIVEN/WHEN/THEN dei requisiti SHALL essere letto come RIPIEGO per il dettaglio
tecnico, non come fonte dei video: senza, la scheda mostra il titolo del test e
il suo esito, che è esattamente ciò che serve per guardarli.

**Un video NON SHALL mai valere come esito positivo.** L'esito SHALL venire dal
rapporto della passata; in sua assenza SHALL essere dichiarato SCONOSCIUTO, mai
verde. La ragione è che il default della suite conserva i video proprio dei
ROSSI: «c'è un video» non può voler dire «è passato», e una pagina di prove che
dichiara verde ciò che non sa è peggio di nessuna pagina.

Un tempo scaduto SHALL contare come fallimento, non come esito sconosciuto.

La regola sull'esito SHALL essere ESPOSTA e non sepolta in un valore di ripiego
scritto in linea: deve essere possibile toglierla e vedere una prova diventare
rossa.

I video SHALL essere COLLEGATI nella cartella che la configurazione già
dichiara, non copiati — sono decine di megabyte a passata — e la copia SHALL
essere il ripiego quando il collegamento non è possibile. La configurazione NON
SHALL essere piegata ai file: sarebbe stato più rapido e avrebbe rotto una
convenzione che il repo si è già dato.

Un titolo SHALL essere ricostruito dal nome della cartella solo quando il
rapporto manca, e NON SHALL essere indovinato: si tolgono il suffisso del
motore e l'impronta, e il resto resta leggibile.

#### Scenario: nessun rapporto
- **GIVEN** un video senza nessuna riga di rapporto che lo riguardi
- **THEN** SHALL essere marcato sconosciuto, mai passato

#### Scenario: un tempo scaduto
- **GIVEN** una prova terminata per tempo scaduto
- **THEN** SHALL contare come fallimento

### Requirement: E2E-GATE-03 — Le rotte di azzeramento NON ESISTONO senza il flag, e la fotografia sopravvive al riavvio

La rotta che AZZERA il database svuota OGNI tabella: l'unica cosa che le impedisce
di esistere sul server vero è il suo cancello, quindi il CANCELLO è la cosa da
verificare — se cede, cede in un posto dove non c'è nessun banco ad accorgersene.

Senza il flag le rotte NON SHALL ESISTERE AFFATTO: non una risposta di rifiuto,
proprio nessuna rotta. Il flag SHALL essere riconosciuto SOLO nella sua forma
esatta.

La fotografia di partenza SHALL vivere sotto la cartella dei dati, cioè PER
FRAMMENTO di esecuzione, e SHALL SOPRAVVIVERE a un riavvio del server — una spec
lo riavvia a metà corsa.

Il ripristino SHALL riportare i contatori di versione SOPRA il massimo corrente: il
client applica l'ultimo-che-scrive-vince su quel numero, e senza il salto
scarterebbe proprio l'idratazione dell'azzeramento.

Un azzeramento SENZA fotografia SHALL essere un CONFLITTO dichiarato, non un
successo che finge di aver ripulito.

#### Scenario: il flag assente
- **GIVEN** nessun flag di banco
- **THEN** le rotte NON SHALL esistere

#### Scenario: nessuna fotografia
- **GIVEN** un azzeramento senza punto di partenza registrato
- **THEN** SHALL essere un conflitto dichiarato

### Requirement: E2E-GATE-04 — Ogni spec dichiara il proprio isolamento, e lo dichiara a LIVELLO DI FILE

OGNI spec del banco SHALL chiamare la funzione che le garantisce uno spazio di
lavoro pulito. È una riga che si DIMENTICA, e dimenticarla non rompe niente IN
QUEL FILE: il conto arriva altrove, su una spec che decine di test più avanti
trova uno spazio che nessuno le ha promesso.

La chiamata SHALL stare a LIVELLO DI FILE, non dentro un raggruppamento: là
dentro si registra sulla suite annidata e gira DOPO le preparazioni del file,
cancellando ciò che quelle hanno seminato.

Importare quella funzione SENZA chiamarla, e chiamarla senza importarla, SHALL
essere un errore.

Il presidio SHALL verificare di avere davvero delle spec da guardare: un
conteggio che scende a zero significa che sta guardando la cartella sbagliata.

#### Scenario: una spec nuova senza la riga
- **GIVEN** una spec che non dichiara l'isolamento
- **THEN** il banco SHALL fallire

#### Scenario: la chiamata dentro un raggruppamento
- **GIVEN** la dichiarazione annidata
- **THEN** il banco SHALL fallire

### Requirement: E2E-GATE-05 — Una run non ruba la porta di un'altra, e quando succede lo DICE

Una corsa del banco SHALL prendere un LUCCHETTO sulla propria porta PRIMA che
parta un solo test, e SHALL RIFIUTARSI di partire quando un'altra corsa viva la
tiene. Il difetto che questo chiude non si vede in nessun rosso: si vede in una
corsa che muore per un motivo che non c'entra niente col codice sotto test.

Un lucchetto il cui processo è MORTO SHALL essere un residuo, e SHALL essere
preso. Un processo VIVO ma con un lucchetto vecchio di ore SHALL essere
considerato un identificativo RICICLATO — nessuna suite dura sei ore — e SHALL
essere preso. Un lucchetto CORROTTO NON SHALL rendere il banco inavviabile per
sempre. Il PROPRIO identificativo NON SHALL bloccare sé stesso.

Il rifiuto SHALL dire la PORTA, CHI la tiene, e COME girare in parallelo. Porte
diverse NON SHALL bloccarsi a vicenda. Rilasciare SHALL togliere il PROPRIO
lucchetto e NON SHALL toccare quello di un altro.

Quando una connessione viene rifiutata, la DIAGNOSI SHALL distinguere: server
VIVO — l'errore è vero e SHALL passare INTATTO; porta che risponde ma lucchetto
cambiato di proprietario — SHALL accusare l'altra corsa dicendo che il database
non è il nostro; identificativo morto ma porta che risponde e lucchetto ancora
nostro — è un RIAVVIO, e SHALL TACERE.

Fuori dal contesto in cui si sa di chi è il lucchetto NON SHALL essere accusato
NESSUNO: qui i falsi positivi costano troppo. Un indizio SHALL essere dichiarato
come tale, non come una certezza.

#### Scenario: un'altra corsa viva sulla stessa porta
- **GIVEN** un lucchetto di un processo vivo e recente
- **THEN** il banco SHALL rifiutarsi di partire, dicendo chi la tiene

#### Scenario: un errore di connessione col server vivo
- **GIVEN** il server che risponde
- **THEN** l'errore SHALL passare intatto, senza diagnosi inventate

### Requirement: E2E-GATE-06 — Il banco non tocca NIENTE che appartenga alla produzione

La preparazione del banco NON SHALL contenere nessuna cancellazione distruttiva
ancorata alla cartella di ESECUZIONE: il server di produzione non ha una cartella
dati separata, quindi quel percorso è il SUO — dentro ci stanno i cookie, la
memoria locale, l'ultimo indirizzo di ogni superficie e gli accessi salvati. Ogni
corsa lanciata dal checkout li cancellava, e le superfici si risvegliavano
sloggate e bianche.

Il database azzerato SHALL essere quello del banco, e la pulizia dello stato dei
navigatori SHALL restare dentro la cartella dati del banco.

Il ponte dei terminali del banco SHALL avere un socket DEDICATO, e lo smontaggio
SHALL uccidere SOLO quello: mai una terminazione per NOME, che porterebbe via
anche il ponte di produzione con dentro le sessioni vive.

I binari di supporto dei terminali SHALL avere il bit di esecuzione: arrivano
dal pacchetto senza, e il ponte muore nel proprio autotest prima di mettersi in
ascolto — tre giri su tre di spec rosse per una ragione che non era il codice.

#### Scenario: una cancellazione ancorata alla cartella di esecuzione
- **GIVEN** una rimozione costruita da quel percorso
- **THEN** il banco SHALL fallire

#### Scenario: lo smontaggio del ponte
- **GIVEN** la fine di una corsa
- **THEN** SHALL essere terminato solo il ponte del banco

### Requirement: E2E-GATE-07 — Un selettore prende UN file, e i banchi lunghi restano fuori dal cancello rapido

Un selettore generato per eseguire una singola spec SHALL selezionare UN SOLO
file: gli argomenti posizionali sono ESPRESSIONI REGOLARI sul percorso, non nomi
di file — misurato su un albero di alcune centinaia di spec, cinque collisioni,
con un nome breve che ne tirava dentro tre.

Il difetto SHALL essere RIPRODOTTO nel banco: il nome nudo usato come espressione
SHALL produrre collisioni, altrimenti il caso è morto e va tolto.

I banchi di MISURA lunghi SHALL portare l'etichetta che li tiene fuori dal
cancello rapido, sia sul raggruppamento sia sul singolo caso, e la
configurazione SHALL escluderli davvero: uno solo dei tre senza etichetta ha
tinto di rosso un commit il cui contenuto non c'entrava niente, dopo un minuto per
tentativo e due ritentativi.

La revisione del navigatore voluta dal server e quella voluta dal banco SHALL
COINCIDERE: due revisioni diverse producono un eseguibile cercato dove non c'è.

Il timeout predefinito dei casi SHALL essere alzato sopra quello dello strumento
in ENTRAMBI i posti che lo governano — la configurazione e la riga di comando di
OGNI script — e i due SHALL portare lo STESSO numero: nessun collegamento tiene
insieme quei due posti, e toglierne uno riapre metà del difetto in silenzio.

#### Scenario: un nome di spec breve
- **GIVEN** un basename che compare in più percorsi
- **THEN** il selettore generato SHALL comunque prenderne uno solo

#### Scenario: uno script che lancia i test
- **GIVEN** uno script senza il timeout dichiarato
- **THEN** il banco SHALL fallire

### Requirement: E2E-GATE-09 — Due shard non scrivono nella stessa cartella di artefatti

Gli shard esistono per girare INSIEME: ognuno ha la sua porta, il suo
`DATA_DIR`, il suo bundle e il suo tunnel. La cartella degli artefatti di
Playwright era invece un percorso FISSO, quindi N processi creavano, spostavano
e cancellavano dentro la stessa area di lavoro. Chi arrivava dopo trovava il
file che un altro aveva appena spostato, e il risultato erano `ENOENT` su
tracce e registrazioni di rete — errori che NOMINANO un file e non un difetto,
e che a leggerli sembrano un guasto del prodotto.

Il difetto non era possibile: era garantito, perché quello script nasce per
lanciare più processi.

La cartella degli artefatti SHALL DERIVARE dall'identità dello shard, e non
SHALL essere un percorso fisso condiviso.

Una corsa che non è uno shard — nessuna identità impostata — SHALL continuare a
usare la cartella storica: rendere unica anche quella cambierebbe il
comportamento di chi lancia la suite normalmente, per curare un guasto che lì
non esiste.

#### Scenario: due shard sulla stessa macchina
- **GIVEN** due corsi con identità di shard diverse
- **THEN** le cartelle degli artefatti SHALL essere diverse

#### Scenario: una corsa singola, senza shard
- **GIVEN** nessuna identità di shard
- **THEN** la cartella SHALL restare quella storica

### Requirement: E2E-GATE-08 — Il banco notturno CHIUDE ciò che apre, e il lavoro di scrittura porta la propria identità

Il flusso notturno SHALL CHIUDERE da sé ciò che un suo rosso ha aperto (la card
della board, GATE-48), quando torna verde. Il ramo verde è quello che nessuno
esegue finché la notte è rossa: misurato su venti corse della segnalazione che la
card sostituisce, in ognuna risultava SALTATO.

L'esito verde SHALL essere pubblicato come il rosso, nello STESSO file che la
board legge; il passo dell'esito SHALL girare ANCHE quando la suite passa, e la
PROMESSA scritta nella card SHALL corrispondere al codice che dovrebbe mantenerla.

Nel flusso di verifica, OGNI passo dopo la preparazione SHALL portare la guardia
che lo fa girare comunque: prima erano decine di passi in fila senza condizioni,
e un rosso a metà abortiva il resto — misurato, un mese in cui nulla a valle è
stato misurato. La PREPARAZIONE SHALL restare a fallimento immediato, e i passi
che avevano già una condizione SHALL conservarla.

Ogni scrittura sul sistema di versione dentro una spec SHALL portare la propria
IDENTITÀ, inline o da un supporto condiviso: questo repository l'ha già pagata
tre volte, e l'ultima ha portato giù il ramo principale. Il rilevatore SHALL
essere visto riconoscere il caso nudo e perdonare quello vestito.

#### Scenario: un passo di verifica senza guardia
- **GIVEN** un passo dopo la preparazione senza la condizione
- **THEN** il banco SHALL fallire

#### Scenario: un commit dentro una spec
- **GIVEN** una scrittura senza identità dichiarata
- **THEN** il banco SHALL fallire

### Requirement: SHARD-01 — Gli shard si impacchettano per DURATA, e il conto è sul più LENTO

Il tempo da parete di una suite parallela è il suo shard PIÙ LENTO. Ogni
proprietà di questa divisione SHALL guardare il MASSIMO, non la media: una
divisione che fa dieci, dieci, dieci e duecentoventi è «in media» perfetta e in
pratica inutile — ed è esattamente ciò che fa una divisione per NUMERO di test,
che le durate non le conosce.

NESSUN file SHALL essere perso e nessuno SHALL essere eseguito due volte.

L'elenco SHALL nominare lo SPEC che carica il test, non il file in cui `test()` è scritto: un helper non lo
prende nessun progetto, e il test non girerebbe mai con il giro verde. Un file elencato che non è un `.spec.ts`
SHALL far uscire il pianificatore non-zero.

Il file più lento NON SHALL finire insieme al secondo più lento, quando c'è dove
metterlo.

Lo shard più lento SHALL restare entro un margine dichiarato rispetto
all'ideale.

Un file MAI MISURATO SHALL prendere la MEDIANA, non zero: zero lo farebbe
sembrare gratis e lo impilerebbe tutto su uno shard.

Senza NESSUNA misura la divisione SHALL restare uniforme per numero di file — è
il ripiego onesto, non un ordinamento inventato.

Un solo shard SHALL ricevere tutto.

#### Scenario: un test dichiarato in un helper
- **GIVEN** uno spec che importa da un helper una funzione che dichiara test
- **THEN** il piano SHALL contenere lo spec

#### Scenario: un file senza durata registrata
- **GIVEN** una spec mai misurata
- **THEN** SHALL essere valutata alla mediana, non a zero

#### Scenario: i due file più lenti
- **GIVEN** più shard disponibili
- **THEN** NON SHALL finire nello stesso

### Requirement: E2E-ISO-02 — Il server di prova NON sopravvive alla sua corsa

Un server di prova lasciato da una card finita male restava acceso per giorni
(52 processi, 16,7 GB). Il server di prova SHALL terminare da solo dopo una vita
massima (`TOPICS_TEST_SERVER_MAX_AGE_SEC`, default 3 ore, 0 = spento).

#### Scenario: nessuno lo ferma
- **GIVEN** un server di prova avviato con vita massima di 4 secondi
- **THEN** SHALL uscire da solo

### Requirement: E2E-ISO-01 — Il server di prova NON scrive nella cartella VIVA

L'isolamento del banco vale solo se copre TUTTO lo stato mutabile, non il solo
database. Misurato il 25/08/2026: la variabile che sposta il database era
impostata, quella che sposta il resto NO — due nomi per la stessa idea, e uno
dei due non lo leggeva nessuno tranne il database.

Il risultato: i server di prova scrivevano l'elenco degli argomenti, lo stato di
lettura, gli ALLEGATI CARICATI, i file di contesto, i messaggi e i consumi
DENTRO la cartella che usa anche il server di produzione. Prova: fra gli allegati
vivi c'erano tre file con l'ora esatta di tre corse del banco.

Ogni percorso di stato mutabile del server di prova SHALL cadere sotto la SUA
cartella per porta, e NESSUNO SHALL cadere sulla cartella del repository.

La verifica SHALL essere che la cartella viva NON CAMBIA durante una corsa —
non che non compaia un errore: l'assenza di un errore era vera anche mentre la
perdita c'era.

#### Scenario: una corsa del banco
- **GIVEN** la suite completa eseguita
- **THEN** la cartella viva NON SHALL essere modificata

#### Scenario: più shard insieme
- **GIVEN** quattro server di prova su quattro porte
- **THEN** ciascuno SHALL avere la propria cartella di stato

### Requirement: E2E-MEM-01 — Il banco non tiene in memoria ciò che nessuna prova usa

Il banco e2e SHALL dare al Chromium che il server di prova pilota la shell
headless della stessa build di Playwright, dove quella shell è sul disco (Linux),
e SHALL tenere il browser ricevuto dove non c'è. I worker di Playwright SHALL
partire con un tetto allo heap di V8 (`--max-old-space-size` e
`--max-semi-space-size` in `NODE_OPTIONS`), senza sostituire una misura di heap
scelta da chi lancia la corsa.

Nessuna prova si toglie e nessuna soglia si alza per stare dentro il tetto: un
worker che lo esaurisce è un rosso da capire.

#### Scenario: il server di prova parte con la shell headless
- **GIVEN** una cartella di Playwright con Chromium e la sua shell headless
- **WHEN** il banco compone l'ambiente del server di prova
- **THEN** `CHROMIUM_PATH` SHALL indicare la shell della stessa build
- **AND** senza la shell accanto SHALL restare il browser ricevuto

#### Scenario: chi ha già scelto lo heap non viene scavalcato
- **GIVEN** `NODE_OPTIONS` con un `--max-old-space-size`
- **WHEN** la configurazione di Playwright si carica
- **THEN** il valore SHALL restare quello

### Requirement: USAGE-TMP-01 — Orfano vuol dire VECCHIO, non «di qualcun altro»

La pulizia dei file temporanei all'avvio cancellava OGNI file che contenesse il
marcatore, e il temporaneo della scrittura atomica porta nel nome il processo e
l'istante. Con più processi sulla stessa cartella, la pulizia di uno CANCELLAVA
la scrittura in volo di un altro: il rinomina usciva «non esiste», e il 25/08 ha
ucciso un server al boot e con lui 253 test mai eseguiti.

Un temporaneo SHALL essere considerato orfano quando è PROPRIO — lasciato lì
morendo — oppure quando è provabilmente VECCHIO oltre una soglia dichiarata. Un
temporaneo APPENA scritto da un ALTRO processo NON SHALL essere toccato.

**Ciò che non si riesce a DATARE SHALL essere TENUTO**: i due errori non costano
uguale — qualche kilobyte fermo contro una scrittura viva distrutta. Un istante
VUOTO NON SHALL essere convertito in zero, che si leggerebbe come «scritto
all'inizio dei tempi», cioè sempre abbastanza vecchio da cancellare.

Un file che NON è un temporaneo NON SHALL essere toccato, per quanto il nome
somigli.

La regola SHALL valere per qualunque file della cartella: il nome davanti al
marcatore non conta.

#### Scenario: un temporaneo appena scritto da un altro processo
- **GIVEN** un file scritto un istante fa da un altro processo
- **THEN** NON SHALL essere cancellato

#### Scenario: un istante illeggibile
- **GIVEN** un nome che non porta un istante valido
- **THEN** il file SHALL essere tenuto

### Requirement: BOOT-NONFATAL-01 — Un file di COMODO non decide se l'app parte

La ricostruzione del riassunto dei consumi è un file che si RIGENERA dai
giornalieri a ogni avvio, e chi lo legge ha già la propria ricaduta. Farla cadere
sul percorso di avvio significa che un file cosmetico decide se il server parte —
ed è esattamente com'è morto il server del 25/08.

Le operazioni di avvio che producono un artefatto RIGENERABILE NON SHALL essere
FATALI: SHALL essere registrate e SHALL lasciare proseguire l'avvio.

Il fallimento SHALL essere DETTO, non ingoiato: un avvio che nasconde ciò che non
è riuscito è come il difetto torna senza essere visto.

#### Scenario: la ricostruzione del riassunto fallisce
- **GIVEN** un errore di scrittura sul riassunto
- **THEN** il server SHALL partire lo stesso, dichiarando il fallimento

### Requirement: E2E-GATE-10 — Uno spec che indirizza una board non scrive `/tmp` a mano

Su macOS `/tmp` è un collegamento a `/private/tmp`. Il server memorizza il
percorso di progetto di un topic in forma canonica e l'id di una board è
l'IMPRONTA di quella stringa: uno spec che semina le card su
`boardIdForPath("/tmp/x")` e poi apre la finestra della cartella che ha creato
guarda una board diversa, vuota, mentre i suoi task stanno su un id che nessuno
chiede. Il rosso si vede solo sul portatile, perché sul runner `/tmp` è una
cartella vera e le due grafie sono la stessa stringa: lo stesso difetto è stato
pagato tre volte.

Uno spec che nomina `projectIdForPath` o `boardIdForPath` SHALL comporre i propri
percorsi sulla radice canonica (`canonicalTmpRoot`/`canonicalTmpDir` in
`tests/e2e/helpers/file-project.ts`), mai su un `/tmp/` letterale.

Il cancello SHALL essere STATICO: il difetto non si vede eseguendo la suite sul
runner, quindi un banco non lo può misurare. SHALL guardare solo i file dove un
percorso è un'IDENTITÀ, e SHALL lasciare passare una riga perdonata con
`allow-literal-tmp: <ragione>` sulla riga stessa o su quella sopra, perché un
percorso temporaneo usato come semplice file non ha nessun difetto.

#### Scenario: uno spec che indirizza una board con /tmp letterale
- **GIVEN** un file che nomina `boardIdForPath` e compone un percorso con `/tmp/`
- **THEN** il cancello SHALL uscire ROSSO, nominando file e riga

#### Scenario: la stessa riga perdonata
- **GIVEN** la stessa riga con `allow-literal-tmp: <ragione>` sopra
- **THEN** il cancello SHALL uscire verde

#### Scenario: un file che non indirizza nessuna board
- **GIVEN** un file con `/tmp/` letterale che non nomina nessuno dei due
- **THEN** il cancello SHALL uscire verde

### Requirement: E2E-GATE-11 — Il banco e2e misura il carico dove è vero, e lo passa giù come fanno gli altri due

Il runner e2e SHALL decidere UNA volta per tutta la corsa il fattore
`TOPICS_TEST_TIME_SLACK` e scriverlo nell'ambiente prima che parta il primo
worker, com'è già per gli shard unit (`scripts/test-unit-shards.ts`) e per i
check di pre-review della board (`server/services/review-checks.ts`). Il
fattore SHALL essere STAMPATO sempre, anche a x1.0.

**Dove si misura.** Alla FINE di `globalSetup`, non all'inizio del processo: a
quel punto il giro ha già installato, costruito, scaricato Chromium, avviato il
server di test e seminato: la media a un minuto descrive finalmente la macchina
su cui le spec stanno per girare. Misurare all'avvio è ciò che rendeva la leva
inutile — un runner appena nato legge ~0, il fattore esce 1, e la toppa sembra
messa senza accendersi mai.

**Cosa segue il fattore e cosa no.** Le attese di SETUP — quelle che reggerebbero
anche a tempo infinito, perché non sono l'oggetto dell'asserzione — SHALL
passare per `slackMs()`. Le attese che SONO l'oggetto del test NON devono
seguirlo: allargarle perde la capacità di vedere un blocco su una macchina
scarica.

MISURATO il 12/09/2026: `tool-call-ui.spec.ts` rosso in due run di CI su cinque,
con il test rosso che CAMBIA fra un giro e l'altro dentro lo stesso file. I
tempi dicono lentezza, non logica — `:139` 16,5 s al primo tentativo e 2,0 s al
retry dello STESSO run, contro 1,1 s in locale sullo stesso bundle — e i due
budget scaduti (`timeout: 15_000` e `timeout: 10_000`) erano entrambi attese di
setup dopo `goToApp` + `openTopic`.

MISURA: `tests/unit/e2e-runner-hands-down-time-slack.test.ts`, e il numero
stampato nel log di CI.

#### Scenario: il fattore arriva ai worker
- **GIVEN** `globalSetup` ha deciso il fattore
- **THEN** `TOPICS_TEST_TIME_SLACK` è scritto nell'ambiente del processo runner, da cui i worker vengono forkati

#### Scenario: un valore forzato a mano vince
- **GIVEN** `TOPICS_TEST_TIME_SLACK=4` è già nell'ambiente
- **THEN** la misura non lo sovrascrive: chi ha scelto ha scelto

### Requirement: E2E-GATE-12 — Il confine ermetico dà al teardown di un terminale il tempo di un round trip

Una sessione di terminale è una riga in SQLite E un PTY nel ponte. Cancellare la
riga non uccide il processo, e il `reconcile` del server riscrive in lista un
processo vivo: il file successivo trova la sessione che ha appena rimosso.
Uccidere davvero costa un giro fino al ponte e ritorno.

Il guardiano di `hermetic.ts` SHALL riprovare il DELETE finché la lista non è
vuota o finché non è speso un budget, invece di sparare un secondo giro e
controllare nello stesso millisecondo. Il budget SHALL seguire il carico
(`slackMs`), perché la cosa che aspetta rallenta esattamente per il motivo per
cui la macchina è carica, e SHALL restare breve: lo paga ogni file che trova il
banco pulito, e una sessione davvero incastrata va comunque nominata.

MISURATO il 12/09/2026, run di CI 34669019794 shard 4: due sessioni lasciate da
`chrome-bar-surface-inventory.spec.ts` sono sopravvissute, `dashboard.spec.ts`
si è rifiutato di partire, e OGNI file dopo di lui in quello shard è morto a
0 ms — oltre 100 rossi da un solo teardown lento. La stessa coppia lanciata di
fila su una macchina da sviluppo subito dopo: 15 verdi. È una corsa, non un
processo incastrato, e un guardiano che a una corsa non dà tempo misura la
macchina invece del codice.

MISURA: `tests/e2e/helpers/drain-terminals.test.ts`.

#### Scenario: la sessione muore al terzo giro
- **GIVEN** la lista si svuota dopo tre DELETE
- **THEN** il drenaggio torna vuoto e smette di chiedere

#### Scenario: una sessione davvero incastrata
- **GIVEN** la lista non si svuota mai
- **THEN** speso il budget il drenaggio torna gli id che restano, e il guardiano li nomina

#### Scenario: budget a zero
- **GIVEN** nessun margine di tempo
- **THEN** parte comunque un giro di DELETE: mai meno di ciò che il guardiano ha sempre fatto

### Requirement: E2E-GATE-13 — La credenziale finta di uno spec ucciso non sopravvive alla run dopo

Tre spec (`chat-native-tool-phases`, `chat-turn-end-still`,
`restart-loses-nothing`) scrivono nella HOME del server di prova una credenziale
finta e un `ANTHROPIC_BASE_URL` di loopback, e li tolgono nel loro `afterAll`.
Un job annullato o ucciso a metà spec non ci arriva. Sul nodo fisso `/tmp`
sopravvive al job: la credenziale resta, il runtime nativo risulta connesso, e
ogni chat successiva senza runtime fissato va al motore e aspetta una porta
morta.

Il setup globale SHALL togliere, prima che il server di prova parta, la
credenziale che porta il token finto e il base URL di loopback, e SHALL lasciare
ogni altra credenziale e impostazione com'era.

MISURATO il 13/11/2026, PR #903, shard 4 su `topics-permanent-node-2`: quattro
rossi (usability-audit, chat-strips-in-transcript, processes-run-command) in
spec che non toccano il motore, «runtime fissato su "topics"» nel log; lo
stesso schema nello shard 3 della run di main su 72b5ce212.

MISURA: `tests/unit/stale-fake-anthropic.test.ts`.

#### Scenario: il residuo di un undo mai eseguito
- **GIVEN** la credenziale finta e il base URL di loopback nella HOME di prova
- **THEN** il setup li toglie e le altre impostazioni restano

#### Scenario: una credenziale vera
- **GIVEN** una credenziale senza il token finto e un base URL non di loopback
- **THEN** restano identici

### Requirement: E2E-GATE-14 — Due worker non si cancellano lo stato a vicenda sullo stesso server di prova

Il ripristino della baseline (`POST /api/test/reset`) e il pane store (una sola
riga `ui_state`) sono dell'INTERO server, non di un worker. Con
`--workers=2` il `beforeAll` di un file su un worker azzera topic e pane del
file che sta girando sull'altro: i rossi escono come «Processi» che non compare
o una scheda che non c'è più.

Il confine ermetico SHALL tenere un lock fra processi, legato al server di
prova, dal ripristino del file fino al suo `afterAll`: i file si danno il turno
sul server. Il lock SHALL portare il PID del titolare, così un worker ucciso a
metà file non blocca gli altri. L'attesa del turno SHALL stare fuori dal
timeout dell'hook: un file che tiene il server più a lungo di un timeout di test
mette in coda l'altro, non lo fa fallire.

MISURATO il 13/11/2026 su topics/silent-plateau: `--workers=2 --repeat-each=3`
sul server :13334 dava 6 rossi e 13 instabili (file-context-menu:85,
file-explorer-panels:220 e :255, file-explorer:303, tab-notifications:131),
contro 0 rossi con un worker.

MISURA: `tests/unit/e2e-server-lock.test.ts`.

#### Scenario: un secondo file mentre il primo gira
- **GIVEN** il lock tenuto da un worker vivo
- **THEN** l'altro worker aspetta e prende il lock solo quando viene rilasciato

#### Scenario: un worker morto col lock in mano
- **GIVEN** un lock con il PID di un processo che non esiste
- **THEN** il lock viene ripreso

### Requirement: E2E-VIDEO-01 — Il video di prova ha la risoluzione del viewport

Ogni clip registrata dal banco E2E SHALL avere la stessa larghezza e altezza
del viewport del progetto che l'ha girata, con la dimensione definita in un
solo modulo (`tests/e2e/video-evidence.ts`). Senza una dimensione esplicita
Playwright scala la registrazione a 800x800: il desktop 1280x800 usciva 800x500
e il testo della UI non si leggeva.

#### Scenario: la clip è larga come il viewport

- **GIVEN** un progetto di Playwright con un proprio viewport
- **WHEN** il config ne risolve il video
- **THEN** `video.size` è uguale al viewport di quel progetto

### Requirement: E2E-GATE-15 — Un run di test tagliato a metà non lascia vivo né il server né la sua cartella

Un test che fa partire un server reale come processo figlio (per esempio il
test a due istanze con ruolo primario, card 617a7a68) NON SHALL dipendere per
la propria pulizia da un hook del processo che lo ospita (`afterAll`,
`process.on("exit")`): su bun 1.4.4, misurato, SIGINT e SIGTERM mandati a `bun
test` mentre un test gira non uccidono né il runner né il test, e `exit` non
scatta mai. Un harness che fa leva su quell'hook lascia il server e la sua
cartella in `/tmp/topics-test` vivi per sempre quando il run viene interrotto
(CI che cancella, SIGKILL di un harness che fa pulizia dei figli) invece di
fermarsi da solo.

La pulizia SHALL vivere in un guardiano `detached`, in una sessione di processo
propria, che muore con il server o con il runner (qualunque muoia prima) e che,
alla propria uscita, uccide il gruppo di processi di ogni server registrato e
cancella le sue cartelle sotto `/tmp/topics-test`.

MISURATO il 26/11/2026: SIGKILL al runner a metà test → nessun processo del
gruppo risponde più entro 10 s (prima uno restava vivo per ore) e le cartelle
di scratch del run sono sparite.

MISURA: `tests/integration/orphan-guard-cut-run.test.ts`.

#### Scenario: il runner viene ucciso a metà test

- **GIVEN** un server reale avviato dal test, registrato nel guardiano
- **WHEN** il runner che lo ha avviato viene ucciso con SIGKILL
- **THEN** entro 10 s nessun processo del suo gruppo risponde più
- **AND** le cartelle di scratch del run non esistono più

#### Scenario: togliere `detached` fa tornare il test rosso

- **GIVEN** lo spawn del server senza la sessione di processo propria
- **WHEN** gira il test del run tagliato
- **THEN** il test è rosso perché il pid registrato non guida nessun gruppo, e il guardiano non potrebbe mai raggiungere quel server
### Requirement: BLOAT-RATCHET-01 — La baseline delle dimensioni può solo scendere

Il cancello `check:bloat` SHALL rifiutare `--update-baseline` per un file nuovo
sopra soglia o per uno già registrato che cresce, salvo un'eccezione scritta per
quel file con motivo e scadenza. Il numero totale di file sopra soglia SHALL non
poter salire oltre quello registrato più le eccezioni vive, e un'eccezione
scaduta SHALL far fallire il cancello.

Il tetto di un file registrato viene dalla baseline e la sua misura sulla base
del confronto NON SHALL alzarlo: un cambiamento che fa crescere un file oltre il
tetto è rosso nella sua PR (nel gruppo di merge, contro il gruppo davanti); uno
che non lo tocca o lo accorcia resta verde anche se la base è già oltre.

MISURA: `tests/unit/check-bloat-ratchet.test.ts`, `scripts/check-bloat.test.ts`,
`scripts/check-shared-budget-sequence.test.ts`.

#### Scenario: file nuovo di 801 righe senza eccezione
- **WHEN** si lancia `--update-baseline`
- **THEN** il cancello esce non zero e la baseline non cambia

#### Scenario: un file al tetto cresce di 17 righe in una PR
- **GIVEN** un file registrato a 300 righe e lungo 420 sulla base
- **WHEN** la PR lo porta a 437
- **THEN** `check:bloat` esce 1

#### Scenario: la base è già oltre il tetto
- **GIVEN** un file registrato a 300 righe e lungo 437 sulla base
- **WHEN** la PR non lo tocca o lo accorcia
- **THEN** `check:bloat` esce 0

### Requirement: CARD-EVIDENCE-01 — Le foto e i video dei test arrivano sulla card dalla CI

Le immagini e i clip che una spec scrive in `test-results/card-evidence/`, e in
una pull request anche quelli che le spec toccate dalla PR scrivono dove li mette
Playwright (`testInfo.outputPath`, `video.webm` sotto `test-results/artifacts*`),
SHALL essere caricati dal job e2e come artifact `card-evidence-<shard>`, e quando la CI
della card è verde il server SHALL scaricarli e allegarli alla card come file,
senza gesti dell'agente, anche se l'agente lavora su un nodo il cui scratchpad
non è raggiungibile. Senza run o senza artifact la card resta com'è.

MISURA: `server/services/ci-card-evidence.test.ts`, `scripts/collect-card-evidence.test.ts`.

#### Scenario: la spec della card scrive con outputPath
- **WHEN** la PR cambia `tests/e2e/x.spec.ts` e il test scrive `after-1440/375.png` e il suo `video.webm` nella cartella del test
- **THEN** i due file finiscono nell'artifact `card-evidence-<shard>`, quelli delle altre spec no

#### Scenario: la CI ha prodotto un PNG e un webm
- **WHEN** la card diventa verde in CI e il run ha l'artifact
- **THEN** il PNG e il webm compaiono nei file della card, gli altri formati no

#### Scenario: nessun artifact
- **WHEN** il run non ha l'artifact
- **THEN** nessun file viene aggiunto e nessun errore arriva alla card
