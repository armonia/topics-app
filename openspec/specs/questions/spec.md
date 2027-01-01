## Purpose

Come un agente chiede una cosa a una persona, dove quella domanda arriva, e come
è scritta. È l'unico momento in cui il lavoro si ferma ad aspettare un essere
umano, quindi è anche l'unico in cui perdere il messaggio costa un turno intero.

## Background

TRE PEZZI, TRE MODI DI SBAGLIARE. Riconoscere che un attrezzo è una DOMANDA e
non un'azione; consegnarla a chi la deve vedere; scriverla in modo che si legga.
Ognuno dei tre ha già rotto qualcosa: un modello che manda cinquanta domande in
una volta, un pannello ancora cliccabile su un turno che lo sweeper aveva
dichiarato morto, e una frase italiana lunga disegnata dentro un blocco di
codice, che in una colonna stretta diventa una riga sola da scorrere in
orizzontale.

## Requirements

### Requirement: ASK-01 — Una domanda si riconosce, e un attrezzo malformato non si butta via

Il sistema SHALL riconoscere come domanda un attrezzo il cui nome è quello
nativo o il ponte che Topics espone, e SHALL trattarli allo STESSO modo: la
riga di comando in modalità non interattiva non registra l'attrezzo nativo, e
senza il ponte una domanda non arriverebbe mai.

Il riconoscimento SHALL essere per nome ESATTO e non per prefisso.

Un attrezzo generico SHALL contare come domanda solo quando dichiara uno schema
di risposta.

Un contenuto MALFORMATO NON SHALL essere scartato: SHALL essere consegnato
grezzo, così che si veda che qualcosa è stato chiesto. Una domanda singola
illeggibile dentro un gruppo SHALL cadere da sola, senza portarsi via le altre;
se cadono tutte, il gruppo intero SHALL diventare grezzo.

Il numero di domande e di opzioni SHALL essere LIMITATO: un modello che sbaglia
non deve poter riempire lo schermo di controlli. Un'opzione sola non è una
scelta, e una domanda che ne offre meno di due SHALL essere scartata.

Un errore restituito dall'attrezzo — un tempo scaduto, per esempio — SHALL
chiudere lo stato di attesa esattamente come una risposta.

#### Scenario: un nome che somiglia
- **GIVEN** un attrezzo il cui nome comincia come quello della domanda ma non coincide
- **THEN** NON SHALL essere trattato come una domanda

#### Scenario: una domanda rotta fra quelle buone
- **GIVEN** un gruppo in cui una domanda non ha testo
- **THEN** SHALL cadere quella sola, e le altre SHALL restare

### Requirement: ASK-02 — L'attesa è fatta di tratti brevi, e nessuno muore mentre il pannello è a schermo

L'attesa di una risposta NON SHALL essere una connessione tenuta aperta a lungo:
SHALL essere una successione di tratti brevi che si richiamano. La prima domanda
vera è morta proprio così, su una connessione ferma a zero byte che il client ha
chiuso per inattività.

Una sessione SHALL avere UNA domanda in volo: una seconda SHALL soppiantare la
prima, e la prima SHALL essere rigettata invece di restare appesa.

L'età della domanda SHALL partire al PRIMO tratto e i successivi SHALL essere
muti. L'età NON SHALL essere un motivo di chiusura: nessun orologio chiude una
domanda (ASK-11). Serve solo a chi la mostra e a chi la registra.

Lo stato «c'è una domanda in attesa» SHALL essere letto dalla domanda e NON dal
tratto in corso: nei buchi fra un tratto e l'altro il turno sembrerebbe muto, e
qualcuno lo chiuderebbe.

La decisione se chiudere l'ATTESA di una domanda SHALL essere una funzione a tre
esiti — niente, rimanda, chiudi — e SHALL sbagliare dal lato di NON uccidere:
quando non si sa se il processo è vivo, SHALL rimandare. Chiudere SHALL avvenire
solo quando il processo sotto il pannello è morto, e chiude l'attesa in memoria,
non la domanda, che resta sulla sua riga (ASK-11).

Una risposta che arriva quando nessuno sta ascoltando SHALL essere BUFFERIZZATA
per più della grazia di trasporto del ponte più un tratto; se nessuno la ritira,
SHALL essere consegnata come messaggio successivo (ASK-11), MAI scartata.

Annullare una domanda SHALL produrre un errore dell'attrezzo, mai una risposta
inventata.

> Il difetto che ha prodotto questa regola: uno sweeper degli stream fermi
> chiudeva il turno dopo tre minuti di silenzio mentre il pannello era ancora
> cliccabile, con ventidue minuti sul cronometro.

#### Scenario: una risposta dopo la scadenza di un tratto
- **GIVEN** un tratto già scaduto e una risposta che arriva subito dopo
- **THEN** la risposta SHALL essere consegnata al tratto successivo

#### Scenario: non si sa se il processo è vivo
- **GIVEN** una domanda vecchia e nessuna informazione sul processo
- **THEN** SHALL essere rimandata, non chiusa

#### Scenario: una domanda di venticinque ore con il figlio vivo
- **GIVEN** una domanda aperta da 25 ore e il processo vivo
- **THEN** SHALL essere rimandata, non chiusa
- **AND** un tratto successivo SHALL rispondere «in attesa», mai «scaduta»

### Requirement: ASK-03 — Se la sessione appartiene a un task, la domanda arriva sulla card

Quando la sessione che chiede appartiene a un task, la domanda SHALL comparire
nel FILO di quella card e non soltanto nella scheda della sessione: è la card
che una persona guarda.

L'introduzione SHALL dire CHI sta chiedendo, distinguendo la sessione del task da
una sua sessione di lavoro figlia.

Ogni task SHALL avere UNA domanda instradata alla volta, e i tratti successivi
della stessa domanda NON SHALL riscrivere il commento.

Vale anche dopo un riavvio del server, che dimentica chi aspetta: quando la
stessa domanda è ancora l'ultima cosa detta nel filo, il server SHALL riprendere
quel commento invece di scriverne un altro. Una domanda cambiata, risposta,
chiusa o seguita da altro SHALL essere scritta di nuovo.

Il riavvio dimentica anche una risposta che chi ha chiesto non ha ancora
ritirato. Quando torna, il server SHALL consegnargliela rileggendola dal filo,
senza scrivere un'altra domanda: la prima risposta della persona dopo quella
domanda, se era la domanda che la card stava aspettando.

Si rilegge SOLO una risposta che il server ha registrato come ancora dovuta nel
momento in cui la persona l'ha data dalla board. Una risposta senza quel segno,
comprese tutte quelle scritte prima che esistesse, NON SHALL essere riletta: la
stessa domanda rifatta è una domanda nuova e SHALL essere scritta.

Una risposta SHALL avere UNA consegna, qualunque strada prenda, anche attraverso
due riavvii: letta dal filo da chi ha chiesto, il messaggio ordinario dello
stesso commento NON SHALL partire, neppure se era già in coda; partito per primo
il messaggio, chi torna SHALL ricevere solo l'avviso che la risposta gli è già
arrivata, e NON SHALL restare in attesa.

Il server NON SHALL rileggere una risposta: a una conferma di invio; a una domanda
di classe `money`, `public` o `irreversible`; data a un'altra domanda; seguita
da parole di un agente o del server; già letta da chi ha chiesto.
In questi casi la domanda SHALL ricomparire, anche entro i dieci secondi in cui
parole identiche di norma non si riscrivono.

La domanda che ricompare per una conferma o per una classe che non si rilegge
NON SHALL tornare muta: porta «La tua risposta non è partita: confermi?» con la
scelta fatta, in italiano o in inglese secondo la lingua dell'installazione, e
la risposta vecchia NON SHALL partire neanche come messaggio.

Finché la risposta è ancora in mano al server, la gamba che torna SHALL
riceverla prima che la domanda venga riscritta, anche oltre i dieci secondi: una
riga sola di domanda, e nessuna riga che dica che è stata data dalla chat.

Quando la stessa domanda riceve risposta dal pannello della chat, ciò che è stato
premuto sulla card NON SHALL essere più dovuto: né riletto, né, se ancora in coda,
spedito come messaggio. Se sulla card nessuno aveva risposto, la card SHALL dire
che la risposta è arrivata dalla chat e smettere di chiederla.

La risposta SHALL essere consegnata alla sessione che ha chiesto — che può essere
una figlia e non il coordinatore — e il registro SHALL essere svuotato COMUNQUE,
riuscita o no: una domanda che resta appesa dopo che si è risposto è peggio di
una domanda senza risposta.

Una risposta vuota NON SHALL essere consegnata e NON SHALL lasciare la domanda
appesa.

Una sessione che non appartiene a nessun task SHALL restare nella propria scheda.

#### Scenario: risponde il coordinatore per una figlia
- **GIVEN** una domanda instradata da una sessione figlia
- **WHEN** si risponde dalla card
- **THEN** la risposta SHALL raggiungere la figlia

#### Scenario: il server riparte con la domanda aperta
- **GIVEN** una domanda nel filo senza risposta e il registro in memoria svuotato
- **WHEN** la stessa domanda viene riproposta
- **THEN** il filo SHALL avere un solo commento
- **AND** la risposta SHALL raggiungere chi aspetta

#### Scenario: il server riparte dopo la risposta
- **GIVEN** una risposta della persona che chi ha chiesto non ha ritirato
- **WHEN** il server riparte e la stessa domanda viene riproposta
- **THEN** la risposta SHALL essere consegnata e la domanda SHALL restare una
- **AND** a un secondo ritorno NON SHALL essere consegnata di nuovo

#### Scenario: una conferma dopo il riavvio
- **GIVEN** la risposta a una conferma di invio o a una domanda di spesa
- **WHEN** il server riparte e la stessa domanda viene riproposta
- **THEN** NON SHALL essere consegnata niente
- **AND** la domanda SHALL ricomparire nel filo

#### Scenario: la stessa domanda dopo una risposta
- **GIVEN** una domanda che ha già avuto risposta
- **WHEN** viene posta di nuovo
- **THEN** SHALL essere scritta di nuovo nel filo

### Requirement: ASK-04 — Una domanda si legge in verticale

Una domanda trasportata nel filo SHALL potersi rendere in prosa invece che dentro
un recinto di codice, e la conversione NON SHALL cambiare ciò che il lettore
delle OPZIONI vede: i bottoni continuano a leggere la forma originale.

Un testo che non contiene un recinto di domanda SHALL essere restituito
IDENTICO.

Un recinto MALFORMATO — aperto e mai chiuso, o vuoto — NON SHALL essere toccato:
meglio un blocco brutto che una frase mangiata da un'espressione regolare.

Il testo prima e dopo il recinto SHALL essere conservato.

> I blocchi di codice si disegnano con lo scorrimento orizzontale e senza andare
> a capo. Una frase italiana lunga, in una colonna stretta, diventava una riga
> sola da scorrere di lato.

#### Scenario: un blocco di codice vero
- **GIVEN** un commento che contiene un blocco di codice di un linguaggio
- **THEN** SHALL essere restituito invariato

### Requirement: PERM-01 — Un permesso si risolve per corrispondenza SCRITTA, mai indovinando

Una richiesta di permesso SHALL essere identificata dalla coppia sessione più
identificativo della chiamata, MAI dalla sola sessione: la riga di comando emette
più richieste nello stesso turno — misurate a **170 ms** di distanza — e una
chiave per sessione le confonderebbe.

Rispondere a una richiesta NON SHALL rispondere a un'altra.

**Un identificativo sconosciuto NON SHALL risolversi MAI, nemmeno quando c'è una
sola richiesta aperta.** L'euristica «ce n'è una sola, quindi è quella» è
esattamente ciò che è vietato: un sì dato al posto di un altro è il peggiore
degli errori possibili qui dentro. Una corrispondenza SCRITTA invece SHALL
risolversi — perché è una corrispondenza, non un indovinello — e SHALL morire
insieme alla propria richiesta.

L'attesa SHALL essere fatta di tratti brevi che si richiamano, perché una
richiesta ferma a zero byte muore lato client per inattività e nessuna pazienza
lato server la salva. Una decisione arrivata PRIMA che qualcuno si metta in
attesa NON SHALL perdersi; una decisione consegnata senza nessuna richiesta
aperta NON SHALL essere messa da parte per nessuno.

Il tratto che scade SHALL essere normale amministrazione, non la fine della
richiesta. Ma i tratti successivi NON SHALL rimettere a zero l'orologio della
RICHIESTA, o l'interrogazione periodica la terrebbe viva per sempre — e l'età
esposta SHALL essere quella della più VECCHIA, o l'esenzione dalle reti di
sicurezza non finirebbe mai.

Passare la sessione a un regime libero SHALL sbloccare TUTTE le richieste aperte
di QUELLA sessione, dicendo quali, e SHALL riportare anche gli identificativi
delle righe a schermo — altrimenti il pannello resta disegnato su una richiesta
che non esiste più. NON SHALL toccare le altre sessioni.

L'annullamento di una sessione SHALL sbloccare tutte le sue attese con un errore
LEGGIBILE; l'annullamento singolo SHALL toccare solo la propria.

#### Scenario: un identificativo che non conosciamo
- **GIVEN** una decisione per un identificativo sconosciuto, con una sola richiesta aperta
- **THEN** NON SHALL essere risolta

#### Scenario: due richieste nello stesso turno
- **GIVEN** due richieste di permesso aperte insieme
- **THEN** rispondere a una NON SHALL rispondere all'altra

### Requirement: PERM-02 — Nel dubbio il pannello SI DISEGNA, e il bersaglio si giudica sul bersaglio

Il pannello del permesso SHALL essere disegnato sulla riga che gli corrisponde, e
in caso di dubbio SHALL essere RIDISEGNATO. Il verso è dichiarato: **un pannello
in più è visibile e si corregge; uno in meno è una richiesta che nessuno vedrà
mai.**

Quando l'identificativo non corrisponde a nessuna riga, SHALL essere usata
l'ULTIMA riga in attesa con lo STESSO nome di attrezzo, e la corrispondenza SHALL
essere SCRITTA come alias. Una riga già CONCLUSA NON SHALL essere un bersaglio, e
un attrezzo DIVERSO in attesa NON SHALL attirare il pannello.

«Già disegnato» SHALL essere giudicato sul BERSAGLIO, non sull'identificativo di
partenza: dopo un alias sono due cose diverse.

Il contenuto strutturato della riga SHALL avere la precedenza sull'elenco più
vecchio quando entrambi esistono, in ENTRAMBE le direzioni: sia per ridisegnare
sia per non ridisegnare. Quando il contenuto strutturato non copre la riga SHALL
essere usato l'elenco.

Un contenuto illeggibile, di forma inattesa o vuoto NON SHALL far cadere niente:
SHALL portare a ridisegnare.

#### Scenario: la riga è già conclusa
- **GIVEN** una riga con lo stesso nome di attrezzo ma già terminata
- **THEN** NON SHALL essere usata come bersaglio

#### Scenario: dati illeggibili
- **GIVEN** un contenuto della riga che non si riesce a interpretare
- **THEN** il pannello SHALL essere ridisegnato

### Requirement: PERM-03 — Un piano si fa approvare, e approvare non è preselezionato

Quando un turno in modalità di pianificazione si conclude avendo prodotto un
PIANO, il sistema SHALL chiedere di approvarlo.

Con più piani nello stesso turno SHALL vincere l'ULTIMO: il modello riscrive il
piano dopo aver letto altro, e approvare una versione superata è approvare
qualcosa che nessuno ha proposto.

NON SHALL essere chiesto: fuori dalla modalità di pianificazione — lì un piano
scritto è una nota di lavoro — su un turno INTERROTTO o in errore (non ha
proposto, ha smesso), e su un piano VUOTO, che non è una domanda.

La richiesta SHALL essere una domanda ORDINARIA, resa dal pannello che esiste
già: introdurre una superficie parallela per questo caso significherebbe
mantenerne due.

**Approvare SHALL essere consigliato ma NON preselezionato**: l'approvazione non
deve poter avvenire senza un gesto. L'opzione SHALL dichiarare che l'autonomia
cambia — non deve succedere di nascosto.

Approvare e rifiutare SHALL essere distinguibili. La risposta a un'ALTRA domanda
NON SHALL essere letta come una decisione sul piano, e nemmeno una risposta di
testo libero.

#### Scenario: due piani nello stesso turno
- **GIVEN** un turno che ha prodotto due piani
- **THEN** SHALL essere proposto l'ultimo

#### Scenario: un turno interrotto
- **GIVEN** un turno in pianificazione terminato per interruzione
- **THEN** NON SHALL essere chiesta nessuna approvazione

### Requirement: ASK-05 — Rispondere si può SCRIVENDO in chat, e il testo va alla domanda

Chi risponde a una domanda SCRIVENDO nel campo della chat SHALL vedere il proprio
testo arrivare ALLA DOMANDA, non finire in coda: la coda si svuoterebbe solo dopo
aver fatto la cosa che l'agente non sta facendo, e chi ha risposto resta fermo
per sempre, perché la domanda non scade.

Con una domanda a schermo il campo SHALL DICHIARARLO — nell'invito e nel comando
di invio — e NON SHALL comparire nessuna bolla in coda.

#### Scenario: si scrive con una domanda aperta
- **GIVEN** una domanda a schermo e del testo scritto in chat
- **THEN** il testo SHALL essere consegnato come risposta, non accodato

#### Scenario: l'invito del campo
- **GIVEN** una domanda a schermo
- **THEN** il campo SHALL dichiarare che si sta rispondendo

### Requirement: ASK-06 — Il pannello si risponde a STEP, il consiglio si vede, e nulla è preselezionato

Un pannello di domanda SHALL essere azionabile a schermo e la risposta SHALL
tornare a chi l'ha chiesta, facendo RIPRENDERE il turno.

Più domande insieme SHALL essere presentate UNA ALLA VOLTA, con l'avanzamento
dichiarato, il passo avanti DISABILITATO finché non c'è una risposta, il ritorno
indietro che CONSERVA quanto scelto, e UN SOLO invio finale con tutte le
risposte.

L'opzione CONSIGLIATA SHALL essere segnalata come tale, comunque il modello
l'abbia dichiarata, e il segnale NON SHALL restare dentro il titolo dell'opzione.
NESSUNA opzione SHALL essere PRESELEZIONATA: una scelta preselezionata è una
scelta che qualcuno non ha fatto.

La possibilità di rispondere LIBERAMENTE SHALL esistere, e scrivere nel campo
libero SHALL selezionarla da sé.

Mentre il pannello è a schermo NON SHALL comparire un cronometro di lavoro: non si
sta lavorando, si sta aspettando una persona.

Il pannello SHALL SOPRAVVIVERE a un'attesa lunga, attraverso decine di tratti
brevi: chi si alza dalla scrivania deve ritrovarlo lì.

#### Scenario: tre domande insieme
- **GIVEN** più domande in una sola richiesta
- **THEN** SHALL essere presentate una alla volta, con un solo invio finale

#### Scenario: l'opzione consigliata
- **GIVEN** un'opzione dichiarata consigliata
- **THEN** SHALL essere segnalata, e NON SHALL essere preselezionata

### Requirement: PERM-04 — I tre esiti di un permesso, e quello che libera la sessione libera SOLO questa

Un pannello di permesso SHALL dire COSA si sta per fare e con QUALI argomenti, e
SHALL risolversi in un CLICK. NON SHALL offrire una risposta libera: non è una
domanda, è una decisione.

Gli esiti SHALL essere DISTINTI: consentire ORA, consentire SEMPRE, liberare la
SESSIONE, e NEGARE. Negare SHALL tornare a chi ha chiesto come un NO, non come un
silenzio — ogni richiesta senza canale di risposta diventava un no muto.

«Sempre» SHALL scrivere una regola, e la volta successiva NESSUNO SHALL essere
disturbato. La regola SHALL essere RITROVABILE e RITIRABILE dalle impostazioni, e
dopo il ritiro la richiesta SHALL tornare a essere posta.

Liberare QUESTA conversazione NON SHALL liberare le altre.

Il pannello SHALL essere dipinto dal SERVER e SHALL sopravvivere a un
caricamento da zero: seminarlo già pronto prova che il pannello funziona, non che
il server sappia produrlo — ed è esattamente il caso in cui non compariva.

Una decisione NON RICONOSCIUTA SHALL essere un rifiuto dichiarato: né un sì per
inerzia, né un no muto. Un click su un pannello che non ha più nessuno sotto
SHALL DIRLO, invece di sparire.

Gli strumenti PROPRI di Topics NON SHALL MAI chiedere il permesso di essere sé
stessi: per mostrare un pannello servirebbe il permesso di mostrare un pannello.

#### Scenario: «sempre», poi il ritiro
- **GIVEN** una regola scritta e poi ritirata dalle impostazioni
- **THEN** la richiesta successiva SHALL tornare a essere posta

#### Scenario: una decisione sconosciuta
- **GIVEN** un esito non riconosciuto
- **THEN** SHALL essere rifiutato esplicitamente

### Requirement: PERM-05 — Un piano si fa approvare anche quando lo strumento per chiederlo non esiste

Nella modalità in cui il modello può solo pianificare, lo strumento per chiedere
l'approvazione NON è fra quelli esposti: il modello non può agire e non può
chiedere. A schermo restava il cartello che dichiara un turno chiuso senza
prodotto, sopra una colonna di azioni riuscite, e il piano non si vedeva.

Topics SHALL chiedere l'approvazione LEI, con lo STESSO pannello di ogni altra
domanda.

Il piano SHALL essere MOSTRATO e RESO come testo formattato, non come blocco
grezzo. Lo strumento dichiarato SHALL essere il PIANO, non l'azione che il
modello avrebbe voluto compiere, e NON SHALL nominare il file che avrebbe
toccato.

Su un piano NON SHALL essere offerta una risposta libera.

La domanda SHALL comparire SOPRA il campo di scrittura e ACCANTO ad esso, non
persa in mezzo alla conversazione.

Approvare SHALL ALZARE l'autonomia, o il turno riparte nella stessa trappola.

Lo stesso cancello SHALL valere per un piano scritto in sola PROSA, dove non
esiste nessuna riga di strumento a cui appendere la domanda.

#### Scenario: un piano in sola prosa
- **GIVEN** un piano senza nessuna riga di strumento
- **THEN** l'approvazione SHALL essere chiesta lo stesso

#### Scenario: approvare
- **GIVEN** un piano approvato
- **THEN** l'autonomia SHALL essere alzata

### Requirement: PERM-06 — Il canale umano taglia corto sulle NOSTRE mani, e la decisione trova la richiesta anche per NOME

Una richiesta di permesso su uno strumento PROPRIO di Topics SHALL essere
consentita SUBITO, senza aprire nessun appuntamento e senza dipingere nessun
pannello: per mostrare un pannello servirebbe il permesso di mostrare un
pannello.

Una riga già DIPINTA come in attesa NON SHALL essere ridipinta; una NON dipinta
SHALL essere marcata e SHALL far partire il fotogramma del pannello.

La decisione SHALL ritrovare la propria richiesta anche quando torna con
l'identificativo della RIGA invece che quello dello strumento: senza l'alias
scritto al momento dell'attesa, il clic cade nel vuoto.

Una decisione non riconosciuta SHALL essere un rifiuto di richiesta, non un sì
per inerzia; un pannello senza più nessuno sotto SHALL essere un conflitto
dichiarato, non un successo muto. Un rifiuto SHALL essere consegnato COM'È e
SHALL restare scritto sulla riga.

«Passa a libero» SHALL consentire ORA senza far vedere quella decisione a chi ha
chiesto, SHALL alzare l'autonomia della sola sessione corrente, SHALL lasciare
una TRACCIA con chi e quando, SHALL essere REVERSIBILE, e NON SHALL lasciare
appesi altri pannelli già aperti.

Una regola SHALL richiedere un modello; un carattere jolly NUDO NON SHALL essere
una regola. Un percorso che non appartiene a questo canale NON SHALL essere
rivendicato.

#### Scenario: uno strumento nostro
- **GIVEN** una richiesta di permesso su uno strumento di Topics
- **THEN** SHALL essere consentita subito, senza pannello

#### Scenario: la decisione torna con l'identificativo della riga
- **GIVEN** un clic che porta l'identificativo della riga
- **THEN** la richiesta SHALL essere ritrovata

### Requirement: ASK-07 — La bozza di una risposta è PER DOMANDA, scade, e la corruzione non rompe il pannello

Ciò che si scrive in un pannello prima di rispondere SHALL sopravvivere a un
ricaricamento, e SHALL essere conservato PER DOMANDA, non per sessione: la bozza
di una domanda NON SHALL comparire sotto un'altra.

Rispondere SHALL cancellare la bozza. Svuotare tutto SHALL cancellare, non
lasciare un registro vuoto.

Una bozza VECCHIA NON SHALL riapparire mesi dopo sotto una domanda nuova: SHALL
esistere una scadenza, e una pulizia che toglie le scadute lasciando le vive.

Un contenuto CORROTTO NON SHALL rompere il pannello.

Un avanzamento senza risposta NON SHALL contare come una risposta a metà.

#### Scenario: due domande diverse
- **GIVEN** una bozza scritta su una domanda
- **THEN** NON SHALL comparire sotto un'altra

#### Scenario: uno storage corrotto
- **GIVEN** un contenuto illeggibile
- **THEN** il pannello SHALL aprirsi lo stesso

### Requirement: ASK-08 — Il testo libero vale come risposta SOLO quando non c'è niente da indovinare

Il testo scritto in chat SHALL valere come risposta a una domanda SOLO se la
domanda è UNA e la sua forma lo permette.

Il testo NON SHALL essere agganciato a un'opzione: rispondere con la prima
quando qualcuno ha scritto «boh, la prima» è un indovinello.

Per un'APPROVAZIONE il testo libero NON SHALL MAI valere: fra due opzioni
esatte, «vai» e «no direi» sono un indovinello — e indovinare male ESEGUE un
piano che si voleva rifiutare. Il gesto è il pulsante, e il campo di scrittura non
deve promettere il contrario.

Con PIÙ domande, o con una forma che richiede una struttura, SHALL restare il
pannello: la prosa non riempie uno schema.

Una domanda in attesa rimasta appesa in un turno PRECEDENTE NON SHALL essere
considerata aperta: è il fantasma di uno stream perso, e mandarle una risposta la
farebbe sparire nel nulla. Un testo VUOTO NON SHALL essere una risposta.

#### Scenario: un'approvazione
- **GIVEN** una domanda di approvazione e del testo scritto
- **THEN** il testo NON SHALL valere come risposta

#### Scenario: una domanda appesa da un turno precedente
- **GIVEN** un'attesa rimasta da un turno finito
- **THEN** NON SHALL essere considerata aperta

### Requirement: PERM-07 — Tre tasti in fila, il quarto fuori, e sul confine si valida

Le decisioni SHALL essere quattro, e OGNUNA SHALL avere una parola propria. Il
RIFIUTO SHALL stare per ULTIMO: si legge prima cosa si concede.

Il passaggio alla modalità libera SHALL avere le proprie parole ma restare FUORI
dalla fila dei tre: non è una risposta a questa richiesta, è un cambio di regime.
La sua riga SHALL dire sia cosa SMETTE di succedere sia DA DOVE si torna
indietro.

Verso la riga di comando SHALL viaggiare sempre e solo ciò che essa capisce: il
passaggio alla modalità libera SHALL essere tradotto, le altre tre SHALL passare
INTATTE.

Una sola decisione SHALL liberare la sessione, e SHALL riconoscersi da sé.

**Sul confine si VALIDA, non si spera**: le quattro SHALL passare e TUTTO il resto
SHALL essere FUORI — e chi riceve risponde con un rifiuto di richiesta, non con un
sì né con un no muto.

Il riassunto dell'ingresso SHALL mettere per PRIMO il campo che dice cosa succede,
SHALL restare su UNA riga senza esplodere con valori lunghi, SHALL essere ASSENTE
su un ingresso vuoto — niente riga a vuoto nel pannello — e SHALL mostrare i
VALORI veri, non i tipi: è su quelli che si decide. Un permesso senza il COSA è
solo un pulsante.

#### Scenario: una decisione che non è fra le quattro
- **GIVEN** un valore fuori vocabolario
- **THEN** SHALL essere rifiutato sul confine

#### Scenario: un ingresso vuoto
- **GIVEN** nessun parametro da riassumere
- **THEN** NON SHALL comparire nessuna riga di riassunto

### Requirement: APPROVAL-01 — Il canale del permesso torna SEMPRE una decisione, e non lancia MAI

Una sola regola governa ogni ramo: **torna sempre una decisione, non lancia
mai**. Un'eccezione qui la riga di comando la traduce comunque in un rifiuto, ma
con un messaggio che parla del PONTE invece che del permesso — cioè manda a
cercare il guasto dove non è.

Le tre decisioni SHALL tornare nel formato che la riga di comando si aspetta: il
sì con gli argomenti INVARIATI; il sì permanente come un sì — la regola la scrive
il server, qui si esegue; il no con il MOTIVO che arriva fino alla riga.

Quando NIENTE funziona SHALL essere NEGATO, e NON SHALL essere lanciato: sono
casi diversi — l'app irraggiungibile oltre la grazia, una risposta vuota, una
richiesta senza il nome dello strumento, un server incastrato — e OGNUNO SHALL
finire in un rifiuto.

Al server SHALL arrivare il nome, gli argomenti, l'identificativo della riga e la
durata del tentativo. Senza identificativo SHALL essere usata comunque una chiave
STABILE.

**Il tetto dei tentativi SHALL stare SOPRA la scadenza della richiesta**, o
sarebbe il ponte — e non il server — a decidere che un permesso muore.

Il canale SHALL essere pubblicato OVUNQUE — un segnale solo non può
desincronizzarsi da sé stesso — e SHALL restare CHIAMABILE anche nel profilo
ridotto, perché chi chiama è la riga di comando e non il modello. Il modello
comunque NON lo vede: lo toglie la riga di comando, che lo designa in ogni
modalità.

#### Scenario: l'app irraggiungibile oltre la grazia
- **GIVEN** nessuna risposta dal server
- **THEN** SHALL essere restituito un rifiuto, senza lanciare

#### Scenario: una richiesta senza il nome dello strumento
- **GIVEN** un carico incompleto
- **THEN** SHALL essere restituito un rifiuto

### Requirement: PERM-08 — Chi ha DECISO vede la decisione, anche se e' la finestra da cui ha spedito

Una finestra che ha mandato il messaggio riceve il turno sul proprio stream SSE,
quindi gli eventi WebSocket della stessa sessione le vengono scartati: li
riceverebbe due volte. Le eccezioni sono gli eventi che sull'SSE non esistono
affatto, e per quelli scartare vuol dire non riceverli MAI.

`stream:tool_permission_required` era gia' un'eccezione, aggiunta perche' senza
di lui quella finestra era cieca al pannello che la stava aspettando. Il gemello
no, e questo rendeva il rimedio precedente meta' rimedio: il pannello compariva e
non spariva piu'. Cliccato «Consenti», lo strumento partiva davvero e la risposta
scorreva sotto, mentre i quattro bottoni restavano grigi con la rotella per tutta
la durata dello strumento. Su una Bash o un sotto-agente sono minuti.
`stream:tool_permission_resolved` e' l'UNICO scrittore dell'esito, sull'SSE non
c'e' un frame equivalente e la risposta HTTP non porta il verdetto.

L'esito di un permesso SHALL quindi raggiungere anche la finestra che possiede
l'SSE di quella sessione. La finestra da cui si e' spedito e' proprio quella in
cui decidere e' il caso normale, visto che il pannello le viene mostrato apposta.

La lista di quelle eccezioni SHALL stare in un posto solo e SHALL essere
misurabile: si e' dimostrata incompleta due volte, e dentro un hook di duemila
righe non poteva fallire in un test. Un evento SHALL entrarci solo se scrive uno
stato FISSO sulla riga: riceverlo due volte deve lasciare lo stesso identico
stato, perche' un evento che ACCUMULA raddoppierebbe.

#### Scenario: decido dalla finestra da cui ho spedito
- **GIVEN** una finestra che possiede l'SSE della sessione e un pannello di permesso aperto
- **WHEN** l'utente sceglie un esito e il server emette `stream:tool_permission_resolved`
- **THEN** quell'evento SHALL essere consegnato a quella finestra, e il pannello
  SHALL lasciare il posto all'esito invece di restare a girare

#### Scenario: chi accumula resta fuori
- **GIVEN** la lista delle eccezioni
- **WHEN** vi si cerca un evento che porta un delta (testo, contatore)
- **THEN** SHALL non esserci: consegnarlo due volte raddoppierebbe cio' che disegna

### Requirement: PERM-09 — Il piano si corregge prima di approvarlo

Un piano si respinge per due righe sbagliate. Rifiutare le rimuove insieme a
tutto il resto: il modello riscrive da capo, e chi legge deve rispiegare a
parole ciò che aveva già sotto gli occhi scritto bene. Correggere quelle due
righe costa meno, e produce esattamente il piano che si voleva approvare.

Il testo del piano nel pannello di approvazione SHALL quindi essere
MODIFICABILE, e approvare SHALL far arrivare al modello la versione CORRETTA al
posto di quella che aveva scritto.

Il messaggio che riparte SHALL dire che la versione allegata SOSTITUISCE quella
precedente. La sessione che riprende ha ancora in memoria il piano che ha
scritto lei: un testo allegato senza quella dichiarazione può far eseguire il
vecchio, cioè proprio ciò che la correzione voleva evitare.

Il piano NON corretto SHALL far partire il messaggio di sempre. Allegare una
copia identica a quella che il modello ha già in memoria non aggiunge niente e
raddoppia il testo del turno.

La correzione SHALL essere una BOZZA per domanda, con la stessa scadenza e la
stessa pulizia delle altre (ASK-07): SHALL sopravvivere alla chiusura e
riapertura del pannello, e rispondere SHALL cancellarla — anche quando la
risposta parte dalla scelta SOPRA il campo di scrittura, che non passa dal
pannello.

Quella scelta sopra il campo di scrittura SHALL onorare la correzione scritta
nel pannello. Due superfici che approvano lo stesso piano mandando testi diversi
sono un modo silenzioso di eseguire la versione sbagliata.

La correzione SHALL viaggiare a parte dalla risposta, non dentro di essa: la
risposta è la DECISIONE, e la riga la ristampa per esteso quando riassume chi ha
scelto cosa.

Correggere NON SHALL essere rispondere. La casella corregge la PROPOSTA; la
decisione restano i due tasti (PERM-05: su un piano non si offre una risposta
libera, ASK-08: il testo scritto non vale come scelta). Approvare SHALL restare
non preselezionato (PERM-03), e il tasto INVIO dentro la casella NON SHALL
inviare: un'approvazione partita da un a capo non è un gesto.

Rifiutare NON SHALL portare la correzione: si rifiuta una proposta, non se ne
consegna una emendata.

#### Scenario: il piano corretto e approvato
- **GIVEN** un pannello di approvazione con il piano riscritto a mano
- **WHEN** si approva
- **THEN** il messaggio che riparte SHALL contenere la versione corretta, e SHALL
  dichiarare che sostituisce quella scritta dal modello

#### Scenario: il pannello chiuso e riaperto
- **GIVEN** una correzione scritta e non ancora inviata
- **WHEN** il pannello viene chiuso e riaperto
- **THEN** la correzione SHALL essere ancora lì

#### Scenario: il piano che nessuno ha toccato
- **GIVEN** un pannello di approvazione lasciato com'era
- **WHEN** si approva
- **THEN** SHALL partire il messaggio di sempre, senza nessuna copia del piano

### Requirement: ASK-09 — Una domanda risposta SMETTE di sembrare in invio, senza ricaricare

Il pannello di una domanda ha un solo interruttore per spegnersi, e sta in un
altro processo: `ToolInputForm` azzera `submitting` unicamente nel suo `catch`,
perche' conta di essere SMONTATO quando la riga esce da `waiting_for_input`. Tre
strade del server annunciano proprio quella transizione con un
`stream:tool_update`, e tutte e tre non portano nessun `partialResult` perche'
non c'e' output da mostrare. Il client entrava in quel gestore solo se il
parziale c'era: l'annuncio cadeva nel vuoto.

Cosi' il bottone restava grigio con la rotella e la scritta «Invio…», le opzioni
disabilitate e la riga col pallino ambra «in attesa di te», mentre il turno nuovo
scorreva sotto. Sul ramo del piano era definitivo: quel pannello e' appeso a un
tool che il server retro-marca a fine turno, quindi nessun provider emettera' mai
un `stream:tool_result` per quell'id, e un secondo annuncio non arrivera'.

Un avviso di aggiornamento di uno strumento SHALL quindi poter portare lo STATO
oltre al parziale, e il client SHALL applicarlo. Le due cose sono distinte: il
parziale e' un DELTA sull'output, lo stato e' un FATTO sulla riga, e un avviso
puo' portare l'uno, l'altro, entrambi o nessuno dei due. La risposta data SHALL
viaggiare con la transizione, cosi' la riga la mostra senza un ricaricamento.

Uno stato SCONOSCIUTO sul filo SHALL essere rifiutato invece che scritto:
parcheggerebbe la riga in uno stato che nessun renderer conosce, cioe' lo stesso
pannello bloccato da un'altra porta.

NON SHALL bastare azzerare `submitting` alla fine dell'invio: l'elenco dei
messaggi e' virtualizzato, quindi una riga che esce dal viewport e rimonta
tornerebbe col pannello RIARMATO su una domanda gia' risposta, cioe' invitando a
rispondere due volte. Lo stato deve arrivare dal server.

#### Scenario: la transizione annunciata senza parziale
- **GIVEN** una domanda risposta, e il server che ne annuncia il ritorno a `running`
- **WHEN** l'avviso arriva senza `partialResult`
- **THEN** la riga SHALL cambiare stato, e il pannello SHALL lasciare il posto alla risposta

#### Scenario: l'unico annuncio del piano
- **GIVEN** un pannello di approvazione piano, appeso a uno strumento gia' concluso
- **WHEN** l'utente approva e il server annuncia `success`
- **THEN** quell'unico avviso SHALL bastare, perche' non ne arrivera' un secondo

#### Scenario: uno stato che non esiste
- **GIVEN** un avviso che porta uno stato sconosciuto
- **WHEN** viene applicato
- **THEN** la riga SHALL restare com'era

### Requirement: ASK-10 -- La fine del turno consegna quello che ha spento, e non spegne il pannello che nasce da lei

Chiudere uno stream ANNULLA ogni PERMESSO rimasto in attesa di un umano: il
turno e' finito, e la sua decisione non sbloccherebbe piu' niente. La chiusura
SHALL percio' consegnare l'elenco di quel che ha annullato a chi la invoca, e
quelle righe SHALL essere annunciate ai client vivi: e' l'unico evento capace di
spegnere un pannello gia' a schermo.

Una DOMANDA invece NON SHALL essere annullata dalla fine del turno (29/09): SHALL
restare `waiting_for_input`, segnata `askerGone`, cliccabile, e la sua risposta
SHALL raggiungere il modello come messaggio successivo (ASK-11). La SOLA fine del
turno che chiude la domanda SHALL essere lo Stop della persona, e allora la riga
SHALL portare `askEnded: cancelled` ed essere annunciata.

L'approvazione del piano SHALL essere l'eccezione, ed e' esente per la sua
origine: quel pannello lo installa la fine del turno stessa, la sua risposta
apre un turno NUOVO invece di sbloccare quello finito, e nessun fornitore
emettera' mai un risultato per quello strumento. Annullarlo li' significherebbe
scriverlo `error` prima che qualcuno lo veda, e togliere anche la barra sopra il
composer al ricaricamento successivo, che cerca `waiting_for_input`.
L'esenzione SHALL valere per l'identificativo nominato e non per la regola:
ogni altro strumento appeso accanto viene chiuso come sempre.

#### Scenario: il pannello che il turno finito si lascia dietro
- **GIVEN** una domanda ancora a schermo quando il turno si chiude da solo
- **WHEN** lo stream finisce
- **THEN** la riga SHALL restare `waiting_for_input` con `askerGone`, e NON SHALL essere annunciata come chiusa

#### Scenario: lo Stop sulla domanda
- **GIVEN** una domanda a schermo
- **WHEN** la persona preme Stop
- **THEN** la riga SHALL essere annullata con `askEnded: cancelled` E annunciata, cosi' il pannello si spegne senza ricaricare

#### Scenario: il piano sopravvive alla fine che lo ha creato
- **GIVEN** un'approvazione di piano installata dalla chiusura del turno
- **WHEN** la stessa chiusura annulla gli strumenti in attesa
- **THEN** quel pannello SHALL restare `waiting_for_input`, cliccabile e onorato

### Requirement: ASK-11 -- Una domanda aspetta la sua persona, e sopravvive a chi l'ha chiesta

Una domanda posta da un topic SHALL aspettare la persona come in Claude Code:
nessun orologio la chiude. SHALL finire SOLO per una di tre ragioni: una
risposta, uno Stop della persona, o un messaggio nuovo della persona al posto
della risposta.

La domanda SHALL vivere sulla sua RIGA (`waiting_for_input`), non nella memoria
del processo. Quando il processo che l'ha chiesta non c'e' piu' (il turno e'
finito, il server si e' riavviato sotto un turno nativo, il figlio CLI e' morto)
la riga SHALL restare aperta e segnata `askerGone`, e il pannello SHALL restare
cliccabile, anche dopo un ricaricamento della pagina.

Una risposta data quando chi ha chiesto non c'e' piu' SHALL raggiungere il
modello come MESSAGGIO SUCCESSIVO dell'utente, con la domanda citata e la
risposta sotto, e la riga SHALL passare a risposta. Una risposta data prima di un
riavvio e non ancora ritirata SHALL essere ritirata DALLA RIGA dal tratto
successivo del processo sopravvissuto. Una risposta NON SHALL mai essere persa
in silenzio.

Una risposta SHALL essere legata alla SUA domanda, cioe' all'id del pannello
cliccato, dal clic fino al modello. Il tratto vivo di un'altra domanda della
stessa sessione (anche la stessa domanda rifatta da un turno rilanciato) NON
SHALL mai riceverla come proprio risultato, e una risposta messa da parte per il
tratto successivo SHALL andare solo al tratto della sua domanda.

Una risposta a una domanda il cui processo non c'e' piu' SHALL essere messa in
CODA sulla sua riga (`answerRelay: queued`) prima di partire, e SHALL raggiungere
il modello come messaggio successivo appena la sessione e' libera: dietro un
turno della macchina in volo aspetta, senza limite, e un riavvio la trova ancora
dovuta e la manda, qualunque sia l'eta' della domanda, anche su una riga rimasta
parziale o in un topic archiviato: il boot legge le risposte dovute da un indice
(`owed_answers`) scritto e svuotato nella stessa transazione del segno, non da
una scansione delle righe per eta'. La coda riparte dalla FINE DEL TURNO della sessione, non da un
orologio, e un rifiuto la lascia dovuta al turno successivo. Un messaggio che la
persona scrive DOPO la risposta NON SHALL mai raggiungere il modello prima di
lei: se arriva mentre la risposta e' ancora in coda, la porta davanti a se', nello
stesso turno, e questo SHALL valere anche subito dopo un riavvio, prima che il
server abbia riadottato i turni sopravvissuti. Presa non e' consegnata: la riga
SHALL restare `queued` finche' il turno che la porta non e' davvero partito (il
primo evento del modello), e un turno che non parte o che il fornitore chiude
prima di quel primo evento SHALL lasciarla in coda, in testa, per la fine del
turno successivo. La consegna SHALL essere ALMENO UNA VOLTA: una risposta NON
SHALL mai andare persa, e se il turno che la porta fallisce prima che il modello
la legga SHALL essere portata di nuovo, anche se un fornitore che conserva la
storia (o il runtime nativo) finisce per leggerla due volte. Su un turno che
parte, il modello SHALL leggerla una volta sola, anche quando il runtime nativo
ricostruisce la sessione dalle righe. Il pannello SHALL dire «risposto» solo quando la risposta e'
stata presa da chi ha chiesto o e' in quella coda, e SHALL dire che e' in
arrivo finche' la coda non l'ha consegnata. Consegnata, NON SHALL chiudere le
altre domande aperte della persona, e nemmeno un messaggio di un altro agente
(`send_chat_message`) SHALL farlo.

Un turno la cui domanda e' ancora aperta NON SHALL essere ripreso da solo al
boot: rimandato, il modello rifarebbe la stessa domanda in un secondo pannello.
Lo riprende la risposta. Per la stessa ragione il ciclo dell'obiettivo NON SHALL
comprare un turno suo mentre una domanda della sessione aspetta la persona.

Un messaggio nuovo della persona SHALL chiudere come `superseded` ogni domanda
aperta che nessun processo sta piu' aspettando. Una domanda chiusa senza
risposta SHALL dirlo a parole semplici (fermata, sostituita da un messaggio,
chiusa) e NON SHALL sembrare cliccabile; un secondo clic su una domanda gia'
chiusa SHALL essere rifiutato.

L'attrezzo nativo `AskUserQuestion` NON SHALL essere offerto alla CLI senza
interfaccia: li' viene chiuso come «non risposto» nell'istante in cui il permesso
e' concesso. La domanda SHALL passare dal ponte di Topics, su ogni runtime che lo
monta (Claude Code, nativo, Codex), e il ponte SHALL dipingere il pannello anche
su Codex.

#### Scenario: la risposta dopo un riavvio
- **GIVEN** una domanda aperta su un turno nativo e un riavvio del server
- **WHEN** la persona ricarica la pagina e risponde
- **THEN** il pannello SHALL essere ancora li'
- **AND** il modello SHALL ricevere un messaggio con la domanda citata e la risposta

#### Scenario: la risposta data prima del riavvio
- **GIVEN** una risposta data e non ancora ritirata, e un riavvio del server con il figlio CLI vivo
- **WHEN** il figlio torna a chiedere
- **THEN** SHALL ricevere la risposta dalla riga, come risultato del tool

#### Scenario: la risposta mentre gira un turno della macchina
- **GIVEN** una domanda il cui processo non c'e' piu', e un turno della macchina in volo sulla sessione
- **WHEN** la persona risponde
- **THEN** la riga SHALL passare a risposta con `answerRelay: queued`
- **AND** il modello SHALL ricevere la domanda citata con la risposta appena il turno finisce, una volta sola

#### Scenario: la persona scrive dopo aver risposto
- **GIVEN** una risposta in coda dietro un turno della macchina in volo
- **WHEN** la persona scrive un messaggio nuovo e il turno finisce
- **THEN** il modello SHALL leggere la risposta prima del messaggio nuovo, una volta sola

#### Scenario: la persona scrive subito dopo un riavvio
- **GIVEN** una risposta in coda e un riavvio del server
- **WHEN** il messaggio della persona arriva prima che i turni sopravvissuti siano riadottati
- **THEN** il modello SHALL leggere la risposta prima del messaggio, una volta sola

#### Scenario: il turno che porta la risposta non parte
- **GIVEN** una risposta presa da un messaggio
- **WHEN** la rotta lo rifiuta dopo averla presa, o il fornitore fallisce prima di un qualsiasi evento del modello
- **THEN** la riga SHALL restare `queued` e la risposta SHALL arrivare col messaggio successivo, davanti a lui

#### Scenario: il turno che l'ha portata fallisce
- **GIVEN** una risposta portata da un turno che il fornitore chiude con un errore prima che il modello risponda
- **WHEN** la persona scrive il messaggio successivo
- **THEN** la risposta SHALL arrivare di nuovo, davanti al messaggio: almeno una volta, mai persa
- **AND** la riga SHALL passare a `sent` e l'indice delle risposte dovute NON SHALL piu' contenerla, anche se il modello la legge due volte

#### Scenario: una risposta dovuta a una domanda di quaranta giorni
- **GIVEN** una risposta in coda a una domanda posta quaranta giorni prima, e un riavvio del server
- **WHEN** la persona scrive il messaggio successivo
- **THEN** il modello SHALL leggere la risposta prima del messaggio, e la riga SHALL passare a `sent`

#### Scenario: la vecchia domanda e quella nuova
- **GIVEN** una domanda A il cui processo non c'e' piu', e un turno nuovo fermo sulla domanda B
- **WHEN** la persona risponde ad A
- **THEN** il tratto di B NON SHALL ricevere la risposta ad A
- **AND** la risposta ad A SHALL arrivare al modello come messaggio, dopo il turno di B

#### Scenario: un messaggio al posto della risposta
- **GIVEN** una domanda aperta il cui turno e' finito
- **WHEN** la persona scrive un messaggio nuovo
- **THEN** la domanda SHALL chiudersi come `superseded` e dirlo a parole semplici

#### Scenario: l'attrezzo nativo senza interfaccia
- **GIVEN** una sessione Claude Code senza interfaccia, in qualunque taglio di strumenti
- **THEN** `AskUserQuestion` SHALL essere fra gli strumenti vietati

### Requirement: ASK-12 -- Una domanda risposta mostra la scelta sulla sua riga, chiusa e dopo un reload

Il 04/10 Attilio: «quando rispondo a una domanda, quando arrivo a vedere il
tool, non mi fa vedere la risposta che ho selezionato». La riga della risposta
stava dentro il corpo del tool, che si richiude quando il tool finisce; e con
piu' domande univa i soli valori, perdendo quale risposta andava con quale.

La riga di una domanda risposta SHALL mostrare la scelta SENZA essere aperta:
una riga per domanda, «domanda → scelta», anche dopo un reload, da un altro
client e quando la risposta e' arrivata dal campo di scrittura. Una scelta
multipla SHALL leggersi come elenco, un testo libero («Altro») SHALL leggersi
fra virgolette come testo della persona, mai agganciato a un'opzione.

La scelta NON SHALL mai essere tagliata: su una pane stretta va a capo, e cede
la domanda. Se la domanda e' una sola ed e' gia' scritta nell'intestazione, la
riga NON SHALL ripeterla.

Aperta, la riga SHALL dire la cosa una volta sola: tutte le opzioni, la scelta
marcata con un'icona, le altre attenuate; il riassunto della riga chiusa SHALL
sparire.

Un turno finito che si piega in «N azioni» NON SHALL portarsi dentro una domanda
risposta: la domanda resta fuori dal piego, e non conta fra le azioni.

Una risposta a un modulo MCP SHALL leggersi campo per campo, coi nomi che il
modulo ha dato ai campi, mai come JSON.

#### Scenario: la scelta resta sulla riga chiusa
- **GIVEN** una domanda a cui la persona ha risposto
- **WHEN** il tool finisce e la riga si richiude
- **THEN** la riga SHALL mostrare «domanda → scelta» senza essere aperta

#### Scenario: dopo un reload, dentro un turno piegato
- **GIVEN** un turno finito [tool, domanda risposta, tool, testo]
- **WHEN** la chat si ricarica e il turno si piega
- **THEN** la domanda SHALL restare fuori dal piego con la sua scelta, e il piego SHALL contare le sole altre azioni

#### Scenario: scelta multipla e testo libero su una pane da 320 px
- **GIVEN** una risposta con due opzioni e un testo libero
- **WHEN** la riga chiusa si disegna su una pane da 320 px
- **THEN** la scelta SHALL andare a capo intera, coi due nomi in elenco e il testo fra virgolette
