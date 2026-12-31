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
senza risposta. Un fatto pendente SHALL valere più di qualunque frase o dichiarazione, con due
sole eccezioni, che non trattengono una chat dichiarata chiudibile (con lo strumento o a parole):
una card ferma in `backlog`; una card che vive per conto suo, cioè in `todo` (in coda o in
calendario), `in_progress` o `review`, con descrizione e barra, e il cui lancio non è fallito.
L'esito di quella card arriva dalla card. Vale anche per un'attesa dichiarata (`waiting`) su una
card così, aperta da questa chat o da un'altra: non trattiene la chat, e se non resta altra
attesa dichiarata (se non già sciolta) la dichiarazione vale come «si può chiudere». Una frase
«non chiudere» scritta nel messaggio continua invece a valere. Una card senza descrizione o senza barra, fallita, o
lavorata nella chat stessa SHALL continuare a trattenerla, e la riga la nomina.

Un'attesa su una pull request SHALL sciogliersi quando GitHub la dà unita o chiusa, quella su
una card quando è `done`, archiviata o eliminata, quella su un orario quando passa. Un'attesa
su una persona, o una scritta senza un riferimento verificabile, SHALL NOT sciogliersi da sola.

Il testo dell'ultimo messaggio è un ripiego, letto da un modulo solo (`shared/close-phrase.ts`).
Un riferimento scritto in un «non chiuderla» SHALL contare solo se è certo (URL della pull
request, numero già atteso da quella chat in un solo repository, id che nomina una sola card)
e se la frase non contiene altro; altrimenti SHALL restare un'attesa non risolvibile da sola.

Lo stato SHALL comparire in una riga sola sopra il campo (CHAT-WORK-02), che entra ed esce senza
spostare il testo né il campo. Una chat `undeclared` NON SHALL avere una riga: non è una notizia.
Resta archiviabile dal menu contestuale della chat, e solo da una persona. Col dito i tasti SHALL misurare
almeno 44x44. Il click SHALL archiviare la chat come il menu contestuale, con un toast «Annulla»
che la riapre: di nuovo a schermo e con la sua riga nella barra laterale. La chat di una card non
finita non ha stato: la chiude la board.

#### Scenario: Chat ferma senza verdetto e senza pendenze
- **GIVEN** una chat il cui ultimo messaggio dice «Mi serve l'email del vecchio account.» e che non aspetta niente
- **WHEN** il turno è finito
- **THEN** lo stato è `undeclared` e sopra il campo non compare niente (CHAT-WORK-02)
- **AND** «Archivia» nel menu contestuale della chat la archivia
- **AND** il passaggio dell'attesa a un'altra chat è rifiutato: non ha un'attesa da passare
- **AND** l'archiviazione automatica non la tocca mai

#### Scenario: Il turno finisce sotto gli occhi di chi legge
- **GIVEN** una chat a schermo con un turno aperto
- **WHEN** il turno finisce e compare la riga di chiusura
- **THEN** ragionamento, testo, metadati e messaggi sopra restano fermi, 0 px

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

#### Scenario: La card pianificata che vive per conto suo
- **GIVEN** una chat dichiarata chiudibile la cui sola attesa è una card da lei creata, in calendario, con descrizione e barra
- **THEN** lo stato è `closable` e la chat si archivia da sola (TOPIC-DONE-01), la card resta com'era e porta il collegamento alla chat
- **WHEN** alla card manca la barra
- **THEN** lo stato è `waiting` e nomina la card

#### Scenario: L'attesa dichiarata su una card che vive per conto suo
- **GIVEN** una chat che ha dichiarato di aspettare una card in calendario, con descrizione e barra
- **THEN** lo stato è `closable` e la chat si archivia da sola (TOPIC-DONE-01)
- **WHEN** ha dichiarato di aspettare anche una persona
- **THEN** lo stato è `waiting` e nomina solo la persona

