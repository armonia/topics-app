## Purpose

Come il lavoro di un agente arriva davvero su `main`, e come si dice se ci è
arrivato. È il pezzo che sta fra «la card è in Done» e «il codice è nel
prodotto», e finora era l'unico pezzo del percorso di un task a non essere
descritto da nessuna parte: nelle spec non compariva né «land» né «automerge»,
e `KANBAN-11` copre soltanto la verifica delle *rivendicazioni* di un rapporto
di consegna — cioè quello che l'agente DICE, non quello che è successo.

## Background

Un agente non lavora su `main`: lavora in una worktree, su un ramo `topics/*`.
Fra quel ramo e il prodotto ci sono tre domande distinte, e i moduli di questa
capability rispondono a una ciascuna:

- **Che cosa c'è su questo ramo?** (`own-commits`, `task-diff-range`,
  `branch-inventory`, `delivery-branch-ref`) — quali commit sono suoi e non
  ereditati da `main`, e quale intervallo di diff mostrare a chi rivede.
- **Ci è arrivato?** (`branch-status`, `landing-audit`, `landing-verdict`) — e
  la risposta non è un booleano: uno squash-land cancella l'ancestralità, quindi
  «il ramo è dentro main» e «il contenuto del ramo è dentro main» sono due
  domande diverse e solo la seconda è quella giusta.
- **Portacelo.** (`task-automerge`, `landing-queue`) — il gesto che unisce, e la
  fila che lo serializza.

MISURATO IL 25/08/2026, ed è il motivo per cui questa capability nasce con dei
numeri dentro: su 286 carte `done` con un commit di consegna registrato dal
sistema, 213 (il 74%) puntano a un oggetto che nel repo non esiste più. Il land
fa `git branch -D`, il land è uno squash, e da lì il commit dell'agente non è
raggiungibile da nessun ref: `git fsck --unreachable` ne trova zero. Il percorso
funziona; è la sua TRACCIA che evapora, e senza traccia «consegnato» non è più
una cosa che si possa verificare a posteriori.

## Requirements

### Requirement: LAND-01 — «Atterrato» si legge dal CONTENUTO, non dall'ancestralità

Il sistema SHALL rispondere a «questo ramo ha ancora qualcosa da perdere?» con
uno di tre stati — `gone`, `merged`, `unmerged` — e SHALL considerare `merged`
un ramo in DUE casi distinti, non uno solo:

1. la punta del ramo è un antenato git di `main` (merge classico, fast-forward);
2. il ramo è stato portato con uno SQUASH: la sua punta non è un antenato, ma
   ogni file SORGENTE che ha toccato è già byte-per-byte identico su `main`.

Il secondo caso non è una raffinatezza: lo squash è la strada NORMALE di questo
prodotto, quindi senza di esso nessun ramo atterrato risulterebbe mai atterrato,
e worktree e rami si accumulerebbero per sempre.

Il confronto SHALL ignorare i percorsi generati, i lockfile e le versioni in
lockstep (`bun.lock`, `package-lock.json`, `Cargo.lock`, `package.json`,
`tauri.conf.json`, `Cargo.toml`, e tutto sotto `public/`, `dist/`,
`node_modules/`). Ogni ramo differisce in quei file — versione auto-incrementata,
bundle ricostruito, dipendenze rilockate — e contarli renderebbe il secondo caso
impossibile da raggiungere. Un cambio di dipendenze vero si vede anche nel
sorgente, quindi ignorare il manifest non nasconde lavoro.

#### Scenario: ramo unito nel modo classico
- **GIVEN** un ramo la cui punta è antenato di `main`
- **WHEN** se ne chiede lo stato
- **THEN** lo stato SHALL essere `merged`

#### Scenario: ramo portato con squash
- **GIVEN** un ramo la cui punta NON è antenato di `main`
- **AND** ogni file sorgente che quel ramo ha cambiato è identico su `main`
- **WHEN** se ne chiede lo stato
- **THEN** lo stato SHALL essere `merged`
- **AND** questo SHALL valere anche quando il commit dell'agente non esiste più
  come oggetto, purché il suo contenuto sia riconoscibile su `main`

#### Scenario: solo rumore generato
- **GIVEN** un ramo che, tolti i percorsi generati e i lockfile, non cambia
  nessun file sorgente
- **THEN** lo stato SHALL essere `merged`: non c'è niente da perdere

#### Scenario: il ramo non c'è
- **GIVEN** un nome di ramo vuoto, o un ref che non risolve
- **THEN** lo stato SHALL essere `gone`
- **AND** «non c'è» e «non ho potuto guardare» NON SHALL essere lo stesso
  valore: chi compone un messaggio di abbandono deve poterli distinguere,
  perché il primo è un allarme e il secondo è ignoranza

#### Scenario: il gemello riconosciuto dall'oggetto del commit
- **GIVEN** un commit ricopiato su `main` dal land, con lo stesso oggetto e lo
  stesso istante di autore
- **WHEN** se ne cerca il gemello
- **THEN** la ricerca SHALL essere a stringa fissa e non a espressione regolare:
  l'oggetto di un commit è prosa e contiene parentesi, backtick e accenti, che
  come regex sarebbero un'altra domanda — e a volte un errore

### Requirement: LAND-02 — I commit PROPRI, e non quelli della sessione accanto

Il sistema SHALL isolare i commit che appartengono a un task da quelli che il
suo ramo ha semplicemente ereditato, e SHALL farlo sottraendo esplicitamente gli
altri rami locali (`main..<ramo> --not <altri>`), non con `merge-base`. Un
worktree nasce dall'`HEAD` del checkout condiviso e non da `main`: quello che
`merge-base` chiama «il lavoro di questo ramo» include il lavoro di chiunque
altro fosse parcheggiato lì.

Ogni funzione di questa famiglia SHALL distinguere TRE risposte e mai due:
il valore, `0`/`[]`/`false` come esito VERIFICATO, e `null` come «non
contabile» — ramo assente, `main` che non risolve, cartella che non è un repo,
git che ha sbagliato. Collassare «non lo so» su «zero» trasforma l'ignoranza in
una misura, e la misura in un'accusa.

Il commit di RESIDUO che la potatura del worktree lascia — soggetto letterale
`Residuo non committato, messo al sicuro dalla potatura` — NON SHALL contare
come lavoro proprio, e il filtro SHALL essere a stringa fissa.

La gamma di diff da mostrare a chi rivede SHALL avere tre sorgenti in ordine di
autorità — `worktree`, `landed-merge`, `delivery-commit` — e SHALL dichiarare
quale ha usato, perché solo la prima include l'albero di lavoro.

#### Scenario: un ramo che eredita lavoro di un'altra sessione
- **GIVEN** un ramo nato dall'`HEAD` condiviso, con commit propri e commit altrui
- **WHEN** se ne elencano i commit o se ne misura il diff
- **THEN** SHALL comparire solo i commit propri, e la base SHALL essere il padre
  del più vecchio commit proprio — non il merge-base con `main`

#### Scenario: un ramo di treno o di gruppo ha fuso la card
- **GIVEN** un altro ramo che contiene la punta consegnata della card solo
  attraverso un commit di unione (non sulla sua catena di primi genitori)
- **THEN** quel ramo è un integratore, non l'autore, e NON SHALL essere sottratto
- **AND** il ramo da cui la card è nata, e quello nato da lei, SHALL restare
  sottratti

#### Scenario: PR aperta, verde e approvata con commit che non si sanno attribuire
- **GIVEN** un land di una card la cui PR punta alla punta del ramo coi controlli
  verdi, e la sottrazione che la rifiuterebbe
- **THEN** il land SHALL passare dalla PR (e dalla merge queue), NON SHALL fondere
  in locale e NON SHALL rimandare la card all'agente

#### Scenario: zero commit propri, verificato
- **GIVEN** un ramo che non ha commit propri
- **THEN** la risposta SHALL essere `[]` / `0` / `{commit: null, filesChanged: 0}`
- **AND** NON SHALL essere `null`, e NON SHALL essere il diff di qualcun altro

#### Scenario: non contabile
- **GIVEN** un ramo cancellato, un `main` che non esiste, o una cartella che non
  è un repository
- **THEN** la risposta SHALL essere `null`
- **AND** un `HEAD` staccato SHALL dare `null`, non zero

#### Scenario: un commit radice
- **GIVEN** un commit senza genitore
- **THEN** il confronto SHALL partire dall'albero vuoto ottenuto da git stesso,
  e NON da una costante sha1 — un repository sha256 non ce l'ha

#### Scenario: il ramo si chiama come un file esistente
- **GIVEN** un ramo il cui nome coincide con un percorso presente nell'albero
- **THEN** la domanda SHALL essere normalizzata a `refs/heads/<nome>`, così che
  git non debba indovinare se si intende il file o il ramo

### Requirement: LAND-03 — Si pubblica il ramo CONSEGNATO, e la deriva si dichiara

Il sistema SHALL scegliere il ramo da portare su `main` preferendo, quando
esiste, quello registrato sulla card al momento della consegna, e non la punta
del worktree vivo. La catena `task → topic → worktree` si rompe da sola —
ri-dispatch, GC, liberazione del checkout — e il ramo registrato è ciò che le
sopravvive.

Ogni scostamento fra ciò che è stato consegnato e ciò che si sta portando SHALL
essere DICHIARATO invece di essere risolto in silenzio: ramo consegnato che non
esiste più, commit di consegna non più raggiungibile dopo una riscrittura,
N commit aggiunti dopo la consegna.

La risoluzione NON SHALL mai ripiegare sulla punta di `HEAD` del worktree: è
esattamente il difetto che l'isolamento dei commit propri esiste per non
ripetere.

Un ramo registrato che non esiste più SHALL dare «niente da guardare», non
«verificato: nessun commit proprio»: sono due risposte diverse e solo la seconda
autorizza un giudizio.

L'inventario dei rami SHALL abbinare un ramo a un task per ramo di consegna
prima che per worktree, e NON SHALL mai abbinare per somiglianza di nome: un
abbinamento sbagliato è peggio di nessun abbinamento.

#### Scenario: il worktree non c'è più
- **GIVEN** una card con un ramo di consegna registrato e nessun worktree vivo
- **THEN** il ramo SHALL essere risolto dalla card, e la cartella SHALL restare
  assente — mai ereditata dal ripiego

#### Scenario: il ramo vivo e quello consegnato divergono
- **GIVEN** un worktree vivo su un ramo diverso da quello consegnato, entrambi esistenti
- **THEN** SHALL essere pubblicato quello CONSEGNATO
- **AND** la differenza SHALL comparire come nota di deriva

#### Scenario: commit aggiunti dopo la consegna
- **GIVEN** un commit di consegna che è antenato della punta pubblicata, con N
  commit più recenti
- **THEN** la deriva SHALL dire quanti commit sono stati aggiunti DOPO la consegna

#### Scenario: nessun ramo da nessuna parte
- **GIVEN** una card senza worktree e senza ramo registrato, o con un ramo fatto
  di soli spazi
- **THEN** la risoluzione SHALL rispondere «nessuno», e NON SHALL interrogare git

### Requirement: LAND-04 — Portarlo su `main` senza toccare il lavoro di nessun altro

Il land SHALL essere una fusione, non uno schiacciamento del ramo dentro un
commit anonimo: `git merge --no-ff` anche quando sarebbe possibile un
fast-forward, perché il commit di merge è la traccia che rende l'atterraggio
verificabile a posteriori. Quando il ramo porta commit misti — propri ed
ereditati — SHALL essere pubblicato per `cherry-pick` dei soli commit propri,
conservando autore e messaggio originali.

Il land NON SHALL mai fondere sul checkout condiviso quando quel checkout non è
già su `main`: SHALL creare una worktree usa-e-getta pinnata a `main`, e SHALL
rimuoverla sempre, anche quando la fusione fallisce. Se il checkout È su `main`,
SHALL pretendere un albero pulito.

Un ramo INDIETRO rispetto a `main` SHALL essere riallineato fondendo `main`
DENTRO il ramo — mai il contrario — e il riallineamento SHALL avvenire prima
del controllo sulle collisioni di migration, così che i due lati vengano
confrontati dopo essere stati messi in pari. Un worktree con lavoro non
committato NON SHALL essere riallineato: non si fonde il WIP di qualcun altro.

Ogni motivo per cui il land non è avvenuto SHALL avere un CODICE, e il codice
SHALL decidere dove torna la card: i codici che descrivono una colpa del ramo
(commit non isolabili, commit estranei) riaprono la card all'agente con
un'istruzione di `git rebase main` — mai `git merge main` —; ogni altro codice,
compreso uno sconosciuto, la lascia all'umano in `review`. «Non c'era niente da
portare» e «il codice è fuori da `main`» NON SHALL essere la stessa risposta.
Un ramo che non esiste più SHALL contare come «niente da portare» quando la card
non ha MAI consegnato un commit: il 05/09/2026 la card 89a87bbf (un'analisi, il
referto nel thread, ramo identico a `main` e potato dopo il primo land a vuoto)
girava done → land → «ramo non confrontabile» → review a ogni approvazione, e
nessuno poteva chiuderla. Con un commit di consegna registrato il ramo mancante
SHALL restare un fallimento: è codice che può essere andato perso.

Il land NON SHALL fare `push`: è un'operazione locale.

«Misto» SHALL volere dire misto per CONTENUTO, non solo per discendenza. Un
commit raggiungibile da un altro ramo locale può essere già su `main` sotto un
altro sha: il 05/09/2026 un `pull --rebase` sul checkout condiviso ha riscritto
i merge di land non ancora pushati, ogni ramo di card che aveva riallineato
sul vecchio `main` ha tenuto gli originali, e il land ha cherry-pickato i soli
commit propri su un `main` dal contesto spostato — conflitto su tre card di
fila, mentre la fusione semplice era pulita. Prima di scegliere la via del
cherry-pick, il land SHALL provare che i commit estranei portino qualcosa che
`main` non ha: per patch (stesso diff a meno di blob e numeri di riga, con le
baseline generate fuori dal conto) oppure per stage (applicato senza
committare, niente in stage). Se nessuno porta niente, il ramo SHALL essere
fuso con `--no-ff` come un ramo pulito.

#### Scenario: misto per discendenza, non per contenuto
- **GIVEN** un ramo i cui commit estranei hanno tutti una copia su `main` (stesso diff) o non mettono niente in stage
- **THEN** il land SHALL fondere il ramo con `--no-ff`, senza cherry-pick dei commit propri

#### Scenario: un commit estraneo porta contenuto
- **GIVEN** un ramo con un commit estraneo che, applicato su `main`, mette qualcosa in stage
- **THEN** il land SHALL pubblicare per cherry-pick i soli commit propri, come prima

#### Scenario: fusione pulita
- **GIVEN** un ramo avanti rispetto a `main`, senza conflitti
- **THEN** il land SHALL usare `--no-ff`, e il risultato SHALL essere `merged`

#### Scenario: conflitto
- **GIVEN** una fusione che entra in conflitto
- **THEN** SHALL essere eseguito `merge --abort` in ogni caso
- **AND** `main` NON SHALL essersi mosso
- **AND** un conflitto in fase di riallineamento SHALL nominare i file, non dire
  genericamente «conflitto»

#### Scenario: la fusione locale fallisce senza file in conflitto
- **GIVEN** un `git merge` del land che esce diverso da zero senza lasciare file non fusi (un hook che rifiuta, un file non tracciato, l'indice bloccato)
- **THEN** l'esito SHALL essere `skipped` con le ultime righe dette da git, non `conflict`
- **AND** se invece restano file non fusi, l'esito SHALL essere `conflict` e nominarli, letti PRIMA di `merge --abort`

#### Scenario: il checkout non ha `main` in locale
- **GIVEN** un checkout con `origin/main` e senza `main` locale, e un ramo di card con commit che `origin/main` non ha
- **THEN** il land SHALL confrontare il ramo con `origin/main` e NON SHALL unire da sé la pull request, né creare un `main` locale o fondere in locale
- **AND** la card SHALL restare in attesa, senza tornare in review, finché la pull request non viene unita con la procedura del repo

#### Scenario: conflitto solo su una baseline generata
- **GIVEN** un riallineamento il cui UNICO conflitto sta in una baseline scritta da uno script (bloat, identificatori, commenti)
- **THEN** il land SHALL risolverla da sé: la copia di `main`, poi lo script che la scrive rieseguito nel ramo
- **AND** il risultato SHALL essere `merged`, e la nota del riallineamento SHALL nominare la baseline rigenerata
- **AND** se accanto alla baseline c'è un file di codice in conflitto, o lo script fallisce, SHALL valere il conflitto di prima, con l'albero pulito

#### Scenario: commit non isolabili
- **GIVEN** un ramo avanti rispetto a `main` di cui git non sa dire quali commit
  siano propri
- **THEN** il land SHALL fermarsi PRIMA di toccare `main`
- **AND** il motivo SHALL dire sia che non si sa quali siano i suoi, sia che non
  c'è niente da portare — sono due fatti e nessuno dei due basta da solo

#### Scenario: collisione di migration
- **GIVEN** un ramo e `main` che introducono una migration con lo stesso NOME
- **THEN** il land SHALL fermarsi prima di qualunque merge o cherry-pick
- **AND** due migration con lo stesso numero ma nomi diversi, o ereditate dallo
  stesso lato, NON SHALL contare come collisione

#### Scenario: il ramo non esiste più
- **GIVEN** una card il cui ramo è stato potato
- **WHEN** si tenta il land
- **THEN** SHALL essere cercata una prova che il lavoro sia già dentro, nell'ordine:
  discendenza del commit di consegna, identità del suo CONTENUTO su `main`, un
  commit di merge che nomina la card, un commit su `main` con il titolo esatto
  della card (confronto a stringa fissa, e un titolo vuoto non combacia con nulla)
- **AND** solo se nessuna prova passa SHALL essere dichiarato «ramo mancante»

#### Scenario: un cherry-pick che non ha su cosa appoggiarsi
- **GIVEN** un cherry-pick che fallisce perché manca un commit di base
- **THEN** l'esito SHALL distinguere questo caso da un conflitto vero, e dirlo

### Requirement: LAND-05 — Il verdetto di atterraggio accusa solo quando ha una prova

Il sistema SHALL tenere su ogni card chiusa uno di quattro stati —
`landed`, `unlanded`, `unverifiable`, `superseded` — e SHALL trattarli come
asimmetrici: `unlanded` è l'unico che ACCUSA, e ogni dubbio SHALL cadere su
`unverifiable`. Un commit potato, un progetto che non risolve, un verdetto non
decidibile o una supersessione sospetta SHALL dare `unverifiable`, mai
`unlanded`.

Un land che non ha visto il proprio esito SHALL farlo leggere su main subito, sulla
sola card che ha chiesto di atterrare, e NON SHALL lasciarlo al giro periodico.

`superseded` NON SHALL mai essere prodotto dall'audit: lo scrive soltanto un
gesto umano esplicito, e l'audit SHALL lasciare in pace le card che lo portano.
Un rifiuto NON SHALL scriverlo nemmeno se richiesto.

L'audit SHALL poter RITIRARE un'accusa: una card marcata `unlanded` SHALL
restare fra i candidati anche quando non ha un commit registrato, altrimenti
l'accusa resta in piedi per sempre proprio nel caso in cui è stata scritta per
primo.

Prima di accusare, il sistema SHALL fare una seconda domanda — più costosa e
pagata SOLO su chi la prima dà per fuori — che cerca il contenuto del ramo
dentro `main` per identità delle righe, non per discendenza. Uno squash-land,
un cherry-pick, o una riga finita in un altro file devono poter assolvere.

Il verdetto NON SHALL mai essere `landed` quando la fusione dice sì e `main`
dice di no: se `main` non risponde, la risposta è `unverifiable`.

L'audit SHALL trasmettere un aggiornamento solo per le card il cui stato è
CAMBIATO, e SHALL dire nel log quando non ha risolto niente, invece di tacere.

#### Scenario: uno squash-land non è un'accusa
- **GIVEN** un ramo il cui contenuto è su `main` ma la cui discendenza dice di no
- **THEN** il verdetto SHALL essere `landed`

#### Scenario: il commit non c'è più
- **GIVEN** una card il cui commit di consegna è stato potato
- **THEN** il verdetto SHALL essere `unverifiable`
- **AND** un commit di merge che nomina la card SHALL poterla assolvere lo stesso
- **AND** quel merge NON SHALL ribaltare un `unlanded` già provato da un commit,
  né ripagare un `landed` già dato

#### Scenario: `main` ha rifatto lo stesso lavoro
- **GIVEN** un ramo i cui file sono stati tutti riscritti su `main` dopo la sua
  data, e il cui merge entrerebbe in conflitto
- **THEN** il verdetto SHALL essere «superato», e SHALL nominare il commit che
  ha superato — quello che tocca PIÙ file, e a parità il più recente
- **AND** un ramo che aggiunge in fondo a un file toccato altrove NON SHALL
  essere dichiarato superato

#### Scenario: solo nel `main` locale non è atterrato
- **GIVEN** un repository con `origin/main` e il lavoro di una card presente
  solo nel `main` locale
- **THEN** il verdetto NON SHALL essere `landed`: «atterrato» vuol dire su
  `origin/main`

#### Scenario: un land disfatto non è un land
- **GIVEN** un commit di consegna che è un «Merge main» senza lavoro proprio, o
  un merge della card poi revertito su `main`
- **THEN** né la discendenza, né il merge che nomina la card, né il confronto
  sul contenuto SHALL bastare per dare `landed`

#### Scenario: la soglia è una misura, non un'opinione
- **GIVEN** il confronto per contenuto fra ramo e `main`
- **THEN** la decisione SHALL richiedere un numero minimo di righe distintive
  cercate, sotto il quale la risposta è «non decidibile» e non «fuori»

#### Scenario: PR della board unita con squash, ramo pari a main o cancellato
- **GIVEN** una card in review la cui PR della board è unita con squash, con il
  ramo poi pari a `main` oppure cancellato
- **WHEN** una persona la approva o chiede «Landa su main»
- **THEN** la card SHALL chiudersi `done` con verdetto `landed` solo se GitHub dice
  MERGED e la testa della PR è il commit consegnato o discende da lui, senza misura
  di integrazione e senza la nota «Niente da atterrare»
- **AND** una seconda approvazione NON SHALL rilanciare il land
- **AND** con GitHub muto, una PR aperta o una testa estranea la card SHALL restare
  in review, mai `landed`

#### Scenario: approvare una consegna mancante non chiude la card
- **GIVEN** una card in review con `delivery_commit` vuoto e codice proprio fuori da
  `main` (un ramo precedente con commit sopra `main`, o una PR chiusa senza merge),
  oppure con un commit consegnato che non è su `main` e il cui ramo di consegna su
  origin non esiste, oppure che né il ramo né `main` contengono
- **WHEN** una persona la approva
- **THEN** la risposta SHALL essere 409 «consegna mancante: <motivo>», e il motivo
  SHALL nominare dove sta il lavoro
- **AND** la card SHALL restare in review, mai `done`
- **AND** una consegna vera SHALL avviare il land come prima

#### Scenario: il commit consegnato è su main ma il ramo ne ha altri
- **GIVEN** una card in review il cui commit consegnato è già su `main`, con un altro
  commit sullo stesso ramo che `main` non ha
- **WHEN** si chiede il land, al server in Bun o a quello in Rust
- **THEN** la card SHALL restare in review, senza fondere nulla e senza la decisione di
  atterrare, e una sola nota SHALL nominare il commit che manca
- **AND** se git o GitHub non sanno dire che cosa c'è sul ramo il land SHALL aspettare e
  riprovare, con la card aperta e la decisione di atterrare invariata
- **AND** prima di dire che un commit manca il main SHALL essere riletto da origin: ciò che
  un treno ha già portato non trattiene la card, e un main che non si riesce a rileggere
  non prova che il commit manchi
- **AND** lo stesso SHALL valere per il giro che chiude le card con la pull request unita:
  finché manca un commit del ramo, o git non risponde, la card SHALL restare com'è
- **AND** con tutto il ramo su `main` la card SHALL chiudersi `done` con verdetto `landed`

#### Scenario: nessun altro giro chiude una consegna a metà
- **GIVEN** la stessa card con un commit del ramo che `main` non ha
- **WHEN** passa il ripasso a orario, o il push arretrato di `main` arriva su origin
- **THEN** la card SHALL restare in review e una nota SHALL nominare il commit che manca
- **AND** se git non risponde il giro SHALL lasciare la card com'è e riguardarla dopo

### Requirement: LAND-06 — Una fila per checkout, e nessun land in parallelo

Il land SHALL essere serializzato per repository: tutte le fusioni toccano lo
stesso checkout, quindi due land insieme si guastano a vicenda. La fila SHALL
essere FIFO dentro la propria chiave, e chiavi diverse SHALL poter scorrere in
parallelo.

Due richieste di land per lo STESSO task SHALL restituire lo STESSO biglietto
invece di accodarne un secondo: il doppio clic è un gesto solo.

Un lavoro che esplode SHALL chiudere il PROPRIO biglietto con l'errore e
lasciare che la fila prosegua.

La finestra dei biglietti SHALL essere limitata, ma un biglietto ANCORA APERTO
NON SHALL mai essere scartato da quel limite.

#### Scenario: raffica
- **GIVEN** N richieste di land accodate sulla stessa chiave
- **THEN** SHALL uscire N esiti, e nessuno SHALL sovrapporsi a un altro

#### Scenario: doppio clic
- **GIVEN** due richieste per lo stesso task, la prima ancora in corso
- **THEN** la seconda SHALL ricevere il biglietto della prima

### Requirement: LAND-07 — Il verdetto si legge sulla SINGOLA card, e chi lo legge può agirci

Un totale in cima alla board NON SHALL essere l'unico posto in cui compare un
verdetto di mancato atterraggio: un totale non dice QUALE card. La card in `done`
SHALL dirlo da sé, e SHALL nominare il ramo su cui il lavoro è rimasto.

Il pannello di dettaglio SHALL ripetere l'avviso in cima E SHALL offrire
l'AZIONE che lo risolve. Un avviso senza il gesto corrispondente è una diagnosi
consegnata a chi non può curarla: il bottone che porta il lavoro su `main` era
recintato dentro lo stato di review, quindi la banda diceva «landa il ramo» e non
c'era niente da premere.

Una card in `done` il cui lavoro È su `main` NON SHALL portare nessun allarme.
Questa è la terza asserzione, e senza di lei le prime due passerebbero anche con
un avviso incollato su OGNI card — una board che grida sempre è l'altro modo di
mentire.

#### Scenario: lavoro non atterrato
- **GIVEN** una card in `done` il cui lavoro non è su `main`
- **THEN** la card SHALL dirlo e nominare il ramo, e il dettaglio SHALL offrire il gesto che risolve

#### Scenario: controllo negativo
- **GIVEN** una card in `done` il cui lavoro è su `main`
- **THEN** NON SHALL comparire nessun allarme

### Requirement: LAND-08 — La regola che autorizza a CANCELLARE si prova su repository veri

La regola che dichiara un ramo eliminabile SHALL essere provata su repository
VERI e minuscoli, non su finzioni: è l'unico posto dove si può sbagliare in modo
CARO.

Il caso che conta SHALL essere il ramo ATTERRATO PER SCHIACCIAMENTO, che il
criterio di antenato comune chiama vivo per sempre e che solo il criterio per
CONTENUTO riconosce: se quel caso si rompe, il mucchio dei rami non cala mai.

Il caso SIMMETRICO SHALL essere provato con la stessa cura: del LAVORO VERO letto
come atterrato significa cancellare qualcosa che serviva.

#### Scenario: un ramo atterrato per schiacciamento
- **GIVEN** un ramo il cui contenuto è già su quello principale
- **THEN** SHALL essere dichiarato eliminabile

#### Scenario: lavoro non ancora atterrato
- **GIVEN** un ramo con lavoro assente da quello principale
- **THEN** NON SHALL essere dichiarato eliminabile

### Requirement: LAND-09 — Il commit di consegna SHALL restare raggiungibile dopo il land

Il land schiaccia e poi cancella il ramo (`worktree-manager.ts`, `git branch -D`):
da quel momento il commit dell'agente non è raggiungibile da nessun ref, e la
prima potatura di git se lo porta via. Misurato il 22/08 su questa board: 213
`delivery_commit` su 286 puntano a un oggetto che nel repo non esiste più, e
`git fsck --unreachable` non restituisce niente.

Al momento in cui la consegna viene REGISTRATA, il sistema SHALL piantare un ref
che tiene vivo l'oggetto — `refs/consegne/<taskId>` sullo sha consegnato — PRIMA
di scrivere la colonna: la colonna è un puntatore, il ref è ciò che tiene in vita
la cosa puntata, e nell'ordine inverso un incidente in mezzo lascia quaranta
caratteri di niente.

Il ref SHALL essere piantato da OGNI porta che registra una consegna (la cattura
verso review e la passata di backfill), altrimenti resterebbero vive solo le
consegne fotografate col worktree ancora in piedi, cioè non quelle a rischio.

Un ref piantato non SHALL impedire una consegna: un errore di git si ingoia e la
card resta registrata comunque.

Il ref SHALL cadere quando la card è `done` da più della finestra di ritenzione
(default 90 giorni, la stessa di `gc.pruneExpire`; `0` = mai). Tutto ciò che non
si può datare — card sconosciuta al database, `done` senza data — SHALL essere
TENUTO: lasciar cadere è irreversibile, tenere costa 41 byte.

#### Scenario: consegna registrata, ramo cancellato, gc passato
- **GIVEN** una card consegnata e il suo ref di consegna piantato
- **WHEN** il ramo viene cancellato e git pota gli oggetti irraggiungibili
- **THEN** `git cat-file -t <delivery_commit>` SHALL rispondere `commit`

#### Scenario: senza il ref, sulla stessa sequenza
- **GIVEN** una card consegnata senza ref piantato
- **WHEN** il ramo viene cancellato e git pota gli oggetti irraggiungibili
- **THEN** il commit di consegna NON SHALL essere più leggibile

#### Scenario: card chiusa da più della finestra
- **GIVEN** una card `done` da più giorni della finestra di ritenzione
- **THEN** il suo ref di consegna SHALL essere lasciato cadere

#### Scenario: card che il database non conosce
- **GIVEN** un ref di consegna il cui task non è in questo database
- **THEN** il ref NON SHALL essere lasciato cadere

### Requirement: LAND-10 — Il land verifica l'ARTEFATTO, non il codice d'uscita

Quando un land ricostruisce il client, il sistema SHALL controllare che il
bundle SERVITO sia utilizzabile, e NON SHALL fidarsi del solo codice d'uscita
del build.

Un bundle e' rotto quando `index.html` manca, o quando manca uno degli asset
che `index.html` referenzia: e' la definizione che si puo' misurare, perche' e'
esattamente cio' che il browser va a chiedere.

Misurato il 29/08/2026: dopo tre land di fila `public/assets/` era vuota e
`public/index.html` sparito. `vite build` gira con `emptyOutDir` — svuota
prima, scrive dopo — ed era stato ucciso in mezzo. Ogni cancello era verde e la
card diceva «client ricostruito»: l'unica cosa rotta era la pagina che la gente
carica.

#### Scenario: il build esce zero e il bundle non c'e'
- **GIVEN** un build che ritorna 0 e una `public/` senza `index.html`
- **THEN** il land SHALL dichiarare il guasto invece di chiudere in silenzio

#### Scenario: il build fallisce ma il bundle servito e' ancora buono
- **GIVEN** un build non-zero e una `public/` completa di prima
- **THEN** cio' che si serve NON SHALL essere peggiorato dal tentativo

### Requirement: LAND-11 — Si pubblica un bundle COMPLETO, mai una cartella a meta'

Il build SHALL scrivere altrove e SHALL pubblicare su `public/` solo quando
l'artefatto e' completo, cosi' che la finestra in cui la cartella e' vuota non
esista.

L'ordine SHALL essere: prima tutto tranne `index.html`, poi `index.html`. Una
pagina non puo' chiedere un asset che nessun `index.html` nomina ancora, quindi
finche' l'ultimo file non e' al suo posto quello che si serve resta il bundle
precedente, intero.

Gli avanzi del bundle precedente SHALL essere rimossi solo dopo, e solo quando
sono abbastanza vecchi da non poter essere richiesti da una pagina ancora
aperta.

Una finestra resta aperta per giorni, quindi lo sweep SHALL tenere gli asset
delle GENERAZIONI che una finestra puo' ancora usare: quella servita, e quelle
sostituite da meno di 3 giorni (`GENERATION_KEEP_MS`), al massimo 40 in tutto
(`GENERATION_KEEP_COUNT`). Ogni pubblicazione scrive la sua generazione in
`public/.bundle-generations.json` (riferimenti, elenco completo degli asset,
`publishedAt`, `replacedAt`); l'orologio dei 3 giorni parte dalla sostituzione,
non dalla pubblicazione. Un asset che nessuna generazione tenuta raggiunge e che
ha passato la finestra di grazia SHALL essere rimosso. `check:bundle` SHALL
leggere lo stesso registro, cosi' le generazioni tenute non spengono la misura
di `total_assets`. Il registro NON SHALL essere servito dal server (un file che
comincia con un punto alla radice non e' un asset).

Il 29/09 lo sweep a 30 minuti aveva cancellato il pezzo del menu dei modelli
che una finestra aperta da ore chiedeva ancora: il chip del modello non si
apriva piu' («il selettore del modello non si apre proprio»).

Raggiungibile SHALL voler dire raggiungibile lungo tutta la catena dei
riferimenti (`import()` pigri, `modulepreload`, i font citati da un CSS), la
stessa che il cancello del bundle usa per contare gli orfani: due definizioni
diverse di orfano vogliono dire che il cancello conta un avanzo che lo sweep
non toglie mai.

#### Scenario: il build muore a meta'
- **GIVEN** un build interrotto dopo aver scritto in staging
- **THEN** `public/` SHALL contenere ancora il bundle precedente, completo

#### Scenario: una finestra aperta da ore sopravvive a una pubblicazione
- **GIVEN** una generazione pubblicata e sostituita 6 ore fa, i cui asset solo lei raggiunge
- **WHEN** si pubblica una generazione nuova
- **THEN** gli asset di quella generazione SHALL essere ancora in `public/assets`

#### Scenario: una generazione oltre la ritenzione se ne va
- **GIVEN** una generazione sostituita piu' di 3 giorni fa, oppure oltre le 40 piu' recenti
- **WHEN** si pubblica una generazione nuova
- **THEN** gli asset che solo lei raggiunge SHALL essere rimossi
- **AND** `check:bundle` SHALL stampare un numero per `total_assets` senza
  nessuna pulizia a mano

### Requirement: LAND-12 — Un bundle rotto mentre il server e' SU e' un allarme

Lo stato della cartella servita SHALL essere controllato periodicamente e SHALL
essere leggibile: una riga di errore esplicita nel momento in cui si rompe e
ripetuta finche' dura, una riga quando torna, e lo stato interrogabile da
`/__daemon/healthz`.

Il server nasconde bene questo guasto: risponde dall'ultima shell buona che ha
in memoria, quindi il processo sembra sano mentre una finestra nuova prende un
503. Senza qualcosa che misuri la cartella, nessuno lo sa.

#### Scenario: la cartella si svuota mentre il server gira
- **GIVEN** un server su e un `index.html` che sparisce
- **THEN** SHALL comparire una riga d'errore che dice cosa manca, e
  `healthz` SHALL dichiararlo

### Requirement: LAND-13 — Un ramo che firma come un assistente non atterra

Il land SHALL rifiutare un ramo se uno dei commit che porterebbe contiene una
riga `Co-Authored-By` verso un assistente, o ha un autore diverso
dall'identita' (`user.email`) del repo, e SHALL dirlo sulla card con lo sha e il
motivo. Gli agenti del board SHALL partire con l'attribuzione di commit e PR
spenta (`attribution` vuota nei settings passati con `--settings`). Il land NON
SHALL riscrivere la storia: il ramo si corregge dall'agente.

#### Scenario: un commit con la riga di attribuzione
- **GIVEN** un ramo con un commit che termina con `Co-Authored-By: Claude`
- **THEN** il land SHALL rifiutarlo con codice `attribution`, senza toccare main

#### Scenario: un ramo pulito
- **GIVEN** un ramo i cui commit hanno l'autore del repo e nessuna riga di attribuzione
- **THEN** il land SHALL atterrarlo

#### Scenario: base non aggiornata
- **GIVEN** un fetch di `origin/main` fallito mentre ne esiste una copia locale, forse vecchia
- **THEN** il land NON SHALL giudicare il ramo: SHALL fermarsi con codice `base-unrefreshed`, la card SHALL restare in review senza tornare all'agente e il land SHALL riprovare

### Requirement: LAND-14 — Un land confermato arriva su origin, o lo dice

Dopo un land confermato su main il server SHALL portare `main` su origin, solo
fast-forward (mai forzato). Se il push fallisce la card SHALL avere
`landing_state = 'unpushed'` e una riga nel thread col motivo, mai `landed` in
silenzio; una spazzata periodica SHALL ritentare il push fast-forward e, a main
su origin, riportare quelle card a `landed`.

#### Scenario: push fallito
- **GIVEN** un land confermato e un push che va in timeout
- **THEN** la card SHALL dire `unpushed` e il thread SHALL nominare il motivo

#### Scenario: origin divergente
- **GIVEN** main locale e origin/main con storie divergenti
- **THEN** il push NON SHALL partire e origin SHALL restare com'era

### Requirement: LAND-15 — Una card rossa in review torna da sola all'agente

Una card in review con la barra rossa sul commit che consegna (`checks_commit` =
`delivery_commit`) SHALL tornare all'agente col log del comando rosso, senza un
gesto di una persona. Dopo 3 rimandi senza una parola umana in mezzo la card
SHALL restare in review con un `human_ask` che lo dice.

#### Scenario: consegna dal nodo misurata rossa
- **GIVEN** una card piantata da un nodo, entrata in review, la cui barra risulta rossa
- **THEN** la spazzata SHALL portarla in lavorazione col log, e un rosso di un commit precedente NON SHALL muoverla

### Requirement: LAND-16 — Il lavoro accettato passa dalla fase CI e il «sì» sopravvive al rosso

Su una board con righe CI, ogni land chiesto SHALL mettere la card nella colonna
`ci` con `land_intent`; la coda SHALL misurare i rami accettati insieme a
`origin/main` in un commit di integrazione e atterrarli solo se è verde. Un rosso
o un conflitto SHALL rimandare all'agente tenendo `land_intent`, e la consegna
verde successiva SHALL rientrare in fase CI senza review umana, salvo `human_ask`.
Un rifiuto con commento di una persona SHALL togliere `land_intent`.

#### Scenario: lotto rosso
- **GIVEN** quattro card accettate di cui una rompe la CI
- **THEN** il lotto SHALL dimezzarsi finché quella resta sola; le altre SHALL atterrare

#### Scenario: fix dopo l'ok
- **GIVEN** una card approvata da una persona e rimandata per un rosso
- **THEN** la sua riconsegna verde SHALL atterrare senza un nuovo gesto della persona

#### Scenario: coda di merge accesa, la misura di integrazione si salta
- **GIVEN** un repo con la merge queue di GitHub certamente accesa su main (stato `on`, mai `unknown`) e una card accettata in fase CI
- **THEN** la fase SHALL saltare la misura di integrazione e far partire il land via PR e coda, dove il gruppo di merge è la prova; un gruppo rosso SHALL tornare alla card come un land fallito (LAND-23)
- **AND** con coda spenta o stato sconosciuto la misura SHALL restare quella di sempre

#### Scenario: una nota dell'automazione non è la parola di una persona
- **GIVEN** una card in fase CI su cui scrive un'automazione a nome dell'utente (origine `api` o `mcp`: il revisore automatico, un coordinatore)
- **THEN** il land SHALL proseguire; solo un commento di una persona scritto durante la fase SHALL fermarlo

#### Scenario: una card ferma in fase CI
- **GIVEN** una card in fase CI, con il land chiesto, su cui non si scrive da più di un'ora e che la coda di unione di GitHub non tiene
- **THEN** il ripasso SHALL farne una domanda per una persona, una volta sola, con da quanto è ferma e perché, senza toglierla dalla coda

#### Scenario: un tentativo rimasto in corso dopo la fine del turno
- **GIVEN** una card con un tentativo scritto `running` la cui sessione non ha nessun turno aperto
- **WHEN** la consegna entra in review
- **THEN** il tentativo SHALL chiudersi come consegnato, e la sua riga da sola SHALL NOT trattenere il land né il riallineamento del ramo
- **AND** un tentativo col turno ancora aperto SHALL restare in corso fino alla fine del turno

#### Scenario: card silenziosa con la PR nella merge queue di GitHub
- **GIVEN** una card in fase CI senza una parola da oltre 60 minuti, consegnata alla merge queue di GitHub
- **THEN** la spazzata NON SHALL scrivere un `human_ask`, e SHALL togliere quello di fase ferma già scritto
- **AND** l'allarme SHALL restare per una card che non è né nella coda del server né in quella di GitHub
- **AND** se GitHub non risponde, una card fuori dalla coda del server NON SHALL essere dichiarata persa

### Requirement: LAND-17 — Le card tecniche atterrano da sole

Una consegna SHALL aspettare una persona solo se tocca interfaccia, sito
pubblico, ciò che raggiunge persone, sicurezza e soldi, dipendenze o il giudice
(`personPlace`); il resto SHALL atterrare da solo con la barra verde. Una
card la cui descrizione porta una riga «Aspetta:» col nome di una persona
SHALL restare ferma: è la stessa riga che le fa dire «Tocca a te».

#### Scenario: codice tecnico contro posto di una persona
- **GIVEN** una consegna verde che tocca solo `server/lib/git-numstat.ts`
- **THEN** SHALL atterrare da sola; la stessa con `client/src/App.tsx` o `.github/workflows/ci.yml` SHALL aspettare una persona

### Requirement: LAND-18 — Un ramo portato su un'altra macchina atterra o si rifiuta, mai si accetta

Una card senza `deliveryBranch` ma con `priorBranch` SHALL atterrare quel ramo,
preso anche da origin, oppure SHALL tornare in review col motivo; NON SHALL
essere accettata come «niente da atterrare». Il land SHALL rifiutare con
`branch-stale` solo quando origin porta patch che il ramo locale non ha (un ramo
solo ribasato atterra), e SHALL rifiutare con `delivery-absent` quando il commit
consegnato non c'è in questo checkout (un impianto dal nodo fallito).

#### Scenario: ramo solo su origin
- **GIVEN** una card con `deliveryBranch` nullo e `priorBranch` presente solo su origin
- **THEN** il land SHALL portarne i commit su main

#### Scenario: ramo ribasato dopo il push
- **GIVEN** un ramo pushato, poi ribasato su un main più nuovo
- **THEN** il land SHALL atterrarlo

#### Scenario: impianto fallito
- **GIVEN** una card rimandata indietro il cui giro sul nodo torna senza impianto
- **THEN** il land NON SHALL atterrare il ramo del giro precedente

#### Scenario: PR del ramo già unita con squash, main locale indietro
- **GIVEN** una consegna che è un merge di riallineamento, la PR di quel ramo unita con squash su GitHub e il main del checkout non ancora aggiornato
- **WHEN** il land non trova niente da portare
- **THEN** il commit SHALL contare come su main solo se GitHub dice MERGED e la testa della PR è il commit consegnato o discende da lui
- **AND** se GitHub non risponde, la PR è aperta o la sua testa non porta il commit, il land SHALL rifiutare con `not-on-main`

#### Scenario: consegna doppia di un lavoro già su main per lo squash di un'altra PR
- **GIVEN** una card riconsegnata, il cui commit consegnato non è su main per discendenza né per copia, mentre un'altra PR ne ha già portato i file su main con uno squash
- **WHEN** il land non trova niente da portare e ogni file che il commit consegnato aggiunge al main da cui è nato è identico su main
- **THEN** il land SHALL rispondere «niente da portare» con il commit di main come prova (lo squash che nomina la card, altrimenti la testa di main)
- **AND** la card approvata SHALL passare a `done` con quel commit registrato come atterraggio, e la PR doppia SHALL essere chiusa
- **AND** se anche un solo file differisce, o il confronto non si lascia leggere, il land SHALL rifiutare con `not-on-main`

### Requirement: LAND-19 — Un worktree usa-e-getta tagliato a metà non blocca il land

Il rilascio di un worktree usa-e-getta (check dei nodi, riallineamento, land)
SHALL togliere prima la registrazione da git e solo dopo cancellare la cartella:
un rilascio interrotto (spegnimento del server, processo ucciso) NON SHALL
lasciare un worktree ancora registrato sul ramo e mezzo vuoto, che il land
leggerebbe come «file non committati».

#### Scenario: rilascio interrotto a metà
- **GIVEN** il worktree dei check di una consegna da nodo, rilasciato e interrotto in un punto qualunque
- **WHEN** il land di quella card porta il ramo su main
- **THEN** il land SHALL riuscire senza «file non committati»

### Requirement: LAND-20 — Nessun checkout usa-e-getta dei nodi sopravvive al server che lo ha aperto

Il checkout su cui si misura una consegna da nodo SHALL sparire dal disco e da
`git worktree list` anche quando il processo che lo ha aperto muore a metà misura
(riavvio, uccisione) o il suo `git worktree add` si ferma a metà: al riavvio il
server SHALL scartare ogni checkout della propria cartella che non sta usando.
La spazzata NON SHALL toccare i checkout di un altro server (un server di test
con la sua `TOPICS_HOME`, nello stesso `$TMPDIR`).

#### Scenario: checkout lasciati da un processo morto
- **GIVEN** un checkout intero e registrato, la copia messa da parte da un rilascio interrotto e una cartella svuotata senza `.git`
- **WHEN** il server riparte
- **THEN** la cartella dei checkout SHALL essere vuota e `git worktree list` SHALL mostrare solo il checkout principale

#### Scenario: checkout in uso
- **GIVEN** una misura che apre il suo checkout mentre la spazzata d'avvio gira, o il checkout di un altro server
- **THEN** la spazzata NON SHALL toccarlo

### Requirement: LAND-21 — Un land con PR aperta passa da GitHub, così main non rifà la CI

Un land con una PR aperta, la cui testa coincide con il commit da unire e con
main locale non avanti rispetto a origin, SHALL passare dall'unione automatica di
GitHub: il commit su main ha lo stesso albero della merge ref già provata. Quando
non c'è una PR, la testa della PR è un altro commit o main locale è avanti, il
land SHALL ricadere sul merge locale. Se GitHub non unisce entro il tempo
concesso, l'unione automatica SHALL essere spenta e il land risulta saltato col
motivo reale.

#### Scenario: PR con testa uguale al commit da unire
- **GIVEN** una PR aperta con testa uguale al commit da landare e main non avanti
- **WHEN** il land parte
- **THEN** SHALL unire GitHub, non il merge locale

#### Scenario: nessuna PR, testa diversa o main avanti
- **GIVEN** nessuna PR, oppure una testa diversa, oppure main locale avanti
- **WHEN** il land parte
- **THEN** SHALL ricadere sul merge locale

### Requirement: LAND-22 — Una CI senza verdetto trattiene il land, non lo passa per verde

Su una board in `ciPhase: after`, un land chiesto da una persona (bottone, quick
reply, trascinamento in Done, `POST …/land`) SHALL aspettare quando il verdetto
è `unknown` e almeno una riga `github-ci:*` è `notMeasured`: niente merge, il
`land_intent` SHALL restare, e la card SHALL portare una nota che nomina il
commit. Il controllo SHALL stare nel collo di bottiglia comune a tutti questi
gesti, non in `checksRedGate`, che accusa solo `fail`. SHALL restare esenti: un
`force` esplicito, `superseded`, la card che ripara una `main-ci-red`, il modo
`before` e una board senza righe CI. Le run completate senza nessun job sul
commit consegnato SHALL essere rilanciate da sole, al massimo un tentativo ogni
dieci minuti e sei per commit, contati sulla card; una run con job, rossa
inclusa, NON SHALL essere rilanciata.

#### Scenario: check muti, approve umano
- **GIVEN** una card in review con verdetto `unknown` e una riga `github-ci:*` `notMeasured`
- **WHEN** una persona approva, manda `POST …/land` o la trascina in Done
- **THEN** NON SHALL fondere nulla; la card SHALL restare con `land_intent` e la nota

#### Scenario: il gesto esplicito passa comunque
- **GIVEN** la stessa card
- **WHEN** il gesto è `POST …/land` con `force: true` (bottone «Landa comunque» o «Landa e pubblica»)
- **THEN** SHALL fondere

#### Scenario: «Approva comunque» non promette un merge
- **GIVEN** la stessa card, su una board in `ciPhase: after`
- **WHEN** una persona manda `POST …/review` con `approve` e `force: true` («Approva comunque»)
- **THEN** la nota della trattenuta NON SHALL indicare questo gesto come la via per fondere: la via è «Landa comunque»

#### Scenario: le esenzioni restano esenti
- **GIVEN** una card `superseded`, una card `main-ci-red:`, una board in modo `before`, o una board senza righe CI
- **THEN** NON SHALL applicarsi questa trattenuta

### Requirement: LAND-23 — Con la merge queue il land passa da PR e coda

Il ramo di lavoro di un repo è `git config topics.mainBranch`, altrimenti `main`:
il ramo a cui punta `origin/HEAD` non lo sceglie da solo; dove questo requisito dice `main` si legge
quel ramo. La PR di una consegna SHALL nascere con quel ramo come base; la misura
della CI, il diff letto dal revisore, la merge queue interrogata, il land e le
prove che il lavoro è atterrato SHALL leggerlo, e il land NON SHALL toccare
`main` quando il ramo di lavoro è un altro. Una PR con una base diversa da quel
ramo NON SHALL essere landata, anche se la base è il ramo di default di GitHub.
I testi che mandano un agente a rifare la base (primo messaggio, riallineamento,
conflitto, ripasso, CI della PR) SHALL nominare quel ramo. La dichiarazione SHALL
viaggiare con la corsa verso un nodo: il nodo appaiato la scrive nel git config
del suo checkout e ne parte, la sessione cloud parte da quel ramo. Una corsa
delegata da un ospite non la porta.

Quando `main` del repo di origin è dietro la merge queue di GitHub (GraphQL
`mergeQueue(branch:"main")` non nullo, risposta tenuta in cache qualche minuto),
il land NON SHALL spingere `main` né fondere in locale: SHALL pubblicare il
commit da landare sul ramo della card, aprire o riusare la sua PR verso main e
metterla in coda con `gh pr merge --auto` senza metodo né messaggio. La card
SHALL restare in consegna finché la PR è MERGED, poi SHALL seguire il percorso
di sempre (main locale in fast-forward sul commit della coda, Done, rilascio).
Una PR uscita dalla coda senza unione o chiusa SHALL tornare sulla card come un
land fallito, salvo una PR scartata per un guasto dei soli runner: quella SHALL
tornare in coda (mutation `enqueuePullRequest`, mai `gh pr merge`) al massimo una
volta per la stessa testa. La spazzata dei main non pubblicati NON SHALL tentare il push e
NON SHALL segnalare un main locale indietro rispetto a origin. Senza coda il
comportamento SHALL restare quello di LAND-14 e LAND-21.

Una PR la cui base non è il ramo principale NON SHALL essere landata dalla
board: il land SHALL fallire nominando la base e chi la unisce, senza unire main
nel ramo, senza push né auto-merge, e una PR unita in un altro ramo NON SHALL
risultare atterrata. Quando la risposta di GitHub non dice quale sia la base o
il ramo principale, la base è ignota: la PR NON SHALL essere fermata come basata
altrove, e una PR unita NON SHALL risultare atterrata, il land riprova.

#### Scenario: un repo che lavora su un ramo diverso da main
- **GIVEN** un repo con `topics.mainBranch=trunk` e `main` come ramo di default su GitHub
- **WHEN** la card viene consegnata e poi landata
- **THEN** la PR SHALL nascere con `--base trunk`, il land SHALL entrare in `trunk` e `main` SHALL restare dov'era

#### Scenario: PR con base diversa da main
- **GIVEN** una card la cui PR ha come base `topics/rust-port`
- **WHEN** il land parte, con la PR aperta o già unita in quel ramo
- **THEN** SHALL risultare fallito col nome della base, e il ramo SHALL restare com'era

#### Scenario: coda attiva, il land mette in coda
- **GIVEN** un repo con la merge queue su main e una card pronta al land
- **WHEN** il land parte
- **THEN** SHALL mettere in coda la PR senza `--merge` e la card SHALL restare in attesa, senza push di main

#### Scenario: coda attiva, PR scartata o chiusa
- **GIVEN** una PR messa in coda dal land
- **WHEN** la coda la scarta per un gruppo rosso o qualcuno la chiude
- **THEN** il land SHALL risultare fallito col motivo, senza ricadere sul merge locale, salvo lo scenario seguente

#### Scenario: PR scartata per un guasto dei runner, rimessa in coda
- **GIVEN** la coda ha scartato la PR della card, unibile (MERGEABLE) e senza controlli obbligatori rossi sulla sua testa
- **WHEN** il land legge i job dell'ultimo run `merge_group` della PR
- **THEN** se ogni job fallito è dei runner (annullato, scaduto, uno step Setup Node o «Set up job» rotto, runner perso senza step proprio fallito) il land SHALL rimetterla in coda e scriverlo sulla card, al massimo una volta per la stessa testa, contata dalla cronologia della PR su GitHub
- **AND** un job fallito su un gate o un test SHALL dare un land fallito che rimanda la card all'agente con job, step, link e coda del log, senza rimetterla in coda
- **AND** alla seconda uscita per la stessa testa, con un rosso obbligatorio sulla testa, o senza un run `merge_group` da leggere, il land SHALL risultare fallito come sopra

#### Scenario: PR uscita dalla coda, poi approvata
- **GIVEN** la PR della card è uscita dalla coda con un motivo che non è un rosso dei controlli (a mano, conflitto, coda svuotata, ritiro, protezioni del ramo, motivo non detto), la testa è la punta del ramo e l'approvazione è successiva all'uscita
- **WHEN** il land riparte
- **THEN** la board SHALL rimettere in coda la PR una sola volta, se è MERGEABLE e senza controlli obbligatori rossi
- **AND** altrimenti NON SHALL rimetterla in coda: il land resta in attesa col motivo

#### Scenario: coda attiva, main locale indietro
- **GIVEN** la merge queue su main e main locale indietro rispetto a origin
- **WHEN** passa la spazzata dei main non pubblicati
- **THEN** NON SHALL esserci push né segnalazione di guasto

#### Scenario: stato della coda sconosciuto
- **GIVEN** la domanda a GitHub sulla merge queue di main fallisce (rete, 502, quota GraphQL)
- **WHEN** il land o la spazzata dei main partono
- **THEN** SHALL valere l'ultima risposta letta, anche oltre la cache, finché una domanda riuscita non dice altro
- **AND** senza nessuna risposta mai letta NON SHALL esserci merge locale né push di main: la card SHALL restare in attesa col motivo e il land SHALL riprovare al giro successivo

#### Scenario: riavvio del server con la PR in coda o già unita
- **GIVEN** il server riparte mentre la PR della card è in coda, già unita, o scartata
- **WHEN** il land riparte
- **THEN** lo stato SHALL leggersi da GitHub (ultima PR del ramo, qualunque stato), non dalla memoria del processo
- **AND** una PR MERGED che contiene il commit della card SHALL dare la card unita senza aprire una PR nuova; una PR ancora in coda SHALL dare attesa; una PR aperta uscita dalla coda o chiusa senza unione SHALL dare un land fallito, salvo la rimessa in coda per un guasto dei runner

#### Scenario: riavvio del server con GitHub irraggiungibile
- **GIVEN** l'ultima risposta letta sulla merge queue di un repo (on/off e quando) è scritta sotto la cartella di stato del server
- **WHEN** il server riparte e la domanda a GitHub fallisce
- **THEN** la risposta scritta SHALL valere come ultima nota: con «off» il land SHALL seguire il percorso senza coda, con «on» SHALL mettere in coda
- **AND** senza nessuna risposta mai scritta SHALL valere lo scenario «stato della coda sconosciuto»

#### Scenario: PR unita con testa diversa e commit non ancora in locale
- **GIVEN** la PR del ramo è MERGED ma la sua testa non è il commit della card
- **WHEN** il land decide se la card è unita
- **THEN** SHALL prima scaricare da origin main e la testa della PR; se il fetch fallisce la card SHALL restare in attesa e il land SHALL riprovare, senza dirla unita né aprire una PR nuova
- **AND** se il commit della card è nella testa o nel commit di unione la card SHALL risultare unita; se ha commit nuovi oltre la PR unita NON SHALL risultare unita e quei commit SHALL andare su una PR nuova

#### Scenario: PR della card nella coda di merge, il ramo non si tocca
- **GIVEN** la PR del ramo di una card ha `mergeQueueEntry` non nullo e main è avanti rispetto al ramo
- **WHEN** il land o i check prima della review vorrebbero riportare main nel ramo
- **THEN** il ramo NON SHALL muoversi né essere spinto: decide il gruppo di merge
- **AND** il land SHALL restare in attesa senza far girare i cancelli locali, e un loro rosso NON SHALL rimandare la card all'agente

#### Scenario: PR della card entrata su main, la card si chiude
- **GIVEN** la PR del ramo di una card è MERGED su main mentre la card è in lavorazione, in review in coda o col land «unlanded»
- **WHEN** passa la spazzata delle PR unite
- **THEN** la card SHALL chiudersi come fatta col land `landed`, e nella sua cronaca SHALL esserci il commit di main
- **AND** una PR aperta, chiusa o una risposta mancante di GitHub NON SHALL cambiare la card

#### Scenario: PR espulsa dalla coda, la board non tocca il ramo
- **GIVEN** l'ultimo evento di coda della PR di una card è un'uscita, qualunque ne sia il motivo (`failed_checks`, `manual`), e la testa della PR è la punta del ramo
- **WHEN** il land o i check prima della review ripartono
- **THEN** la board NON SHALL riallineare, spingere né rimettere in coda il ramo, salvo una sola volta per testa nel primo rosso su test non toccati (LAND-31) o nella prima caduta per l'infrastruttura (LAND-33), o dopo un'approvazione più recente dell'uscita: una qualunque se l'uscita non è un rosso dei controlli, solo quella forzata se lo è (LAND-33)
- **AND** per `failed_checks` i job del gruppo di merge SHALL dire di chi è il rosso, perché `reason` da solo non basta: un job fallito su uno step del codice è della card e la card SHALL tornare all'agente con il job, lo step e le ultime righe del suo log; un rosso che portano solo gli step di preparazione del runner (`Set up job`, `Setup Node` appeso, checkout), un runner perso o un tempo massimo superato è ambientale e il land SHALL restare in attesa
- **AND** con i job illeggibili il land SHALL restare in attesa; un ramo con commit oltre la testa espulsa SHALL seguire il land di sempre

### Requirement: LAND-24 — L'ok a vista dato in chat vale sulla card, quello di un agente no

Una domanda in chat (`ask_user_question`) SHALL poter nominare, su un'opzione,
le card che sceglierla approva (`approve_task_ids`). Quando una PERSONA risponde
al pannello scegliendo quell'opzione (richiesta dell'interfaccia senza
credenziale d'agente), il server SHALL scrivere su ogni card in review nominata
un commento firmato dalla persona, che cita la domanda, la risposta e la chat, e
SHALL mandare la card al land come un «ok» scritto sulla card. La stessa risposta
inviata con una credenziale d'agente NON SHALL scrivere niente sulla card.
Un «ok» (un sì nudo) scritto sul thread di una card in review da un agente
(credenziale d'agente o richiesta senza marchio d'interfaccia) SHALL essere
rifiutato con 403 `agent_ok_refused`, senza salvarlo: la card SHALL restare in
review e NON SHALL tornare all'agente, salvo una domanda aperta sulla card, di cui
quel sì è la risposta.
Sotto un'opzione con `approve_task_ids` il pannello SHALL mostrare, prima del
clic, ogni card che l'opzione approva con il suo titolo e un link alla card; una
card che sceglierla non approverebbe (non in review, o di una board diversa da
quella della chat che chiede) SHALL comparire come rifiutata, senza il titolo se
è di un'altra board. Il server NON SHALL scrivere l'ok su una card nominata che
non è in review o non sta sulla board della chat che ha fatto la domanda.

#### Scenario: il pannello nomina le card prima del clic
- **GIVEN** una domanda in chat con un'opzione che nomina in `approve_task_ids` due card in review della board della chat e una card di un'altra board
- **WHEN** la persona guarda il pannello, prima di scegliere
- **THEN** sotto l'opzione SHALL vedere titolo e link delle due card della board
- **AND** la card dell'altra board SHALL comparire come rifiutata, senza titolo

#### Scenario: un'opzione nomina card che non può approvare
- **GIVEN** un'opzione che nomina una card non in review e una card di un'altra board
- **WHEN** la persona sceglie quell'opzione
- **THEN** su nessuna delle due card SHALL esserci un ok nuovo né un land

#### Scenario: la persona approva in chat
- **GIVEN** una card in review e una domanda in chat con un'opzione che la nomina in `approve_task_ids`
- **WHEN** la persona sceglie quell'opzione dal pannello
- **THEN** la card SHALL avere un commento firmato dalla persona che cita la domanda
- **AND** il land della card SHALL partire, e la card NON SHALL tornare in lavorazione

#### Scenario: un agente risponde al pannello
- **GIVEN** la stessa domanda
- **WHEN** la risposta arriva con una credenziale d'agente
- **THEN** sulla card NON SHALL esserci nessun commento nuovo né land

#### Scenario: un agente scrive «ok» sulla card
- **GIVEN** una card in review senza domande aperte
- **WHEN** un agente scrive «ok» sul suo thread
- **THEN** la richiesta SHALL essere rifiutata con 403 `agent_ok_refused` e niente salvato
- **AND** la card SHALL restare in review, senza ripresa dell'agente

### Requirement: LAND-25 — L'ok a vista lo può dare il revisore indipendente, se una persona lo ha permesso

Una board ha l'impostazione `delegateSightOk`, spenta di default, che solo una persona accende. Con l'impostazione accesa una card UI supera il gate dell'ok a vista quando il thread ha insieme: un verdetto «unire» di un revisore con firma d'agente reale e diversa da chi ha consegnato, e prove visive allegate. Resta in review se il brief o il revisore chiedono l'occhio umano. Il rifiuto SHALL dire quale condizione manca (commit consegnato, controlli verdi, verdetto dopo l'ingresso in review, firma diversa da chi ha consegnato, verdetto «unire», prova riconosciuta con l'elenco di ciò che vale), e SHALL mandare a una persona solo quando è chiesto l'occhio umano; a interruttore spento il testo resta quello che chiede l'ok di una persona. Ogni chiusura delegata lascia una nota sulla card ed è elencata da `GET /api/boards/:projectId/delegated-sight-oks`.

#### Scenario: interruttore spento
- **GIVEN** una card UI in review e un verdetto «unire» di un agente
- **WHEN** parte il land
- **THEN** la richiesta SHALL essere rifiutata con 409 `visual_ok_missing`

#### Scenario: revisore indipendente
- **GIVEN** l'interruttore acceso, un revisore diverso dall'autore con verdetto «unire» e una prova visiva
- **WHEN** parte il land
- **THEN** il gate NON SHALL trattenere la card, e una nota di traccia SHALL comparire nell'elenco

#### Scenario: revisore uguale all'autore
- **GIVEN** l'interruttore acceso e il verdetto scritto dalla firma di chi ha consegnato
- **WHEN** parte il land
- **THEN** la richiesta SHALL essere rifiutata con 409

#### Scenario: verdetto con una prova che non vale
- **GIVEN** l'interruttore acceso e un revisore indipendente con verdetto «unire» e solo un `.svg` allegato
- **WHEN** parte il land
- **THEN** il 409 SHALL dire che manca una prova riconosciuta ed elencare quelle che valgono, senza chiedere una persona

#### Scenario: un agente accende l'interruttore
- **WHEN** una richiesta con credenziale d'agente cambia `delegateSightOk`
- **THEN** SHALL rispondere 403 e il valore NON SHALL cambiare

### Requirement: LAND-26 — Il land unisce sul branch di integrazione del repo, non su «main» scritto nel codice

Il branch di integrazione di un repo è `git config topics.mainBranch`, altrimenti il branch a cui punta `origin/HEAD`, altrimenti `main`. Lo usano il land, la prova «già atterrato», il ref pubblicato e la base delle worktree nuove.

#### Scenario: repo con trunk diverso da main
- **GIVEN** un repo il cui `origin/HEAD` punta a `trunk` e senza `main` su origin
- **WHEN** si chiede il branch di integrazione, il ref pubblicato e la base di una worktree
- **THEN** tutti e tre SHALL essere `trunk` (`origin/trunk` per base e ref pubblicato)

#### Scenario: config esplicita
- **GIVEN** `topics.mainBranch` impostato a `release`
- **WHEN** si chiede il branch di integrazione
- **THEN** SHALL essere `release`, anche con `origin/HEAD` su `trunk`
