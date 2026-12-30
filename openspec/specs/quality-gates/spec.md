## Purpose

I cancelli che tengono in piedi il resto: come si prova che mordono, quando
devono tacere, e perché «verde» e «non ho misurato» non possono essere lo stesso
esito.

## Background

UN CANCELLO VALE QUALCOSA SOLO UNA VOLTA CHE LO SI È VISTO ROSSO. È la regola che
governa questo intero gruppo: ogni cancello ha un banco che gli costruisce
davanti il difetto che dovrebbe fermare, lancia lo SCRIPT VERO, e pretende
l'uscita non-zero — che è la cosa che ferma davvero l'integrazione.

E UN CRICCHETTO VALE QUANTO LA SUA LISTA. Uno di questi stampava «manca, salto»
sull'uscita di diagnostica e usciva comunque ZERO: rinominare uno dei sei file
sorvegliati lasciava il verde su cinque, mentre la riga di riepilogo continuava a
dichiararne sei.

TERZA REGOLA, LA PIÙ COSTOSA DA IMPARARE: «non ho potuto misurare» NON è verde.
Un cancello che non ha girato — perché mancava uno strumento, perché la macchina
non consegnava fotogrammi, perché il testimone non c'era — SHALL uscire con un
terzo esito, distinto sia dal verde sia dal rosso.

## Requirements

### Requirement: GATE-01 — Ogni cancello si prova ROSSO sullo script vero, non sulle sue funzioni

Ogni cancello SHALL avere un banco che costruisce il difetto che deve fermare,
lancia lo SCRIPT REALE e pretende il CODICE DI USCITA non-zero. Provare le
funzioni esportate e non l'uscita del processo lascia scoperto proprio ciò che
ferma l'integrazione.

Il messaggio SHALL NOMINARE il colpevole — il file, e dove è possibile la riga:
un rosso che non dice dove non si può riparare.

Un albero PULITO SHALL uscire ZERO: un cancello che accusa sempre viene spento
come uno che non accusa mai.

Un argomento SCONOSCIUTO SHALL essere un errore dichiarato, non un giro a vuoto
che finisce verde.

#### Scenario: il difetto costruito apposta
- **GIVEN** un albero che contiene ciò che il cancello deve fermare
- **THEN** lo script SHALL uscire non-zero, nominando il file

#### Scenario: un albero pulito
- **GIVEN** nessun difetto
- **THEN** lo script SHALL uscire zero

### Requirement: GATE-02 — Un cricchetto vale quanto la sua lista, e la lista stantia si vede ROSSA

Un file SORVEGLIATO che NON ESISTE PIÙ SHALL far fallire il cancello, NON SHALL
essere saltato. Saltarlo stampando una nota sull'uscita di diagnostica e uscire
zero è come cinque file su sei restano scoperti mentre il riepilogo ne dichiara
sei.

La riga di esito SHALL contare i file DAVVERO esaminati, non quelli in elenco.

Un file già nella linea di partenza SHALL restare verde; lo STESSO file
CRESCIUTO oltre il proprio tetto SHALL diventare rosso, e il tetto SHALL essere
DICHIARATO. Una crescita dentro la tolleranza SHALL essere ammessa. Un file che
la linea di partenza non ha mai visto SHALL essere un colpevole NUOVO.

Un file GUARITO SHALL essere SEGNALATO e NON SHALL MAI far fallire il cancello:
migliorare non si punisce.

Il riconoscimento delle copie SHALL guardare al CODICE: un commento ricopiato
non è una copia, e una sequenza di sole parentesi di chiusura nemmeno. Una copia
RE-INDENTATA SHALL restare una copia.

#### Scenario: un file sorvegliato rinominato
- **GIVEN** un percorso in elenco che non esiste più
- **THEN** il cancello SHALL fallire, non saltarlo

#### Scenario: un file guarito
- **GIVEN** un file sceso sotto il proprio tetto
- **THEN** SHALL essere segnalato senza far fallire il cancello

### Requirement: GATE-03 — Il riconoscitore della lingua sbaglia in DUE modi, e vanno provati entrambi

Il riconoscimento della lingua SHALL essere provato sia sui FALSI NEGATIVI —
testo che è nella lingua sbagliata e non viene visto — sia sui FALSI POSITIVI:
nomi di classi grafiche, chiavi, indirizzi e parole comuni alle due lingue NON
SHALL essere contati.

Un cricchetto sulla lingua vale quanto il numero sotto di sé: se l'estrattore
chiama «commento» qualcosa che non lo è, il numero non significa ciò che dichiara.

Per gli IDENTIFICATORI il riconoscimento per parole comuni NON basta: un nome
corto nella lingua sbagliata non contiene nessuna di quelle parole, e la
riparazione ovvia — allargare l'elenco — non l'avrebbe preso.

Per la conta di ciò che MANCA da tradurre, l'errore che fa danno è quello per
DIFETTO: non contare una stringa che una persona legge dichiara finita una
migrazione che non lo è.

I NOMI degli strumenti SHALL stare in UNA lingua sola, e il cancello che lo
impone SHALL essere provato su sé stesso.

#### Scenario: un nome di classe grafica
- **GIVEN** testo che somiglia alla lingua sorvegliata ma è una classe
- **THEN** NON SHALL essere contato

#### Scenario: un identificatore corto nella lingua sbagliata
- **GIVEN** un nome che non contiene nessuna parola comune
- **THEN** SHALL essere riconosciuto lo stesso

### Requirement: GATE-BUNDLE-FRESH-01 — Un cancello che misura una CARTELLA rifiuta di certificarne una vecchia

I budget del pacchetto si leggono da `public/`, non dai sorgenti. Quindi
lanciare quel cancello senza aver ricostruito misura ciò che è stato compilato
l'ultima volta e NON DICE NIENTE sul codice che c'è nell'albero — pur uscendo
verde, con dei numeri sopra.

Non è un rischio teorico: il lavoro che ricostruisce `public/` a ogni salvataggio
è spento dal 04/08/2026, quindi quella cartella si muove solo se qualcuno digita
il comando. Il 25/08 le due misure differivano di 309 byte per puro caso — quel
giro era quasi tutto lato server; un giro a maggioranza client avrebbe dato un
verdetto sulla build sbagliata. L'unica traccia del pericolo era prosa dentro un
file di riferimento: un avvertimento che si legge solo se apri il file giusto,
cioè esattamente il fallimento che descrive.

Prima di misurare, il cancello SHALL confrontare l'età della cartella costruita
con quella dei SORGENTI, e SHALL RIFIUTARE di proseguire quando la costruzione è
più vecchia.

Il rifiuto SHALL essere il TERZO ESITO di [[GATE-04]], non un fallimento: un
pacchetto stantio non è un pacchetto fuori budget. Il messaggio SHALL NOMINARE
entrambi gli istanti e il comando che ricostruisce — un rifiuto che non dice
come uscirne insegna a rilanciare a caso.

Il confronto SHALL usare l'età dei FILE, non la data dell'ultimo commit: le
modifiche non ancora committate sono il caso locale più comune, ed è
precisamente quello che un confronto sui commit non vede.

#### Scenario: sorgenti più recenti del pacchetto
- **GIVEN** una costruzione più vecchia di un file sorgente
- **THEN** il cancello SHALL rifiutare col terzo esito, senza misurare niente

#### Scenario: pacchetto appena costruito
- **GIVEN** una costruzione più recente di ogni sorgente
- **THEN** il cancello SHALL misurare i budget normalmente

### Requirement: GATE-04 — «Non ho misurato» è un TERZO esito, mai verde

Un cancello che non ha potuto girare — strumento assente, misura assente, linea
di partenza mai registrata, forma del dato sbagliata — SHALL uscire con un
esito DISTINTO dal verde e dal rosso.

Un errore di AVVIO dello strumento NON SHALL essere ignorato: uno strumento
lanciato e mai partito produce zero rilievi, che letti come «nessun problema»
sono la bugia più tranquilla che un cancello possa dire.

Una misura PIÙ VECCHIA della corsa che avrebbe dovuto produrla SHALL essere
RIFIUTATA, e l'assenza dell'istante NON SHALL spegnere il controllo di
freschezza.

Un TESTIMONE ASSENTE SHALL valere come ACCUSA, non come silenzio; un testimone a
ZERO SHALL restare un impedimento.

Un dato strutturalmente valido ma di FORMA SBAGLIATA SHALL essere rifiutato.

Un IMPEDIMENTO SHALL avere la precedenza su uno SFORO: il rosso su una misura che
non vale non è un rosso, e riportarlo come tale manda a inseguire un guasto che
non c'è.

Un cancello che non ha NIENTE da misurare SHALL uscire con l'esito
dell'impedimento, non con lo zero.

#### Scenario: lo strumento non parte
- **GIVEN** un cancello il cui strumento non si avvia
- **THEN** SHALL uscire con l'esito dell'impedimento, non zero

#### Scenario: un impedimento e uno sforo insieme
- **GIVEN** entrambi presenti
- **THEN** SHALL essere riportato prima l'impedimento

### Requirement: GATE-05 — Un cancello di misura dichiara la POSA, e non si allarga da solo

Un cancello che misura tempi o fotogrammi SHALL stampare TUTTE le proprie
metriche anche quando sono verdi: un numero che si vede solo quando è rosso non
si può seguire nel tempo.

SHALL diventare rosso su OGNI metrica PRESA DA SOLA — la mediana alta, il caso
peggiore che una percentuale nasconde, e la causa sottostante — perché ognuna
descrive un difetto che le altre non vedono.

La MACCHINA fa parte della posa: una macchina che disegna a una cadenza più bassa
NON SHALL essere giudicata contro un budget scritto per una più alta, ma una
macchina che ha MARGINE SHALL essere giudicata lo stesso, o il cancello non
protegge niente. Una cadenza solo un po' diversa SHALL continuare a essere
giudicata: un gradino troppo largo nasconde un rallentamento di tre volte.

Il budget NON SHALL allargarsi da solo su una macchina lenta, NON SHALL MAI
essere scritto a ZERO da una misura di zero, e SHALL mantenere un PAVIMENTO anche
su una macchina molto veloce. Sopra il pavimento SHALL seguire la misura.

Il valore ESATTAMENTE uguale al budget SHALL passare, quello appena sopra no.

Un banco che non ha ESERCITATO ciò che dice di misurare — una lista vuota, un
trascinamento che non è atterrato, una virtualizzazione che non ha montato niente
— SHALL essere RIFIUTATO: è veloce per tutti.

Una linea di partenza MAI REGISTRATA SHALL produrre l'esito dell'impedimento per
quanto buoni siano i numeri, e SHALL essere giudicata normalmente una volta
registrata.

Un rumore piccolo NON SHALL essere una notizia; un raddoppio SHALL esserlo anche
su pochi millisecondi. Due passate LONTANE nel tempo SHALL fermare il giudizio
invece di accusare qualcuno, e due passate simili SHALL essere confrontabili. Una
misura presa su un corpus quasi vuoto NON SHALL essere confrontata con una presa
su uno pieno.

Una macchina globalmente lenta SHALL produrre l'impedimento, non l'accusa. Un
guasto COSTANTE SHALL essere distinto dall'instabilità: due passate che
concordano non sono rumore.

Una linea di partenza ILLEGGIBILE SHALL essere DENUNCIATA, non saltata, e un
numero scritto come testo NON SHALL spegnere in silenzio la voce che descrive.

Il banco delle rotte SHALL, quando ha il commit di base, servirlo e misurarlo
nello stesso giro di HEAD sulla stessa macchina: la linea di partenza è quella.
Una rotta passa con due coppie di server nuovi in regola ed è rossa con tre coppie
lente, così una sola coppia disturbata non decide né in un senso né nell'altro.

#### Scenario: lo stesso commit su runner di velocità diverse
- **GIVEN** un runner più lento di quello su cui è stata registrata la cifra
- **THEN** il confronto con la base SHALL dare lo stesso esito

#### Scenario: un rallentamento nella rotta
- **GIVEN** un ritardo finto nel solo HEAD
- **THEN** SHALL essere rosso

#### Scenario: una macchina più lenta della linea di partenza
- **GIVEN** una cadenza troppo bassa per il budget
- **THEN** SHALL essere dichiarato non misurabile

#### Scenario: il caso peggiore
- **GIVEN** una mediana buona e un solo fotogramma pessimo
- **THEN** SHALL essere rosso

### Requirement: GATE-06 — Il cancello dei segreti guarda quattro cose, e un pezzo che non sa misurare esce con l'impedimento

Il cancello dei segreti SHALL diventare rosso su: una chiave riconoscibile in un
file tracciato, una chiave privata, una parola d'ordine ad alta entropia dentro
un indirizzo, e un valore ad alta entropia assegnato a un nome che dichiara di
essere un segreto — mentre un SEGNAPOSTO evidente NON SHALL far scattare niente.

Un file di ambiente TRACCIATO SHALL essere rosso ANCHE SE VUOTO: il difetto è che
sia tracciato, non cosa contiene oggi.

L'esenzione di una riga SHALL richiedere una RAGIONE scritta: senza ragione NON
SHALL spegnere niente. Un'esenzione senza motivo è un'esenzione che nessuno può
rivedere.

Il cancello SHALL coprire anche i DATI PERSONALI in file tracciati e il PERCORSO
della cartella personale, e SHALL dichiarare rossi gli avvisi delle dipendenze
NON presenti nella linea di partenza.

Un pezzo del cancello che NON SA misurare NON SHALL stampare verde: SHALL uscire
con l'esito dell'impedimento.

#### Scenario: un file di ambiente vuoto ma tracciato
- **GIVEN** un file di ambiente senza contenuto, tracciato
- **THEN** SHALL essere rosso

#### Scenario: un'esenzione senza ragione
- **GIVEN** una riga esentata senza motivo scritto
- **THEN** l'esenzione NON SHALL avere effetto

### Requirement: GATE-07 — Niente di PERSONALE in un file tracciato, e ciò che è già pubblico non si redige

Nessun file tracciato SHALL contenere il percorso della cartella personale di chi
lavora al repository, il nome utente che quel percorso rivela, o il dato
personale di un TERZO — un cliente, una ragione sociale, una persona che non ha
scelto di comparire qui. Sono già rientrati: decine di percorsi in file di
misura, e un indirizzo reale dentro una migration — trovato da una spec, non da
un cancello.

L'identità dell'AUTORE del repository NON SHALL essere trattata come un dato da
redigere. La premessa che lo chiedeva — «i commit sono firmati da un autore
anonimo, quindi il nome nei sorgenti è una contraddizione» — è stata MISURATA
falsa il 2026-09-02: l'autore è la persona reale in 310 degli ultimi 400 commit,
già su `origin/main`. Togliere quel nome dai commenti non lo toglie dagli SHA né
dalla pagina dei contributor: il cancello produrrebbe solo rosso senza rischio
corrispondente, che è il modo più rapido in cui un cancello viene spento da chi
lo subisce.

I termini di terzi SHALL essere DICHIARATI in un elenco NON tracciato, mai
scritti dentro il repository che devono proteggere, e letti da UN SOLO modulo:
tre parser dello stesso file divergono al primo cambio di sintassi, e uno che
diverge in silenzio è cieco. Un elenco assente SHALL significare «niente da
cercare qui», MAI «pulito».

Il nome SHALL essere cercato in OGNI grafia in cui compare, compresa quella
codificata per un indirizzo e quella usata negli identificativi di cartella.

L'utente di una macchina di costruzione NON SHALL essere trattato come il nome di
una persona, o decine di file legittimi diventerebbero rossi.

Il PREDICATO SHALL essere visto MORDERE: un dato di terzi preso, il nome
dell'autore lasciato stare, un indirizzo di ruolo lasciato stare.

Ogni esenzione SHALL portare scritta la propria RAGIONE.

Il cancello che protegge la pubblicazione SHALL guardare ciò che il push
AGGIUNGE — contenuto E messaggi di commit — e SOLO verso i remoti configurati: un
nome che sta in un ramo locale NON è una fuga, e un riferimento a un remoto che
non esiste più NON pubblica niente. Senza l'elenco dei nomi SHALL uscire con un
errore invece di fingere di aver guardato.

Ogni elenco esaminato SHALL essere verificato NON VUOTO: un cancello che misura
zero file è verde e cieco.

#### Scenario: un nome solo nel messaggio di un commit
- **GIVEN** contenuto pulito e un messaggio che porta il nome
- **THEN** il push SHALL essere bloccato

#### Scenario: un ramo puramente locale
- **GIVEN** un nome presente solo su un ramo mai pubblicato
- **THEN** NON SHALL essere trattato come una fuga

### Requirement: GATE-08 — Nessun CICLO fra moduli, nessun tipo SPECCHIATO, nessun byte invisibile

I moduli NON SHALL formare CICLI di importazione oltre a quelli DICHIARATI, e
ogni deroga dichiarata SHALL corrispondere a un ciclo che esiste ancora: nessuna
eccezione fossile.

Un tipo NON SHALL essere dichiarato DUE volte, una per lato: gli specchi
divergono in silenzio — campi mai arrivati al client, una modifica costruita da
un tipo incompleto che azzera ciò che non conosce, uno schema che accetta valori
che l'originale rifiuta. Ogni eccezione SHALL spiegare PERCHÉ.

Nessun sorgente SHALL contenere un byte NULLO: non si vede e non si trova — la
ricerca testuale salta l'intero file come binario, e dentro una stringa produce
un confronto che fallisce fra due valori stampati identici. Lo scanner SHALL
guardare solo i file di TESTO, e SHALL essere visto trovarne uno davvero.

Il budget dei tipi non specificati SHALL contare solo quelli scritti in CODICE:
non dentro una parola, non nei commenti, non dentro una stringa di prosa — un
cancello NATO rosso per una parola inglese in una descrizione è un cancello che
verrà spento. Uno con la sua RAGIONE scritta NON SHALL contare. Il tetto SHALL
coincidere con la misura di oggi.

#### Scenario: un tipo dichiarato su entrambi i lati
- **GIVEN** lo stesso tipo in client e in server
- **THEN** il banco SHALL fallire, salvo eccezione motivata

#### Scenario: la parola dentro una stringa di prosa
- **GIVEN** un testo che contiene la parola
- **THEN** NON SHALL essere contata

### Requirement: GATE-09 — Un banco non eredita la macchina di chi lo lancia

Nessun banco SHALL dichiarare un percorso FISSO nella cartella temporanea
condivisa: misurato, tre corse in parallelo producevano decine di rossi per
lucchetti contesi, tutti verdi presi da soli.

Ogni banco che lancia il sistema di versione SHALL passare un AMBIENTE proprio,
che disattiva i ganci della macchina e la firma: su questa macchina un gancio di
terze parti chiamava la rete a ogni commit — misurato, più del doppio del tempo
per commit, e sotto carico il superamento del tempo massimo. Il rilevatore SHALL
essere visto dire di NO su una chiamata senza ambiente e di sì sulle varianti
corrette. Il caricamento globale da solo NON BASTA: senza ambiente esplicito
l'isolamento si perde, e il banco SHALL dirlo.

Nessun banco SHALL leggere un file che esiste sul disco locale ma NON è
tracciato: su un clone pulito quel file non c'è, e il rosso arriva dove nessuno
lo collega — misurato, oltre cento commit senza un pacchetto di rilascio.

L'estrattore SHALL riconoscere la forma che ha rotto la verifica, ed escludere i
falsi positivi già noti.

#### Scenario: un percorso fisso nella cartella temporanea
- **GIVEN** un banco che lo dichiara
- **THEN** il cancello SHALL fallire

#### Scenario: un file non tracciato letto da un banco
- **GIVEN** un file presente in locale e assente dal repository
- **THEN** il cancello SHALL fallire

### Requirement: GATE-10 — Ogni cancello è CABLATO, e ciò che è un referto non è un cancello

OGNI cancello SHALL essere eseguito da qualcuno, o SHALL avere scritta la ragione
per cui non lo è: un elenco tenuto a mano si è scollato subito, e tre cancelli
non giravano da nessuna parte.

Nessuna ragione dichiarata SHALL essere SCADUTA.

Un REFERTO — qualcosa che misura e racconta — NON SHALL entrare in un flusso di
verifica: uno di essi leggeva lo stato di una bacheca da un file che su un clone
pulito non esiste, e usciva con un errore senza guardare niente. La distinzione
SHALL stare nel NOME, non nella memoria di chi lo ha scritto.

Il riconoscimento SHALL rispettare i CONFINI di parola — un nome che è prefisso di
un altro NON è quell'altro — e SHALL distinguere la DEFINIZIONE dall'INVOCAZIONE.

Il cancello sul codice morto SHALL sapere DOVE è CIECO: un modulo importato in
modo opaco lo rende invisibile, e senza dirlo il verde non significa niente. Ogni
punto cieco noto SHALL puntare a un file che esiste ancora e SHALL avere un
motivo scritto; nessuna sonda SHALL restare dimenticata in un file tracciato.

La BARRA locale — l'unico comando che un umano lancia per sapere «e' verde?» —
NON SHALL essere un sottoinsieme dei cancelli STATICI su cui l'integrazione
blocca: dire «verde» dove la CI dira' rosso e' la stessa bugia di un cancello che
non gira, servita a chi sta per consegnare. Ogni esclusione SHALL essere scritta
NEL file della barra, non altrove: un'esclusione argomentata solo nel banco e'
indistinguibile da una dimenticanza per chi legge la barra.

#### Scenario: un cancello nuovo mai cablato
- **GIVEN** uno script di verifica che nessun flusso esegue
- **THEN** il banco SHALL fallire

#### Scenario: un referto messo in un flusso
- **GIVEN** uno script che misura e racconta
- **THEN** NON SHALL comparire in un flusso di verifica

#### Scenario: un cancello statico che la CI blocca e la barra non esegue
- **GIVEN** un `check:*` invocato da `.github/workflows/ci.yml`
- **AND** assente dalla lista che `scripts/qa-gate.sh` esegue
- **THEN** il banco SHALL fallire, a meno che la barra non ne scriva il motivo

### Requirement: SLOT-01 — Il semaforo dei cancelli esclude davvero, e non può MAI rifiutarsi di eseguire

Questo involucro sta davanti a OGNI cancello costoso, quindi un difetto qui è un
difetto in tutti i cancelli insieme, e in ogni turno che ne esegue uno. Le due
cose da tenere ferme sono OPPOSTE.

**Il comando gira SEMPRE.** L'output SHALL passare, un successo SHALL restare un
successo, e il codice di uscita SHALL essere QUELLO DEL COMANDO. Con la
strozzatura SPENTA SHALL girare lo stesso. Un file di slot rotto NON SHALL poter
fermare un comando.

**E la strozzatura esclude DAVVERO**, o è decorazione: uno slot SHALL significare
uno alla volta, non due; due slot SHALL lasciarne passare due insieme; e lo slot
SHALL tornare libero quando il comando ha finito.

Uno slot tenuto da un processo MORTO NON SHALL essere uno slot: SHALL essere
raccolto.

Un comando APPESO SHALL essere abbattuto: oltre il tetto di tempo da parete
SHALL uscire con il codice dedicato invece di restare appeso, SHALL portarsi via
i propri figli, e lo slot SHALL tornare libero ANCHE in quel caso. Un comando che
finisce in tempo NON SHALL essere toccato, e il tetto SHALL potersi spegnere.

#### Scenario: uno slot di un processo morto
- **GIVEN** un file di slot che nomina un processo non più vivo
- **THEN** SHALL essere raccolto, e il comando SHALL partire

#### Scenario: un comando appeso
- **GIVEN** un comando che supera il tetto di tempo
- **THEN** SHALL essere abbattuto, e lo slot SHALL tornare libero

### Requirement: SLOT-02 — Il freno sta sotto il comando, non solo nello script, e due corse non scrivono lo stesso referto

MISURATO IL 27/08/2026 alle 02:40, con la board che dichiarava un tetto di UN
agente: loadavg 52,9 su 12 core, 90 processi node/bun, e DUE `bun test` interi
vivi INSIEME dallo STESSO worktree, uno da 12 minuti e 54 secondi e l'altro da
circa 4. SLOT-01 era in vigore e non c'entrava nulla: erano stati lanciati a mano
come `bun test --timeout 30000 ...`, cioè il comando che `test:unit` avvolge,
senza l'involucro. Un freno che vive solo nello script è un freno che l'ingresso
diretto scavalca.

**Il semaforo SHALL essere preso anche DA DENTRO la corsa.** Ogni `bun test` di
questo repository passa dal preload dei test, e lì lo slot SHALL essere preso,
così che `bun run test:unit` non abbia una porta privilegiata ma la stessa porta,
presa un passo prima. Chi tiene già uno slot SHALL marcare l'ambiente di ciò che
lancia, e una corsa già coperta NON SHALL mettersi in coda dietro al proprio
genitore: sarebbe un'attesa che non finisce.

**E SHALL fallire aperto come il resto.** Un errore del semaforo SHALL lasciar
girare il comando, e l'attesa SHALL avere un limite oltre il quale si gira senza
strozzatura, mai un cancello bloccato per sempre.

**Due corse NON SHALL scrivere lo stesso file di referto.** Entrambe le corse
misurate portavano `--reporter-outfile=/tmp/unit.xml`, un percorso che nel
repository non compare da nessuna parte: chi ha scritto il comando se l'è
inventato, e la seconda corsa sovrascriveva il verdetto della prima. Un cancello
che promuove o boccia una consegna leggendo il risultato di UN'ALTRA corsa è
peggio di un cancello lento. Quindi: il percorso del referto junit SHALL essere
derivato per corsa (worktree, pid, istante) invece che fisso, e una seconda
corsa VIVA sullo stesso percorso assoluto SHALL essere rifiutata a voce alta
invece di sovrascrivere in silenzio. Questo è l'unico punto del semaforo che NON
fallisce aperto: qui «aperto» è esattamente la corruzione misurata.

**Una corsa che nessuno aspetta SHALL avere comunque una fine.** Le due corse
erano orfane (`nohup ... &`) del turno che le aveva lanciate: il tetto di tempo
da parete SHALL valere anche per chi non è passato dall'involucro.

#### Scenario: due `bun test` diretti con uno slot solo
- **GIVEN** due comandi `bun test` lanciati a mano, senza passare dagli script
- **AND** un solo slot dichiarato
- **THEN** le loro finestre di vita NON SHALL sovrapporsi

#### Scenario: la stessa coppia con la strozzatura spenta
- **GIVEN** gli stessi due comandi con il semaforo disattivato
- **THEN** SHALL sovrapporsi, o il banco non sta misurando nulla

#### Scenario: una corsa già coperta dall'involucro
- **GIVEN** una corsa lanciata da chi tiene già lo slot
- **THEN** NON SHALL rimettersi in coda, e SHALL partire subito

#### Scenario: due corse sullo stesso referto junit
- **GIVEN** una corsa viva che ha preso un percorso di output
- **WHEN** una seconda corsa chiede lo stesso percorso assoluto
- **THEN** SHALL essere rifiutata con un codice dedicato, e il referto della
  prima SHALL restare intatto

#### Scenario: due referti chiesti dallo script sanzionato
- **GIVEN** due corse di `test:unit:junit` dallo stesso worktree
- **THEN** i due percorsi di output SHALL essere DISTINTI

### Requirement: GATE-11 — Il cancello che sceglie le spec e2e di una modifica ha il suo cancello

Far girare la suite e2e intera a ogni cambiamento costa troppo; farne girare
troppo poche significa essere verdi mentre la prova che misurava quel
cambiamento non e' mai partita. La selezione automatica delle spec SHALL quindi
essere provata come si prova il prodotto, perche' sbaglia in DUE modi opposti e
tutti e due si sono verificati mentre veniva scritta.

Selezionare TROPPO SHALL essere un guasto: la prima versione legava 5 file
modificati a 75 spec agganciandosi a frammenti di parola come «famil», e un
cancello che riaccende l'intera suite viene spento dal primo che ha fretta.

Selezionare le spec SBAGLIATE SHALL essere un guasto: la seconda versione
metteva otto spec di altre funzioni davanti a quella che era davvero diventata
rossa.

Il legame SHALL passare dagli identificativi dei test dichiarati nel codice,
letti in tutte le forme in cui si scrivono, e l'ordine SHALL mettere davanti le
spec piu' vicine al cambiamento.

Il cancello SELEZIONA ovunque, ma ESEGUE le spec solo dove un browser e'
ammesso: nella CI della pull request (job `e2e (1)`, passo «E2E dei file
toccati», il cui esito la board legge secondo KANBAN-84) o su una macchina che
non e' un Mac. Su un Mac fuori da GitHub Actions, senza `--list`, SHALL uscire 97
dopo aver stampato la selezione e PRIMA di costruire il bundle o lanciare
Playwright: il 15/09/2026, eseguito sul Mac come check della board, ha fatto
scaricare Chromium in una postazione dove Chromium non deve esserci. `--list`
SHALL restare identico ovunque, ed e' il modo in cui un agente sul Mac vede quali
spec tocca il suo diff.

La stessa regola SHALL valere nella configurazione di Playwright, perche' non
tutte le strade passano da questo script: la barra di una change che dice
`npx playwright test`, e `qa:gate`, che lancia gli shard. Su un Mac fuori da
GitHub Actions `playwright test` SHALL rifiutare mentre carica la
configurazione, prima del server di test e di qualunque browser, con un
messaggio che rimanda alla CI della pull request; `--list` SHALL restare ammesso
(lo usano il pianificatore degli shard e `check:test-skips`). `qa:gate` su un Mac
SHALL saltare l'E2E dicendolo, invece di chiudere la barra rossa.

Il diff SHALL partire dal merge base con il ramo di base. Senza merge base (il
checkout della pull request è profondo un commit) il cancello SHALL uscire 2 invece di
contare solo i file non committati: fino al 15/09/2026 il passo della CI stampava
«1 changed file(s) ... Nothing to run here» su una PR da 32 file e usciva 0, su ogni
PR. Il passo della CI SHALL portare la storia del base e del commit in prova
(`git fetch --unshallow`) prima di lanciarlo, e il suo conteggio dei file committati
SHALL coincidere con quello della PR.

#### Scenario: il checkout superficiale della PR non passa per verde
- **GIVEN** un clone profondo un commit del merge di una PR con 3 file, e il base scaricato con `--depth=100`
- **THEN** la lista dei file cambiati SHALL essere assente (uscita 2)
- **AND** dopo la riga di fetch del passo della CI la lista SHALL avere i 3 file committati

#### Scenario: gli identificativi si leggono ovunque siano dichiarati
- **GIVEN** un file che dichiara identificativi come attributo, come espressione e come stringa interpolata
- **THEN** la lettura SHALL trovarli tutti

#### Scenario: la spec che misura il cambiamento viene per prima
- **GIVEN** una modifica che tocca una funzione con la sua spec dedicata
- **THEN** quella spec SHALL precedere le spec di altre funzioni

#### Scenario: sul Mac lo script vero elenca e non esegue
- **GIVEN** un repository con un ramo che modifica una spec, su un Mac, con `GITHUB_ACTIONS` assente
- **THEN** `check:e2e-touched --list` SHALL uscire 0 stampando la spec
- **AND** `check:e2e-touched` senza `--list` SHALL uscire 97 senza avviare Playwright
- **AND** fuori da un Mac, o con `GITHUB_ACTIONS=true`, la guardia NON SHALL rifiutare

#### Scenario: Playwright sul Mac rifiuta prima di lanciare un browser
- **GIVEN** un Mac con `GITHUB_ACTIONS` assente
- **THEN** `playwright test <spec>` SHALL uscire non zero con il messaggio che rimanda alla CI della pull request, senza avviare il server di test ne' un browser
- **AND** `playwright test <spec> --list` SHALL uscire 0 elencando i test

### Requirement: GATE-12 — La suite unit gira un processo per file, e il verdetto non dipende dal raggruppamento

`bun test` fa girare tutti i file di una corsa in UN processo: quello che un file
lascia (un globale DOM, un `mock.module`, `DATA_DIR`, un timer in volo) passa al
successivo, e il verdetto dipende da come la corsa e' tagliata. Misurato il
05/09/2026 e di nuovo il 21/10: due tentativi di shard nello stesso processo
erano piu' veloci (4,7 e 6,8 minuti) e rossi su test verdi in seriale, mai gli
stessi. Il cancello `test:unit` SHALL quindi lanciare ogni file di test nel suo
processo `bun test`, N file per volta presi da UNA coda comune (default: uno per
core, fra due e quattro), e il verdetto SHALL essere l'aggregato: verde solo se
OGNI file e' verde. Un fallimento nella coda seriale in coda SHALL restare
rosso: nessun retry automatico SHALL sostituirne l'esito. L'output completo del
fallimento, stdout incluso, SHALL restare nel referto.

La corsa SHALL coprire gli STESSI file di `bun test` sulle radici di
`package.json`: un file che la divisione perde e' un cancello che si crede di
avere. I file SHALL partire dal piu' lento al piu' veloce per durata misurata
(un file senza durata nota SHALL pesare la mediana, mai zero), oppure in ordine
casuale con `test:unit:shuffle`, che SHALL stampare il seme e ripetere la stessa
corsa con lo stesso seme: con un processo per file l'ordine non SHALL cambiare
nessun verdetto. Quello che non si isola — i racer che si contendono una risorsa
del sistema con asserzioni di tempistica — SHALL girare uno alla volta DOPO gli
altri, senza contesa di CPU, e la lista di quei file SHALL corrispondere a file
che esistono.

L'output di un file verde SHALL essere scartato; quello di un file rosso SHALL
essere ristampato, con il comando che lo riproduce (`bun test <file>`). Le ULTIME
righe del sommario SHALL nominare i file e i test rossi: il commento sulla card
tiene solo la coda dell'output. Quando il file e' rosso senza nessun test rosso
— hook scaduto, crash, timeout di processo — il sommario SHALL dirlo, non tacere.

Il piano SHALL guardare il CARICO della macchina prima di partire. Sopra una
pressione di 1,25 (carico per core) SHALL usare meno processi (divisi per la
pressione, mai sotto uno) e SHALL scriverlo nell'output. Un numero di shard
scelto a mano via ambiente NON SHALL essere sovrascritto. Il timeout per test
SHALL essere lo stesso per ogni file: 30 s oppure l'override esplicito
`TOPICS_TEST_TIMEOUT_MS`, senza aumenti dovuti al carico. L'ambiente, incluso
`CI`, SHALL essere ereditato, salvo `DATA_DIR`, `TOPICS_DATA_DIR` e `TOPICS_HOME`,
che un file non eredita mai dal terminale di chi lancia.

#### Scenario: macchina satura
- **GIVEN** carico 46 su 12 core, nessuna scelta esplicita via ambiente
- **THEN** la corsa SHALL usare un solo processo alla volta e mantenere il timeout di 30 s, e la prima riga dell'output SHALL dirlo

#### Scenario: la coda seriale fallisce
- **GIVEN** tutti i file verdi e un racer della coda seriale che esce 7
- **THEN** la corsa SHALL uscire 7, stampare stdout e stderr del fallimento e non riprovarlo

#### Scenario: un rosso in un file e' un rosso del cancello
- **GIVEN** N file di cui uno esce non-zero
- **THEN** il verdetto aggregato SHALL essere non-zero e il file SHALL essere nominato

#### Scenario: la stessa corsa si ripete
- **GIVEN** una corsa con `--shuffle` e il seme che ha stampato
- **THEN** la corsa con quel seme SHALL avere lo stesso ordine

#### Scenario: la corsa copre le radici della suite
- **GIVEN** le radici dichiarate da `test:unit` in package.json
- **THEN** SHALL coincidere con le radici che la corsa enumera, e il job `unit` della CI SHALL lanciarla senza percorsi

### Requirement: GATE-13 — Quello che un file lascia non raggiunge il file dopo, ne' la cartella temporanea

Un test che installa `globalThis.window = { localStorage }`, un `mock.module` che
`mock.restore()` non ritira, un `DATA_DIR` o una variabile d'ambiente, e non li
toglie, li regalava a ogni file dopo nello stesso processo. Misurato il
05/09/2026: 10 file su 1149 lasciavano `window`, `localStorage` o
`requestAnimationFrame`; il 12/09 un `mock.module` non ritirato; l'08/10 un
`DATA_DIR`. Ognuno e' costato rossi che cambiavano bersaglio con l'ordine e tre
cancelli diversi, uno per classe, a valle della perdita.

Con un processo per file il difetto SHALL non essere rappresentabile: quello che
un file fa al mondo (globali, registro dei moduli, ambiente, timer, singleton)
SHALL restare nel suo processo e SHALL non cambiare l'esito di nessun altro file,
in qualunque ordine. La prova SHALL essere un controllo a due file che in UN
processo si contaminano davvero e col runner no.

Ogni file SHALL avere la sua cartella temporanea (`TMPDIR`), creata prima e
rimossa dopo di lui, qualunque cosa ci abbia lasciato dentro. Una corsa di test
lanciata a mano (`bun test <file>`, senza il runner) SHALL avere lo stesso: il
preload da' al processo una `TMPDIR` sua e la toglie alla fine. Il 23/10/2026 la
temp del Mac del proprietario conteneva ~11.000 `topics-cred*`, 4.800 `topics*`,
3.500 `tracker-home*` e `import*` lasciati dalle corse di test, e 54 file
continuavano a farlo: chiedere a ogni test di pulire e' una difesa per file, a
valle della perdita; qui la perdita non puo' restare. Su CI, se nonostante
questo compare qualcosa nella temp vera o in `/tmp/topics-test` (un percorso
scritto a mano nel test), la corsa SHALL uscire non-zero nominando le voci.

#### Scenario: cio' che a lascia non c'e' per b, in entrambi gli ordini
- **GIVEN** un file che lascia un `window` finto, un `mock.module`, un `DATA_DIR` e una variabile d'ambiente, e un file che si aspetta un mondo pulito
- **THEN** i due file in UN processo SHALL contaminarsi (il controllo) e col runner SHALL passare entrambi, a-poi-b e b-poi-a

#### Scenario: cio' che un file lascia nella temp non resta
- **GIVEN** un file che crea una cartella nella temp e non la rimuove
- **THEN** dopo la corsa del runner quella cartella SHALL non esistere nella temp della corsa, e dopo un `bun test <file>` diretto SHALL non esistere nella cartella temporanea data al processo

### Requirement: GATE-14 — La scala tipografica è una sola, e ci si esce solo dichiarando

Misurato su `client/src` prima di questa card: 1550 dimensioni di font, tutte
scritte come valori arbitrari (`text-[11px]`), su 24 dimensioni distinte. Sei
erano a mezzo pixel (9.5 10.5 11.5 12.5 13.5, 88 usi su 27 file) — e mezzo
pixel non è una dimensione: il rasterizzatore arrotonda, e da che parte dipende
da piattaforma, zoom e densità dello schermo. Due stavano sotto la soglia di
leggibilità (7px e 8px, 9 usi). La stessa misura si scriveva in due modi
(`text-xs` accanto a `text-[12px]`), quindi cercarne uno ne trovava metà.
Nessuno ha deciso niente di tutto questo: è ciò a cui un client converge quando
la dimensione di un componente nuovo si sceglie guardando il vicino.

La scala SHALL esistere come SORGENTE UNICA: un blocco `@theme` in
`client/src/index.css` con gradini NOMINATI, e SHALL dichiarare la sola
`font-size` — l'altezza di riga resta su un `leading-*` esplicito accanto alla
misura, perché un gradino che porta con sé un'interlinea implicita sposta un
box di riga mentre sembra cambiare solo la dimensione.

Un gradino SHALL essere un numero INTERO di pixel e SHALL stare al di sopra
della soglia di 9px. Aggiungerne uno è una decisione legittima e si prende in
quel blocco; ciò che non è permesso è aggirarlo.

Il cancello `check:typography` SHALL uscire non-zero quando un file di
`client/src` porta una misura assoluta in un valore arbitrario, o una classe
della scala di Tailwind (che il reset `--text-*: initial` ha spento, quindi non
genera più niente e il testo cade sulla misura ereditata), o quando un gradino
del blocco `@theme` non rispetta le due regole qui sopra. Una misura RELATIVA in
valore arbitrario (`text-[0.92em]`) NON SHALL essere rossa: dice «rispetto a chi
mi contiene», che nessun gradino fisso può dire.

#### Scenario: una misura scritta a mano in un componente
- **GIVEN** un file di `client/src` con `text-[12.5px]`
- **THEN** `check:typography` SHALL uscire non-zero nominando file, riga e misura

#### Scenario: una classe della scala spenta
- **GIVEN** un file di `client/src` con `text-xs`
- **THEN** `check:typography` SHALL uscire non-zero, perché quella classe non genera più alcuna dimensione

#### Scenario: un gradino a mezzo pixel nel blocco `@theme`
- **GIVEN** un `@theme` che dichiara `--text-qualcosa: 10.5px`
- **THEN** `check:typography` SHALL uscire non-zero

#### Scenario: colori, allineamenti e misure relative restano verdi
- **GIVEN** un file con `text-app-text-muted`, `text-center` e `text-[0.92em]`
- **THEN** `check:typography` SHALL uscire zero

### Requirement: GATE-15 — Un cancello non segnala il lavoro che lo sta eseguendo, e l'hook installato è quello del repo

Il contatore del checkout gira dentro il `pre-push`, cioè nel momento in cui
qualcuno sta per dire «fatto». Lì i commit in arrivo non sono ancora sul remoto,
quindi contarli significa stampare come avanzo esattamente il carico che il push
sta consegnando: misurato il 20/09, due commit segnalati dallo stesso comando che
li pubblicava. Un avviso che compare a OGNI push non è un avviso, è il rumore che
insegna a non leggere il cancello il giorno che ha ragione.

Il contatore SHALL ricevere le punte in pubblicazione (`--in-push <sha>`) e SHALL
escluderle dal conteggio del non spinto. Ciò che il push NON tocca — un ramo
rimasto indietro, uno stash, una worktree — SHALL restare rosso: la cura di un
falso allarme non è smettere di guardare. Uno sha di soli zeri, cioè una
cancellazione di ramo, non pubblica niente e NON SHALL spegnere il conteggio.

L'hook INSTALLATO SHALL essere il file VERSIONATO, non una sua copia. Una
fotocopia smette di somigliare al sorgente al primo cambiamento e nessuno lo
dice: il 20/09 la correzione al `pre-push` è stata scritta, committata e spinta,
e il push ha eseguito la versione della notte prima. L'installazione SHALL quindi
INOLTRARE al file tracciato, passando ARGOMENTI e STDIN e restituendo il CODICE DI
USCITA immutato — stdin porta i ref che la guardia legge per decidere, e la
guardia rifiuta uscendo non-zero. Se il file tracciato non c'è (un commit
vecchio, un checkout parziale) l'inoltro SHALL uscire zero: un hook assente è
meglio di un hook che esplode.

#### Scenario: il push segnala il proprio carico
- **GIVEN** `main` con commit non ancora sul remoto
- **WHEN** il contatore riceve quelle punte in `--in-push`
- **THEN** NON SHALL nominarli come non spinti

#### Scenario: resta dello sporco che il push non tocca
- **GIVEN** un ramo oltre `main` durante lo stesso push
- **THEN** il contatore SHALL dirlo

#### Scenario: l'hook versionato cambia
- **GIVEN** una modifica a `scripts/git-hooks/pre-push`
- **WHEN** parte un push senza reinstallare gli hook
- **THEN** SHALL essere eseguita la versione NUOVA

### Requirement: GATE-16 — Chi lancia i test decide UNA volta quanto è lenta la macchina, e lo tramanda

Le finestre d'attesa dei test si scrivono per una macchina scarica e si
moltiplicano per un fattore (`GATE`: `shared/test-time-slack.ts`, tetto 4x). Il
fattore SHALL essere misurato da CHI LANCIA la corsa e passato ai figli in
`TOPICS_TEST_TIME_SLACK`: se non lo passa nessuno, ogni file lo ricalcola al
proprio import, e in una corsa da mezz'ora il primo file vede una macchina
quieta mentre l'ultimo vede il carico che la corsa stessa sta producendo. Due
test della stessa suite finiscono con due idee diverse di quanto è lenta la
macchina.

Misurato il 20/09: una barra intera a carico 26 è uscita rossa su ESATTAMENTE
due test su 16.991, entrambi in attesa dentro una finestra, entrambi verdi da
soli e verdi in coppia subito dopo.

OGNI runner SHALL tramandarlo — quello a shard, quello e2e e quello SERIALE che
`bun run test:unit` avvia, usato dalla barra locale e dalla CI. Un valore già
presente nell'ambiente SHALL vincere sulla misura: chi lo ha forzato sa qualcosa
che lo script non sa.

Il fattore NON SHALL allargare il limite per singolo test
(`TOPICS_TEST_TIMEOUT_MS`): quello serve a prendere un blocco, e allargarlo
nasconderebbe proprio i blocchi che esiste per trovare.

Percorsi espliciti passati a un runner SHALL SOSTITUIRE quelli predefiniti, non
sommarsi: restringere l'indagine a un file deve eseguire quel file, non l'intera
suite.

#### Scenario: la corsa seriale parte
- **GIVEN** `bun run test:unit`
- **THEN** i test figli SHALL leggere il fattore dall'ambiente

#### Scenario: un fattore forzato a mano
- **GIVEN** `TOPICS_TEST_TIME_SLACK` già valorizzato
- **THEN** SHALL restare quello

#### Scenario: un solo file sulla riga di comando
- **GIVEN** un percorso esplicito
- **THEN** SHALL essere eseguito solo quello

### Requirement: GATE-17 — L'ordine dei router è una tabella, e due router che rivendicano la stessa rotta si vedono ROSSI

Le richieste `/api/*` SHALL passare dai router nell'ordine di UNA tabella
esplicita (`API_ROUTER_ORDER`, `server/route-table.ts`): il primo che risponde
vince, chi restituisce null lascia passare la richiesta al successivo, un router
che esiste solo sotto una condizione SHALL tenere il suo posto e dichiarare la
condizione. Prima l'ordine esisteva solo come catena di 45 `||` dentro `fetch`,
e nessuno poteva leggerlo né fissarlo.

L'ordine SHALL essere fissato da un test con la lista d'oro dei nomi: cambiarlo
è un cambio di precedenza, e si fa apposta, mai come effetto collaterale.

Un cancello (`check:route-shadowing`) SHALL leggere i predicati di percorso dei
router veri e uscire NON-ZERO quando un router più avanti rivendica un metodo e
un percorso che uno più indietro rivendica già, nominando i due file con la
riga. Una sovrapposizione esaminata e voluta SHALL stare in una lista scritta
con il motivo, e una voce della lista che non trova più niente SHALL essere
rossa. Il cancello NON SHALL cambiare la precedenza: riporta.

#### Scenario: due router sulla stessa rotta
- **GIVEN** un router che rivendica `GET /api/x` dopo un altro che la rivendica già
- **THEN** il cancello SHALL uscire 1, nominando entrambi i file

#### Scenario: l'ordine cambiato per sbaglio
- **GIVEN** due router scambiati di posto nella tabella
- **THEN** il test della lista d'oro SHALL fallire

### Requirement: GATE-18 — La sincronizzazione col PC Windows toglie solo cio' che ha spedito

`tools/topwin sync` SHALL togliere dalla copia sul PC solo i file che una sync
precedente ha spedito e che HEAD non ha piu': la lista di cio' che e' stato
spedito vive sul PC (`.topwin-shipped`). Senza quella lista la stima SHALL
essere ricavata dalla storia (i percorsi cancellati da un commit, senza
rinomine e senza cartelle), e SHALL escludere ogni percorso che il repo oggi
IGNORA: un file tracciato un tempo e ignorato adesso (`docs/DEAD-CODE.md`,
`videos/INDEX.md`, i risultati dei banchi) sul PC lo generano i giri, non una
sync. Misurato il 03/10: 515 dei circa 2400 percorsi cancellati erano di
questo tipo.

#### Scenario: un percorso ignorato nella lista ricavata dalla storia
- **GIVEN** un PC senza `.topwin-shipped` che ha un file cancellato da un commit e ora ignorato, e uno cancellato e non ignorato
- **WHEN** si lancia `tools/topwin sync`
- **THEN** SHALL essere tolto solo il secondo

### Requirement: GATE-19 — Ciò che è indipendente non si mette in fila, e un pezzo rosso non nasconde gli altri

`typecheck` e `lint` SHALL eseguire i loro pezzi (cinque `tsc`, quattro passi di
eslint) insieme tramite `scripts/parallel.ts`, dentro lo stesso slot di
`slot.ts`: un solo cancello logico, non uno per pezzo. Il verdetto SHALL essere
verde solo se lo sono tutti i pezzi, l'uscita SHALL essere quella del primo
pezzo rosso nell'ordine in cui sono scritti (la stessa che avrebbe dato la
catena `a && b`), e un giro SHALL elencare TUTTI i rossi invece di fermarsi al
primo. L'output SHALL arrivare per pezzo e intero, con i rossi in fondo: la
board tiene solo la coda.

`scripts/qa-gate.sh` SHALL eseguire insieme `typecheck`, `lint` e i cancelli
statici, e SHALL stampare le stesse righe nello stesso ordine di quando andavano
in fila. `check:deadcode-blindspots` SHALL girare da solo, a corsa finita: scrive
una sonda in ogni file di progetto e un cancello che legge in quel momento
vedrebbe un export in più.

#### Scenario: un pezzo rosso fra due verdi
- **GIVEN** tre comandi, il secondo esce 3
- **WHEN** si lancia `scripts/parallel.ts` con i tre
- **THEN** SHALL girare anche il terzo, SHALL uscire 3 e SHALL nominare il secondo

#### Scenario: due rossi
- **GIVEN** due comandi che escono 5 e 7, in quest'ordine
- **THEN** SHALL uscire 5 e SHALL elencarli entrambi

#### Scenario: i pezzi girano davvero insieme
- **GIVEN** due comandi che dormono 1 s ciascuno
- **THEN** il totale SHALL essere ben sotto i 2 s

### Requirement: GATE-20 — Un lavoro launchd si committa come modello, mai come plist pronto

Un file sotto `scripts/launchd/` SHALL essere un modello con segnaposto
(`.plist.in`, con `__HOME__`, `__REPO__`, `__BUN__`, `__LOG__`) e NON SHALL
contenere un letterale `/Users/<nome>/` o `/home/<nome>/`. Il plist vero lo
scrive `scripts/install-db-snapshot.ts` sulla macchina che lo installa, e non
e' tracciato.

Il motivo e' che il repo e' pubblico e un plist concreto deve per forza
scrivere percorsi assoluti — `WorkingDirectory`, `HOME`, l'interprete, i log —
cioe' la home e il nome utente di chi l'ha installato. Il 22/10/2026 uno ci e'
finito per davvero (PR #405, sei occorrenze) e la CI e' rimasta verde: i due
cancelli che cercano un percorso di home cercano la home **di chi esegue**, e
su un runner di CI non e' di nessuno. Il controllo SHALL quindi essere indipendente da
chi lo lancia.

#### Scenario: un plist concreto con la home di una persona
- **GIVEN** un file tracciato in `scripts/launchd/` con `/Users/qualcuno/Projects/...`
- **WHEN** gira il cancello
- **THEN** SHALL essere rosso su qualunque macchina, runner compreso

#### Scenario: il modello con i segnaposto
- **GIVEN** `com.armonia.topics-db-snapshot.plist.in` con `__REPO__` e `__HOME__`
- **THEN** SHALL essere verde
- **AND** `bun scripts/install-db-snapshot.ts --print` SHALL riempirli tutti

#### Scenario: un percorso di sistema non e' quello di una persona
- **GIVEN** `<string>/usr/bin:/bin:/opt/homebrew/bin</string>`
- **THEN** SHALL essere verde

### Requirement: GATE-21 — «Pubblicato» sono anche i tag, e un termine già pubblicato si blocca in avanti invece di fare rosso per sempre

Il cancello della storia pubblicata (`check:history-clean`,
`scripts/scrub-history.ts --check`) SHALL misurare l'unione di TUTTI i ref che
il remoto serve: i rami remoti, i **tag che il remoto ha** e `refs/pull/*`.
Prima guardava solo `--remotes=<r>/*`, cioè i 20 rami pubblicati e nessuno dei
710 tag pubblicati: misurato il 22/10/2026 su un termine reale, 51 commit
contro i 112 dell'unione, e tre nomi di cliente riportati `pulito` mentre 14
riscontri su 12 commit distinti li portavano ancora, tutti sotto UN tag di
release pubblicato i cui commit erano stati rebasati via da `main`. Verificato
clonando il repo da zero senza alcun flag: 710 tag e tutti i 12 commit
presenti. Un cancello che sottostima di 2x dice «pulito» su metà di ciò che il
pubblico può leggere.

Un tag pubblicato SHALL essere identificato per **SHA**, non per nome:
`ls-remote` restituisce entrambi, e risolvere il nome risolve l'oggetto LOCALE.
Con un tag spostato da una delle due parti (una release ri-tagliata, un
`git tag -f` locale) il cancello misurava un commit diverso da quello che il
remoto serve e stampava `pulito` senza alcun avviso.

Il **messaggio di un tag annotato** SHALL essere misurato: nessuna passata di
`git log` lo legge, perché la passata visita i commit e il testo di un oggetto
tag non è né un messaggio di commit né un blob. Il conteggio dei messaggi di tag
SHALL essere riportato separato da quello dei commit.

Un termine SHALL essere cercato come **stringa**, non come pattern: `--grep` è
una regex, quindi un termine che contiene `[`, `(` o `.` non trovava NIENTE nei
messaggi — la metà esatta per cui `--grep` era stato aggiunto. Misurato con
`Acme [Milano] srl` in un messaggio pubblicato: 0 riscontri senza `-F`, 1 con.

L'elenco dei tag SHALL arrivare dal remoto (`git ls-remote --tags`), non da
`--tags`: 316 dei 1026 tag di questo clone esistono solo qui, 307 dei quali
backup `archive/*`, e contarli farebbe annunciare una fuga PUBBLICA su ref che
nessuno può raggiungere — lo stesso difetto di `selfcheck/main`. Un remoto che
risponde con zero tag SHALL contare come «nessun tag pubblicato». Quando un
remoto NON risponde il cancello NON SHALL indovinare in nessuna delle due
direzioni — né tacere né ripiegare sui tag locali, che trasformerebbe un backup
`archive/*` in una fuga pubblica: SHALL dichiarare la misura mancata e uscire 2.

Un termine di `.personal-terms` SHALL poter essere marcato **solo in avanti**
(prefisso `>` sulla riga; il formato è documentato nel docblock di
`scripts/personal-terms.ts`, perché il file non è tracciato). Un termine così
marcato NON SHALL far fallire il controllo sulla storia pubblicata — che SHALL
riportarlo come esposizione nota con il suo conteggio — e SHALL comunque essere
rifiutato dal hook pre-push nei commit non ancora pushati, **messaggi
inclusi**. Senza i due livelli un termine già pubblicato rende
`check:history-clean` rosso per sempre (l'unico rimedio sarebbe riscrivere la
storia, ed è misurato che non basta: GitHub serve gli oggetti per SHA anche 62
giorni dopo un force-push), quindi non si poteva aggiungere affatto: è per
questo che il percorso della home dell'autore è rimasto fuori dalla lista fino
a finire in un plist launchd nella PR #405 senza che niente lo cercasse.

**Ogni fallimento di `git` nella misura SHALL essere registrato, e un giro con
qualcosa registrato NON SHALL riportare un verde**: SHALL uscire 2 («non
misurabile») dicendo il motivo. È la cura all'origine di quattro falsi verdi
misurati su questo stesso ramo, tutti la stessa forma — l'helper inghiottiva
l'errore in `""`, e per una domanda di conteggio `""` vale ZERO, quindi «git si
è rifiutato di rispondere» e «non c'è niente» erano lo stesso valore. I quattro:
un oggetto pubblicato che il clone non ha, un percorso scritto come un rev (la
lista dei rev SHALL essere chiusa da `--`), un termine con un metacarattere, un
remoto che non risponde. Un termine già trovato pubblico fra i ref misurabili
SHALL comunque dare 1: una fuga certa batte una misura mancata.

Con l'elenco dei termini VUOTO il cancello SHALL uscire 0 senza giudicare
niente: è lo stato normale in CI e su un clone fresco, e «nessun termine» non è
un verde ma «niente da cercare».

Il hook pre-push SHALL fallire CHIUSO sulla stessa condizione: una guardia che
non ha potuto misurare non lascia passare il push.

Un marcatore su un termine che la storia pubblicata NON contiene SHALL essere
segnalato come inutile, non essere rosso: non copre nulla e il pre-push lo
blocca comunque.

#### Scenario: un nome che solo un tag pubblicato raggiunge
- **GIVEN** un commit con il termine, raggiungibile solo da un tag spinto sul remoto
- **WHEN** si lancia `check:history-clean`
- **THEN** SHALL uscire 1, mentre il vecchio ambito (solo i rami remoti) ne contava 0

#### Scenario: un tag che vive solo in locale
- **GIVEN** lo stesso commit, con il tag MAI spinto e il remoto che risponde
- **THEN** SHALL uscire 0 e SHALL riportarlo come sporcizia solo locale

#### Scenario: un oggetto pubblicato che il clone non ha
- **GIVEN** un tag spinto sul remoto dopo che il clone esisteva, quindi il suo oggetto non è qui
- **THEN** SHALL uscire 2 e NON SHALL dire che niente di pubblicato contiene i nomi
- **AND** se un ref misurabile porta già il termine, SHALL uscire 1
- **AND** con l'elenco dei termini vuoto SHALL uscire 0

#### Scenario: un tag spostato in locale
- **GIVEN** il tag sul remoto che punta al commit sporco e il ref locale dello stesso nome spostato su uno pulito
- **THEN** SHALL uscire 1

#### Scenario: il messaggio di un tag annotato
- **GIVEN** un termine solo in `git tag -a -m` su un tag spinto
- **THEN** SHALL uscire 1 contando un messaggio di tag, e NON SHALL consigliare di togliere il marcatore

#### Scenario: un termine con un metacarattere, solo nel messaggio
- **GIVEN** un termine che contiene `[...]` nel messaggio di un commit pubblicato, e lo stesso in un commit non pushato
- **THEN** il cancello SHALL uscire 1 e il pre-push SHALL uscire 1

#### Scenario: un ref rotto
- **GIVEN** un `refs/pull/*` che punta a un oggetto inesistente
- **THEN** SHALL uscire 2, e il motivo stampato NON SHALL contenere il termine

#### Scenario: termine solo in avanti già nella storia pubblicata
- **GIVEN** `> <termine>` e il termine in un commit sul ramo remoto
- **THEN** `check:history-clean` SHALL uscire 0 e SHALL nominarlo col conteggio come esposizione nota
- **AND** lo stesso repo senza il marcatore SHALL uscire 1

#### Scenario: lo stesso termine in un commit non pushato
- **GIVEN** `> <termine>` e un commit locale che lo contiene nel contenuto, e un altro che lo ha solo nel MESSAGGIO
- **THEN** il hook pre-push SHALL uscire 1 in entrambi i casi

### Requirement: GATE-22 — I job pesanti della CI girano solo se la modifica li può toccare, e la board li legge comunque

`ci.yml` faceva girare ogni job a ogni pull request e a ogni push su main. Misurato sulle
ultime 40 esecuzioni (04/11/2026): le shard e2e sono il 50% dei minuti fatturati,
`tauri (macos)` il 24% e `process-groups (macos)` il 15% (un minuto di macOS ne vale dieci),
mentre una modifica a `docs/` o a `client/` non puo' cambiare il verdetto degli ultimi due.
Il job `changes` SHALL leggere i file toccati (pull request: l'API dei file, rinomine su
entrambi i lati; push: l'API di confronto) e SHALL dire, per `e2e`, `tauri` e
`process-groups`, se girano. La regola sta in `scripts/ci-changes.ts`.

La regola ha due forme. Per l'e2e e' una lista di cio' che le shard non leggono mai
(`docs/`, `openspec/`, i `.md` della radice, `landing/`, `desktop-tauri/`, `native/`,
`.github/`): un percorso che nessuno ha elencato SHALL far girare le shard. Per `tauri` e
`process-groups` e' una lista degli ingressi del job, e SHALL contenere ogni file che i test
del job importano, calcolato dalla chiusura degli import e non a mano. Il guscio Rust SHALL
girare su macOS e Windows solo se cambia cio' che quei sistemi compilano da soli (i crate,
l'addon nativo, cio' che si incorpora o si installa, gli script di build per sistema); una
modifica al solo TypeScript del server SHALL girare sul solo Ubuntu. Una modifica a `ci.yml` o
a `scripts/ci-changes.ts` SHALL far girare tutto, su tutti i sistemi.

`unit`, `gates` e `check` NON SHALL dipendere da `changes` e SHALL girare sempre: i test leggono
documenti, spec e workflow, quindi «solo docs» non e' inerte per loro. NON SHALL esistere un
`paths:` sul trigger: un workflow che non parte lascia i check mancanti e la PR resta ferma.

La board legge `prepare-e2e` e ogni `e2e (N)` e chiama NON MISURATO tutto cio' che non e'
`success`. Quando nessuna shard serve, `prepare-e2e` ed `e2e` SHALL quindi girare lo stesso
(matrice del solo `e2e (0)`), con ogni passo saltato tranne uno che dice perche', e finire
`success`. Un job saltato da `if:` NON SHALL essere usato per questi due.

Ogni dubbio SHALL far girare tutto: nessun elenco di file, API che fallisce, modifica troppo
grande per l'API (piu' di 3000 file in una PR, 300 in un confronto). Su un push a main la sola
differenza non basta: il commit precedente potrebbe essere rosso, e un verde con un job saltato
sopra un rosso verrebbe rilasciato da auto-bump. Un push SHALL quindi saltare qualcosa solo se
il commit precedente di main ha un push run di `ci.yml` concluso `success`.

#### Scenario: una pull request che tocca solo `docs/`
- **GIVEN** una pull request con file solo sotto `docs/` e `openspec/`
- **THEN** `process-groups` e `tauri` SHALL non partire
- **AND** `prepare-e2e` ed `e2e (0)` SHALL partire, eseguire solo il passo che dice «nessuna shard serve» e finire `success`
- **AND** la riga e2e della board SHALL leggersi `pass`, mentre lo stesso run con `e2e` saltato SHALL leggersi NON MISURATO
- **AND** `unit`, `gates` e `check` SHALL girare

#### Scenario: una modifica solo al client
- **GIVEN** una pull request con file solo sotto `client/src/`
- **THEN** le nove shard e2e SHALL girare, e `tauri` e `process-groups` NON SHALL partire

#### Scenario: una modifica solo al TypeScript del server
- **GIVEN** una pull request con file solo sotto `server/` (nessun file di sistema)
- **THEN** `tauri` SHALL girare sul solo `ubuntu-latest` e `process-groups` su entrambi i sistemi

#### Scenario: una modifica al guscio Rust
- **GIVEN** una modifica a `desktop-tauri/src-tauri/src/lib.rs`
- **THEN** `tauri` SHALL girare su macOS, Windows e Ubuntu, e le shard e2e NON SHALL girare

#### Scenario: un passo nuovo nella famiglia e2e
- **GIVEN** un passo aggiunto a `prepare-e2e` o a `e2e` senza il cancello di `changes`
- **THEN** il test SHALL diventare rosso, perche' quel passo girerebbe anche quando nessuna shard serve

#### Scenario: l'elenco di un job non conosce una dipendenza
- **GIVEN** un file importato dai test di `process-groups` o di `tauri` che l'elenco degli ingressi non contiene
- **THEN** il test SHALL diventare rosso nominando il file

#### Scenario: un push dopo un commit rosso
- **GIVEN** un push a main che tocca solo documenti, e il commit precedente di main senza un push run verde
- **THEN** ogni job SHALL girare, su ogni sistema, e il confronto dei file NON SHALL essere nemmeno richiesto

### Requirement: GATE-23 — Il nome del vecchio gateway non torna nel repo

Il gateway esterno di agenti è spento dal 03/11/2026 e Topics ne ha tolto ogni
pezzo. Il suo nome SHALL comparire solo nei registri dell'elenco chiuso
(changelog, change archiviate, risultati dei banchi, migrazioni già applicate,
la vecchia radice dati in `server/lib/data-dir.ts`). Un file fuori elenco che lo
riporta SHALL far fallire il cancello, indicando il file.

#### Scenario: La parola rimessa in un file qualunque
- **GIVEN** il repo pulito
- **WHEN** un file fuori elenco contiene il nome
- **THEN** il test fallisce e stampa quel file

### Requirement: GATE-24 — La barra non è verde su file che nessun cancello ha letto

I cancelli di `scripts/qa-gate.sh` enumerano i file con git, quindi un file nuovo
non ancora aggiunto non lo legge nessuno. La barra SHALL misurare, prima delle
corsie, i file fuori da git e non ignorati (`scripts/untracked-files.sh`), e
SHALL riportarli come una riga rossa con l'elenco e la cura (aggiungerli
all'indice). I file ignorati da `.gitignore` SHALL non contare. Successo tre
volte (12/09, 15/09, 22/11/2026): barra locale verde, CI di main rossa subito
dopo il push.

#### Scenario: Un file nuovo non aggiunto
- **GIVEN** un file sorgente nuovo fuori da git
- **WHEN** si lancia la barra
- **THEN** la riga `untracked-files` è rossa e nomina il file

#### Scenario: Dopo averlo aggiunto all'indice
- **WHEN** il file viene aggiunto all'indice
- **THEN** la riga torna verde e i cancelli lo leggono

### Requirement: GATE-25 — I job Linux leggeri girano su un runner nostro quando c'e', su GitHub quando non c'e'

Il 29/11/2026 la CI era ferma sul tetto di 20 job ospitati del piano Free di GitHub (20 in
corso, 35 in coda) mentre 10 dei 16 runner e2e del nodo fisso stavano a vuoto: solo
`prepare-e2e` ed `e2e` passavano dal nodo fisso, ogni altro job Linux (`changes`, `unit`,
`gates`, `gates-2`, `growth`, `check`, `client-bundle`, `living-doc` e la riga `ubuntu` di
`process-groups`/`tauri`) girava solo su `ubuntu-24.04`/`ubuntu-latest`.

`scripts/light-placement.sh` SHALL dire, per ogni run, se un runner `permanent-light` del nodo
fisso e' online E LIBERO (non occupato da un altro job) e SHALL restituire la sua label solo in
quel caso, stringa vuota altrimenti.
Il job `changes` (o chi decide per primo) SHALL leggere quella label anche quando il pool e'
spento, SHALL cadere su `ubuntu-24.04` quando e' vuota, e NON SHALL restare in coda in
attesa di un runner che non arrivera' mai. macOS e Windows NON SHALL usare questo pool.

Il repo e' PUBBLICO: un job di una pull request da un FORK NON SHALL mai ricevere la label
`permanent-light`, solo un push su main o una pull request dallo stesso repo possono.

#### Scenario: pool `permanent-light` online e libero
- **GIVEN** almeno un runner online e non occupato con la label `permanent-light`
- **WHEN** gira un job leggero su un push a main o una PR dallo stesso repo
- **THEN** il job SHALL girare su un runner `permanent-light`

#### Scenario: pool `permanent-light` spento
- **GIVEN** nessun runner online con la label `permanent-light`
- **WHEN** gira un job leggero
- **THEN** il job SHALL girare su `ubuntu-24.04` e NON SHALL restare in coda in attesa del pool

#### Scenario: pool `permanent-light` online ma pieno
- **GIVEN** uno o piu' runner online con la label `permanent-light`, tutti occupati da un altro job
- **WHEN** gira un job leggero
- **THEN** il job SHALL girare su `ubuntu-24.04` invece di accodarsi dietro il lavoro altrui

#### Scenario: code non leggibili con il pool pieno
- **GIVEN** nessun runner `permanent-light` libero e un conteggio dei job in coda illeggibile o incompleto
  (una lettura `/jobs` fallita, anche nei sottoprocessi paralleli, o la lista di run tagliata)
- **WHEN** gira un job leggero
- **THEN** il job SHALL girare su `ubuntu-24.04` e NON SHALL trattare i conteggi parziali come numeri veri
  (12/12/2026: `0 0 0 ?` mandava ogni run su 2 runner occupati con 14 job in coda)

#### Scenario: pull request da un fork
- **GIVEN** una pull request aperta da un fork del repo
- **WHEN** gira un job leggero
- **THEN** il job NON SHALL ricevere la label `permanent-light`, in nessuna condizione del pool

### Requirement: GATE-26 — La latenza del verdetto CI di una PR si misura e ha un tetto

`bun run ci:latency` SHALL leggere con `gh api` le ultime 20 corse CI di PR, misurare dalla creazione
della corsa all'ultimo job che decide il verdetto (i job di pulizia dei runner e quelli saltati NON
SHALL contare) e uscire non-zero quando il p50 supera 15 minuti o il p90 supera 25.

#### Scenario: un job di pulizia finisce dopo il verdetto
- **GIVEN** una corsa il cui job di pulizia dei runner termina dopo tutti gli altri
- **WHEN** si calcola la latenza
- **THEN** il verdetto SHALL finire all'ultimo job che decide, non al job di pulizia

### Requirement: GATE-27 — Il governatore del nodo fisso non pausa e riprende a scatti attorno al tetto di carico

`deploy/permanent-node/ci-governor.py` SHALL applicare un'isteresi al tetto di carico per le ammissioni
ordinarie: frena quando load1 supera `CI_LOAD_CAP`, e smette di frenare solo quando load1 scende a
`CI_LOAD_CAP - CI_LOAD_MARGIN` o sotto (margine predefinito 3). Le regole urgenti (release e job `pn-*`
della merge queue), la fame e il JOB IN MANO NON SHALL cambiare: un job `pn-*` in coda SHALL essere
svegliato nello stesso giro di prima, anche dentro la banda. Il 12/12 03:34-03:46Z load1 fra 15,6 e
17,8 col tetto a 16 metteva in pausa e riprendeva due runner zenocms ogni 10-20 s (1738 righe
pausa/ripresa in 24 h, 240 nell'ora peggiore). Provato da `python3 deploy/permanent-node/ci-governor.py --selftest`.

#### Scenario: load che oscilla attorno al tetto
- **GIVEN** tre job in corso, due runner svegli senza job, tetto 16
- **WHEN** load1 alterna 15 e 17 per 40 giri
- **THEN** ogni runner SHALL cambiare stato al massimo una volta, mentre col tetto semplice la stessa serie cambia stato ad ogni giro

#### Scenario: load stabilmente sopra o sotto
- **GIVEN** gli stessi runner
- **WHEN** load1 resta a 17, poi scende a 12
- **THEN** i runner liberi SHALL andare in pausa e poi SHALL essere ripresi

#### Scenario: PSI della memoria
- **GIVEN** `/proc/pressure/memory` con `some avg10` sopra `CI_PSI_MAX` (predefinito 40) mentre load1 è basso
- **WHEN** arriva un job ordinario
- **THEN** il governatore SHALL metterlo in pausa e riprenderlo solo quando `some avg10` scende a `CI_PSI_MAX - CI_PSI_MARGIN` o sotto; senza il file PSI il controllo resta spento

#### Scenario: job pn-* con load alto o dentro la banda
- **GIVEN** il freno attivo e un job `pn-*` in coda per un runner in pausa
- **WHEN** load1 vale 48 oppure 15
- **THEN** il runner SHALL essere svegliato in quel giro e NON SHALL essere rimesso in pausa al giro dopo

#### Scenario: riprese per byte arrivati a un runner in pausa
- **GIVEN** un runner in pausa con load1 fra 18 e 27, tre job in corso e una vista fresca della coda di GitHub
- **WHEN** nel suo socket arriva più volte la risposta vuota del broker (236-244 byte)
- **THEN** il runner NON SHALL essere ripreso (al massimo un cambio di stato in tutta la finestra): la risposta vuota non porta job e un job in coda lo sveglia la regola della coda entro un giro di lettura. Un messaggio vero (300 byte o più, un job) SHALL riprenderlo subito e il suo job SHALL partire; senza vista della coda resta la sonda di prima. L'11-12/12 374 delle 482 riprese per byte erano risposte vuote, 303 ripausate entro un minuto

### Requirement: GATE-28 — Su main si unisce dalla merge queue, con un solo check richiesto `verdict` e la suite piena sul gruppo

`ci.yml` SHALL partire su `merge_group` (`checks_requested`) e il suo gruppo NON SHALL essere annullato dal
workflow, solo dalla coda. Il check richiesto da main SHALL essere uno solo, `verdict`: gira su
`pull_request` e `merge_group` anche quando un job e' fallito, ha in `needs` ogni job bloccante di `ci.yml`
ed esce 1 se uno di loro e' fallito, annullato o mancante. Sul `merge_group` `scripts/ci-changes.ts` SHALL
rispondere «tutto» qualunque sia il diff: `prepare-e2e`, la matrice e2e intera, `tauri`, `unit-shard` e la
gamba macOS girano, e nessun passo di riduzione guidato dal diff e' raggiungibile.

#### Scenario: un gruppo della coda senza file elencati
- **GIVEN** un evento `merge_group`
- **THEN** `ci-changes` SHALL rispondere «tutto» e ogni job pesante SHALL girare con la matrice e2e intera

#### Scenario: `verdict` ammorbidito
- **GIVEN** il passo di `verdict` con `|| true`, `continue-on-error` o un job bloccante tolto da `needs`
- **THEN** il test SHALL diventare rosso

#### Scenario: un job rosso o annullato sotto `verdict`
- **GIVEN** `e2e` in `failure` o `gates` in `cancelled`
- **THEN** `verdict` SHALL uscire 1, mentre `tauri` saltato per scelta lascia `verdict` a 0

### Requirement: GATE-29 — Sulla PR gli e2e sono quelli scelti dal diff e partono in un'ondata

Su `pull_request` le shard e2e SHALL leggere il piano di `changes` (non quello di `prepare-e2e`, che sulla PR
non gira) e partire tutte insieme. Il bundle del client SHALL tornare dalla cache per hash di TUTTI i suoi
ingressi (anche `shared/`), mai da una chiave fissa. Sul `merge_group` le shard NON SHALL leggere il piano
ridotto della PR (vedi [[GATE-28]]).

#### Scenario: una PR che tocca il client
- **GIVEN** una pull request
- **THEN** girano solo i job che il diff chiede, e le shard e2e sono il piano di `changes`, in una sola ondata

#### Scenario: la chiave del bundle dimentica un ingresso
- **GIVEN** la chiave della cache del bundle senza `shared/`, o fissa
- **THEN** il test SHALL diventare rosso

### Requirement: GATE-30 — Un job leggero va sul nodo solo se c'e' posto, su GitHub sotto il tetto di 40, e nel dubbio come oggi

Oltre a [[GATE-25]], `scripts/light-placement.sh` SHALL mandare un job leggero di push o merge group sul
pool `permanent-overflow` del nodo quando il nodo ha un posto libero (un runner governato online e inattivo),
SHALL mandarlo su GitHub quando il nodo e' al tetto del governor e GitHub, contato su tutta l'organizzazione,
ha posti sotto i 40, e SHALL tornare sul nodo quando GitHub e' a 40. Una pull request NON SHALL mai andare
in overflow. Se il conto dei job in corso non si legge SHALL valere la regola di prima (fail open).
`JOBS_PER_RUN` SHALL essere uguale ai job che `ci.yml` mette sulla label leggera.

#### Scenario: nodo al tetto, GitHub con 15 posti
- **GIVEN** i runner governati in pausa o occupati e 25 job ospitati
- **THEN** il job leggero SHALL andare su GitHub

#### Scenario: GitHub a 40
- **GIVEN** il nodo al tetto e 40 job ospitati nell'organizzazione
- **THEN** il job SHALL andare su `permanent-overflow`

#### Scenario: conto illeggibile
- **GIVEN** l'API dei job in corso che fallisce
- **THEN** SHALL valere la regola di prima, senza fermare il job

#### Scenario: un job leggero in piu' in `ci.yml`
- **GIVEN** un job nuovo con la label leggera
- **THEN** il test di `JOBS_PER_RUN` SHALL diventare rosso finche' la costante non lo conta

### Requirement: GATE-31 — Il governor del nodo ha un tetto di job su tutto il server, e i job `pn-*` non muoiono di fame

`deploy/permanent-node/ci-governor.py` SHALL tenere i job di runner sotto `CI_MAX_JOBS` su tutto il server,
contando in corso, suite a mano, svegli, svegliati nello stesso giro, pinned e stuck. Un job urgente
(label `pn-*` della merge queue o di main, o `permanent-release`) SHALL entrare anche oltre il tetto di
carico finche' i job sono sotto `CI_MAX_JOBS`, uno per repo alla volta (prenotazione di `CI_URGENT_HOLD_S`).
`scripts/ci-permanent-reserve.sh` NON SHALL prenotare runner del nodo oltre il tetto di carico (nessun
runner inattivo online): gli shard vanno su GitHub. Il `--selftest` del governor SHALL girare in `gates-2`
su push e merge group senza poter fallire in silenzio.

#### Scenario: merge queue con load 48 su tetto 16
- **GIVEN** 2 job su 5 in corso e uno shard `pn-` in coda da 30 minuti
- **THEN** lo shard SHALL essere svegliato subito, un runner non urgente aspetta il carico

#### Scenario: quattro shard `pn-` dello stesso run oltre il tetto
- **THEN** si svegliano uno alla volta, e mai piu' di `CI_MAX_JOBS` job sul server

#### Scenario: nodo oltre il tetto quando si prenota
- **GIVEN** i runner del pool in pausa o occupati
- **THEN** `ci-permanent-reserve.sh` SHALL non prenotare niente

### Requirement: GATE-38 — Il nodo da' posti ai job leggeri quando GitHub e' pieno

Il 12/12/2026 alle 18:43 UTC 41 job ospitati erano in corso (tetto 40) e 44 in coda su `ubuntu-24.04`, 7 in coda su
`permanent-light`, mentre il nodo aveva load 3,7 e i runner governati 1..4 erano in pausa: portavano solo
`permanent-overflow` e le prenotazioni `pn-*`, e il governor sveglia un runner in pausa solo per un job in coda con le SUE
etichette. I primi due runner governati (1 e 2, `N_GOVERNED_LIGHT`) SHALL portare anche `permanent-light`
(`deploy/permanent-node/ci-runners.sh` alla registrazione, `node-pool permanent-overflow-label` sui vivi), cosi' un job
leggero in coda ne sveglia uno, sotto il tetto di carico del governor. Gli altri (3 e 4) SHALL restare solo per le
prenotazioni `pn-*`: un job leggero sveglia e occupa un runner, e la merge queue SHALL avere sempre posti liberi da
prenotare (`ci-permanent-reserve.sh` prenota solo runner non occupati). Una prenotazione `pn-*` SHALL togliere `permanent-light` come toglie `permanent-overflow`
(`HELD_LABELS` in `scripts/ci-permanent-reserve.sh`), cosi' merge queue e push tengono i loro runner.
`scripts/light-placement.sh` SHALL contare nei posti del pool i runner in pausa e non occupati, mai da soli: serve almeno
un runner del pool online, altrimenti GitHub. Installazione, verifica e ritorno indietro sul nodo:
`deploy/permanent-node/light-label.md`.

#### Scenario: GitHub pieno, runner 1..4 in pausa
- **GIVEN** 41 job ospitati in corso, 44 in coda, 2 runner light occupati e i runner governati 1 e 2 in pausa con `permanent-light`
- **WHEN** gira un job leggero di push, merge group o pull request
- **THEN** il job SHALL andare su `permanent-light`, e il governor SHALL svegliare un runner in pausa per ogni job in coda

#### Scenario: nessun runner del pool online
- **GIVEN** solo runner `permanent-light` in pausa o offline
- **THEN** il job SHALL andare su GitHub

#### Scenario: job leggeri sui runner 1 e 2, arriva un gruppo della merge queue
- **GIVEN** i runner 1 e 2 occupati da job leggeri e i runner 3 e 4 liberi senza `permanent-light`
- **WHEN** arriva un gruppo della merge queue
- **THEN** `ci-permanent-reserve.sh` SHALL prenotare i runner 3 e 4, e gli shard SHALL restare sul nodo

#### Scenario: runner prenotato
- **GIVEN** un runner con una prenotazione `pn-*`
- **THEN** SHALL non portare `permanent-light` finche' la prenotazione dura

### Requirement: GATE-39 — I browser di Playwright si scrivono su main e si leggono ovunque

Una voce di cache salvata da una pull request o da un gruppo della merge queue la legge solo quel ref. Il 13/12/2026
ogni PR salvava la sua copia del set di Playwright (`ms-playwright` 344 MB, set con `.deb` 554 MB): 12,6 GB su un tetto
di 10 GB, e GitHub sfrattava le voci condivise; il push su main non installa i browser (la coda ha gia' provato il
commit), quindi su main la voce non si riscriveva e ogni shard scaricava di nuovo browser e pacchetti.
Lo shard `e2e` e l'azione `.github/actions/playwright-browsers` SHALL solo leggere la cache
(`actions/cache/restore`), con la stessa chiave `playwright-v2-<arch>-<immagine>-<browser>-<lockfile>`; il salvataggio
SHALL avvenire solo con `save: 'true'`, che passa solo `.github/workflows/ci-cache-warm.yml` a ogni push su main.
`scripts/playwright-install.sh` SHALL installare le librerie di sistema dai `.deb` e dalle liste apt in cache senza
`apt-get update` (`apt-get install --no-download`), e SHALL ripiegare sul giro apt completo quando la cache non torna
con l'immagine, senza lasciare pacchetti a meta' (`dpkg --audit` vuoto).

#### Scenario: una PR con la cache di main
- **GIVEN** la voce del set su main per l'immagine e il lockfile della PR
- **WHEN** gira uno shard `e2e` su un runner GitHub
- **THEN** le librerie SHALL installarsi senza `apt-get update` e il job SHALL non salvare niente

#### Scenario: cache che non torna con l'immagine
- **GIVEN** un set di `.deb` con un pacchetto mancante
- **THEN** lo script SHALL fare il giro apt completo e i browser SHALL partire

#### Scenario: un passo che salva dalla PR
- **GIVEN** lo shard `e2e` o l'azione con `actions/cache@` o un salvataggio senza `save: 'true'`
- **THEN** il test SHALL diventare rosso

### Requirement: GATE-45 — I pezzi compilati dell'app desktop si scrivono su main, la coda li legge soltanto

Il job `tauri` di `ci.yml` gira nella coda di unione e mai su main, e una voce di cache salvata da un gruppo la legge
solo quel gruppo. Il 30/12/2026 ogni gruppo ricompilava tutto da zero sul Mac (22-37 minuti, ultimo a finire in 6 giri
su 10) e spendeva altri 2-4 minuti a salvare 900 MB che nessuno poteva leggere.
Il job `tauri` di `ci.yml` SHALL solo leggere la cache Rust (`save-if: "false"`); la scrittura SHALL avvenire solo in
`.github/workflows/ci-cache-warm.yml`, a ogni push su main, con la stessa `shared-key`, gli stessi `workspaces`, lo stesso
tipo di Mac e gli stessi comandi di compilazione. Quando la voce c'e' gia', quel job SHALL finire senza scaricarla.
Linux resta fuori: non e' mai l'ultimo a finire.

#### Scenario: un gruppo dopo un push su main
- **GIVEN** la voce del Mac scritta su main per gli stessi lockfile e la stessa versione di Rust
- **WHEN** gira `tauri (macos-latest)` in un gruppo della coda
- **THEN** le dipendenze SHALL arrivare dalla cache e il job SHALL non salvare niente

#### Scenario: le due chiavi non coincidono piu'
- **GIVEN** `shared-key`, `workspaces` o Mac diversi fra i due file, o un comando di compilazione in uno solo
- **THEN** `scripts/rust-cache.test.ts` SHALL diventare rosso

### Requirement: GATE-46 — La coda si divide le prove coi tempi suoi e si ferma quando e' gia' rossa

Il piano delle shard e2e SHALL usare, per ogni file, il tempo misurato negli ultimi gruppi della coda riusciti
(`e2e-durations-queue.json` sul ramo `ci-state`), e quello della suite notturna solo per i file mai visti in coda: di
notte girano piu' prove per file, e il 30/12/2026 una spec pesava 1548 s contro i 397 veri e teneva un pezzo da sola.
I tempi SHALL essere scritti dal job `e2e-shadow`, che non decide nessun verdetto, solo dopo un giro con tutte le shard
finite, e SHALL avvicinarsi a meta' strada al valore nuovo, cosi' una macchina lenta non rimescola il piano.
In un gruppo della coda, come su una pull request, una shard e2e SHALL fermarsi quando `unit` o `gates` e' rosso nello
stesso tentativo: il verdetto e' gia' rosso, e chi e' in fila dietro non SHALL aspettare la fine delle prove.

#### Scenario: gruppo rosso su gates
- **GIVEN** un gruppo della coda con `gates` rosso al minuto 10
- **THEN** le shard e2e SHALL fermarsi entro un minuto, rosse, col nome del job da guardare

#### Scenario: push su main
- **THEN** le shard SHALL arrivare in fondo anche con `unit` rosso

#### Scenario: nessun tempo della coda
- **GIVEN** `e2e-durations-queue.json` assente o illeggibile
- **THEN** il piano SHALL usare i tempi della suite notturna

### Requirement: GATE-32 — Sulla PR `gates` e' leggero, i controlli pesanti girano in coda

Su `pull_request` `gates` SHALL fare il lint dei soli file toccati (`scripts/lint.ts touched`), gli unit dei
file toccati e i guard degli script CI solo se il diff tocca `scripts/`, `deploy/` o `.github/`; `gates-2` NON
SHALL girare. Su `merge_group` e push SHALL girare il lint intero, `gates-2` con ogni guard degli script CI
(senza `|| true` ne' `continue-on-error`), l'installazione dei browser e i budget (`QUEUE_ONLY_GATES`:
overlay di sviluppo, dimensione del bundle, latenza delle rotte). Un `git diff` fallito, una modifica alla
configurazione del lint o al lockfile SHALL fare il lint intero (fail closed).

#### Scenario: un budget riportato sulla PR o tolto dalla coda
- **GIVEN** un passo di `QUEUE_ONLY_GATES` senza il filtro `!= 'pull_request'`, o col filtro invertito
- **THEN** il test SHALL diventare rosso

#### Scenario: diff illeggibile
- **GIVEN** `git diff` che fallisce sulla PR
- **THEN** il lint SHALL girare intero e restituire il suo codice d'uscita

#### Scenario: il lint intero tornato sulla PR
- **THEN** il test SHALL diventare rosso

### Requirement: GATE-33 — Main non rifà la suite che la coda ha gia' provato sullo stesso commit

Su un push a main `scripts/ci-supersede.ts queue-proof` SHALL cercare una run `merge_group` sullo stesso SHA
con `verdict` verde in ogni tentativo; in quel caso `ci.yml` salta proof e supersede e il commit conta come
provato. Un `verdict` rosso in un tentativo, una run su un altro SHA o un errore dell'API SHALL dare
`proven=false` e la suite piena.

#### Scenario: gruppo verde sullo stesso SHA
- **THEN** il commit e' provato e main non rifà la suite

#### Scenario: un tentativo rosso, un altro verde
- **THEN** non e' provato

#### Scenario: errore dell'API
- **THEN** non e' provato e main stampa `proven=false`

### Requirement: GATE-34 — Le shard e2e vanno sui runner nostri fino a quanti ce ne sono, il bundle mai su un runner effimero

`scripts/e2e-placement.sh` SHALL dare a ogni shard la label di un runner nostro (PC o nodo) finche' ce ne
sono, mai piu' shard che runner, la shard 0 per ultima; un conteggio non numerico o una label vuota contano
zero. Il bundle del client SHALL andare su un runner prenotato del nodo, mai sul PC (effimero); senza runner
del nodo resta su GitHub. `prepare-e2e` SHALL andare sul runner di preparazione se e' online.

#### Scenario: 3 runner online
- **THEN** 3 shard sui runner nostri, le altre su GitHub

#### Scenario: solo il PC
- **THEN** le shard sul PC e il bundle su GitHub

#### Scenario: niente di nostro
- **THEN** ogni shard su GitHub

### Requirement: GATE-41 — Le shard e2e lasciano una corsia che il regolatore tiene in pausa

Il 17/12/2026 fra le 05:47 e le 06:35 UTC ci-governor ha messo in pausa i runner del nodo permanente (load 27 contro un
tetto di 16) dopo che i gruppi della merge queue li avevano prenotati: le loro shard e2e sono rimaste in coda
sull'etichetta di prenotazione e la coda non ha unito niente per circa 45 minuti. Il job `e2e lane check` di ci.yml
SHALL rileggere la mappa delle shard quando `prepare-e2e` e `client-bundle` sono finiti (subito prima che le shard
esistano): con nessun runner dell'etichetta di prenotazione online e libero per `LANE_WAIT_S` secondi (90),
`scripts/e2e-lane.sh` SHALL togliere dalla mappa le shard di quell'etichetta, che vanno su GitHub, e SHALL restituire
la prenotazione solo se nessun job della run e' ancora su di essa. Una corsia aperta, una corsia che si riapre entro
la soglia o un'API illeggibile SHALL lasciare la mappa com'era; il job SHALL continuare sull'errore e la sua uscita
vuota SHALL valere la mappa di `e2e placement`.

`e2e lane check` SHALL essere anche il cancello delle shard: `e2e` NON SHALL dipendere (`needs`) da `client-bundle`,
che gira sull'etichetta di prenotazione e in pausa tratterrebbe le shard per tutta la pausa. Il controllo SHALL girare
ogni volta che puo' girare `client-bundle` (push, gruppo di merge, e2e da eseguire), prenotato o no, e SHALL smettere
di aspettarlo quando e' ancora in coda sull'etichetta prenotata e la corsia resta chiusa per `LANE_WAIT_S` secondi: le
shard vanno subito su GitHub e il bundle lo costruiscono da sole.

Lo stesso SHALL valere per `prepare-e2e`, che le shard e `verdict` aspettano: l'ultimo passo di `e2e placement`
(`hcloud-runner.yml`, step `prep`) SHALL eseguire `scripts/prep-lane.sh` sull'etichetta che `prepare-e2e` prenderebbe
(`prep`, altrimenti `bundle`), subito prima che il job esista. Con nessun runner di quell'etichetta online e libero per
`LANE_WAIT_S` secondi la mappa SHALL dire `"prep": "ubuntu-24.04"` (GitHub) e una prenotazione `-prep` del nodo
permanente SHALL essere restituita; un'API illeggibile o un errore del passo SHALL lasciare la mappa della prenotazione.

Le scelte qui sopra valgono solo nel momento in cui sono fatte: il `runs-on` di un job e' fissato alla sua creazione e
il suo `timeout-minutes` conta solo dopo l'avvio. Il 18/12/2026 fra le 18:57 e le 20:27 il gruppo in testa alla coda
ha avuto due shard in coda 90 minuti sulla sua etichetta di prenotazione, con i runner presi dal gruppo dietro e poi
messi in pausa. Per questo `ci-stranded-booking.yml` SHALL girare ogni 5 minuti su un runner di GitHub (mai su un
runner prenotabile) e `scripts/ci-stranded-booking.sh` SHALL annullare una run di gruppo di merge con un job in coda da
`STRANDED_MIN` minuti (10) o piu' su un'etichetta `BOOKING_PREFIX*` (`pn-`) che nessun runner online porta da libero o
mentre esegue un job della stessa run, e SHALL scriverlo nel log. Runner illeggibili, o una lista di runner o di job
letta solo in parte (`total_count` oltre la pagina letta), NON SHALL annullare niente.

#### Scenario: gruppo di merge bloccato su una prenotazione
- **GIVEN** un job di un gruppo di merge in coda da 12 minuti su `pn-X` e nessun runner di `pn-X` online e libero
- **THEN** la run SHALL essere annullata; con un runner di `pn-X` online e libero, o un'attesa di 3 minuti, nessuna azione

#### Scenario: prepare-e2e su una corsia in pausa
- **GIVEN** il runner `-prep` prenotato offline (in pausa) o occupato per `LANE_WAIT_S` secondi
- **THEN** `prepare-e2e` SHALL andare su GitHub, e le shard e `verdict` NON SHALL restare ad aspettarlo

#### Scenario: client-bundle bloccato sulla corsia in pausa
- **GIVEN** `client-bundle` in coda sull'etichetta di prenotazione e nessun runner di quell'etichetta online e libero
- **THEN** le shard SHALL andare su GitHub dopo `LANE_WAIT_S` secondi, senza aspettare `client-bundle`

#### Scenario: corsia in pausa oltre la soglia
- **GIVEN** i runner prenotati offline (in pausa) e `prepare-e2e` finito
- **THEN** le shard di quell'etichetta SHALL andare su GitHub dopo `LANE_WAIT_S` secondi

#### Scenario: un runner prenotato online ma occupato
- **THEN** la corsia SHALL contare come chiusa

#### Scenario: la corsia si riapre entro la soglia
- **THEN** la mappa SHALL restare quella di `e2e placement`

### Requirement: GATE-42 — I run superati si annullano da soli

La merge queue non annulla i run dei gruppi che invalida (17/12/2026: 5 annullati a mano alle 07:05Z, un gruppo di
#3820 delle 06:24Z ancora in coda alle 08:30) e le PR chiuse continuano a far girare la CI. Il workflow
`ci-cancel-superseded.yml` SHALL girare a ogni nuovo gruppo (`merge_group`), a ogni PR chiusa
o uscita dalla coda (`pull_request_target: closed, dequeued`) e ogni 5 minuti, e `scripts/ci-cancel-superseded.sh` SHALL annullare, fra i run in
coda o in corso: il run CI di un gruppo quando lo stesso PR ha un gruppo piu' recente; il run CI di un gruppo il cui
ref non esiste piu' e il cui commit di sicuro non e' su main; i run `pull_request` di una PR chiusa creati prima della
chiusura. Un run e' di una PR chiusa quando elenca solo quella PR, oppure quando non ne elenca nessuna (GitHub non
elenca la PR sui run di una PR chiusa, ne' sui run di un fork) e la sua testa (repository, ramo, commit) e' quella
della PR e nessuna PR aperta ha quella testa: mai per commit soltanto, mai per nome del ramo soltanto. Un gruppo vivo,
un gruppo unito, i run di main, i run di altri workflow sullo stesso ref, i run di una PR aperta (anche se e' in coda:
il run della sua testa e' il suo check) e i run nati dalla chiusura stessa NON SHALL essere toccati. Un'API illeggibile
(confronto con main, ref, elenco delle PR) NON SHALL annullare niente per quella regola.

#### Scenario: un gruppo invalidato
- **GIVEN** il ref `gh-readonly-queue/main/pr-N-<sha>` cancellato e il commit fuori da main
- **THEN** il suo run SHALL passare a cancelled

#### Scenario: un gruppo unito
- **GIVEN** il ref cancellato e il commit su main
- **THEN** il run NON SHALL essere annullato

#### Scenario: una PR chiusa
- **THEN** i suoi run creati prima della chiusura e i suoi gruppi non uniti SHALL essere annullati
- **AND** il run di `pr-overlap.yml` partito alla chiusura NON SHALL essere annullato
- **AND** il suo run CI in corso SHALL fermarsi per concurrency: `ci-pr-closed.yml` entra alla chiusura nello stesso
  gruppo di `ci.yml` (`ci-<ref>-tip`) con `cancel-in-progress`, senza far girare job

#### Scenario: una riconsegna sullo stesso commit
- **GIVEN** una PR nuova aperta su un altro ramo e la vecchia chiusa pochi secondi dopo sullo stesso commit
- **THEN** i run della PR nuova NON SHALL essere annullati, quelli della vecchia si'

#### Scenario: il confronto con main non si legge
- **THEN** nessun gruppo di merge SHALL essere annullato per la regola del ref sparito, per la chiusura o per l'uscita
  dalla coda

#### Scenario: una PR uscita dalla coda
- **GIVEN** `pull_request_target: dequeued`
- **THEN** i run CI dei suoi gruppi di merge SHALL essere annullati, i suoi run di PR NO, un gruppo gia' su main NO

### Requirement: GATE-43 — I job leggeri lasciano una corsia in pausa

Il 17/12/2026 fra le 08:10 e le 09:10 UTC i job leggeri dei gruppi di #3848 (run 50007438443) e #3835 (run
50007175162) sono rimasti in coda su `permanent-overflow`: `light job placement` li ci aveva mandati contando come libero
un runner in pausa, e ci-governor teneva quei runner in pausa sopra il suo tetto di carico, mentre GitHub aveva 2 job
in coda. Anche per le pull request (18/12/2026: 16 run in coda, la piu' vecchia da oltre un'ora). Per ogni evento (push, gruppo di merge, pull request) con un'etichetta self-hosted scelta, lo step `lane` di
`light job placement` SHALL eseguire `scripts/light-lane.sh`, che SHALL tenere l'etichetta solo se un runner che la porta
e' online e libero entro `LANE_WAIT_S` secondi (90), e altrimenti SHALL rispondere vuoto (GitHub). Un runner occupato
SHALL contare come chiuso; un'API illeggibile SHALL lasciare l'etichetta. Lo step SHALL continuare sull'errore, e un
errore o un timeout SHALL lasciare l'etichetta di `light-placement.sh`. 

#### Scenario: corsia in pausa oltre la soglia
- **GIVEN** i runner dell'etichetta scelta offline (in pausa) o occupati per `LANE_WAIT_S` secondi
- **THEN** i job leggeri del gruppo SHALL andare su GitHub

#### Scenario: un runner online e libero
- **THEN** l'etichetta SHALL restare, senza attesa

### Requirement: GATE-35 — Un job affamato si rilancia, un rosso vero no

`scripts/ci-rerun-starved.sh` SHALL rilanciare una run annullata solo se i suoi job annullati non hanno mai
avuto un runner, al massimo fino al secondo tentativo e solo se e' l'ultima run del ramo. Un annullamento
umano, un job partito e poi annullato, un rosso vero accanto, una run superata o un gruppo della coda gia'
scartato NON SHALL essere rilanciati.

#### Scenario: solo job affamati
- **THEN** la run SHALL essere rilanciata

#### Scenario: un rosso vero accanto all'affamato
- **THEN** nessun rilancio

I job che riassumono i loro `needs` (`verdict`, `check`, `unit`) e finiscono in `failure` NON SHALL contare
come rosso vero quando almeno un altro job rosso non ha mai avuto un runner.

#### Scenario: `changes` mai preso e `verdict` rosso di conseguenza
- **THEN** la run SHALL essere rilanciata

#### Scenario: un gruppo della merge queue affamato
- **THEN** nessun rilancio

Vale anche per il rilascio dell'app (`Auto-bump`): senza un Mac la versione resta in bozza e nessuno la riceve. Lì
il giro successivo è sempre più nuovo e non pubblica niente, quindi NON SHALL contare come superamento. Un rilascio
più nuovo già partito sì: ripubblicare il vecchio lo renderebbe l'ultimo per tutti.

#### Scenario: il Mac del rilascio non arriva mai
- **THEN** il rilascio SHALL essere rilanciato, se nessun rilascio più nuovo è partito

Un job annullato con l'annotazione «exceeded the maximum execution time» SHALL contare come affamato quando
l'unico passo annullato o fallito è `actions/checkout`: non ha giudicato niente. Una scadenza in un altro passo e
un annullamento a mano restano rossi. Il 26/12 `unit-scope` (301 s) e `changes` (605 s) restarono fermi sul
checkout fino al tempo massimo (run 51994720409, 51985586746).

#### Scenario: il checkout scaduto
- **THEN** la run SHALL essere rilanciata

#### Scenario: la scadenza dentro i test
- **THEN** nessun rilancio

#### Scenario: il checkout annullato a mano
- **THEN** nessun rilancio

### Requirement: GATE-40 — Un repo apt esterno giù non fa cadere un job

Ogni `apt-get update` di un workflow su un runner GitHub SHALL essere preceduto da
`scripts/ci-apt-drop-microsoft.sh` (o dalla stessa riga, dove il job non fa checkout), che toglie la sorgente
`packages.microsoft.com`: rispose 403 il 27/11 e il 14/12 e fece cadere unit (run 49200192995). Lo script SHALL
uscire 0 anche quando non c'è niente da togliere.

#### Scenario: un workflow nuovo con apt-get update senza lo script
- **THEN** `scripts/ci-apt-drop-microsoft.test.ts` SHALL essere rosso

#### Scenario: nessuna sorgente Microsoft
- **THEN** lo script SHALL uscire 0 e lasciare le sorgenti Ubuntu

Lo stesso vale per il download di Node: ogni passo `actions/setup-node` di `ci.yml` SHALL avere
`timeout-minutes` non oltre 5 e `continue-on-error`, seguito da un secondo tentativo che parte solo se il primo
è fallito. Il 18-19/12 il download appeso di node 20 tenne fermo il passo fino al tetto di 20 minuti del job in
due gruppi della merge queue (#4327, #4218): la PR uscì dalla coda e i gruppi dietro ripartirono.

#### Scenario: un passo setup-node senza tempo massimo o senza secondo tentativo
- **THEN** `scripts/ci-setup-node-retry.test.ts` SHALL essere rosso

Lo stesso vale per le dipendenze webview Linux del job `tauri`: il passo `Install Linux webview deps` SHALL avere
un `timeout-minutes` sotto quello del job, SHALL interrompere ogni `apt-get` con `sudo timeout` e SHALL ritentare
una volta, dopo `dpkg --configure -a`. Il 25/12 il passo restò appeso fino al tetto di 45 minuti del job (run
51725539654): la PR #5599 uscì dalla merge queue e ripartì da capo.

#### Scenario: l'installazione appesa al primo tentativo
- **THEN** il secondo tentativo SHALL partire e il passo può passare

#### Scenario: l'installazione appesa due volte
- **THEN** il passo SHALL essere rosso

### Requirement: GATE-36 — Un push del bot non cambia la base della merge queue

I dati che la CI misura e che non sono codice (le durate degli shard e2e, la baseline della mutation) SHALL vivere sul
ramo `ci-state` e SHALL essere scritti e letti con `scripts/ci-state-file.sh`. `e2e-nightly.yml` e `mutation.yml` NON
SHALL spingere su `main`: ogni push diretto su `main` cambia la base della coda e GitHub rifà da capo tutti i gruppi in
attesa. Solo il bump di versione di `auto-bump.yml` SHALL passare ancora da `scripts/bot-push-main.sh`. Chi legge quei
dati SHALL prenderli da `ci-state` e ripiegare sulla copia nel checkout quando il ramo o il file mancano.

#### Scenario: scrittura dei dati
- **WHEN** la nightly o la mutation scrivono i dati
- **THEN** `main` SHALL restare allo stesso commit e `ci-state` SHALL avere il file nuovo

#### Scenario: nessuna novita'
- **WHEN** il contenuto non cambia
- **THEN** SHALL NON nascere un commit su `ci-state`

#### Scenario: ramo mancante
- **WHEN** `ci-state` non esiste
- **THEN** la lettura SHALL lasciare la copia nel checkout e la scrittura SHALL creare il ramo

#### Scenario: il bump spinge solo a coda vuota
- **WHEN** `auto-bump.yml` sta per spingere il bump
- **THEN** con gruppi nella merge queue di `main` `scripts/bot-push-main.sh` SHALL non spingere e uscire 4 (il tick dopo riprova, il job resta verde); a coda vuota SHALL spingere; con la coda illeggibile SHALL uscire 1 con un `::error::`, senza spingere. Non SHALL aspettare: la coda si svuota quando l'ultimo gruppo entra in `main`, e un push dopo l'attesa sarebbe comunque rifiutato

#### Scenario: coda sempre occupata
- **GIVEN** la CI della punta di `main` verde e la merge queue sempre a 1-3 gruppi (21/12/2026: quattro verdi in cinque ore, mai coda vuota, nessuna versione)
- **WHEN** `auto-bump.yml` ha un bump da pubblicare
- **THEN** `scripts/bot-push-main.sh` con `BOT_PUSH_ENQUEUE=1` SHALL aprire una PR `release-bump/<versione>` e metterla nella coda come una PR qualunque, senza nessun push su `main`, e SHALL aspettarne l'unione (tetto `BOT_PUSH_ENQUEUE_TIMEOUT_MIN`, 120) e scrivere il commit di unione in `BOT_PUSH_RESULT_FILE`, che e' quello che la release costruisce. Scaduto il tetto o PR uscita dalla coda SHALL uscire 4 (il tick dopo riprende la stessa PR o ricomincia). La PR SHALL essere aperta con un token i cui eventi avviano la CI (`RELEASE_BUMP_TOKEN`, in tampone `RUNNER_ADMIN_TOKEN`; senza nessuno dei due vale la vecchia regola, coda occupata = tick dopo) e, se entro 15 minuti non ha il check `verdict` o, con la voce in coda in attesa dei controlli (`AWAITING_CHECKS`: il tempo di attesa del turno non conta), il suo gruppo non ha una run `merge_group` entro altri 15 minuti, SHALL essere tolta dalla coda, chiusa, con exit 4 (mai una coda ferma per il bump). Lo stato della voce SHALL essere letto via GraphQL; una lettura fallita (voce o run) SHALL finire nel log e NON SHALL far ritirare la PR. Con la coda illeggibile SHALL restare rosso (exit 1)

#### Scenario: PR di versione con la CI rossa
- **GIVEN** la PR `release-bump/<versione>` aperta e la run di `ci.yml` sul suo commit conclusa rossa (25/12/2026: un download scaduto, nessuna versione per ore)
- **WHEN** `scripts/bot-push-main.sh` la sta aspettando
- **THEN** SHALL rilanciare i job falliti una volta sola (`run_attempt` 1); se e' rossa di nuovo, o il rilancio e' rifiutato (al token serve `actions: write`), SHALL chiudere la PR, cancellare il ramo e uscire 4, senza aspettare la scadenza: il tick dopo la rifa'

#### Scenario: l'ultimo gruppo della coda fallisce
- **GIVEN** il bump in attesa di una coda vuota e un solo gruppo nella merge queue
- **WHEN** quel gruppo fallisce ed esce dalla coda, senza nessun push su `main`
- **THEN** la fine della sua CI SHALL far partire `auto-bump.yml` (`workflow_run` anche su `gh-readonly-queue/main/**`), che SHALL trovare la coda vuota e spingere il bump senza aspettare il prossimo merge ne' il `schedule`, che GitHub non rispetta (7 run in quattro giorni a dicembre 2026)

### Requirement: GATE-37 — La PR non lancia e2e, la coda li lancia tutti e i test dei file toccati girano una volta

Su `pull_request` NON SHALL girare nessun job del tier e2e (`hcloud`, `prepare-e2e`, `e2e-lane`, `client-bundle`,
`e2e`, `living-doc`), qualunque sia il diff: la PR fa solo i controlli veloci, e il gruppo di merge fa girare tutte le
shard sull'albero esatto che main ricevera' (18/12/2026: con 20 job insieme sul piano Free, due CI complete per card
fermavano la coda per ore). Su `merge_group` il job `e2e (0)` SHALL far girare, accanto alle otto shard, le spec e2e
legate ai file che il diff del gruppo tocca, anche fuori dal tier PR (`check:e2e-touched --base` = `merge_group.base_sha`),
che fino al 18/12/2026 giravano sulla PR: senza, un cambio a una superficie solo-nightly arriverebbe su main non misurato.
`unit-scope` NON SHALL dipendere da `changes`: parte con la run, accanto a `changes`, cosi' le shard unit di un diff largo
aspettano il piu' lento dei due e non la loro somma. I test unit dei file toccati dalla PR SHALL girare in un solo job: `gates` per un diff stretto
(`--no-full`), i quattro `unit-shard` per un diff largo. Su `merge_group` e `push` ogni job e ogni passo che gira
SHALL essere uguale al punto in cui la modifica e' partita da `origin/main` (`git merge-base HEAD origin/main`; senza
storia, come nei checkout a profondita' 1 della coda e del push, `origin/main` stesso) (confronto semantico: stesso `if`,
stesse dipendenze, stesso testo, stessa matrice), salvo le differenze che la PR dichiara riga per riga in un file `.txt` suo sotto
`.github/ci-queue-changes/`: la dichiarazione sta nel diff, cosi' la review vede che il cancello cambia di proposito.
Un file per modifica, mai un elenco unico: GitHub non applica `merge=union` e due PR che aggiungevano righe allo stesso
file finivano in conflitto.
Contano solo le righe che la PR aggiunge rispetto a quella base: una riga lasciata da una PR vecchia non dichiara niente.
Un ramo rimasto indietro che non tocca la coda SHALL restare verde: la differenza e' di main, non sua.

#### Scenario: PR stretta
- **THEN** nessun job e2e parte, e i test toccati girano solo in `gates`

#### Scenario: PR larga
- **THEN** i test toccati girano solo negli `unit-shard`

#### Scenario: gruppo di merge
- **THEN** girano le otto shard e `e2e (0)` con le spec toccate dal diff del gruppo; il push su main non ha `e2e (0)`

#### Scenario: merge_group e push
- **THEN** nessuna differenza di job, passi, dipendenze o matrice rispetto alla base con `origin/main`, salvo quelle dichiarate

#### Scenario: un ramo indietro che non tocca la coda
- **GIVEN** un ramo nato prima che main cambiasse un passo di `merge_group`, che non tocca `ci.yml`
- **THEN** il test SHALL passare senza che il ramo unisca main

#### Scenario: una PR che cambia la coda di proposito
- **GIVEN** una PR che cambia un passo di `merge_group` e scrive la riga della differenza in un file nuovo sotto `.github/ci-queue-changes/`
- **THEN** il test SHALL passare, e la stessa PR senza la riga SHALL restare rossa

> Test: `scripts/ci-queue-changes.test.ts` (la dichiarazione) e `scripts/ci-pr-jobs.test.ts` (il confronto con la base su `origin/main`).

#### Scenario: un job e2e torna sulla PR, o le spec toccate escono dalla coda, o i test toccati girano due volte
- **THEN** il test SHALL diventare rosso

### Requirement: QG-CI-QUARANTINE-01 - Solo un'instabilità provata su main entra in quarantena, e ne esce o fa rosso

Un file di test SHALL entrare in quarantena solo da una run di main: rosso e poi verde a un retry dello stesso sha (instabile), o rosso, verde e di nuovo rosso su sha di main che non lo toccano (intermittente). Il rosso di una PR SHALL restare rosso e non aprire la quarantena. Sulle PR un file in quarantena SHALL girare fino a 3 volte e bloccare se è rosso 3 volte su 3; un file che il diff tocca SHALL bloccare sempre. Un file SHALL uscire dopo 5 verdi di fila su main, con un giro giornaliero sulla punta di main; oltre 10 voci o 14 giorni la CI di main SHALL essere rossa. Ogni voce SHALL avere un proprietario e una card.

#### Scenario: rosso e poi verde sullo stesso commit di main
- **WHEN** un file di test è rosso su main e il retry dello stesso sha è verde
- **THEN** il file entra in quarantena con causa `flaky` e la run non è rossa per lui

#### Scenario: il rosso di una PR
- **WHEN** un file di test è rosso su una PR, anche se verde al retry
- **THEN** la PR è rossa e lo stato della quarantena non cambia

#### Scenario: una PR rompe un test in quarantena
- **WHEN** un file in quarantena è rosso 3 volte su 3 su una PR
- **THEN** la PR è rossa

#### Scenario: oltre il tetto
- **WHEN** la quarantena ha più di 10 voci o una più vecchia di 14 giorni
- **THEN** `ci-quarantine.ts alarms` esce 1 e la CI di main è rossa

### Requirement: QG-PR-OVERLAP-01 - Le PR aperte che si sovrappongono si vedono subito
A ogni evento di una PR (apertura, push, pronta, bozza, chiusura) la CI SHALL ricalcolare le sovrapposizioni fra tutte le PR aperte non bozza per area (cartella del componente o della schermata, capability OpenSpec, altrimenti il file, rename compresi; file rumore esclusi; i file registro, come `ci.yml` o le liste dove ognuno aggiunge la sua riga, contano solo se le modifiche si toccano: stesso job, stessa riga o riga accanto a una riscritta; tutto dal file di config del repo) e per id di requisito aggiunto, e SHALL allineare label, commento e status su ogni PR coinvolta. La sola sovrapposizione d'area non blocca; lo stesso id aggiunto da due PR aperte SHALL dare status rosso su entrambe. Le letture SHALL costare, con N PR aperte, ceil(N/25) pagine GraphQL, una query per i testi delle spec e dei registri e una lettura REST per ogni PR non bozza con un rename o una modifica a un file registro.

#### Scenario: Due PR sulla stessa cartella
- **WHEN** una seconda PR viene aperta su un file della stessa cartella componente di una PR aperta
- **THEN** entro un minuto entrambe hanno la label `sovrapposizione` e il commento

#### Scenario: Due PR che aggiungono una riga allo stesso registro
- **WHEN** due PR aggiungono ciascuna una riga in fondo alla stessa lista di `check-deadcode-blindspots.ts`, o step a job diversi di `ci.yml`
- **THEN** quel file non le segnala; due PR sullo stesso job di `ci.yml` invece sì

#### Scenario: Merge della prima
- **WHEN** la PR A viene unita o chiusa
- **THEN** la PR B, che si sovrapponeva solo con A, perde la label

#### Scenario: Id doppio
- **WHEN** due PR aperte aggiungono MOBILE-CHROME-14
- **THEN** lo status `pr-overlap/req-id` è rosso su entrambe

### Requirement: QG-REQ-IDS-01 - Gli id di requisito non collidono
`check:req-ids` SHALL fallire se un id è definito due volte nelle spec o se una change attiva aggiunge un id già esistente o aggiunto da un'altra change.

#### Scenario: Due change con lo stesso id
- **WHEN** due change attive aggiungono MOBILE-CHROME-14
- **THEN** `check:req-ids` esce 1 e nomina entrambe

### Requirement: QG-E2E-SHADOW-01 - La quarantina e2e per 48 ore registra soltanto, in ombra
Per 48 ore la CI SHALL solo registrare, per ogni test e2e che fallisce e poi passa sullo stesso commit di main (nella forma dei risultati di Playwright, `flaky`), il file, il titolo, il progetto, i tentativi, il primo errore, lo sha e la run, in `e2e-shadow.json` sul ramo `ci-state`. La registrazione SHALL NOT cambiare nessun esito della CI: né il codice d'uscita degli shard, né `quarantine.json`, né quali test girano; un rapporto illeggibile significa «nulla visto». Attivare una quarantena e2e vera SHALL essere deciso dalla regia sui numeri registrati.

#### Scenario: un test e2e fallisce e poi passa sullo stesso commit
- **WHEN** un rapporto Playwright ha un test con un risultato rosso seguito da uno verde
- **THEN** il test è registrato con file, titolo, tentativi e primo errore

#### Scenario: in ombra nessun esito cambia
- **WHEN** `record` legge rapporti con test rossi, flaky o illeggibili
- **THEN** esce 0 e non scrive `quarantine.json`

### Requirement: QG-E2E-QUARANTINE-01 - La quarantena e2e ha una scadenza e fuori dalla coda le spec girano di notte
Un elenco versionato (`scripts/e2e-quarantine.json`) SHALL nominare, per ogni spec in quarantena, il file, il motivo, la card di cura e la data di scadenza (7 giorni). Le spec in elenco SHALL NOT girare nel livello e2e che blocca la merge queue (piano, `testIgnore` e `check:e2e-touched`), e SHALL girare sempre in `e2e-nightly.yml`, dove il loro esito è registrato. Passata la scadenza il controllo `check:e2e-quarantine`, nei gates, SHALL uscire 1 finché la spec non esce dall'elenco o non è rinnovata con un motivo.

#### Scenario: una spec in elenco
- **WHEN** una spec è nell'elenco
- **THEN** manca dal comando e2e della coda ed è nel comando di `e2e-nightly.yml`

#### Scenario: scadenza passata
- **WHEN** la scadenza di una spec in elenco è prima di oggi
- **THEN** `check:e2e-quarantine` esce 1 e nomina la spec
