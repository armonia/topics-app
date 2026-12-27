## ADDED Requirements

### Requirement: KANBAN-RECON-01 — Il riconciliatore decide dallo stato, non dall'evento

A ogni giro il server SHALL leggere per ogni card aperta lo stato vero (ramo, PR, controlli, coda, turno vivo, macchina, quota) e SHALL decidere al massimo un passo successivo con una funzione pura di quello stato. Un fatto che non si riesce a leggere SHALL valere «non so» e SHALL NOT far scattare un'azione distruttiva. Solo il server primario SHALL eseguire azioni.

#### Scenario: evento perso
- **GIVEN** una consegna il cui evento di fine turno non è mai arrivato
- **WHEN** parte il giro successivo
- **THEN** la card riceve il passo che il suo stato chiede

#### Scenario: fatto non leggibile
- **GIVEN** git non risponde sullo stato del ramo
- **WHEN** il riconciliatore valuta la card
- **THEN** non rimanda, non unisce e scrive il motivo con un'ora di ripresa

#### Scenario: consegna senza codice
- **GIVEN** una card in review senza commit, con tutti i suoi rami su main
- **WHEN** le parole dell'agente portano una prova, oppure dicono «doppione di <card>» e quella card è done su main
- **THEN** la card si chiude con la prova scritta nel thread, altrimenti dice perché resta aperta

#### Scenario: un secondo commit del ramo non è su main
- **GIVEN** il commit consegnato è su main e sullo stesso ramo ce n'è un altro che main non ha
- **WHEN** la card viene approvata, o un land la trova «già su main», o torna in coda
- **THEN** non si chiude su quella prova e dice quale commit manca

#### Scenario: cloud senza posto al lancio, unica macchina adatta
- **GIVEN** una card che può girare solo sul cloud
- **WHEN** il cloud non ha posto per due lanci di fila
- **THEN** resta in coda col motivo e non va in review

#### Scenario: chi accende il riconciliatore
- **GIVEN** una board con il riconciliatore spento
- **WHEN** la richiesta di metterlo su `on` non è di una persona
- **THEN** è rifiutata con `person_only` e la board resta com'era

#### Scenario: land caduto su una card «no»
- **GIVEN** una card con `auto_merge_intent = no` e un land deciso prima
- **WHEN** passa il giro
- **THEN** il riconciliatore non lo rilancia: aspetta una persona

#### Scenario: land caduto rilanciato dalla sua porta
- **GIVEN** un land deciso che non è arrivato su main
- **WHEN** il riconciliatore lo rilancia
- **THEN** quello automatico ripassa dall'atterraggio automatico con tutti i suoi controlli, quello di una persona riprende come suo

#### Scenario: il riallineamento della board non è lavoro della card
- **GIVEN** un ramo con sopra solo fusioni che portano main dentro, senza niente scritto a mano
- **WHEN** si chiede se tutto il ramo è su main
- **THEN** quelle fusioni non contano; una fusione con un conflitto risolto o un file aggiunto conta

#### Scenario: doppione negato o senza prova
- **GIVEN** una consegna senza codice che nomina un'altra card
- **WHEN** la frase nega il doppione, oppure quella card è done senza commit e la consegna non porta una prova
- **THEN** la card non si chiude

### Requirement: KANBAN-RECON-02 — Ogni azione si può ripetere senza danni

Ogni azione SHALL avere una chiave (card, passo, commit, numero del giro) scritta nel database prima dell'effetto. Dopo un riavvio il riconciliatore SHALL verificare sullo stato se l'effetto c'è già prima di rifarlo. Nessuna coda di lavoro SHALL vivere solo in memoria.

#### Scenario: riavvio a metà di ogni tappa
- **GIVEN** un riavvio tra la scrittura della chiave e l'esito, per ognuna di: avvio agente, misura dei controlli, revisione, rimando, rilancio CI, rifacimento base, unione, chiusura
- **WHEN** il server riparte
- **THEN** l'effetto avviene esattamente una volta e nessuna card resta senza passo successivo

### Requirement: KANBAN-RECON-03 — Per ogni passo si sceglie chi lo fa

I passi `work`, `review`, `approval`, `conflict` SHALL avere un responsabile tra `ai`, `person`, `ai_ask`. La board SHALL avere un default per passo e la card SHALL poterlo cambiare in qualunque momento; la scelta della card vince. Un cambio SHALL valere dal giro successivo senza perdere ramo, commit, file non committati o thread.

Solo una persona SHALL poter cambiare chi fa un passo sulla board, e sulla card togliere `person` (verso `ai`, `ai_ask` o il default) o usare «Ridalla all'AI»: la richiesta di un agente o di una chat (anche via API o MCP) SHALL essere rifiutata, così nessun agente può togliere `person`.

Il verso opposto è aperto alla chat: quando la persona lo scrive («questa la faccio io»), la chat SHALL poter impostare `person` a suo nome, su un passo o sull'intera card, con la sua frase citata e mostrata sulla card. Senza la frase la richiesta SHALL essere rifiutata.

I default di una board SHALL essere `work = ai`, `review = ai`, `conflict = ai`; `approval` SHALL seguire l'interruttore di unione automatica della board (`ai` acceso, `person` spento). La scelta di `approval` sulla card e `auto_merge_intent` (KANBAN-127) SHALL essere un solo dato: `no` = `person`, `yes` = `ai`, `board` = default della board; `ai_ask` è il quarto valore. Con `no` la card resta in review qualunque sia il verdetto, anche con l'interruttore acceso.

Quando la card è presa, o la card stessa dice che approva o rivede una persona (`approval` = `person` o `ai_ask`, `review` = `person` o `ai_ask`, `work = ai_ask`, o un conflitto risolto dall'AI con `conflict = ai_ask`), solo la persona SHALL poter approvare o unire: approvazione, unione, chiusura e pulsanti di pubblicazione chiesti da un agente o da una chat SHALL essere rifiutati.

Mentre una consegna aspetta una persona per un conflitto, o per una revisione o approvazione che qualcuno ha scelto, a ogni giro il server SHALL rileggere la testa del ramo, anche quella pubblicata: se è cambiata diventa la consegna. I file non salvati SHALL restare.

Con `approval = ai` il server SHALL unire solo se sulla testa ATTUALE del ramo ci sono insieme il verdetto positivo di un revisore diverso dall'autore (o, con `review = person`, l'ok della persona) e tutti i controlli dichiarati verdi. Se la testa cambia dopo il verdetto, verdetto e controlli SHALL NOT valere più e la nuova testa SHALL essere rivista e rimisurata.

#### Scenario: la persona approva, il resto è AI
- **GIVEN** una board con `approval = person`
- **WHEN** la revisione AI passa
- **THEN** la card aspetta la persona e non viene unita

#### Scenario: la testa cambia dopo il verdetto
- **GIVEN** `approval = ai`, un verdetto ok e controlli verdi su un commit
- **WHEN** sul ramo arriva un commit nuovo
- **THEN** il server non unisce finché il nuovo commit non ha verdetto e controlli suoi

#### Scenario: un agente prova a togliere la persona
- **GIVEN** una card con `approval = person`
- **WHEN** un agente manda `auto_merge_intent = yes` sulla propria card
- **THEN** la richiesta è rifiutata e `approval` resta `person`

#### Scenario: la chat passa la card alla persona
- **GIVEN** la persona scrive in chat «questa la faccio io»
- **WHEN** la chat imposta `person` citando la frase
- **THEN** la card è della persona e mostra la frase

#### Scenario: la chat non può ridare all'AI
- **GIVEN** una card con `review = person`
- **WHEN** una chat chiede `review = ai`
- **THEN** la richiesta è rifiutata; la persona, dal comando sulla card, può

#### Scenario: cambio a metà
- **GIVEN** una card con `review = person` in attesa di revisione
- **WHEN** la persona imposta `review = ai`
- **THEN** il giro successivo avvia il revisore sul commit consegnato

#### Scenario: un agente prova ad approvare al posto della persona
- **GIVEN** una card in review con `approval = person`
- **WHEN** un agente chiede di approvarla o di unirla
- **THEN** la richiesta è rifiutata e niente viene unito

#### Scenario: la persona risolve il conflitto a mano
- **GIVEN** una card con `conflict = person` ferma per un conflitto
- **WHEN** la persona pubblica la risoluzione sul ramo
- **THEN** il giro successivo legge la nuova consegna e la card non dice più «conflitto»

#### Scenario: classi riservate
- **GIVEN** tutti i passi su `ai`
- **WHEN** la consegna comporta spesa, pubblico, irreversibile, scelta di prodotto o vista non delegata
- **THEN** decide una persona

### Requirement: KANBAN-RECON-04 — «La prendo io» e «Ridalla all'AI»

«La prendo io» SHALL fermare ogni azione automatica sulla card, chiudendo l'eventuale turno vivo senza toccare il ramo né i file. «Ridalla all'AI» SHALL ripartire dallo stato trovato, compresi i commit e i commenti della persona, che l'agente SHALL ricevere nel kickoff. La card SHALL mostrare sempre a chi tocca, per quale passo, perché e da quando.

#### Scenario: presa durante un turno
- **GIVEN** un agente al lavoro con file non committati
- **WHEN** la persona preme «La prendo io»
- **THEN** il turno si ferma, i file restano e il riconciliatore non fa più nulla sulla card

#### Scenario: presa mentre lavora un'altra macchina
- **GIVEN** una card la cui corsa gira su un'altra macchina
- **WHEN** la persona preme «La prendo io»
- **THEN** la corsa viene annullata là e nessuna sua consegna viene applicata alla card

#### Scenario: restituita dopo un commit della persona
- **GIVEN** una card presa, su cui la persona ha aggiunto un commit
- **WHEN** preme «Ridalla all'AI»
- **THEN** il passo successivo parte da quel commit

### Requirement: KANBAN-RECON-05 — Ogni consegna ha una revisione, con prove eseguite

Con `review` su `ai` o `ai_ask`, ogni consegna SHALL avere una revisione sul commit consegnato, da qualunque macchina arrivi, fatta da un modello e una sessione diversi dall'autore. Il verdetto SHALL citare almeno una prova eseguita (comando ed esito). Una consegna che tocca un percorso riservato alla vista SHALL essere comunque revisionata per il resto, e alla persona SHALL arrivare solo la domanda sulla vista, con le immagini. Un revisore che non risponde SHALL dare «non misurata» con ripresa, mai un ok.

#### Scenario: consegna di un nodo
- **GIVEN** un ramo consegnato da un'altra macchina
- **WHEN** la card entra in review
- **THEN** il revisore gira su un checkout di quel commit

#### Scenario: verdetto senza prove
- **GIVEN** un verdetto ok senza alcun comando eseguito
- **WHEN** viene registrato
- **THEN** non vale come revisione

Prima di avviare un revisore automatico su una consegna con pull request, il sistema SHALL leggere la CI sul commit consegnato, anche sulle board senza comandi di controllo propri. Rossa: la card SHALL tornare all'autore col nome del controllo rosso. In corso o non ancora partita: nessun revisore. L'attesa SHALL avere una fine, contata dall'ingresso in review, dopo la quale tocca a una persona. Senza pull request o senza risposta di GitHub la revisione SHALL partire come prima, e la card SHALL dirlo.

Su una board senza comandi di controllo la stessa lettura SHALL avvenire anche all'ingresso in review, per le consegne locali e per quelle di un nodo, così che un revisore esterno al server non trovi la card prima del verde. Rossa o in conflitto: la consegna SHALL tornare all'autore. In corso: la card SHALL restare fuori da review ed entrarci da sola al verde. Scaduta l'attesa, la card SHALL entrare in review dicendo che tocca a una persona.

#### Scenario: CI in corso all'ingresso in review
- **GIVEN** una board senza comandi e una consegna con la CI della pull request in corso
- **WHEN** l'agente consegna
- **THEN** la card resta fuori da review finché la CI è verde

#### Scenario: CI rossa su una board senza comandi
- **GIVEN** una consegna con la CI della pull request rossa sul commit consegnato
- **WHEN** si decide la revisione
- **THEN** nessun revisore parte e la card torna all'autore col nome del controllo

#### Scenario: CI che non arriva in fondo
- **GIVEN** una CI mai partita o ferma oltre il limite
- **WHEN** l'attesa scade
- **THEN** nessun revisore parte e la card dice che tocca a una persona

### Requirement: KANBAN-RECON-06 — Il rimando porta il motivo, e i giri uguali hanno un tetto

Un rimando SHALL dare all'agente il motivo concreto (check e log, test, file in conflitto o rilievo). Dopo 3 rimandi con la stessa causa e lo stesso oggetto il giro successivo SHALL usare un agente o un modello diverso. Se anche così la causa non cambia, o dopo 6 rimandi in tutto, SHALL essere posta una sola domanda alla persona e nessun altro rimando. Il conteggio SHALL sopravvivere a un riavvio.

Il conteggio SHALL essere uno solo per card e SHALL comprendere i rimandi di revisore, coordinatore, agenti e server, compresi i rifiuti prima della review (stesso commit, stesso rosso, consegna del nodo). I rimandi di una persona SHALL NOT contare, e una sua risposta SHALL azzerarlo. Questo tetto sostituisce i tetti a 3 di KANBAN-REVIEW-BOUNCE-01 e LAND-15, modificati in questa change.

#### Scenario: tre rossi uguali
- **GIVEN** lo stesso test rosso per 3 consegne
- **WHEN** si decide il quarto giro
- **THEN** parte con un altro modello e con la storia dei tre tentativi

#### Scenario: una domanda sola
- **GIVEN** una card che ha esaurito il tetto
- **WHEN** passano altri giri
- **THEN** la domanda aperta resta una

### Requirement: KANBAN-RECON-07 — Conflitti a chi ha scritto, rossi delle macchine rilanciati

Con `conflict = ai`, un ramo che non si unisce SHALL tornare all'agente che l'ha scritto. Un rosso che non dipende dal codice (CI senza job, runner perso, memoria, tempo scaduto, rosso ereditato dal ramo principale) SHALL essere rilanciato dal server con un tetto e SHALL NOT contare come rimando. Un'unione fallita per cause esterne SHALL essere rilanciata dal server.

Rilanci di un check e di un'unione SHALL avere ciascuno un tetto di 6 tentativi per commit, a non meno di 10 minuti l'uno dall'altro, contati nel database; un tetto più stretto già scritto altrove (per esempio il solo rientro in coda di un test instabile) SHALL valere. Esaurito il tetto il server SHALL NOT riprovare su quel commit, SHALL scrivere causa e numero di tentativi e SHALL dire che tocca alla persona, con una sola domanda e l'ora del prossimo promemoria. Un commit nuovo o la risposta della persona SHALL azzerare il conteggio.

#### Scenario: runner perso
- **GIVEN** un check fallito perché la macchina è caduta
- **WHEN** il riconciliatore lo legge
- **THEN** rilancia il check e la card non cambia colonna

#### Scenario: main si è mosso
- **GIVEN** un'unione respinta perché il ramo principale è avanzato
- **WHEN** il ramo si riunisce senza conflitti
- **THEN** il server rilancia l'unione senza persona

#### Scenario: l'unione continua a fallire
- **GIVEN** un'unione fallita 6 volte sullo stesso commit per una causa esterna
- **WHEN** passano altri giri
- **THEN** non parte un altro tentativo e la card mostra la causa, che tocca alla persona e il prossimo promemoria

#### Scenario: a generated list conflicts only on GitHub
- **GIVEN** a delivery whose only conflict is on the generated migrations list, which GitHub does not merge as `union`
- **WHEN** the conflict step reads it
- **THEN** the server SHALL merge main into the branch, regenerate the list and publish with a plain push, with no agent turn

#### Scenario: the conflict goes back to the author
- **GIVEN** two cards that changed the same lines of one file, and the first on main
- **WHEN** the second cannot merge and `conflict` is `ai`
- **THEN** its author SHALL get the files and the card that changed them, redo the base with a rebase on a branch that needs no forced push, and a new pull request SHALL replace the old one

#### Scenario: a land already decided meets the conflict
- **GIVEN** a card in review with a decided land, whose pull request conflicts with main, and no land of it queued or running
- **WHEN** the review sweep passes once
- **THEN** the card SHALL go back to its author, or drop the land and say why it stops; a send-back the cap refuses SHALL NOT be written as done

#### Scenario: the content changed with the new base
- **GIVEN** a land a person asked for before the conflict
- **WHEN** the redone delivery does not carry the same work
- **THEN** that approval SHALL NOT apply, and the delivery is reviewed again

#### Scenario: the person takes the yes back during the conflict
- **GIVEN** a land a person asked for before the conflict
- **WHEN** after that yes they write on the card or send it back from review, and the redone delivery carries the same work
- **THEN** the approval SHALL NOT be restored, and the card SHALL say so

#### Scenario: the cure is cut between the push and the local branch
- **GIVEN** a mechanical cure that published its commit and stopped before moving the local branch
- **WHEN** the conflict step runs again
- **THEN** it SHALL start from the published head, which contains the delivery, and move the card to it with no forced push

#### Scenario: the conflict does not get resolved
- **GIVEN** 3 rounds on one card since a person last wrote on it
- **WHEN** the delivery still conflicts
- **THEN** no other round SHALL start, and the card SHALL show the reason and that it is a person's

#### Scenario: a cap of send backs refuses the round
- **GIVEN** a card whose other send backs have reached a cap of the board
- **WHEN** the conflict step tries to send it back, from review or from a land
- **THEN** the card SHALL stay in review and show the reason and that it is a person's, and its worktree SHALL NOT move to a new branch

#### Scenario: the same commit delivered again
- **GIVEN** a delivery sent back for its conflict
- **WHEN** the author hands in the same commit
- **THEN** sending it back again SHALL count as another round

#### Scenario: the conflict of a run on another machine
- **GIVEN** a delivery from a run on another machine that does not merge
- **WHEN** it goes back to its author
- **THEN** the message SHALL NOT ask for another branch or a push, and what the run redoes on its own branch SHALL be delivered

#### Scenario: the new branch has a name of its own
- **GIVEN** a card whose branch names with a number are already taken
- **WHEN** another round starts, also after a person wrote on it
- **THEN** the new branch SHALL have a number past every taken one, and the delivery SHALL be read from it even when the card and its worktree still name the old one

#### Scenario: a merge that starts from a closed card
- **GIVEN** a card in `done` that no person closed
- **WHEN** its merge hits a conflict
- **THEN** it SHALL go through the same conflict step as a card in review

#### Scenario: the mechanical cure cannot finish during a merge
- **GIVEN** a cure that fails or whose local branch cannot follow
- **WHEN** a merge met the conflict
- **THEN** nothing SHALL be published that the local branch cannot follow, and the round SHALL count and go to the author

#### Scenario: the merge switch is off
- **GIVEN** a card that nothing merges on its own
- **WHEN** its delivery conflicts
- **THEN** the conflict SHALL still go to its author, and nothing SHALL reach main

### Requirement: KANBAN-RECON-08 — Nessuna card ferma senza motivo e ora di ripresa

Ogni card aperta che non ha un passo in corso SHALL avere un motivo leggibile e un'ora di ripresa, scritti entro 30 minuti. All'ora di ripresa il riconciliatore SHALL rivalutarla. Una causa sconosciuta SHALL essere scritta come tale, con ripresa. La soglia di 30 minuti vale anche per la nota di BOARD-UNSTICK-01, modificata in questa change (era di 60).

#### Scenario: coda piena
- **GIVEN** una card in todo senza posto libero da 30 minuti
- **WHEN** passa il giro
- **THEN** mostra il motivo e quando si riprova

### Requirement: KANBAN-RECON-10 — Le PR pronte senza card si vedono, con chi le guarda

Sulle board con il riconciliatore non spento, ogni giro SHALL leggere le PR aperte del repository. Una PR non bozza, unibile, verde, senza auto-merge armato e senza una card aperta che la porti SHALL comparire nella vista «Da unire» con chi la guarda, il passo dopo e da quando è lì. La vista SHALL NOT unire niente.

#### Scenario: PR aperta da una chat
- **GIVEN** una PR verde e unibile senza card
- **WHEN** passa il giro
- **THEN** è in «Da unire» con un login e il passo dopo

### Requirement: KANBAN-RECON-09 — La quota di card arrivate da sole si legge per board

Topics SHALL mostrare per ogni board, sugli ultimi 7 giorni, quante card tecniche affidate all'AI sono arrivate a done senza interventi di una persona o di una chat dopo la partenza, sul totale. Le card con un passo su `person` o mai prese in mano SHALL stare fuori dal totale e SHALL essere contate a parte, come quelle non tecniche. Ogni intervento SHALL essere classificato: rimando, approvazione, rimessa in coda, rilancio dell'unione, conflitto, chiusura a mano.

#### Scenario: card presa a metà
- **GIVEN** una card su cui è stato premuto «La prendo io»
- **WHEN** arriva a done
- **THEN** non entra né al numeratore né al denominatore

## MODIFIED Requirements

### Requirement: KANBAN-REVIEW-BOUNCE-01 — Un tetto ai rimbalzi review → lavoro manda la card al proprietario

Una card NON SHALL poter tornare da review a in lavoro all'infinito: ogni ritorno
sveglia il coordinatore con un turno pieno. Il tetto SHALL essere quello di
KANBAN-RECON-06: dopo 3 ritorni con la stessa causa e lo stesso oggetto il
successivo parte con un altro agente o modello; se la causa non cambia, o dopo 6
ritorni in tutto fatti da un attore NON umano (Regia, agente, dispatcher,
server), il successivo SHALL essere rifiutato: la card resta in review, la
descrizione riceve UNA riga `aspetta: <proprietario>` con la domanda, e nel filo
SHALL comparire una nota di servizio. Un nuovo tentativo NON SHALL aggiungere
un'altra riga: aggiorna il numero in quella esistente. Le sotto-card, che non
hanno colonne di review, NON SHALL essere toccate.

Un rimando rifiutato SHALL fermarsi lì: una card senza sessione, o consegnata da
un nodo, NON SHALL tornare in `todo`, e nessun agente SHALL essere risvegliato.
Il rifiuto SHALL azzerare la decisione di landare (`land_intent`), e finché la
riga del tetto resta né l'auto-land né lo sweep SHALL unire o rimandare la card;
una persona che chiede di landare passa sempre.

La mossa di una PERSONA review → `in_progress` NON SHALL mai essere fermata dal
tetto: è la risposta alla domanda. Quando passa, o quando la persona porta la
card fuori dalla review verso un'altra colonna, la riga `aspetta` del tetto
SHALL essere tolta e il conteggio SHALL ripartire da lì: contano solo i rimbalzi
successivi all'ultimo sblocco. I rimandi in lavoro fatti da una persona NON
SHALL mai essere contati: il conteggio guarda l'autore di ogni riga di stato.

Il rosso della CI scritto dal codice della card conta nel tetto su ogni board,
anche dove il reviewer copre classi (`reviewerCovers` non vuoto). I rilanci di
KANBAN-RECON-07 (rossi che non dipendono dal codice) NON SHALL contare.

#### Scenario: il settimo rimbalzo
- **GIVEN** una card tornata in lavoro 6 volte dalla review per cause diverse
- **WHEN** un agente la rimanda in lavoro una settima volta
- **THEN** la card SHALL restare in review con la riga `aspetta: <proprietario>`

#### Scenario: nessuna sessione da riprendere
- **GIVEN** una card che ha raggiunto il tetto, senza sessione o consegnata da un nodo
- **WHEN** la Regia la rifiuta
- **THEN** la card SHALL restare in review e NON SHALL tornare in `todo`

#### Scenario: la card ferma non atterra
- **GIVEN** una card verde con una decisione di landare
- **WHEN** il tetto rifiuta il rimando
- **THEN** `land_intent` SHALL essere vuoto e lo sweep NON SHALL unirla

#### Scenario: la persona risponde
- **GIVEN** una card bloccata dal tetto
- **WHEN** una persona la porta in `in_progress`
- **THEN** la mossa SHALL passare, la riga SHALL sparire e il conteggio SHALL ripartire

#### Scenario: i rimandi di una persona non consumano il tetto
- **GIVEN** una card che una persona ha rimandato in lavoro 3 volte dalla review
- **WHEN** un agente la rimanda in lavoro
- **THEN** il rimando SHALL passare

#### Scenario: board con reviewer che copre classi
- **GIVEN** una board con `reviewerCovers` non vuoto
- **WHEN** lo stesso check è rosso per il codice della card anche dopo il cambio di modello
- **THEN** la card SHALL restare in review con `aspetta` e una sola domanda

### Requirement: KANBAN-127 — Auto-merge can be set per card: follow the board, yes, no

A card SHALL carry an auto-merge intent of `board` (default), `yes`, `no` or `ai_ask`, changed only by a person (card creation, API, drawer), never by an agent or a chat, except that a chat MAY set `no` on a person's quoted words (KANBAN-RECON-03). The intent is the card's choice for the `approval` step of KANBAN-RECON-03, one stored value and not a second switch: `no` is `person`, `yes` is `ai`, `board` follows the board default, and `ai_ask` is a fourth value. `yes` lands a technical card even when the board switch is off, only with the board's own green CI and an independent positive verdict on the current head; `no` keeps it in review even when the switch is on. Labels, the reserved classes and `classifyDelivery` rules always win over `yes`.

#### Scenario: the drawer shows the choices
- **GIVEN** an open task drawer
- **THEN** the choices SHALL sit next to the "Mac only" switch at phone and desktop widths
