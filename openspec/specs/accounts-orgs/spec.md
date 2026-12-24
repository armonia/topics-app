## Purpose

Chi sei su questa installazione, a quale gruppo appartieni, e chi può
amministrarlo. Sono tre domande che si somigliano e hanno tre risposte diverse,
e confonderle produce due «te».

## Background

L'ATTIVAZIONE DI UN ACCOUNT NON CREA UNA PERSONA. Se lo facesse, chi ha già una
riga in rubrica se ne ritroverebbe due — quella locale e quella «dell'account» —
e nessuna delle due sarebbe sbagliata abbastanza da poterla cancellare.

IL GRUPPO DI QUESTA INSTALLAZIONE NON È «LA RIGA PIÙ VECCHIA». È stato un difetto
vero: con due gruppi sul disco, la risposta cambiava identità in silenzio.

DUE DEFINIZIONI DI «MEMBRO» ERANO GIÀ STATE SCRITTE DUE VOLTE, e due definizioni
producono due numeri per la domanda «quanti siete».

## Requirements

### Requirement: ACCOUNT-01 — Agganciare un account non crea nessuno, e non sostituisce niente in silenzio

L'attivazione di un account SHALL agganciarsi a una persona che ESISTE GIÀ, e NON
SHALL inserirne una nuova in nessun ramo.

Il bersaglio SHALL essere sempre la persona che sta agendo, MAI la riga trovata
cercando per indirizzo: cercare e agganciare sono due cose diverse, e agganciare
sulla riga trovata è come nasce il doppione.

SHALL essere rifiutato, con un motivo DISTINTO per ciascun caso: un identificativo
remoto già di un'altra riga, un indirizzo già di un'altra riga, e una riga che
porta già un ALTRO account — quest'ultimo NON SHALL essere sostituito in silenzio.

Un indirizzo o un account appartenenti a una persona REVOCATA SHALL essere
DICHIARATI tali, non aggirati: la revoca non si scavalca cambiando strada.

Senza nessuna persona a cui agganciarsi SHALL essere rifiutato — e questo è anche
ciò che impedisce di far resuscitare una persona revocata.

Riattivare lo STESSO account SHALL essere idempotente. Il nome scelto localmente
NON SHALL essere sovrascritto da quello remoto: il remoto riempie solo il vuoto.

Scollegare SHALL togliere l'account e LASCIARE l'indirizzo, e il secondo gesto
NON SHALL essere un errore.

Un carico senza account o senza indirizzo NON SHALL essere interpretato.

#### Scenario: chi è già in rubrica con quell'indirizzo
- **GIVEN** una persona già presente con lo stesso indirizzo
- **THEN** SHALL essere riconosciuta, non duplicata

#### Scenario: due installazioni, un solo account
- **GIVEN** due database con due righe locali che portano lo stesso identificativo remoto
- **THEN** NON SHALL essere creata nessuna persona

### Requirement: ACCOUNT-02 — Il servizio giù non declassa nessuno, e i modi di fallire non collassano

Il servizio dell'account NON SHALL avere nessun percorso che, per irraggiungibilità,
riduca ciò che l'installazione può fare. Per costruzione NON SHALL esistere una
rivalidazione periodica che possa fallire.

L'assenza della configurazione SHALL valere «non c'è servizio», e NON SHALL essere
un errore né produrre un valore predefinito. Senza servizio configurato NON SHALL
essere tentata nessuna chiamata.

I modi di fallire SHALL restare DISTINTI: rete caduta, errore del servizio,
troppe richieste, e codice sbagliato sono quattro risposte diverse. Un codice
sbagliato è un errore di CHI SCRIVE, non un guasto del servizio, e confonderli
manda a cercare un problema che non c'è.

Una risposta positiva che non ha la forma attesa NON SHALL essere interpretata:
altrimenti si aggancia un'identità inventata.

L'indirizzo SHALL essere normalizzato prima di essere confrontato o scritto.

#### Scenario: il servizio non risponde
- **GIVEN** il servizio dell'account irraggiungibile
- **THEN** ciò che l'installazione può fare NON SHALL cambiare

#### Scenario: risposta positiva ma di forma ignota
- **GIVEN** una risposta con esito positivo e un corpo inatteso
- **THEN** NON SHALL essere ricavata nessuna identità

### Requirement: ORG-INST-01 — Il gruppo dell'installazione è quello DICHIARATO, e «membro» ha UNA definizione

Il gruppo di questa installazione SHALL essere letto dal PUNTATORE dichiarato, e
NON SHALL essere «la riga più vecchia della tabella»: con due gruppi sul disco
quella scelta cambia identità in silenzio.

Se il puntatore indica un gruppo non più vivo, SHALL essere usato il gruppo vivo
del proprietario predefinito — ma un gruppo di cui quel proprietario NON è membro
NON SHALL essere un ripiego: consegnerebbe l'identità di un gruppo altrui.

«Membro vivo» SHALL avere UNA definizione sola, e SHALL guardare ENTRAMBE le
forme di revoca. Due definizioni producono due numeri per «quanti siete», ed è
già successo due volte.

Un'appartenenza revocata NON SHALL essere un ruolo più debole: è ASSENZA.

La revoca di un GRUPPO NON SHALL toccare le sue appartenenze: sapere che qualcuno
può amministrare NON basta a sapere che il gruppo è vivo, e le due domande vanno
fatte entrambe.

L'insieme dei ruoli riconosciuti dal codice SHALL coincidere con quello che il
database impone.

Un dispositivo SHALL portare alla propria persona; un dispositivo REVOCATO NON
SHALL più portare a nessuno. L'assenza di dispositivo — la macchina stessa — SHALL
ricadere sul proprietario predefinito, mai su nessuno.

Uno schema più vecchio delle colonne che servono SHALL produrre «non lo so», e
questo SHALL essere distinguibile da «non esiste»: rispondere «non esiste» a un
database non migrato manda a cercare la cosa sbagliata.

#### Scenario: due gruppi sul disco
- **GIVEN** più gruppi di cui uno dichiarato come quello dell'installazione
- **THEN** SHALL essere restituito quello dichiarato

#### Scenario: schema non migrato
- **GIVEN** un database privo delle colonne necessarie
- **THEN** SHALL essere restituito «non lo so», distinto da «non esiste»

### Requirement: FOLLOW-01 — Il conteggio corrisponde alla lista, e l'email cade CHIUSA

Il legame «seguo» SHALL essere ASIMMETRICO e IDEMPOTENTE: seguire due volte è
seguire una volta e NON SHALL muovere l'istante. Seguire sé stessi SHALL essere
rifiutato senza lasciare traccia. Smettere di seguire SHALL togliere UN verso
solo.

**Il conteggio NON SHALL contare righe che la lista non mostra.** Una persona
revocata SHALL sparire dal contatore, non solo dall'elenco: un numero che non
corrisponde alla lista sotto è un numero che nessuno può verificare. Chi guarda
SHALL vedere sempre sé stesso.

Cancellare una persona SHALL portare via i suoi legami, senza lasciare contatori
appesi.

Gli interruttori di visibilità SHALL avere per difetto tutto aperto TRANNE
l'indirizzo di posta. Su uno schema mancante o una persona sconosciuta i valori
SHALL cadere sui difetti, e **l'indirizzo SHALL cadere CHIUSO**: è l'unico dato
che raggiunge una persona fuori di qui.

Una modifica parziale NON SHALL riaprire interruttori che non nomina. Un valore
che non è un booleano SHALL essere IGNORATO, non convertito. Una modifica vuota
NON SHALL scrivere niente e SHALL restituire lo stato che c'è.

Una scrittura SHALL far avanzare il contatore di revisione, o il cambio resta
invisibile a chi è collegato.

Nessuna di queste funzioni SHALL sollevare: la schermata dei profili NON SHALL
cadere per uno schema vecchio. E una scrittura fallita NON SHALL promettere di
essere riuscita.

#### Scenario: una persona revocata
- **GIVEN** un legame verso una persona revocata
- **THEN** SHALL sparire dal conteggio come dalla lista

#### Scenario: uno schema senza le colonne della visibilità
- **GIVEN** un database privo di quelle colonne
- **THEN** SHALL valere i difetti, e l'indirizzo SHALL essere chiuso

### Requirement: FRIEND-01 — L'amicizia è UNA riga e DUE situazioni, e un rifiuto deve significare qualcosa

Accanto al seguito asimmetrico (FOLLOW-01) sta una seconda relazione, che si
CHIEDE e si RISPONDE. Il grafo SHALL essere una riga sola per coppia, ma lo
stato che le due parti vedono NON SHALL essere lo stesso: chi ha chiesto aspetta,
chi è stato chiesto risponde. Un'implementazione che riportasse lo stesso stato a
entrambi metterebbe il bottone «Accetta» davanti a chi la richiesta l'ha mandata,
e passerebbe qualunque prova che guarda da un lato solo.

**Un rifiuto SHALL sopravvivere alla riga.** Chi è stato rifiutato NON SHALL
poter richiedere di nuovo; chi ha rifiutato SHALL poterlo fare. Cancellare la
riga al rifiuto lascia verdi tutte le prove sui conteggi e riapre la porta a chi
è stato appena mandato via.

**Due persone che si chiedono a vicenda si stanno accordando**: la seconda
richiesta SHALL atterrare come un'accettazione, mai come una seconda riga che
nessuno risponderà.

Il rifiuto NON SHALL essere detto a chi l'ha subito: l'interfaccia SHALL offrire
a ogni stato almeno un gesto, esattamente UN gesto primario, e la risposta SHALL
comparire solo dal lato che è stato chiesto. Ogni stato SHALL avere un
identificativo di prova distinto, o un e2e può agganciare il bottone sbagliato.

**Ogni funzione SHALL sopravvivere a un database SENZA la tabella**, che è ogni
installazione che non ha ancora eseguito la migration: la degradazione si MISURA
su uno schema costruito apposta, non si dichiara in un commento.

#### Scenario: una richiesta è una riga e le due parti la leggono diversamente
- **GIVEN** una persona che ha chiesto l'amicizia a un'altra
- **THEN** il grafo SHALL contenere UNA riga sola per la coppia
- **AND** chi ha chiesto SHALL trovarsi in attesa e chi è stato chiesto SHALL trovarsi a dover rispondere

#### Scenario: un rifiuto sopravvive alla riga
- **GIVEN** una richiesta che l'altra parte ha rifiutato
- **WHEN** chi è stato rifiutato chiede di nuovo
- **THEN** la richiesta SHALL essere rifiutata e la riga SHALL restare
- **AND** chi ha rifiutato SHALL poter chiedere a sua volta

#### Scenario: il rifiuto non è detto a chi l'ha subito
- **GIVEN** una richiesta rifiutata
- **THEN** chi l'ha subito SHALL vedere lo stato di una richiesta ancora in attesa, e la risposta SHALL comparire solo dal lato che è stato chiesto

#### Scenario: due richieste a vicenda sono un'accettazione
- **GIVEN** una richiesta già inviata da una persona a un'altra
- **WHEN** l'altra chiede a sua volta la prima
- **THEN** la seconda richiesta SHALL atterrare come un'accettazione, con UNA riga sola e nessuna delle due parti in attesa

#### Scenario: un'interfaccia con un gesto primario per stato
- **GIVEN** ciascuno degli stati dell'amicizia
- **THEN** l'interfaccia SHALL offrire almeno un gesto, mai due gesti primari, e identificativi di prova distinti fra i gesti di quello stato

#### Scenario: un database senza la tabella
- **GIVEN** un database senza la tabella delle amicizie
- **THEN** nessuna funzione SHALL sollevare e nessuna SHALL dichiarare una relazione che non c'è

### Requirement: ACCOUNT-03 — La porta dell'account NON risponde MAI con un guasto del server

NESSUN ramo di questa porta SHALL rispondere con un errore del server. Il modo in
cui una porta del genere si guasta è sempre lo stesso: qualcuno decide che «il
servizio non risponde» è un errore NOSTRO, e da lì chi legge va a cercare il
problema dove non c'è.

I codici SHALL essere: sempre positivo in LETTURA — con lo stato dichiarato,
compreso «non c'è servizio» — un CONFLITTO quando lo stato non permette
l'operazione, e un rifiuto di RICHIESTA solo per un corpo malformato.

La lettura NON SHALL chiamare NESSUNO, nemmeno con il servizio configurato.

L'attivazione SHALL agganciare l'account alla persona CHE STA AGENDO. Agganciarlo
alla riga trovata cercando per INDIRIZZO — mentre lettura e scollegamento parlano
di chi agisce — è come l'attivazione rispondeva bene e il pannello continuava a
dire che non c'era nessun account. L'indirizzo di UN'ALTRA riga SHALL essere
RIFIUTATO, non agganciato lì.

Un servizio irraggiungibile OGGI NON SHALL scollegare chi si è collegato IERI: si
resta collegati, e il tentativo nuovo LO DICE.

Uno schema più vecchio delle colonne necessarie NON SHALL rompere la porta: SHALL
rispondere «non collegato».

Le due porte che dichiarano l'identità SHALL parlare della STESSA persona.

#### Scenario: il servizio non risponde
- **GIVEN** un account collegato e il servizio irraggiungibile
- **THEN** SHALL restare collegato, e il tentativo SHALL dichiarare il problema

#### Scenario: l'indirizzo di un'altra persona
- **GIVEN** una verifica su un indirizzo che appartiene a un'altra riga
- **THEN** SHALL essere rifiutata, senza agganciarsi lì


### Requirement: ORG-INST-02 — La rubrica e il CANCELLO non possono divergere, e i membri si contano allo stesso modo

Le due porte che dichiarano quante persone ci sono SHALL dare lo STESSO numero:
erano due definizioni diverse sulla stessa organizzazione, e dopo aver tolto
qualcuno una delle due continuava a contarlo.

La rubrica e il cancello che decide chi può SHALL accettare e rifiutare allo
STESSO modo: se divergono, si vede una persona che non si può raggiungere, o si
raggiunge una che non si vede.

L'instradamento di una richiesta NON SHALL essere deciso da un confronto per
PREFISSO: non sa dove finisce un identificativo, e una modifica ai membri cadeva
nel ramo della rinomina.

Revocare un GRUPPO SHALL togliere anche la capacità di amministrarlo: le sue
appartenenze restavano intatte, e chi poteva amministrare continuava a poterlo.

La revoca di una PERSONA SHALL essere SCRIVIBILE da qualche schermata: quella
colonna era letta in otto punti e scritta in nessuno.

#### Scenario: una persona tolta dal gruppo
- **GIVEN** un membro rimosso
- **THEN** entrambe le porte SHALL dichiarare lo stesso numero

#### Scenario: un gruppo revocato
- **GIVEN** la revoca del gruppo
- **THEN** NON SHALL restare la capacità di amministrarlo

### Requirement: SESSION-01 — «Chi sono» avvisa solo quando è cambiato qualcosa che si guarda

Lo stato di sessione del client SHALL vivere FUORI dal ciclo di disegno, e chi si
iscrive SHALL ricevere SUBITO lo stato corrente, non solo i cambiamenti
successivi.

La notifica SHALL essere DEDUPLICATA sul contenuto: la stessa risposta due volte
NON SHALL risvegliare nessuno. Un confronto sbagliato qui non produce un errore
rumoroso — produce una schermata che resta com'era, che è il modo peggiore in cui
un difetto si presenta.

La deduplica SHALL guardare TUTTI i campi che qualcuno mostra: il motivo, il
RUOLO, la PERSONA e il nome dell'installazione. Un cambio di ruolo a parità di
nome, o di persona a parità di tutto il resto, SHALL risvegliare i sottoscrittori.

«Mai entrato» e «revocato» SHALL essere due cartelli DISTINTI, e un codice
sconosciuto SHALL ricadere su «mai entrato». La rete giù NON SHALL valere «non
appaiato».

Un server che non dichiara il ruolo SHALL valere OSPITE, mai proprietario. Un
server che non manda la persona o il nome dell'installazione NON SHALL far
esplodere niente, e un rifiuto qualunque NON SHALL CANCELLARE il nome già noto.

Disiscriversi SHALL fermare le notifiche.

#### Scenario: la stessa risposta due volte
- **GIVEN** due letture identiche consecutive
- **THEN** i sottoscrittori NON SHALL essere richiamati

#### Scenario: il ruolo cambia a parità di nome
- **GIVEN** un passaggio da proprietario a ospite con lo stesso nome
- **THEN** i sottoscrittori SHALL essere avvisati

### Requirement: AUTHERR-01 — Ogni codice di rifiuto dell'autenticazione ha una frase VERA, in entrambe le lingue

Ogni codice di rifiuto delle porte di autenticazione SHALL avere una frase
corrispondente in ENTRAMBE le lingue, e le due frasi NON SHALL essere identiche:
una copia dell'italiano nel campo inglese è una traduzione mancante travestita da
traduzione presente.

Il server NON SHALL mandare prosa nel campo dell'errore. È già successo: la
schermata di condivisione stampava una frase italiana sotto un titolo inglese.
Tolta la prosa, il rischio si sposta su un codice NUOVO che arriva senza
traduzione — e quel caso SHALL essere ROSSO, non un pannello muto.

Un codice che l'interfaccia non conosce NON SHALL lasciare il pannello senza
testo: SHALL esserci comunque una frase di ripiego.

#### Scenario: un codice senza traduzione
- **GIVEN** un codice di rifiuto privo della frase in una delle due lingue
- **THEN** la verifica SHALL fallire

#### Scenario: un codice sconosciuto all'interfaccia
- **GIVEN** un codice che l'interfaccia non riconosce
- **THEN** SHALL comparire comunque una frase, non un pannello vuoto

### Requirement: AUTHERR-02 — Le porte dell'autenticazione rispondono con CODICI, mai con prosa

Il campo dell'errore di quel gruppo di rotte significava DUE cose a seconda della
rotta: su alcune era un codice che il client traduce, su altre era una frase
italiana che il client stampava tale e quale — sotto un'intestazione in un'altra
lingua.

OGNI rifiuto SHALL essere un codice DICHIARATO nel vocabolario condiviso.

Nessun rifiuto SHALL contenere spazi o accenti: sarebbe una frase.

Il file SHALL emettere DAVVERO dei rifiuti — il canale di osservazione deve
esistere, o il cricchetto è verde su un file che non guarda niente — e un codice
SCONOSCIUTO SHALL essere VISTO: il controllo SHALL sapere fallire.

#### Scenario: un rifiuto con una frase
- **GIVEN** un errore che contiene spazi
- **THEN** la verifica SHALL fallire

#### Scenario: un codice non dichiarato
- **GIVEN** un codice fuori vocabolario
- **THEN** SHALL essere segnalato

### Requirement: ACCOUNT-04 — Uno scollegamento rifiutato non si può leggere come riuscito

La riga che dice PERCHÉ viveva dentro il blocco «nessun account agganciato»,
cioè esisteva solo nel caso in cui non serviva: dopo uno scollegamento fallito
l'utente è ancora agganciato per definizione, quindi il motivo non era mai reso.

Il motivo di un rifiuto SHALL essere reso indipendentemente dallo stato del
collegamento.

La superficie che lo porta SHALL sopravvivere alla conferma: il `pointerdown` in
capture che chiude il popover non SHALL poter far sparire l'unico posto in cui
la frase esiste.

#### Scenario: la rotta di scollegamento rifiuta
- **GIVEN** un account agganciato e la rotta che risponde con un rifiuto
- **WHEN** si conferma «Scollega»
- **THEN** il motivo SHALL essere visibile all'utente

### Requirement: ORG-INST-03 — Un gruppo rifiutato non porta via il nome digitato

`const b = r.ok ? await r.json() : null` leggeva il corpo e buttava via il
rifiuto, e il `finally` chiudeva comunque il modulo: il server rifiuta con
`name_required`, `no_person_for_org` o `db_unavailable`, e tutti e tre
arrivavano come un modulo che si chiude da solo.

Un rifiuto SHALL essere mostrato accanto al modulo che lo ha prodotto.

Il modulo NON SHALL chiudersi su un rifiuto: il nome digitato resta, così
riprovare non vuol dire riscrivere.

#### Scenario: la creazione viene rifiutata
- **GIVEN** il modulo del nuovo gruppo con un nome scritto dentro
- **WHEN** il server rifiuta la creazione
- **THEN** SHALL comparire il motivo
- **AND** il campo SHALL essere ancora lì, col nome dentro

### Requirement: ORG-PROJECTS-01 — The organization page scopes its project list to the selected group

The Organization page's project list SHALL show only the projects whose own
`orgId` equals the currently selected group. A project with `orgId: null`
(personal, no group) SHALL NOT appear on any group's page, its own included.
Selecting a different group SHALL update the list without a page reload.

#### Scenario: a personal project never appears on a group page
- **GIVEN** a personal project (`orgId: null`) and a group "Danceroom"
- **WHEN** the Organization page is open on "Danceroom"
- **THEN** the personal project is not in the list

#### Scenario: a second group with no project of its own shows an empty list, not another group's projects
- **GIVEN** two groups on one installation, only one of which owns a project (`PROJECT-13`: an installation names exactly one group as owner)
- **WHEN** the Organization page is open on the group that owns nothing
- **THEN** the list is empty, and the page explains how to grant that group access to work it does not own

### Requirement: ORG-PROJECTS-02 — The organization page names the two kinds of access

The Organization page SHALL state, in plain text next to the project list,
that sharing a project (a grant or a remote link) is a different action from
enabling someone to run agents on it (their own Topics installation with its
own checkout), and SHALL NOT present one as a substitute for the other.

#### Scenario: the guide distinguishes browser access from a second machine
- **GIVEN** the Organization page is open
- **THEN** the guide names both: reading/commenting/editing a project's tasks from a link or a granted device, and installing Topics on a second machine to run agents there

### Requirement: ORG-OWNER-01 — Only an owner gives or takes the owner role

In an organization, only an owner SHALL give the owner role or take it away, including by removing an owner or bringing a removed one back. An organization SHALL NOT be left without an owner.

#### Scenario: An admin reaches for the owner role
- **GIVEN** an admin of an organization that has an owner
- **WHEN** the admin makes themselves owner, or demotes, removes or restores an owner
- **THEN** the answer is 403 `not_org_owner` and no role changes

#### Scenario: The last owner leaves
- **GIVEN** an organization with one owner
- **WHEN** that owner removes themselves
- **THEN** the answer is 400 `last_owner`

### Requirement: PERSON-EDIT-01 — Everybody edits their own name and email, others only the server owner

A person SHALL change their own name and email. Somebody else's SHALL be changed only by the server owner.

#### Scenario: Somebody else's details
- **GIVEN** a person who does not own the server
- **WHEN** they change another person's name or email
- **THEN** the answer is 403 `not_server_owner` and nothing changes

### Requirement: PAIR-ONCE-01 — A pairing request is approved once

A pairing request SHALL create at most one device, however many times it is approved.

#### Scenario: Approved twice
- **GIVEN** a pending pairing request
- **WHEN** it is approved twice, even concurrently
- **THEN** one approval succeeds, the other answers `pairing_expired`, and one device exists

### Requirement: PAIR-PERSON-01 — A device is never paired to a person that does not exist

An approval naming an unknown or deleted person SHALL be refused, creating no device and leaving the request open.

#### Scenario: Unknown person
- **GIVEN** a pending pairing request
- **WHEN** it is approved for a person id that does not exist or was deleted
- **THEN** it is refused, no device exists and the request can still be approved
