## ADDED Requirements

### Requirement: CHAT-CLOSE-02 - La chat dice se si può archiviare o cosa aspetta

Il server SHALL calcolare per ogni chat aperta uno stato di chiusura con una funzione pura
(`closeVerdict`, `shared/close-state.ts`) da fatti già registrati, e SHALL darlo al client
come dato (`GET /api/close-states`, poi il frame `close-state:updated` a ogni cambio). Gli
stati sono quattro: `closable`, `waiting` con l'elenco di cosa si aspetta, `undeclared`, `working`.

`closable` SHALL avere una prova positiva: una dichiarazione valida (CHAT-CLOSE-03), una frase di
chiusura valida, oppure un'attesa su pull request o card che la chat aveva detto e che si è
sciolta senza altro di aperto. Il silenzio SHALL NOT valere come prova: senza fatti pendenti e
senza prova lo stato è `undeclared`, che SHALL NOT archiviare da solo né proporre un passaggio.
Un orario passato scioglie la sua attesa ma non prova che il lavoro sia finito.

La prova SHALL valere solo finché dopo ci sono soltanto righe del giro di fine lavoro dichiarato
(HOOKS-04), l'ultimo turno è finito bene e quei messaggi non fanno domande, in nessun punto. Una
persona che scrive, anche da un canale, un risveglio o il giro di un altro hook la fanno decadere.
Un ultimo turno fallito, fermato o interrotto SHALL risultare un'attesa, qualunque cosa la chat
abbia detto prima.

Sono fatti: turno aperto, lavoro in background, sotto-agenti e comandi; attese su pull request
(`pr_waits`); card aperte dalla chat e non `done`; domande appuntate; obiettivo attivo; attese
di mail; lavori programmati che tornano nella chat; l'ultimo messaggio della persona rimasto
senza risposta. Un fatto pendente SHALL valere più di qualunque frase o dichiarazione, con una
sola eccezione: una card ferma in `backlog` non trattiene una chat dichiarata chiudibile.

Un'attesa su una pull request SHALL sciogliersi quando GitHub la dà unita o chiusa, quella su
una card quando è `done`, archiviata o eliminata, quella su un orario quando passa. Un'attesa
su una persona, o una scritta senza un riferimento verificabile, SHALL NOT sciogliersi da sola.

Il testo dell'ultimo messaggio è un ripiego, letto da un modulo solo (`shared/close-phrase.ts`).
Un riferimento scritto in un «non chiuderla» SHALL contare solo se è certo (URL della pull
request, numero già atteso da quella chat in un solo repository, id che nomina una sola card)
e se la frase non contiene altro; altrimenti SHALL restare un'attesa non risolvibile da sola.

Sotto l'ultimo messaggio SHALL comparire al massimo una riga, e niente con un turno aperto: il
tasto «Archivia la chat» (`closable`), «Aspetta: ...» (`waiting`), oppure «Non ha detto se ha
finito» con lo stesso tasto in forma secondaria (`undeclared`). Col dito i tasti SHALL misurare
almeno 44x44. Il click SHALL archiviare la chat come il menu contestuale, con un toast «Annulla»
che la riapre: di nuovo a schermo e con la sua riga nella barra laterale. La chat di una card non
finita non ha stato: la chiude la board.

#### Scenario: Chat ferma senza verdetto e senza pendenze
- **GIVEN** una chat il cui ultimo messaggio dice «Mi serve l'email del vecchio account.» e che non aspetta niente
- **WHEN** il turno è finito
- **THEN** lo stato è `undeclared`: la riga dice che la chat non ha detto se ha finito, il tasto secondario la archivia
- **AND** l'archiviazione automatica non la tocca mai

#### Scenario: Ultimo turno fallito
- **GIVEN** una chat che ha detto «Puoi chiuderla.» e il cui ultimo turno è finito in errore
- **THEN** lo stato è `waiting` e dice che l'ultimo turno si è fermato a metà

#### Scenario: La card attesa diventa done mentre la chat è a schermo
- **GIVEN** una chat che ha dichiarato di aspettare una card e mostra «Aspetta: <titolo>»
- **WHEN** la card diventa `done`
- **THEN** la riga lascia il posto al tasto senza ricaricare la pagina

#### Scenario: «Puoi chiuderla» con una pull request ancora attesa
- **GIVEN** l'ultimo messaggio dice «Puoi chiuderla.» e la chat ha un'attesa aperta su una pull request
- **THEN** lo stato è `waiting` e nomina la pull request, finché non è unita o chiusa

#### Scenario: Attesa su una persona
- **GIVEN** una chat che ha dichiarato di aspettare una persona
- **WHEN** passano quaranta giorni senza altri messaggi
- **THEN** lo stato è ancora `waiting`

### Requirement: CHAT-CLOSE-03 - L'agente dichiara la chiusura come dato

L'agente SHALL poter dichiarare a fine lavoro, con lo strumento `declare_close_state`, che la
chat è `closable` oppure `waiting`, con un motivo breve e attese tipizzate: `pr` (repository e
numero), `card`, `person`, `time`. Una dichiarazione malformata SHALL essere rifiutata con parole
su cui l'agente può agire, e quella precedente SHALL restare. La risposta SHALL elencare ciò che
trattiene ancora la chat.

Le attese dichiarate SHALL restare fino alla dichiarazione successiva: un messaggio scritto dopo,
come un riepilogo, SHALL NOT scioglierle. Se dopo la dichiarazione la persona scrive e l'agente
risponde che la chat si può chiudere, SHALL cadere le sole attese che nessuno può verificare
(persona, orario), non quelle su pull request e card. Una dichiarazione `closable` invece SHALL
decadere come dice CHAT-CLOSE-02: non è una promessa su ciò che succede dopo.

Una pull request solo nominata SHALL essere controllata dal server senza svegliare la chat.

#### Scenario: Riepilogo dopo la dichiarazione
- **GIVEN** una chat che ha dichiarato di aspettare una pull request e una persona
- **WHEN** l'agente scrive un riepilogo, con o senza «puoi chiuderla»
- **THEN** le due attese restano

#### Scenario: La pull request dichiarata viene unita
- **GIVEN** una chat che ha dichiarato di aspettare solo una pull request
- **WHEN** GitHub la dà unita
- **THEN** la chat diventa `closable` senza che parta un turno

#### Scenario: Qualcosa arriva dopo la dichiarazione
- **GIVEN** una chat dichiarata `closable`
- **WHEN** una persona scrive da un canale, oppure un risveglio porta «i controlli sono rossi», e l'agente risponde senza dire che ha finito
- **THEN** lo stato è `undeclared` e la chat non si archivia da sola

### Requirement: CHAT-CLOSE-04 - Passaggio dell'attesa a un'altra chat

Quando tutto ciò che una chat aspetta (solo pull request e card) è già seguito da un'altra chat
aperta, la riga SHALL proporre di passare l'attesa a quella chat, col suo nome, e archiviare. La
proposta SHALL NOT comparire se fra le attese c'è una persona, un orario o una domanda, né verso
una chat creata dal sistema, né quando l'esito di una card sveglierebbe una terza chat.

Il passaggio SHALL essere registrato in una transazione sola prima dell'archiviazione e SHALL
spostare ciò che decide chi viene svegliato (`pr_waits.session_key`, `tasks.origin_topic_id`):
l'esito SHALL svegliare la chat che riceve, una volta. Se il passaggio fallisce, niente SHALL
spostarsi, la chat SHALL NOT archiviarsi e l'errore SHALL essere visibile. «Annulla» SHALL
riaprire la chat e riportarle le attese; quelle che nel frattempo hanno già svegliato l'altra
chat SHALL essere dette, non riportate.

#### Scenario: Passaggio riuscito e annullato
- **GIVEN** due chat aperte che aspettano la stessa card
- **WHEN** la persona passa l'attesa e archivia
- **THEN** la card ha come chat d'origine quella che riceve e l'altra è archiviata
- **WHEN** preme «Annulla»
- **THEN** la chat è di nuovo aperta e la card torna sua

#### Scenario: Passaggio fallito
- **GIVEN** la stessa situazione, con il server che rifiuta il passaggio
- **THEN** la chat resta aperta, l'attesa resta sua e l'errore è a schermo

## REMOVED Requirements

### Requirement: CHAT-CLOSE-01 - Archivia la chat dal messaggio finale
**Reason**: il tasto dipendeva da una frase letterale nell'ultimo messaggio e il giudizio restava congelato lì.
**Migration**: sostituito da CHAT-CLOSE-02; la frase resta solo come ripiego.
