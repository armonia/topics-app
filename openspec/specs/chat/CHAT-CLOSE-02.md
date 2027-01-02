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
senza risposta. Un fatto pendente SHALL valere più di qualunque frase o dichiarazione, con
tre eccezioni:
- una card ferma in `backlog` non trattiene una chat dichiarata chiudibile;
- una card che vive per conto suo, cioè in `todo` (in coda o in calendario), `in_progress` o `review`,
  con descrizione e barra, e il cui lancio non è fallito, non trattiene una chat dichiarata chiudibile
  (con lo strumento o a parole), anche se aperta dopo la dichiarazione: l'esito arriva dalla card. Vale
  anche per un'attesa dichiarata (`waiting`) su una card così, aperta da questa chat o da un'altra: se
  non resta altra attesa dichiarata (se non già sciolta) la dichiarazione vale come «si può chiudere».
  Una frase «non chiudere» scritta nel messaggio continua invece a valere;
- una card aperta PRIMA di una dichiarazione `closable` è lasciata alla board (`handedCards`): in
  qualunque stato NON SHALL trattenere la chat, nemmeno quando la dichiarazione decade perché la persona
  scrive. Torna un'attesa solo con una dichiarazione nuova. L'archiviazione automatica (TOPIC-DONE-01)
  resta però ferma finché va avanti una di quelle card che non vive per conto suo, e la riga della chat
  la nomina (`keptBy`) accanto al tasto «Archivia».

Una card che non vive per conto suo e non è lasciata alla board (senza descrizione o senza barra, fallita,
aperta dopo o nominata in un'attesa), o che è lavorata nella chat stessa, SHALL trattenerla, e la riga la
nomina.

La domanda con cui un sotto-agente chiude un turno chiesto da un agente, con la chat madre aperta, va a
quell'agente e NON SHALL risultare un'attesa sulla persona. Lo restano una domanda appuntata, un permesso
e la domanda con cui risponde a ciò che la persona ha scritto lì. Allo stesso modo un'attesa su una persona
dichiarata da quel sotto-agente SHALL leggersi come attesa della chat madre, col suo nome, finché non c'è una di
quelle domande; la dichiarazione registrata NON SHALL cambiare.

Un'attesa su una pull request SHALL sciogliersi quando GitHub la dà unita o chiusa, quella su
una card quando è `done`, archiviata o eliminata, quella su un orario quando passa. Un'attesa
su una persona, o una scritta senza un riferimento verificabile, SHALL NOT sciogliersi da sola.
Un'attesa dichiarata che nomina il proprietario dell'installazione SHALL essere sospesa quando il proprietario
scrive in quella chat, anche a turno aperto: resta nell'elenco come attesa che nessuno può verificare (`other`) e
NON SHALL più accendere la riga, la tab o la campanella. A turno finito, se l'agente ha dichiarato di nuovo vale la
dichiarazione nuova. Se non ha dichiarato niente, il server SHALL chiedere allo stesso giudice degli obiettivi, dandogli
il messaggio del proprietario e l'ultima risposta, se l'agente gli chiede quella cosa adesso: se sì l'attesa torna sul
proprietario, se no esce dall'elenco. NON SHALL dedurlo da una frase. Il giudizio SHALL appartenere a quel messaggio del
proprietario: un suo messaggio nuovo lo azzera e rimette l'attesa fra le sospese, e una risposta del giudice su un
messaggio che non è più l'ultimo SHALL essere scartata. Senza una risposta del giudice, o se la risposta dell'agente non
ne parla, l'attesa SHALL restare sospesa: nell'elenco, senza accendere niente. Finché non è un sì, anche dopo un no, il
server SHALL richiederlo alla fine del turno seguente, anche di un risveglio, al massimo venti volte per messaggio; dopo un
no l'attesa SHALL restare fuori dall'elenco mentre si richiede. Se alla ventesima il giudice non ha mai detto né sì né
no, l'attesa SHALL tornare sul proprietario: meglio accesa di troppo che una richiesta mai vista. Una chiamata al giudice
fallita, o senza risposta dopo due minuti, SHALL essere rifatta dopo dieci minuti e NON SHALL contare fra le venti. Il giudizio è
registrato con la dichiarazione. Le attese su altre persone e le domande appuntate restano.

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

#### Scenario: La card lasciata alla board non trattiene
- **GIVEN** una chat che ha messo il controllo finale su una card e poi si è dichiarata `closable`
- **WHEN** la persona scrive «vedo ancora che sei in attesa» e l'agente risponde, con la card ancora aperta
- **THEN** la card non è fra le sue attese, né nel verdetto né nella riga sopra il campo

#### Scenario: Un sotto-agente che dice di aspettare una persona
- **GIVEN** un sotto-agente con la chat madre aperta, che dichiara di aspettare «chi coordina» e non fa domande
- **THEN** la sua riga dice che la segue la chat madre, per nome, e non chiede niente alla persona
- **WHEN** appunta una domanda, o la chat madre viene archiviata
- **THEN** l'attesa torna sulla persona

#### Scenario: Il proprietario ha risposto
- **GIVEN** una chat che ha dichiarato di aspettare il proprietario, per nome, e un collega
- **WHEN** il proprietario scrive nella chat
- **THEN** la riga, la tab e la campanella non chiedono più niente al proprietario, già mentre l'agente lavora
- **AND** l'attesa sul collega resta

#### Scenario: Il proprietario ha risposto e la chat aspetta un altro
- **GIVEN** una chat che aspetta dal proprietario il sì a mandare una mail
- **WHEN** il proprietario scrive «manda» e l'agente risponde «Mandata. Non chiuderla: aspetto la risposta di Dino»
- **THEN** il giudice dice che non gli chiede più niente, e l'attesa sparisce

#### Scenario: Il proprietario ha parlato d'altro
- **GIVEN** la stessa chat
- **WHEN** il proprietario chiede un'altra cosa e l'agente finisce il turno con «La mail aspetta ancora il tuo via»
- **THEN** il giudice dice che glielo chiede ancora, e l'attesa torna sul proprietario

#### Scenario: Il giudice non risponde
- **GIVEN** la stessa chat, e un giudice che va in errore
- **WHEN** il turno finisce
- **THEN** l'attesa resta nell'elenco e non accende niente
- **WHEN** il server si riavvia
- **THEN** la domanda è fatta di nuovo, entro le venti per quel messaggio

#### Scenario: Un «no» vale per un messaggio solo
- **GIVEN** la stessa chat, dove il giudice ha detto «no» dopo il «manda» del proprietario
- **WHEN** il proprietario chiede una modifica e l'agente finisce con «Aspetta il tuo sì», senza dichiararlo
- **THEN** il giudice è interrogato su questo messaggio, e l'attesa torna sul proprietario
- **AND** un «no» sul messaggio di prima, arrivato dopo, non la toglie

#### Scenario: Un «no» che un risveglio smentisce
- **GIVEN** la stessa chat, dove il giudice ha detto «no» a «La mando appena finisce il controllo»
- **WHEN** un risveglio apre un altro turno, che finisce con «Controllo rosso, non l'ho mandata: aspetta il tuo sì»
- **THEN** il giudice è interrogato di nuovo, e l'attesa torna sul proprietario

#### Scenario: L'ok servirà più avanti
- **GIVEN** la stessa chat, e un messaggio del proprietario che chiede a che punto è
- **WHEN** l'agente finisce con «Ora non devi fare nulla. Restano 2 cose: il montaggio, poi il tuo ok»
- **THEN** il giudice dice che adesso non gli chiede niente, e la riga non si accende

#### Scenario: Il primo fine turno non ne parla
- **GIVEN** la stessa chat, dove il giudice ha detto «non so» alla fine del turno del proprietario
- **WHEN** un risveglio apre un altro turno, che finisce con «La mail aspetta ancora il tuo via»
- **THEN** il giudice è interrogato di nuovo, e l'attesa torna sul proprietario

#### Scenario: Attesa su una persona
- **GIVEN** una chat che ha dichiarato di aspettare una persona
- **WHEN** passano quaranta giorni senza altri messaggi
- **THEN** lo stato è ancora `waiting`

#### Scenario: La card pianificata che vive per conto suo
- **GIVEN** una chat dichiarata chiudibile la cui sola attesa è una card da lei creata, in calendario, con descrizione e barra
- **THEN** lo stato è `closable` e la chat si archivia da sola (TOPIC-DONE-01), la card resta com'era e porta il collegamento alla chat
- **WHEN** alla card manca la barra ed è aperta dopo la dichiarazione
- **THEN** lo stato è `waiting` e nomina la card
- **WHEN** è aperta prima della dichiarazione
- **THEN** lo stato è `closable`, la chat non si archivia da sola e la riga dice che resta aperta per quella card

#### Scenario: L'attesa dichiarata su una card che vive per conto suo
- **GIVEN** una chat che ha dichiarato di aspettare una card in calendario, con descrizione e barra
- **THEN** lo stato è `closable` e la chat si archivia da sola (TOPIC-DONE-01)
- **WHEN** ha dichiarato di aspettare anche una persona
- **THEN** lo stato è `waiting` e nomina solo la persona

