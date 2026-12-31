## Purpose

Le cose che tengono il server in piedi e non si vedono da nessuna schermata: la
serializzazione, la memoria che torna al sistema, la porta che qualcun altro ha
preso, e il modo di aspettare un processo senza pagarlo a turni.

## Background

TRE GUASTI MISURATI, TUTTI INVISIBILI DALL'INTERFACCIA.

Il 19/08/2026, con la segnalazione «1,8 GB», il server di produzione misurava
**936 MB di impronta, con un picco storico di 2,4 GB** — e un heap dichiarato di
**52 MB**. La memoria non era occupata dal programma: era stata scambiata su
disco e mai restituita.

Il 20/08/2026, sulla macchina di chi lo usa: il server di un ALTRO progetto,
avviato a mano sulla stessa porta, se l'era presa. **Per nove ore.** Rispondeva
200, quindi ogni controllo di raggiungibilità diceva che andava tutto bene.

E un difetto di forma che uccideva il processo: una promessa lasciata nella mappa
in stato di rifiuto senza nessuno che la gestisse. Sotto questo runtime un
rifiuto non gestito TERMINA il processo — quindi una funzione che falliva uccideva
il server.

## Requirements

### Requirement: RUNTIME-01 — Una promessa nella mappa non può MAI restare rifiutata senza gestore

La coda che serializza il lavoro per chiave NON SHALL mai conservare una promessa
in stato di rifiuto priva di gestore. Sotto questo runtime un rifiuto non gestito
TERMINA il processo: una funzione che fallisce uccideva il server.

L'errore SHALL comunque raggiungere CHI HA CHIAMATO — sopprimerlo per proteggere
il processo trasformerebbe un guasto rumoroso in uno silenzioso.

Dopo un fallimento la coda SHALL continuare a serializzare le chiavi successive.

Chiamate concorrenti sulla STESSA chiave SHALL essere strettamente serializzate;
chiavi DIVERSE SHALL poter procedere in parallelo.

La struttura interna SHALL essere liberata quando tutto il lavoro è concluso: una
coda che ricorda per sempre le chiavi già finite è una perdita che cresce con
l'uso.

La prova SHALL essere fatta in un PROCESSO FIGLIO che deve uscire con esito
zero: è l'unico modo di dimostrare che il processo non muore, perché un test che
gira nello stesso processo non può osservare la propria morte.

#### Scenario: una funzione che fallisce
- **GIVEN** un lavoro in coda che solleva
- **THEN** il processo SHALL restare vivo e l'errore SHALL arrivare al chiamante

#### Scenario: dopo il fallimento
- **GIVEN** una coda che ha appena visto fallire un lavoro
- **THEN** SHALL continuare a servire le chiavi successive

### Requirement: RUNTIME-02 — Una richiesta ripetuta si riconosce, e la memoria non cresce all'infinito

Una richiesta che modifica, RIPETUTA con la stessa chiave entro una finestra,
SHALL restituire il valore già prodotto invece di rifare il lavoro.

La finestra SHALL coprire qualunque ripetizione realistica, e il confine SHALL
essere INCLUSO: esattamente alla scadenza la voce vale ancora.

Una voce scaduta SHALL essere rimossa quando la si cerca, e la struttura SHALL
essere ripulita da sé quando cresce oltre una dimensione dichiarata — ma la
pulizia NON SHALL portare via le voci ancora valide.

Ricordare di nuovo la stessa chiave SHALL sovrascrivere il valore E rinnovare la
finestra.

Una chiave sconosciuta SHALL dare NIENTE, mai un valore.

#### Scenario: esattamente alla scadenza
- **GIVEN** una voce la cui finestra scade in questo istante
- **THEN** SHALL valere ancora

#### Scenario: la mappa cresce
- **GIVEN** più voci del limite dichiarato
- **THEN** le scadute SHALL essere rimosse e le valide SHALL restare

### Requirement: RUNTIME-03 — La memoria si restituisce quando la macchina è ferma, e mai alla cieca

La restituzione della memoria al sistema SHALL essere tentata periodicamente, e
SOLO quando l'impronta supera una soglia dichiarata. Sotto soglia NON SHALL essere
pagata nessuna pausa: una pausa gratuita è puro costo.

La soglia SHALL tenere conto di quanto occupa un server appena partito, e il
confine SHALL essere INCLUSO.

L'operazione NON SHALL fermare il sistema mentre una CARTA della board sta
lavorando. SHALL invece poter procedere mentre una chat sta scrivendo: la pausa
misurata è di pochi millisecondi, e vietarlo su ogni stream significherebbe non
farlo MAI su una macchina dove uno stream è quasi sempre aperto.

NON SHALL procedere per un turno che vive solo nel ponte: quello è un turno
adottato, e tagliarlo è esattamente il danno che si vuole evitare.

Un'impronta ILLEGGIBILE SHALL far saltare il giro, non raccogliere alla cieca:
senza misura non si sa se serviva né se è servito.

L'impronta SHALL essere riletta DOPO che il sistema ha ripreso le pagine, o il
registro riporta «zero recuperati» su un recupero che invece c'è stato.

SHALL essere registrato solo un recupero VISIBILE: una riga ogni pochi minuti che
dice «niente» è rumore che seppellisce le righe che contano.

#### Scenario: una carta al lavoro
- **GIVEN** una carta della board in lavorazione
- **THEN** NON SHALL essere fermato il sistema

#### Scenario: impronta illeggibile
- **GIVEN** una misura dell'impronta non disponibile
- **THEN** il giro SHALL essere saltato

### Requirement: RUNTIME-04 — Chi risponde sulla nostra porta si riconosce dalla FORMA, non dal codice

Il sistema SHALL verificare che chi risponde sulla propria porta sia sé stesso, e
il riconoscimento SHALL essere sulla FORMA della risposta, non sul codice di
stato. Un intruso che risponde 200 supera ogni controllo di raggiungibilità: è
esattamente quello che è successo per nove ore.

Un contenuto valido ma di un altro programma NON SHALL passare.

NESSUNO che risponde NON SHALL essere un allarme: è lo stato normale prima
dell'avvio.

Il sistema NON SHALL accusare SÉ STESSO quando il processo trovato è il proprio.

Un intruso che non si riesce a identificare SHALL essere comunque DENUNCIATO: non
sapere chi è non è una ragione per tacere.

Una sonda che FALLISCE NON SHALL diventare un allarme: un errore di rete non è
un'invasione.

SHALL essere interrogata la rotta più economica sull'indirizzo locale, provando
prima il protocollo cifrato e ripiegando sull'altro — o un server che parla solo
in chiaro viene letto come «silenzio».

#### Scenario: un altro programma che risponde 200
- **GIVEN** un server estraneo sulla stessa porta che risponde correttamente
- **THEN** SHALL essere denunciato

#### Scenario: nessuno in ascolto
- **GIVEN** nessuna risposta sulla porta
- **THEN** NON SHALL essere emesso nessun allarme

### Requirement: RUNTIME-05 — Aspettare un processo si paga una volta, non a turni

Un agente SHALL poter ASPETTARE la fine di un processo, o una riga che compare
nella sua uscita, invece di richiedere l'uscita a ripetizione. Ogni richiesta
ripetuta è un turno del modello, e un turno costa contesto.

Il tempo massimo di attesa SHALL avere un TETTO, e il tetto SHALL stare SOTTO
quello del trasporto che lo porta: superarlo significa che a scadere è il canale,
non l'attesa, e il chiamante non riceve niente. Un valore inutilizzabile SHALL
dare il valore predefinito, mai zero, e SHALL essere accettato anche come testo —
è così che arriva da una richiesta.

Il confronto con la riga attesa SHALL ignorare le maiuscole, e SHALL considerare
anche la riga PARZIALE non ancora terminata: l'ultima riga è spesso proprio
quella che porta l'errore. Un'espressione malformata SHALL dare un errore
LEGGIBILE, non un'eccezione grezza.

La condizione di uscita SHALL poter fermare l'attesa su un processo ANCORA VIVO.

**Scadere NON SHALL essere fallire**: SHALL essere un esito valido, con il punto
a cui si era arrivati, così che l'attesa possa riprendere da lì.

Le righe perse dal contenitore circolare SHALL essere SOMMATE lungo tutta
l'attesa: un conteggio che riparte a ogni giro dice il falso.

Un processo GIÀ finito NON SHALL far aspettare nessuno.

Un'attesa aperta SHALL essere visibile sul PROPRIO processo e solo su quello; due
attese sullo stesso processo SHALL contare entrambe; chiudere due volte NON SHALL
portare via l'attesa di qualcun altro.

#### Scenario: la riga arriva senza a-capo
- **GIVEN** l'uscita che termina con una riga parziale che contiene ciò che si aspetta
- **THEN** SHALL contare come corrispondenza

#### Scenario: l'attesa scade
- **GIVEN** un'attesa che raggiunge il proprio tetto
- **THEN** SHALL essere un esito valido con il punto raggiunto, non un errore

### Requirement: RUNTIME-06 — «Lento» e «morto» si distinguono, e la differenza è il moltiplicatore

Un ponte che RISPONDE LENTAMENTE NON SHALL essere dichiarato morto. La distinzione
SHALL richiedere DUE silenzi insieme: nessuna risposta al battito E nessun byte
in arrivo. Un byte recente — anche di un'ALTRA sessione sullo stesso canale — dice
che il ponte è occupato, non guasto.

Confonderli non costa un errore: costa una RAFFICA. In produzione ha prodotto
**104 scadenze in 9 raffiche, la più grossa di 51 di fila** su topic diversi.
Misurato: sei sessioni con un archivio da 7 MB che si riagganciano insieme mettono
in coda ~44 MB su UN canale, e le risposte escono a scaletta fino a oltre cinque
secondi — nessuna delle due parti è bloccata, è il canale che è pieno. Riciclarlo
lì è ciò che moltiplica il guasto invece di curarlo.

I tempi di attesa SHALL essere DIVERSI secondo il lavoro richiesto: interrogare un
elenco è un giro dentro il processo, mentre avviare un processo nuovo sotto carico
supera la stessa soglia senza che niente sia guasto.

SHALL esistere comunque un TETTO ASSOLUTO: «occupato per sempre» va chiuso lo
stesso. Ma il fallimento per tetto assoluto, arrivato MENTRE i byte scorrevano,
NON SHALL essere ritentato — ritentare un trasferimento da megabyte lo raddoppia.

Un risveglio in ritardo del proprio ciclo NON SHALL essere contato contro il
ponte: racconta noi fermi, non lui.

Un errore APPLICATIVO del processo remoto NON SHALL essere ritentato: si
ripeterebbe identico. Un canale CADUTO invece SHALL riagganciarsi subito, senza
pagare l'attesa; e un canale che sembra sano ma rifiuta la scrittura SHALL essere
buttato e riprovato.

Il secondo tentativo SHALL essere SICURO: un avvio ripetuto SHALL RIPRENDERE il
processo esistente, mai duplicarlo.

Gli avvii SHALL avere un tetto per finestra di tempo. Senza, il 13/08/2026 sono
stati prodotti **1.612 processi su un solo canale in dodici minuti: 36 GB di
scambio su disco e una macchina inutilizzabile.**

Chiudere il client mentre una richiesta è in volo NON SHALL avviare un processo
nuovo e staccato: è la classe di processi randagi già trovata **28 volte su una
sola macchina, alcuni vecchi di tre giorni.**

#### Scenario: pong vecchio, byte recenti
- **GIVEN** nessuna risposta al battito ma byte ancora in arrivo
- **THEN** il canale NON SHALL essere riciclato

#### Scenario: tetto assoluto durante un trasferimento
- **GIVEN** un'attesa che supera il tetto mentre i byte scorrevano
- **THEN** NON SHALL essere ritentata

#### Scenario: la risposta arriva dopo il tetto
- **GIVEN** un'attesa scaduta al tetto, con il canale ancora aperto e un processo remoto che ripete l'identificativo delle richieste
- **WHEN** la risposta arriva dopo
- **THEN** SHALL essere consegnata a chi la aspetta ancora, e un canale caduto prima SHALL chiudere quell'attesa a vuoto

### Requirement: RUNTIME-07 — Prima la cura economica, poi quella cara — e chi rinviene si ferma

La sorveglianza del ponte SHALL agire per GRADI: al primo silenzio completo SHALL
essere reimpostato il CANALE, non terminato il processo.

L'ordine importa e ha un prezzo misurato: fare per prima la cura cara ha pagato il
secondo costo per il primo problema **31 volte** prima del 21/08/2026 — e quella
cura uccide ogni terminale a metà turno.

Fra la cura economica e quella cara SHALL passare del tempo: un reset ha bisogno
di funzionare prima di essere dichiarato inutile.

La cura cara SHALL essere applicata SOLO se il silenzio persiste dopo il reset:
non applicarla mai lascerebbe un processo bloccato senza rimedio.

Una sorveglianza già armata che ricomincia a sentire byte SHALL FERMARSI: chi
rinviene non si termina.

#### Scenario: primo silenzio completo
- **GIVEN** un ponte muto per la prima volta
- **THEN** SHALL essere reimpostato il canale, non terminato il processo

#### Scenario: rinviene dopo l'armamento
- **GIVEN** una sorveglianza armata e byte che tornano ad arrivare
- **THEN** NON SHALL essere terminato niente

### Requirement: RUNTIME-08 — Il binario si risolve per percorso ASSOLUTO, e ciò che è dichiarato ma non esiste non si crede

Il programma esterno da eseguire SHALL essere risolto per percorso ASSOLUTO,
provando le disposizioni note dei vari modi di installarlo: NESSUNA di esse sta
nel percorso scarno di un processo lanciato dal sistema all'avvio, e affidarsi al
nome nudo significa fallire proprio nella configurazione di produzione.

Una scelta ESPLICITA SHALL vincere su tutto — ma solo se punta a un file che
ESISTE. Un percorso dichiarato e inesistente NON SHALL essere creduto sulla
parola: SHALL essere ignorato e SHALL proseguire la ricerca, altrimenti una
variabile stantia in un ambiente spegne una funzione che avrebbe funzionato.

Il percorso restituito, quando NON è nullo, SHALL esistere davvero sul disco: una
risoluzione che restituisce un candidato non verificato sposta il guasto dal
punto in cui si può spiegare al punto in cui non si può.

#### Scenario: una variabile che punta al vuoto
- **GIVEN** una scelta esplicita verso un file inesistente
- **THEN** SHALL essere ignorata e la ricerca SHALL proseguire

#### Scenario: qualcosa è stato risolto
- **GIVEN** un percorso restituito non nullo
- **THEN** SHALL esistere sul disco

### Requirement: RUNTIME-09 — Chi può vivere senza un fornitore NON SHALL chiederlo in modo che SOLLEVI

La ricerca di un fornitore SHALL avere DUE forme: una che SOLLEVA quando il nome
non è registrato, e una che restituisce «niente». Chi può funzionare SENZA quel
fornitore SHALL usare la seconda.

Il costo della forma sbagliata è stato misurato: su una macchina dove l'unico
fornitore registrato era un altro, lo spazzino dei flussi fermi ha sollevato da
un TIMER, il processo è uscito con errore, il server di prova è sparito a metà
corsa e quindici casi successivi sono falliti a zero millisecondi. Chi non ha
quella riga di comando installata avrebbe incontrato lo stesso guasto la prima
volta che un flusso restava zitto per qualche minuto.

Il banco SHALL verificarlo SUL CODICE, non su un caso: OGNI ricerca di forma
opzionale SHALL passare dalla variante che non solleva, e il timer dello spazzino
SHALL essere uno di quelli.

#### Scenario: un nome non registrato
- **GIVEN** una ricerca opzionale di un fornitore assente
- **THEN** SHALL restituire «niente», non sollevare

#### Scenario: il codice, non il caso
- **GIVEN** una nuova ricerca opzionale scritta con la forma che solleva
- **THEN** il banco SHALL fallire

### Requirement: RUNTIME-10 — La cache locale ha un TETTO, e non riscrive ciò che è già uguale

La cache dei messaggi SHALL avere un TETTO in BYTE sulla voce SERIALIZZATA, non
sul numero di messaggi. Superare la quota dello spazio locale fa fallire OGNI
scrittura dell'applicazione — compresa la coda dei messaggi scritti e non ancora
consegnati.

Un singolo messaggio più grande del tetto NON SHALL essere scritto: la voce SHALL
essere TOLTA. Senza niente in cache NON SHALL essere toccato il disco. Con molti
messaggi enormi, nemmeno la coda da uno SHALL essere scritta. Il ciclo che accorcia
la coda NON SHALL scrivere comunque quando è sceso all'ultimo elemento.

La coda SHALL essere accorciata finché entra, e ciò che entra SHALL essere scritto
INTERO. Nessun messaggio SHALL produrre una lista VUOTA, non l'elenco intero: è la
trappola di un taglio con indice zero.

Un contenuto IDENTICO a quello già in cache NON SHALL essere riscritto — e
l'identità SHALL essere valutata sul carico DOPO la potatura, non sull'elenco di
partenza. Un solo messaggio in più, o un byte cambiato nell'ultimo, SHALL far
partire la scrittura.

La potatura per rientrare nel budget SHALL buttare le voci GROSSE e tenere le
piccole, SHALL buttarne QUANTE SERVONO, e una voce più grande del budget intero
SHALL andarsene.

Il guadagno SHALL essere MISURATO da un banco comparativo, non dichiarato.

#### Scenario: la stessa storia idratata venti volte
- **GIVEN** venti idratazioni identiche
- **THEN** SHALL essere scritta una volta sola

#### Scenario: venti turni che crescono
- **GIVEN** venti scritture realmente diverse
- **THEN** SHALL essere scritte tutte

### Requirement: RUNTIME-11 — Gli orologi girano SOLO quando la finestra è viva, e una vista figlia non li ferma

Gli orologi e le letture periodiche SHALL girare quando la finestra è VISIBILE e
A FUOCO, e SHALL dormire quando non lo è.

Una vista FIGLIA che ha preso il fuoco NON SHALL contare come «la finestra non è
a fuoco»: un clic dentro una superficie nativa rende figlia la vista, e il
documento ospite legge di non avere il fuoco ESATTAMENTE mentre la persona sta
usando l'applicazione — senza questo ramo tutti i terminali visibili
precipitavano a un quarto della loro cadenza.

Una figlia viva NON SHALL sovrascrivere un documento NASCOSTO: nascosto vince su
a-fuoco.

L'assenza degli strumenti per saperlo — un contenitore vecchio, un contesto senza
documento — SHALL fallire APERTO.

#### Scenario: un clic dentro una vista figlia
- **GIVEN** il fuoco su una vista figlia viva
- **THEN** gli orologi SHALL continuare a girare

#### Scenario: la finestra nascosta
- **GIVEN** il documento nascosto e una figlia viva
- **THEN** gli orologi SHALL dormire

### Requirement: RUNTIME-12 — Il polso della connessione si misura sulla RISPOSTA, non sull'invio

Il controllo di vitalità della connessione SHALL guardare la RISPOSTA, non solo
mandare la richiesta: mandarla senza mai guardare l'esito lascia viva una
connessione mezza-aperta — nessun evento scatta, la chiusura non arriva, e la
ripresa non parte mai.

Senza risposta entro la finestra la connessione SHALL essere CHIUSA e la ripresa
SHALL ripartire. Una risposta ricevuta SHALL far RIPARTIRE il conto: è il tempo
dalla RISPOSTA che conta, non quello dall'apertura. La risposta SHALL contare come
segno di vita anche se la validazione la scartasse.

L'orologio scaduto SHALL SPEGNERSI: nessuna raffica di chiusure sulla stessa
connessione.

Chiudere NON BASTA: lo stato dichiarato SHALL LASCIARE «collegato» anche se
l'evento di chiusura non arriva MAI — misurato staccando la rete, la connessione
resta in chiusura e l'evento non scatta, quindi l'indicatore di assenza di rete
non compariva e la coda in uscita non si svuotava.

Una connessione NUOVA SHALL nascere col polso AZZERATO, non già scaduta.

#### Scenario: la rete staccata
- **GIVEN** una chiusura che non completa mai
- **THEN** lo stato SHALL comunque lasciare «collegato»

#### Scenario: una risposta ricevuta
- **GIVEN** un segno di vita
- **THEN** il conto SHALL ripartire da lì

### Requirement: RUNTIME-13 — Una funzione di riferimento INLINE non chiama un setter di stato

Una funzione passata INLINE come riferimento a un elemento NON SHALL chiamare un
setter di stato: viene ricreata a ogni disegno, quindi viene chiamata a ogni
disegno, e chiamare un setter da lì produce una raffica che porta giù la
superficie.

La forma CORRETTA — scrivere in un riferimento, o estrarre la funzione — SHALL
essere lasciata stare: il repository la usa in molti punti, e un rilevatore che la
segnala viene spento.

Un nome che SEMBRA un setter ma che il file DICHIARA come funzione propria NON
SHALL essere segnalato.

Il rilevatore SHALL leggere il corpo su PIÙ RIGHE, che è come il difetto si
scrive davvero, e il file che aveva il difetto SHALL essere verificato pulito.

#### Scenario: la forma che ha rotto la superficie
- **GIVEN** una funzione di riferimento inline che chiama un setter
- **THEN** il banco SHALL fallire

#### Scenario: una funzione già estratta
- **GIVEN** un riferimento memoizzato
- **THEN** NON SHALL essere segnalato

### Requirement: RUNTIME-14 — Il lucchetto del processo si recupera, e lo stato non esiste mai a metà

Il processo principale SHALL prendere un LUCCHETTO e scrivere il proprio stato,
e il file di stato SHALL essere leggibile SOLO dal proprietario: porta un
segreto.

Un secondo avvio con un lucchetto VIVO SHALL essere rifiutato con un errore
DISTINTO. Un lucchetto il cui processo è MORTO SHALL essere RECUPERATO, e così
uno il cui identificativo è VIVO ma PRECEDE l'ultimo avvio della macchina: gli
identificativi si riciclano.

Rilasciare SHALL togliere ENTRAMBI i file, ed essere IDEMPOTENTE quando non ci
sono.

La lettura di uno stato ASSENTE o CORROTTO SHALL dare «niente», non sollevare.

La scrittura SHALL essere ATOMICA: nessun file temporaneo SHALL restare dopo.

Gli SNAPSHOT dello stato dell'interfaccia SHALL seguire le stesse regole —
atomici, leggibili solo dal proprietario, con una RITENZIONE che tiene i più
recenti e toglie gli altri — e l'elenco SHALL essere ordinato dal più recente.

Il lucchetto SHALL essere preso PRIMA di ogni effetto: database, migrazioni,
riparazioni, ponti, riaggancio delle sessioni. Un avvio che PERDE la corsa SHALL
uscire senza aver toccato niente. Stava in fondo all'avvio, e un secondo processo
apriva il database, migrava, si collegava ai ponti e riagganciava le sessioni
prima di accorgersi del lucchetto: l'unica cosa che SHALL precederlo e' la scelta
della CASA (l'isolamento della copia di lavoro), perche' decide dove il lucchetto
vive.

#### Scenario: un avvio che perde la corsa
- **GIVEN** un lucchetto vivo
- **WHEN** un secondo processo parte
- **THEN** SHALL uscire con errore
- **AND** NON SHALL aver creato il file del database

#### Scenario: un identificativo riciclato
- **GIVEN** un lucchetto il cui processo è vivo ma precede l'ultimo avvio
- **THEN** SHALL essere recuperato

#### Scenario: uno stato corrotto
- **GIVEN** un file illeggibile
- **THEN** SHALL valere «niente», senza sollevare

### Requirement: RUNTIME-15 — Una copia di lavoro si ISOLA su casa propria e su TUTTE le proprie porte

Un avvio da una copia di lavoro dedicata SHALL isolarsi su una propria cartella e
su porte proprie. Le variabili già scelte NON SHALL essere toccate.

L'isolamento SHALL coprire TUTTE le porte, non solo la principale: una copia di
lavoro si isolava sulla prima e si prendeva comunque la seconda, lasciando la
produzione in un ciclo di riavvii con la porta occupata.

Un checkout NORMALE e il percorso dell'applicazione impacchettata SHALL restare
sui valori di produzione.

Il riconoscimento NON SHALL essere per SOMIGLIANZA del nome: un progetto che si
chiama come la cartella delle copie di lavoro, ma sta altrove, NON SHALL essere
isolato — e la cartella base NON SHALL riconoscere sé stessa.

Senza una porta secondaria configurata NON SHALL essere inventato niente da
togliere.

#### Scenario: un avvio da una copia di lavoro
- **GIVEN** un checkout dedicato
- **THEN** SHALL spostare casa e TUTTE le porte

#### Scenario: un progetto che si chiama come la cartella delle copie
- **GIVEN** un percorso che somiglia ma sta altrove
- **THEN** NON SHALL essere isolato

### Requirement: RUNTIME-16 — Il PATH consegnato a un figlio resta un PATH VALIDO su ogni sistema

L'ambiente passato a un processo figlio SHALL usare il separatore di percorso DEL
SISTEMA su cui gira, non uno fisso. Su Windows il carattere `:` non separa: e' la
punteggiatura della LETTERA DI UNITA', e spezzarci sopra un PATH non e' una
divisione fallita — TAGLIA A META' ogni voce sulla sua lettera, e il rimontaggio
produce una stringa sola che il sistema legge come una cartella inesistente.

Il guasto SHALL essere invisibile solo finche' non si cambia sistema: misurato su
Windows 11 il 2026-08-26 dentro un terminale di Topics, `ping` — un comando di
sistema — rispondeva «not recognized». Il PATH del figlio conteneva
`C:\WINDOWS\system32`, ma non come voce propria: incollato dentro un frammento
piu' lungo, e per il sistema quindi inesistente.

Nessuna voce SHALL comparire DUE volte nel PATH arricchito, su nessun sistema: un
PATH che cresce a ogni giro e' un guasto che si vede solo dopo molte aperture.

Le cartelle aggiunte SHALL essere scritte nella grafia del sistema di
destinazione: aggiungere percorsi unix a un PATH di Windows non lo arricchisce,
lo sporca.

#### Scenario: un PATH di Windows non si spezza sulla lettera di unita'
- **GIVEN** un PATH con voci come `C:\WINDOWS\system32`
- **WHEN** l'ambiente del figlio viene arricchito
- **THEN** ogni voce SHALL restare INTERA

#### Scenario: la stessa cartella non entra due volte
- **GIVEN** una cartella gia' presente nel PATH
- **THEN** NON SHALL essere aggiunta di nuovo, su nessun sistema

### Requirement: BUNDLE-RELOAD-01 — Un pacchetto nuovo si PROPONE, non si impone

Un fotogramma che dichiara una revisione DIVERSA da quella caricata SHALL soltanto
ANNUNCIARE che il pacchetto è vecchio, e NON SHALL MAI ricaricare la pagina sotto
le mani di chi la sta usando.

La ricarica manuale SHALL essere l'UNICO percorso che naviga, SHALL forzare
l'aggiramento della cache e SHALL avere un tetto ai tentativi.

Una revisione UGUALE SHALL restare in silenzio: né annuncio né ricarica. E SHALL
restare in silenzio anche quando la pagina ha caricato pezzi differiti con nomi
diversi — quei nomi non sono una revisione.

Un documento NON marcato SHALL essere fuori da questa regola per intero: è il
pacchetto incorporato nel guscio nativo, che non ha da dove ricaricarsi.

#### Scenario: una revisione diversa
- **GIVEN** un fotogramma con revisione non corrispondente
- **THEN** SHALL essere annunciato, e la pagina NON SHALL essere ricaricata

#### Scenario: un documento non marcato
- **GIVEN** il pacchetto incorporato nel guscio
- **THEN** NON SHALL essere annunciato niente

### Requirement: FDLEAK-01 — I descrittori di file tornano dove stavano, o è una perdita

La sonda SHALL leggere il processo in ascolto dalla colonna giusta, saltando
l'intestazione, e SHALL restituire NIENTE quando nessuno ascolta.

Il conteggio NON SHALL contare la sonda stessa, SHALL separare gli stati che sono
la FORMA della perdita — chiuso e in attesa di chiusura — e SHALL reggere una
riga malformata.

Il giudice SHALL PROMUOVERE la misura quando i descrittori tornano dov'erano, e
SHALL promuovere il respiro naturale di un server vivo: un numero che oscilla non
è una perdita.

SHALL BOCCIARE la crescita misurata il 19/08 — centinaia di descrittori in più —
e SHALL bocciare appena si supera la tolleranza dichiarata.

Un CALO di descrittori NON SHALL essere una perdita.

#### Scenario: il respiro di un server vivo
- **GIVEN** un'oscillazione dentro la tolleranza
- **THEN** SHALL essere promossa

#### Scenario: centinaia di descrittori in più
- **GIVEN** una crescita oltre la tolleranza
- **THEN** SHALL essere bocciata

### Requirement: BACKOFF-01 — Il riavvio in produzione rallenta, invece di provare un giro al secondo

Il 17/08: cinquecentosei avvii falliti in dieci minuti e trentotto secondi, un
tentativo al secondo, senza nessun freno. Un ciclo di caduta senza freno riempie
il registro e rende illeggibile l'errore che lo ha causato.

Un processo che muore PRIMA di una soglia dichiarata SHALL contare come
fallimento di AVVIO, e il ritardo prima del tentativo successivo SHALL CRESCERE
per moltiplicazione — non di un passo fisso — fino a un TETTO.

Il primo fallimento SHALL avere il ritardo minimo. ZERO fallimenti di avvio SHALL
significare NESSUN ritardo: è il caso di un crash in produzione dopo un avvio
riuscito, e lì si riparte subito.

Nessun ritardo SHALL superare il tetto.

Lo script SHALL DICHIARARE la soglia, il ritardo iniziale e il tetto, SHALL
STAMPARE il ritardo che sta applicando, e le costanti dichiarate SHALL coincidere
con quelle su cui la verifica si basa: due copie che divergono rendono la
verifica un'opinione.

#### Scenario: cinque avvii falliti di fila
- **GIVEN** una sequenza di fallimenti di avvio
- **THEN** il ritardo SHALL crescere moltiplicando, fino al tetto

#### Scenario: un crash dopo un avvio riuscito
- **GIVEN** nessun fallimento di avvio
- **THEN** NON SHALL esserci ritardo

### Requirement: BIRTH-01 — Non si uccide un server che non ha ancora finito di nascere

Il ricaricamento a caldo chiede al server di riavviarsi da solo quando i turni
finiscono, e solo se il server non risponde lo taglia con un SIGTERM. La
domanda viaggia sulla porta HTTP: un server ancora dentro l'avvio quella porta
non l'ha aperta, quindi non risponde — ed è VIVO, non muto.

Trattare quel silenzio come rifiuto è una trappola che si autoalimenta: il
rimpiazzo impiega più tempo a nascere di quanto ne passi fra due eventi, quindi
l'evento successivo lo trova nella stessa finestra e lo uccide di nuovo. Il
26/08: novecentonovantadue uscite nel registro e circa diciassette minuti con
l'applicazione irraggiungibile, ogni ciclo chiuso da «SIGTERM received during
init — nothing owned yet». Il pannello Kanban rispondeva ECONNREFUSED.

Prima di decidere qualunque cosa su un server, il sorvegliante SHALL misurarne
l'ETÀ, e un server più giovane di una soglia DICHIARATA SHALL essere
considerato IN NASCITA, mai muto.

Su un server in nascita il giro NON SHALL essere saltato — un ricaricamento
perso è un server che gira con codice vecchio senza dirlo — bensì RINVIATO fino
al compimento della soglia, e il rinvio SHALL essere STAMPATO con l'età
misurata. Un server che esce da solo durante il rinvio SHALL interrompere
l'attesa: non c'è più niente da ricaricare.

Il SIGTERM SHALL restare raggiungibile per un server che tace ANCHE dopo aver
superato la soglia, ma solo dopo averlo richiesto per tutta la finestra che il
server stesso si concederebbe (vedi RGATE-05): un server maturo che non risponde
è quasi sempre un server in swap, non uno muto, e il 14/09/2026 tagliarlo dopo
due minuti di richieste corte ha interrotto tre card a metà turno.

#### Scenario: evento di ricaricamento su un server appena nato
- **GIVEN** un server vivo da meno della soglia dichiarata
- **THEN** il ricaricamento SHALL essere rinviato, e NON SHALL partire nessun SIGTERM

#### Scenario: evento di ricaricamento su un server maturo che non risponde
- **GIVEN** un server vivo da più della soglia dichiarata
- **THEN** il sorvegliante SHALL procedere a richiederlo, e il SIGTERM SHALL restare disponibile allo scadere della finestra

#### Scenario: il server esce da solo mentre si aspetta la sua nascita
- **GIVEN** un rinvio in corso
- **WHEN** il processo sorvegliato termina
- **THEN** l'attesa SHALL interrompersi

### Requirement: RESTORECAP-01 — Il riscaldamento all'avvio non può affamare il proprio mietitore

Il ripristino dei contesti browser rilanciava con entusiasmo i più recenti a ogni
avvio. La mietitura dell'INTERO processo browser, poche righe sopra nello stesso
file, pretende ZERO contesti per cinque minuti. Le due cose insieme non possono
convivere: se ogni avvio ne rimette otto, quello zero non arriva mai.

Il riscaldamento all'avvio SHALL avere un TETTO, e il tetto SHALL essere
REGOLABILE.

La mietitura del browser SHALL continuare a dipendere da ZERO contesti — è quel
predicato a rendere il tetto necessario.

Il ripristino PIGRO SHALL esistere davvero, altrimenti un tetto a zero
perderebbe qualcosa invece di rimandarlo.

#### Scenario: il tetto a zero
- **GIVEN** nessun contesto riscaldato all'avvio
- **THEN** i contesti SHALL essere ripristinati alla prima richiesta

#### Scenario: otto contesti recenti
- **GIVEN** più contesti del tetto
- **THEN** SHALL essere riscaldati fino al tetto

### Requirement: BUNDLE-REV-01 — Un ridispiegamento IDENTICO non annuncia niente

Senza il segnale di attivazione il sorvegliante SHALL essere INERTE: nessun
osservatore, nessun annuncio, nessuna revisione.

Con il segnale attivo, una RAFFICA di scritture che termina in un pacchetto nuovo
SHALL produrre UN SOLO annuncio, che porta la revisione.

**Un ridispiegamento IDENTICO byte per byte — stessa revisione — NON SHALL
annunciare niente e NON SHALL sbiancare nessuna finestra.** È il caso frequente,
ed è quello che rende il segnale credibile.

L'arresto SHALL zittire un annuncio già in coda.

La revisione SHALL essere l'elenco ORDINATO e UNICO dei nomi degli artefatti, e
un documento principale MANCANTE SHALL dare una revisione VUOTA — non una
inventata.

Il marchio SHALL essere iniettato subito dopo l'apertura dell'intestazione; una
revisione VUOTA SHALL lasciare il documento identico byte per byte, perché non
c'è niente da promettere; e senza intestazione SHALL essere anteposto invece di
essere perso. Il giro completo SHALL restituire ciò che la lettura aveva
prodotto.

#### Scenario: un ridispiegamento identico
- **GIVEN** lo stesso pacchetto ripubblicato
- **THEN** NON SHALL essere annunciato niente

#### Scenario: una raffica di scritture
- **GIVEN** più scritture ravvicinate che finiscono in un pacchetto nuovo
- **THEN** SHALL uscire un solo annuncio

### Requirement: BUNDLE-TOAST-01 — Si CHIEDE di ricaricare, non si ricarica

Il percorso della freschezza del pacchetto NON SHALL più ricaricare la finestra
sotto le mani di chi la usa.

Un segnale di pacchetto vecchio SHALL mostrare un avviso e NON SHALL navigare;
il gesto sull'avviso SHALL ricaricare.

L'avviso SHALL potersi congedare, e SHALL RIPRESENTARSI a un nuovo segnale: chi
lo ha chiuso una volta non ha detto «mai più».

#### Scenario: un segnale di pacchetto vecchio
- **GIVEN** una revisione diversa
- **THEN** SHALL comparire l'avviso, senza navigare

#### Scenario: l'avviso congedato e un nuovo segnale
- **GIVEN** un secondo segnale dopo il congedo
- **THEN** l'avviso SHALL ripresentarsi

### Requirement: BUNDLE-TOAST-02 — Un chunk che non si carica non è MAI muto

Un caricamento lazy che fallisce perché il chunk non esiste più (404 dopo una
ricostruzione) SHALL far comparire l'avviso di
ricarica, in produzione come in sviluppo, anche quando chi lo ha chiesto ne
ingoia l'errore. Un chunk arrivato che lancia un errore NON è un pacchetto
vecchio: SHALL finire nel log, senza proporre la ricarica come cura, né
dall'avviso né dal chip. Vale anche per `vite:preloadError`, che Vite emette
per QUALSIASI rifiuto dell'import: conta solo se il suo `payload` è un chunk
che non è arrivato.

L'avviso SHALL essere nel viewport anche con la sidebar chiusa, e SHALL non
coprire il composer: con la sidebar chiusa sta in una riga sua sotto le pane,
non sopra di esse.

Il selettore del modello SHALL rispondere al clic fallito (l'avviso, e il chip
che segnala il fallimento), e il clic successivo, col chunk di nuovo
raggiungibile, SHALL aprire il menu: WebKit ricorda un modulo fallito per tutta
la vita del documento, quindi il nuovo tentativo SHALL chiederlo con un URL
nuovo.

Un pannello il cui chunk non arriva SHALL guastarsi da solo: il resto
dell'app, barra laterale compresa, SHALL restare. La sua «Ricarica» (o
«Riprova», BUNDLE-TOAST-03), a server tornato, SHALL riportare la finestra con quel pannello aperto, anche in WebKit,
che dopo un ricarico rifiuta ancora un chunk fallito se non lo si richiede
prima.

#### Scenario: un pannello mai aperto, col server giù
- **GIVEN** un pannello mai aperto e il server spento
- **WHEN** lo si apre, il server torna e si preme «Riprova», se non si è già ripreso da solo
- **THEN** la barra laterale SHALL essere rimasta visibile e il pannello SHALL aprirsi

#### Scenario: il chunk del menu risponde 404
- **GIVEN** una chat aperta e il chunk del menu che risponde 404
- **WHEN** si clicca il chip del modello
- **THEN** l'avviso di ricarica SHALL essere nel viewport e il chip SHALL segnare il fallimento

#### Scenario: il chunk torna raggiungibile
- **GIVEN** un clic fallito
- **WHEN** il chunk torna raggiungibile e si clicca di nuovo
- **THEN** il menu SHALL aprirsi con le sue righe

#### Scenario: sidebar chiusa su un topic con una conversazione
- **GIVEN** la sidebar chiusa e il composer in fondo alla finestra
- **WHEN** il chunk del menu risponde 404 e si clicca il chip
- **THEN** l'avviso SHALL essere nel viewport e ogni controllo del composer SHALL restare l'elemento sotto il proprio centro

#### Scenario: il chunk arriva e lancia un errore
- **GIVEN** il chunk del menu che risponde 200 e lancia un errore mentre si valuta
- **WHEN** si clicca il chip del modello
- **THEN** l'errore SHALL finire nel log, l'avviso di ricarica SHALL NON comparire e il chip SHALL segnare l'errore senza proporre la ricarica

### Requirement: BUNDLE-TOAST-03 — Un pezzo dell'app perso per colpa della rete si riprende da solo

Quando un pezzo dell'app (un pannello, la chat, la barra laterale, un avviso) non arriva perché la rete è cambiata,
è caduta o il server riparte, l'app SHALL chiederlo di nuovo da sola: subito, poi con attese crescenti per circa 16
secondi, e subito quando il browser dice che la rete è tornata. Nel frattempo SHALL restare lo stato di caricamento
che c'è già, senza pagina d'errore e senza avviso di ricarica. La pagina NON SHALL ricaricarsi da sola.

La causa SHALL essere decisa chiedendo al server quel pezzo, non dal testo dell'errore, che è lo stesso: se il pezzo
non esiste più è una versione vecchia, e l'avviso di BUNDLE-TOAST-02 SHALL uscire subito, senza attese.

Un browser ricorda per tutta la vita del documento ogni file che non è arrivato, anche quelli condivisi da più pezzi:
il nuovo tentativo SHALL riportare anche loro, e nessun modulo SHALL girare in due copie.

Se la rete non torna, il pannello SHALL dire «Connessione assente» con «Riprova», che chiede quel pezzo senza
ricaricare la finestra. L'errore tecnico del browser NON SHALL stare in vista: lo porta il pulsante «Copia i dettagli». A rete tornata SHALL riprendersi anche senza premere.

#### Scenario: la rete cambia mentre la chat si carica
- **GIVEN** i primi tre caricamenti del pezzo della chat interrotti, col server che risponde
- **THEN** la chat SHALL aprirsi, senza che una pagina d'errore o un avviso sia mai comparso

#### Scenario: la rete cade su tutti i pezzi insieme
- **GIVEN** ogni pezzo caricato all'apertura interrotto una volta
- **THEN** la barra laterale e la chat SHALL aprirsi, senza pagina d'errore

#### Scenario: rete assente, poi torna
- **GIVEN** la rete assente oltre l'ultimo tentativo
- **THEN** SHALL comparire «Connessione assente», non «Nuova versione disponibile»
- **WHEN** la rete torna e si preme «Riprova»
- **THEN** la chat SHALL aprirsi nello stesso documento

#### Scenario: il pezzo non esiste più
- **GIVEN** il pezzo della chat che risponde 404
- **THEN** «Nuova versione disponibile» SHALL uscire subito

### Requirement: SWCACHE-01 — Un riavvio del server NON serve il guscio VECCHIO dalla cache

Il difetto storico: trattare OGNI fallimento di rete come «sono offline», e
rispondere dalla cache. Un riavvio del server dura mezzo secondo, e in quel mezzo
secondo l'app serviva il guscio di ieri — che poi restava.

Un RIAVVIO — un mezzo secondo di server giù — SHALL essere cavalcato dai
tentativi fino al guscio NUOVO, non fatto cadere sulla cache.

Un server giù A OLTRANZA SHALL esaurire i tentativi e ricadere sul guscio in
cache: l'app installata regge.

Un OFFLINE VERO — rete staccata — SHALL continuare a servire il guscio.

Una pagina aperta SHALL arrivare al server UNA volta sola, anche in Safari: la
risposta che il browser ha già ricevuto SHALL tornare alla pagina senza essere
letta né copiata. Il guscio in cache SHALL essere chiesto a parte, senza far
aspettare la pagina, e solo quando il bundle della pagina aperta è cambiato.
La copia SHALL contenere la pagina e tutti gli script e gli stili che nomina, o
restare quella di prima: una pagina senza i suoi file si apre bianca. Un rinvio
di `/`, per esempio a una pagina di accesso, SHALL NOT diventare la copia.
La copia SHALL essere solo del bundle che l'utente ha aperto attraverso il service
worker, perché solo quella pagina porta in cache anche i pezzi caricati dopo. Dopo
una sola visita SHALL NOT esserci copia: resta l'errore del browser.

#### Scenario: mezzo secondo di server giù
- **GIVEN** un riavvio breve
- **THEN** SHALL essere servito il guscio nuovo

#### Scenario: rete staccata
- **GIVEN** nessuna connessione
- **THEN** SHALL essere servito il guscio in cache

#### Scenario: una pagina aperta con il service worker attivo
- **GIVEN** il guscio in cache dello stesso bundle che il server serve
- **WHEN** si apre un indirizzo di Topics
- **THEN** il server SHALL ricevere quell'indirizzo una volta e nient'altro

#### Scenario: server giù dopo la prima visita
- **GIVEN** l'app aperta una volta sola
- **WHEN** il server resta giù e si apre un indirizzo di Topics
- **THEN** SHALL NOT aprirsi una pagina incompleta o bianca

#### Scenario: server giù dopo la seconda visita
- **GIVEN** l'app aperta due volte
- **WHEN** il server resta giù e si apre un indirizzo di Topics
- **THEN** SHALL aprirsi l'app intera, compresi i pezzi caricati dopo

#### Scenario: un file della versione nuova non arriva
- **GIVEN** una copia offline completa della versione prima
- **WHEN** si rinnova la copia e uno script della pagina nuova fallisce
- **THEN** SHALL restare la copia di prima

### Requirement: RUNTIME-17 — La build PUBBLICATA per Windows regge il suo contratto sulla macchina vera

Le verifiche su Windows SHALL essere fatte contro l'ARTEFATTO che ricevono gli
utenti — l'installazione prodotta dalla pipeline — e non contro una build
locale dello sviluppatore: sono due cose diverse, e la seconda non dice niente
sulla prima.

Il server dell'app installata SHALL dichiarare la stessa versione del binario
che lo ospita, e SHALL dichiararsi fuori dalla modalita' di sviluppo: un
processo di sviluppo rimasto acceso sulla stessa porta e' il modo piu' facile di
credere di aver provato qualcosa.

Le rotte che l'interfaccia interroga all'avvio (`/api/system/status`,
`/api/topics`, `/api/terminal/sessions`, `/api/providers/snapshot`,
`/api/all-boards/tasks`) SHALL rispondere 200 sulla macchina Windows, e una
rotta inesistente SHALL dare 404 e non 500.

Ogni provider dichiarato SHALL portare il proprio nome e il proprio stato: e'
cio' che permette all'app di DIRE che un agente manca invece di aprire una tab
vuota.

Nessun modello SHALL restare senza listino: un costo ignoto si dichiara ignoto,
non si arrotonda a zero.

NOTA SUL LIMITE, che vale piu' di una prova in piu': l'interfaccia NON e'
raggiungibile da fuori. E' compilata dentro `app.exe` e servita da
`tauri://localhost`, la porta del server risponde 503 su `/`, e la porta di
debug di WebView2 non e' apribile a posteriori perche' l'app e' a istanza
singola. Quindi geometria e pixel (pulsanti finestra, campanella, chip
identita', tooltip, banda grigia) restano verificati A MANO sul ferro, e questo
requisito NON li copre. Dichiararlo e' l'unico modo di non far credere a
nessuno che siano automatizzati.

#### Scenario: il server interrogato e' davvero quello installato
- **GIVEN** l'app installata dalla pipeline in esecuzione su Windows
- **WHEN** si leggono `/api/version` e `/api/system/status`
- **THEN** la versione SHALL coincidere con quella del binario
- **AND** `devReload` SHALL essere falso

#### Scenario: le rotte dell'avvio rispondono sulla macchina vera
- **GIVEN** il server dell'installazione
- **WHEN** si interrogano le rotte che l'interfaccia chiama all'avvio
- **THEN** ognuna SHALL rispondere 200
- **AND** una rotta inesistente SHALL rispondere 404

### Requirement: RUNTIME-18 — L'app installata non cerca sulla macchina un runtime che non ha portato

Topics spedisce il server compilato, il ponte PTY compilato e il ponte WebRTC
compilato proprio per non chiedere, a chi la installa, di installare prima
altro. Quel patto NON si mantiene per intenzione: si mantiene un sito di spawn
alla volta, e una sola riga aggiunta mesi dopo lo rompe in silenzio su ogni
macchina tranne quella di chi l'ha scritta.

Ogni comando che il server lancia SHALL appartenere a una di tre famiglie, e la
differenza fra loro e' tutto il punto: INCLUSO NEL PACCHETTO (i sidecar, il cui
percorso assoluto arriva dal guscio in una variabile d'ambiente), RICHIESTO
DALLA TECNOLOGIA SCELTA (`git`, e le CLI `claude` / `codex`, che Topics guida
per progetto), PARTE DEL SISTEMA OPERATIVO (`/bin/sh`, `ps`, `lsof`, `pkill`,
`grep`, `open`, `vm_stat`, `scutil`, `getconf`, `security`).

`node`, `bun`, `npx`, `bunx`, `deno`, `python` NON SHALL MAI comparire come
comando, ne' come valore di ripiego di un comando risolto: il porting del guscio
a Rust e la compilazione del server in un file solo esistono per smettere di
chiederli.

Il gestore di pacchetti con cui si installano le dipendenze o si lancia uno
script di un PROGETTO DELL'UTENTE SHALL essere dedotto dal lockfile di quel
progetto, mai assunto; quando non e' sul PATH il fallimento SHALL NOMINARLO,
sullo stesso canale su cui l'operazione riporta gli altri errori, e NON SHALL
ripiegare in silenzio su un gestore diverso.

Il demone distaccato che ospita i turni di chat SHALL essere avviato dal
PROPRIO eseguibile. In un checkout questo e' il runtime che gia' esegue il
server, con lo script accanto; nel binario compilato lo script non esiste piu'
come file e il binario stesso SHALL saper essere quel demone quando riceve la
bandiera che glielo chiede. La forma precedente (eseguibile + un percorso che
esiste solo in un checkout) non falliva: avviava un SECONDO SERVER distaccato.

L'eccezione a questa regola SHALL essere una FRASE accanto alla riga che la
prende, non una voce in un elenco altrove: la ragione per cui un binario in piu'
e' accettabile si legge dove il binario viene lanciato.

#### Scenario: un comando fuori dalle tre famiglie
- **GIVEN** un sito di spawn nel server con un comando letterale
- **WHEN** quel comando non e' fra quelli permessi e la riga non porta la ragione scritta
- **THEN** il cancello SHALL fallire nominando file, riga e comando

#### Scenario: un runtime come ripiego
- **GIVEN** un comando risolto da una variabile con un valore di ripiego letterale
- **WHEN** quel ripiego e' `node`, `bun`, `npx`, `bunx`, `deno` o `python`
- **THEN** il cancello SHALL fallire

#### Scenario: il binario compilato sa essere il demone
- **GIVEN** il binario del server compilato
- **WHEN** viene lanciato con la bandiera del demone e un socket
- **THEN** SHALL mettersi in ascolto su quel socket
- **AND** NON SHALL avviare un server

### Requirement: RUNTIME-19 — Un'installazione non lascia niente in casa d'altri

L'impronta di un'app installata non si verifica leggendo il codice: si verifica
guardando cosa dice il filesystem dopo. Il server avviato su una HOME vuota,
cablato come lo cabla il guscio desktop, e poi fermato, NON SHALL aver scritto
niente fuori dalla propria radice dati e dalla propria casa.

In particolare NON SHALL scrivere dentro la cartella di configurazione di un
altro strumento: fino al 2026-09-07 il token degli hook finiva in `~/.claude` a
ogni avvio. Leggere la casa di un altro strumento resta lecito ed e' il
prodotto (le sessioni esterne si vedono perche' si leggono); scriverci no.

Cio' che uno strumento terzo crea per conto proprio quando lo si interroga NON
conta come scrittura di Topics, e SHALL essere dichiarato con la misura che lo
dimostra invece di essere taciuto.

#### Scenario: la casa dopo un avvio e una sessione
- **GIVEN** il server avviato con una HOME vuota e usa e getta
- **WHEN** si crea una sessione e poi lo si ferma
- **THEN** ogni voce di primo livello rimasta nella HOME SHALL essere fra quelle dichiarate
- **AND** la cartella `~/.claude` SHALL essere vuota o assente

#### Scenario: la prova non passa a vuoto
- **GIVEN** lo stesso avvio
- **WHEN** si guarda la casa di Topics
- **THEN** SHALL contenere almeno un file, perche' una HOME vuota passerebbe senza dimostrare niente

### Requirement: SHELL-TAURI-01 — Chiedere se c'e' il guscio SHALL rispondere, non sollevare

I soccorritori che riconoscono il guscio Tauri (`client/src/lib/shell/tauri.ts`)
promettono due risposte sole: il guscio, oppure niente. Nessun ambiente SHALL
poterli far sollevare un'eccezione, e in particolare non l'assenza del global
`window`: nessuna finestra e' un modo di NON essere sotto Tauri, non un guasto.

#### Scenario: Un timer scattato dopo che la finestra non c'e' piu'
- **GIVEN** lo smontaggio di una pane browser ha programmato la sua chiusura dietro una grazia di 350 ms
- **AND** nel frattempo chi aveva creato il `window` finto l'ha portato via
- **WHEN** il timer scatta e chiede al guscio di chiudere
- **THEN** la chiamata torna una promessa RIFIUTATA, che il `.catch()` del chiamante raccoglie
- **AND** non viene sollevata nessuna eccezione sincrona, che sfuggirebbe a quel `.catch()` e uscirebbe dal timer

#### Scenario: L'etichetta della finestra senza finestra
- **GIVEN** non esiste nessun global `window`
- **WHEN** si chiede l'etichetta della finestra corrente
- **THEN** la risposta e' nulla, esattamente come fuori da Tauri

#### Scenario: Il rosso finisce su un file innocente
- **GIVEN** un'eccezione sincrona sfugge da un timer dopo la fine del file che l'ha programmato
- **WHEN** la suite passa al file successivo dello shard
- **THEN** quel file muore con «Cannot call describe() after the test run has completed», pur non avendo niente a che vedere con le pane browser
- **AND** il bersaglio cambia a ogni giro, perche' la vittima e' semplicemente chi viene dopo

### Requirement: RUNTIME-20 — Dopo una riconnessione il recupero si aggancia alla SOCKET, non allo stato mostrato

Lo stato di connessione mostrato all'interfaccia e' ADDOLCITO di proposito: tiene
«collegato» per tre secondi cosi' la barra non lampeggia su un singhiozzo. La
ripresa automatica invece riparte dopo UN secondo, e una sonda di risveglio anche
prima: la caduta ordinaria quindi non produce nessun fronte su quello stato.

Il recupero che una connessione nuova deve al client — svuotare la coda in uscita,
rinfrescare l'elenco delle conversazioni, ricaricare la storia delle chat aperte,
ri-annunciare la presenza e le sottoscrizioni — NON SHALL essere agganciato a quel
fronte. SHALL essere agganciato alla RI-APERTURA della connessione, che nessuna
grazia nasconde.

Il server NON rigioca i turni finiti a una connessione che si apre: la storia
maturata mentre il client era staccato esiste solo su disco, quindi il recupero e'
l'unico modo di vederla senza ricaricare la pagina.

La PRIMA apertura della pagina NON SHALL far scattare il ricarico della storia: la
partenza a freddo e' gia' servita dal montaggio della chat e dell'elenco, e
raddoppiarla faceva lampeggiare la lista dei messaggi.

L'ELENCO delle conversazioni SHALL invece essere riletto una volta anche alla prima
apertura, a primi fotogrammi fatti: alla partenza si legge prima che la connessione sia
aperta, e una conversazione spostata, rinominata o creata in quel mezzo non arrivava ne'
dall'elenco ne' dalla connessione, fino al ricarico.

L'annuncio di presenza SHALL invece partire a OGNI apertura, prima compresa: un
annuncio spedito mentre la socket e' ancora in handshake viene lasciato cadere, e
senza quello all'apertura la finestra resterebbe senza presenza per il server.

Le conversazioni aperte SHALL essere lette al momento della ri-apertura, non
catturate al momento dell'iscrizione: una chat aperta mentre la rete era giu' e'
esattamente quella che deve ricaricarsi.

#### Scenario: la caduta che nessuno vede
- **GIVEN** una connessione che cade e torna entro la grazia
- **THEN** lo stato mostrato NON SHALL muoversi
- **AND** il recupero SHALL comunque avvenire sulla connessione nuova

#### Scenario: cambiata fra la lettura dell'elenco e l'apertura
- **GIVEN** una pagina che ha letto l'elenco e non ha ancora la connessione
- **WHEN** una conversazione viene spostata sotto un'altra, e la connessione si apre
- **THEN** la colonna SHALL mostrarla annidata senza un ricarico

#### Scenario: la chat aperta durante il buco
- **GIVEN** una chat aperta mentre la connessione era giu'
- **THEN** alla ri-apertura SHALL essere la sua storia a essere ricaricata

#### Scenario: il server fermo oltre le soglie del battito
- **GIVEN** una chat aperta con un turno lento in streaming
- **WHEN** il server resta fermo 100 s, oltre i 75 s del battito client e i 90 s del server, come in uno sleep del Mac, e poi riparte
- **THEN** la pagina non si ricarica, le pane restano le stesse e il turno arriva fino all'ultimo pezzo, ogni pezzo una volta sola

#### Scenario: il bridge fermo per un minuto
- **GIVEN** una chat aperta con un turno lento in streaming
- **WHEN** l'ai-bridge resta fermo 60 s, come quando bridge e server dormono insieme, e poi riparte
- **THEN** la pagina non si ricarica, le pane restano le stesse e il turno arriva fino all'ultimo pezzo, ogni pezzo una volta sola

### Requirement: RUNTIME-21: Il watcher del server resta sorvegliato

Quando `TOPICS_SERVER_WATCH=1`, il supervisore di produzione SHALL mantenere
una sola istanza di `server-watch.sh` per macchina. Se il watcher termina mentre
il server continua a servire, SHALL essere rilanciato senza richiedere il
riavvio del supervisore o del server.

L'acquisizione di unicita' SHALL essere atomica anche fra due avvii concorrenti.
Il pidfile da solo NON SHALL provare ownership: un PID vivo ma appartenente a un
processo estraneo SHALL essere ignorato senza ricevere segnali. L'ownership SHALL
derivare da una lease del kernel mantenuta dalla shell sul proprio descrittore;
il file della lease NON SHALL essere rimosso durante il cleanup. La morte della
shell SHALL rilasciare la lease anche se avviene prima della scrittura del
pidfile, senza alcun secondo lock o protocollo ricorsivo di recupero.

Ogni uscita del watcher SHALL essere visibile nel log con il tempo del prossimo
tentativo. I tentativi consecutivi troppo brevi SHALL usare un backoff
esponenziale con tetto, cosi' un watcher che fallisce subito non produce un loop
stretto. Dopo una permanenza stabile il backoff SHALL ripartire dal minimo.

Terminare `fswatch` SHALL far terminare il watcher e attivare lo stesso
ripristino. Terminare il supervisore SHALL invece fermare e raccogliere sia il
watcher sia i suoi figli, senza lasciarli orfani. Il cleanup SHALL avere una
grazia limitata; dopo il termine SHALL forzare solo i propri figli che ignorano
`SIGTERM`, mai il server osservato o un processo estraneo. I figli longevi SHALL
chiudere il descrittore della lease prima di partire. Quando un parent gestito
muore con `SIGKILL`, un watchdog senza lease SHALL verificare PID e parent PID,
poi fermare l'albero rimasto orfano.

Il supervisore del watcher SHALL poter essere avviato separatamente contro il
pidfile di un server gia' vivo. Questo bootstrap SHALL essere idempotente e NON
SHALL inviare alcun segnale al server: serve ad adottare la supervisione senza
riavviare `start-prod.sh` o interrompere i turni in corso.

Con `TOPICS_SERVER_WATCH` diverso da `1` nessun processo di watch SHALL essere
avviato. Un evento che cambia solo il tempo del file, senza cambiare il
contenuto, SHALL restare ignorato dal watcher ripristinato. Il cancello di
compilazione, il debounce e la richiesta di riavvio graceful SHALL conservare
il comportamento gia' specificato.

#### Scenario: il watcher termina ma il server resta vivo
- **GIVEN** il watch attivo e un server che risponde
- **WHEN** termina solo `server-watch.sh`
- **THEN** una nuova singola istanza SHALL partire con backoff
- **AND** il server SHALL continuare a rispondere durante il ripristino

#### Scenario: termina il processo che osserva il filesystem
- **GIVEN** il watch attivo e una sola istanza del watcher
- **WHEN** termina il suo processo `fswatch`
- **THEN** il watcher SHALL terminare e il supervisore SHALL ricreare entrambi

#### Scenario: il watch e' disattivato
- **GIVEN** `TOPICS_SERVER_WATCH` diverso da `1`
- **THEN** il supervisore SHALL avviare solo il server

#### Scenario: bootstrap su un server gia' vivo
- **GIVEN** il server e' vivo ma il supervisore del watcher non esiste
- **WHEN** il supervisore viene avviato contro il pidfile esistente
- **THEN** SHALL avviare una sola istanza del watcher senza segnalare il server
- **AND** un secondo avvio SHALL lasciare intatto il pidfile del primo

#### Scenario: due bootstrap concorrenti
- **GIVEN** nessun supervisore del watcher e due avvii simultanei
- **THEN** uno solo SHALL acquisire il lock e creare il watcher
- **AND** l'altro SHALL uscire senza rimuovere il lock del vincitore

#### Scenario: un pidfile appartiene a un processo estraneo
- **GIVEN** un lock stantio che nomina un PID vivo di un altro processo
- **WHEN** parte il supervisore del watcher
- **THEN** SHALL recuperare il lock senza inviare segnali al processo estraneo

#### Scenario: un figlio ignora il termine
- **GIVEN** un watcher o un `fswatch` figlio che ignora `SIGTERM`
- **WHEN** il suo proprietario termina
- **THEN** SHALL forzare solo quel figlio dopo la grazia e raccoglierlo

#### Scenario: cambia solo il tempo del file
- **GIVEN** il watcher ripristinato e contenuto dei sorgenti invariato
- **WHEN** arriva un evento del filesystem
- **THEN** NON SHALL essere richiesto alcun riavvio del server

### Requirement: BOOT-ENV-01 — La configurazione si rilegge a ogni avvio del server

Il file di configurazione fuori dal repo (`~/.topics-server-env`, sorgiato da
`scripts/start-prod.sh`) SHALL essere riletto a ogni avvio del processo del
server, non solo alla partenza dello script. Il 16/09/2026 le variabili della
posta e di Google, scritte nel file mentre il supervisore girava gia', non sono
mai arrivate al server: il `source` stava sopra il loop, e il ricarico del
watcher ripartiva con l'ambiente di ore prima. Chi modifica quel file si
aspetta che basti un ricarico; chiedere un riavvio di launchd e' una trappola,
e per accorgersene servivano `ps eww` e mezz'ora.

Una variabile TOLTA dal file SHALL poter restare nell'ambiente fino al prossimo
avvio dello script: il `source` aggiunge, non azzera, e la frase del requisito
non promette il contrario. Un file illeggibile o con un errore di sintassi NON
SHALL impedire il riavvio del server: si tiene l'ambiente di prima e lo si dice
nel log.

#### Scenario: una variabile aggiunta mentre il server gira
- **GIVEN** il supervisore gia' avviato e una variabile nuova scritta nel file
- **WHEN** il server viene ricaricato dal watcher
- **THEN** il processo nuovo SHALL avere quella variabile nel suo ambiente

#### Scenario: il file non si legge
- **GIVEN** un file di configurazione con un errore
- **WHEN** il server viene riavviato
- **THEN** il riavvio SHALL avvenire lo stesso, con l'ambiente di prima e una riga di log

### Requirement: BOOT-BUN-01 — Il server di produzione gira sulla Bun di `.bun-version`

Il server avviato da `scripts/start-prod.sh` SHALL girare sulla versione di Bun
fissata in `.bun-version`, la stessa di CI, release e test, installata da
`scripts/install-bun.sh` in `~/.topics/bun/<versione>/bun`. La `bun` globale del
Mac NON SHALL cambiare: è di tutti gli altri progetti. Due difetti del quality
pass cloud (`columnNames` rovesciato oltre 62 colonne, `require` che ignora
`with { type: "text" }`) venivano dal Mac rimasto sulla 1.3.8 mentre la CI
provava un'altra versione.

La scelta SHALL rifarsi a ogni avvio del server, dopo la rilettura della
configurazione (BOOT-ENV-01): un cambio di versione arriva con il ricarico che
porta il codice, senza riavviare il supervisore. Una versione non installata NON
SHALL fermare il server: parte con la `bun` globale e il log dice quale comando
la installa. `install-bun.sh` SHALL installare solo un archivio ufficiale il cui
SHA-256 combacia con lo `SHASUMS256.txt` della stessa release.

#### Scenario: la versione fissata è installata
- **GIVEN** `.bun-version` e la stessa versione in `~/.topics/bun`
- **WHEN** il server parte o viene ricaricato
- **THEN** SHALL girare su quel binario, non sulla `bun` globale

#### Scenario: la versione fissata manca
- **GIVEN** una `.bun-version` non installata
- **WHEN** il server parte
- **THEN** SHALL partire con la `bun` globale e una riga di log che nomina `scripts/install-bun.sh`

#### Scenario: un archivio che non combacia
- **GIVEN** un archivio il cui SHA-256 non è quello di `SHASUMS256.txt`
- **WHEN** `install-bun.sh` lo scarica
- **THEN** SHALL uscire non-zero senza installare niente


### Requirement: RUNTIME-22 — «Pulito» è un conteggio, non un giudizio di chi ha lavorato

Il checkout SHALL poter essere dichiarato pulito solo da una MISURA, e la misura
SHALL contare: rami oltre `main`, **stash**, worktree oltre il checkout
principale, file non committati, commit non spinti.

Gli stash SHALL essere contati esplicitamente. `git status` li dichiara puliti,
quindi un controllo a occhio non li vede: è il buco da cui sono passati nove
stash di agosto sopravvissuti a tre giri di «ho pulito tutto» nella stessa
sessione del 19/09.

Per ogni residuo il referto SHALL dire COSA c'è e COME toglierlo, e il rimedio
SHALL archiviare (`git tag archive/<nome>`) invece di cancellare: la lista si
pulisce e il lavoro resta raggiungibile. Un referto che dice solo «il repo è
sporco» rimanda l'indagine a chi legge, che è il difetto di segnalazione già
visto sulla nightly (issue #31, diciotto commenti «apri il run»).

Il cancello NON SHALL dire niente sulle pull request aperte: una PR in attesa di
review è lavoro in volo, non un residuo, e spingere a fonderla spingerebbe dalla
parte sbagliata.

NON SHALL girare nella catena dei cancelli statici né in CI: in CI il checkout è
usa e getta e sarebbe sempre verde, in una worktree di consegna i rami esistono
per forza e sarebbe sempre rosso. SHALL girare a fine turno, dove la domanda «è
rimasto qualcosa» ha senso.

#### Scenario: un repo senza residui
- **WHEN** non ci sono rami oltre main, stash, worktree in più o file non committati
- **THEN** il cancello SHALL uscire zero e non stampare nessun reperto

#### Scenario: uno stash che git status non vede
- **WHEN** esiste uno stash e `git status --porcelain` non stampa niente
- **THEN** il cancello SHALL comunque uscire non-zero e nominare lo stash

#### Scenario: il checkout principale non è un residuo
- **WHEN** il repo ha una sola worktree, quella principale
- **THEN** il cancello NON SHALL contarla: `git worktree list` la stampa sempre

#### Scenario: il rimedio non perde lavoro
- **WHEN** viene segnalato un ramo oltre main
- **THEN** il rimedio SHALL nominare `git tag archive/...` prima della cancellazione

### Requirement: RUNTIME-23 — Con la finestra nascosta l'app dorme

Con `document.hidden` i poll HTTP, i ticker della UI e i timer periodici che servono solo a chi
guarda SHALL fermarsi. Restano il battito del WebSocket e quello che serve a non perdere dati: la
coda dei messaggi in uscita e i salvataggi in sospeso.

Un solo punto SHALL sapere se la pagina è nascosta (`client/src/state/documentVisibility.ts`), con
un solo listener di `visibilitychange` condiviso da tutti: un listener per hook moltiplica i risvegli
proprio quando l'app dovrebbe dormire.

Al ritorno in primo piano ogni poll fermo SHALL ripartire subito, con un aggiornamento immediato:
il dato cambiato mentre la finestra era nascosta compare entro 1 s.

> Misurato il 14/10: con l'app in background la webview stava al 28% di CPU media (15 campioni).

#### Scenario: in background partono pochi callback
- **GIVEN** l'app aperta con una chat, la board e l'inventario delle sessioni
- **WHEN** la finestra resta nascosta per 10 s
- **THEN** partono al massimo i callback di timer del tetto scritto in `tests/e2e/background-callback-budget.spec.ts`

#### Scenario: al ritorno il dato è fresco
- **GIVEN** un dato che il server cambia mentre la finestra è nascosta
- **WHEN** la finestra torna in primo piano
- **THEN** il dato nuovo compare entro 1 s

### Requirement: RUNTIME-24 — I processi periodici hanno un lettore e un contatore

Il server SHALL contare gli spawn periodici degli ultimi 15 minuti per causa:
ricalcolo Git e innesco, fetch, `lsof`, `vm_stat` e gli altri sondaggi periodici.
`/api/system/status` SHALL esporre questi conteggi e il pannello Prestazioni
SHALL mostrarli in italiano con la finestra temporale.

Un processo lanciato per servire una vista SHALL essere richiesto solo mentre la
vista è aperta. `lsof` usato per trovare processi e porte SHALL essere limitato
alla richiesta del pannello Processi; un controllo che deve solo sapere se una
porta risponde SHALL usare una connessione TCP.

Due richieste simultanee dello stato Git per lo stesso repo e la stessa
generazione SHALL condividere un solo ricalcolo. Una richiesta arrivata dopo il
cambiamento SHALL leggere la nuova generazione; le richieste che conoscono quel
cambiamento SHALL poter condividere il suo giro. Un aggiornamento di solo
`FETCH_HEAD`, senza cambiamenti a `HEAD`, ref, indice o file del worktree, NON
SHALL innescare un ricalcolo.

Uno spawn periodico SHALL avere almeno un consumatore identificabile del suo
risultato. I sondaggi di memoria restano utili alla capacità e al freno swap;
una lettura che serve solo una vista resta spenta quando la vista è chiusa.

#### Scenario: la route Git e il watcher si incontrano
- **GIVEN** una modifica del repo e una lettura iniziata dopo il cambiamento
- **WHEN** route e watcher chiedono lo stato insieme
- **THEN** SHALL avvenire un solo giro di spawn e SHALL contenere il cambiamento

#### Scenario: fetch senza ref aggiornati
- **GIVEN** un fetch che riscrive solo `FETCH_HEAD`
- **THEN** il watcher NON SHALL ricalcolare lo stato Git

#### Scenario: il pannello Processi è chiuso
- **GIVEN** nessuna richiesta recente del pannello Processi
- **THEN** il detector NON SHALL lanciare i sondaggi periodici `lsof`

### Requirement: RUNTIME-25 — A fine corsa non resta nessun processo della card

Quando la corsa di una card finisce (consegna, fallimento, stop, crash),
Topics SHALL chiudere ogni processo il cui cwd sta dentro il worktree della
card, anche se è orfano (ppid 1) o staccato in una sessione propria: SIGTERM,
poi SIGKILL dopo la grazia. La CLI della sessione NON SHALL essere toccata.
Nel filo della card SHALL comparire una riga con quanti e quali.

#### Scenario: un figlio staccato sopravvive alla corsa
- **GIVEN** una corsa finita che ha lasciato `sleep` staccato con cwd nel worktree
- **WHEN** il tentativo termina
- **THEN** quel processo SHALL non esistere più, e un processo con cwd fuori dal worktree SHALL restare vivo

### Requirement: RUNTIME-26 — A background command stops at a time cap unless it is a service

A background `run_command` started by an agent SHALL be stopped by its own
wrapper after `commandMaxMinutes` minutes (default 10, 0 = no cap), with the
exit code and the `.timeout` mark written, so it holds with the server down.
A command whose process group listens on a TCP port at the deadline SHALL stay
alive. Whoever waits SHALL be told it was stopped by the cap and what to do.

#### Scenario: a long sleep hits the cap
- **GIVEN** a cap of 2 seconds and a command `sleep 30`
- **WHEN** the deadline passes
- **THEN** the command SHALL end within a few seconds with the mark and the exit code written

#### Scenario: a server outlives the cap
- **GIVEN** a command that listens on a TCP port
- **WHEN** the deadline passes
- **THEN** the command SHALL stay alive

### Requirement: FSEVENTSD-01 — An fseventsd alarm halves the agent seats and warns once

While the last row of the log named by `TOPICS_FSEVENTSD_LOG` is fresh (under 15 minutes) and carries an `allarme` field, the auto seat count the dispatcher hands out SHALL be halved (never below 1), and a notice that fseventsd needs a restart SHALL be written once per episode, re-armed when the row turns healthy. With the variable empty or the file unreadable the seats SHALL stay untouched.

#### Scenario: an alarm row halves the seats
- **GIVEN** a log whose last fresh row carries `allarme`
- **WHEN** the dispatcher reads the recommended seats
- **THEN** it SHALL get half of them, and one notice SHALL be written however many reads follow

### Requirement: RELDEPS-01 — Una release con node_modules svuotato si reinstalla prima del boot

Una release è immutabile, ma la sua cartella node_modules sta su disco come
ogni altra: una pulizia o un rm sbagliato la svuota e ogni avvio muore con
«Cannot find module», in ciclo (14/12/2026). Prima di avviare il server in
modalità release, il supervisore SHALL verificare che ogni dipendenza dichiarata
in package.json (radice e client) esista in node_modules e, se ne manca una,
SHALL eseguire `bun install --frozen-lockfile` in quella cartella. Una release
integra NON SHALL essere toccata.

#### Scenario: node_modules svuotato
- **GIVEN** una release con node_modules vuoto
- **WHEN** parte il supervisore
- **THEN** le dipendenze SHALL essere reinstallate dal lockfile prima del server
