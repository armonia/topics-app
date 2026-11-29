# Ciclo di vita senza perdite: aggiornare, riavviare, fermare, riprendere, migrare

Le scelte tecniche sono prese da me ed elencate sotto. Spesa nuova: 0 €.

## Affilato
- **GOAL.** Ogni passaggio del ciclo di vita di ogni pezzo finisce senza perdite e senza un passo umano. Passaggi: aggiornamento a un commit nuovo, riavvio, stop, ripresa, migrazione (dati, case degli agenti, repo). Pezzi: server Topics sul Mac (:3333), nodo permanente (Nodo cloud 1, `deploy/cloud-node/node-pool`), PC Windows (`deploy/windows-node/node-prep`), jarvis-channels. «Senza perdite» = zero turni tagliati, zero card ferme, zero messaggi non partiti, zero file persi, zero capacità ferma.
- **FUORI.** Lo scambio del nodo principale col Mac spento (change `nodo-principale-a-mano`, altra sessione: i suoi file non si toccano). La regola dei cron di jarvis-channels che recupera una sola occorrenza persa (scelta dichiarata nel suo codice, non una perdita di messaggi). Pagine o viste nuove.
- **BARRA.** `scripts/prova-ciclo-di-vita`: fa ogni passaggio su una COPIA (server di test su porta libera con DB in `/tmp`, nodo finto, casa finta in `mktemp`, mai la produzione), conta le perdite col contatore unico (`server/lib/lifecycle-losses.ts`) e stampa una riga per pezzo e passaggio. Esce non-zero se una perdita è sopra 0. Ciò che è verde resta verde: i test dei file toccati e di chi li importa, `bun run typecheck:server`, `bun run gates:fast`.
- **PROVA.** I cinque casi veri del 28/11 sono test che falliscono sul codice di prima e passano con la cura (mutazione sul punto critico di ognuno). Lo stesso contatore, letto in sola lettura sul DB vivo, dice le perdite di oggi (`bun scripts/perdite.ts --db data/topics.db`).
- **TRACCE.** In `tasks.md`: T0 barra e contatore, T1 card ferme dopo un riavvio, T2 nodo che si riallinea a posti pieni, T3 freno delle accensioni che cede alla prova di vita, T4 migrazione che non perde righe, T5 land nella cartella viva senza stash a mano, T6 jarvis-channels che rientra da solo da un aggiornamento rotto.

## Perché
Il 28/11 la capacità è scesa a 3 card in volo e cinque casi veri l'hanno mostrato:
1. **Nodo indietro da 13 ore** (dalle ~09:30). Il server del nodo non ha `TOPICS_AI_BRIDGE=1`, quindi `losslessRestart:false`: il giro aspetta zero turni, e quando li trova il `git checkout` del commit del Mac esce 128 perché quel commit è solo sul Mac. Dopo 6 ore `align_permanent` abbassa i posti ai turni in corso: 1 posto per ore.
2. **Card zombie in `starting`.** Un riavvio durante i ~5 minuti di lancio su un nodo lascia la card `in_progress/starting` per sempre: lo spegnimento marca solo `inFlight`, e al boot `queueAfterRestart` riconosce un taglio solo da `interrupted_at`. Stesso buco per le card fissate al Mac (cd796789, 614da126, ferme dal 25/11 e da stamattina).
3. **Falso «PC spento».** Il veto di `node-prep` (winwake fallito con il tunnel vivo) conta come fallimento d'accensione; il freno (`wake-breaker.ts`) cede solo al timer, mai al battito che il server riceve ogni 30 s: 4 posti fermi con il PC acceso, finestra fino alle 22:03.
4. **Sezione cancellata da una migrazione.** `migratePrincipalSoul` il 23/11 ha riscritto il SOUL.md di Jarvis con le sole sezioni tenute, senza controllare che il motore leggesse il resto: le Direttive di Attilio fuori dai turni per 5 giorni.
5. **Lavoro fuori git salvo per caso.** Il land nella casa di Jarvis rifiuta file in stage o sovrapposti senza percorso automatico; lo sblocco è stato uno stash a mano di 13 file, rimasto per ore in un solo ref.

**Il viaggio è una condizione normale** (Attilio, 28/11 21:35, dal Marocco): Mac su un'altra rete (la sveglia Wake-on-LAN non può partire, e «non svegliabile da qui» non è un guasto del PC), Mac che dorme col coperchio chiuso (il sonno è un passaggio della barra), fuso del Mac diverso da Roma (i passaggi usano solo epoch e UTC; i fusi mostrati sono di un'altra sessione).

## Scelte tecniche (le ho prese io)
- Un contatore unico delle perdite, puro e in sola lettura, usato dalla barra e leggibile sul DB vivo; niente tabella nuova (la Verifica di Topics resta il giro ricorrente).
- T1: una card `starting` senza corsa aperta e fuori da `launching` è orfana per costruzione (il claim scrive `starting` e il lancio entra in `launching` nello stesso tick, `task-dispatcher-claim.ts` → `task-dispatcher-launch.ts`). Regge anche un SIGKILL, dove nessuno spegnimento marca niente.
- T2: il giro rende vera la promessa lossless prima di fidarsene (drop-in con `TOPICS_AI_BRIDGE=1` e `KillMode=process`), porta al nodo il commit del Mac anche se non è su origin (bundle via ssh), e il tetto dei posti resta solo come rete. Si scrive sopra la card af67140e (stesso file).
- T3: prende in carico la card 6fe6b6a6 (stesso caso), che va in backlog con un commento finché non atterra.
- T4: un cancello di non perdita delle righe dentro la migrazione, non nella scrittura generica (chi modifica il SOUL dalla UI può togliere righe di proposito).
- Mail tagliata da un riavvio o dalla scadenza della CLI (deciso da Attilio il 28/11: deve riprendere da sola, senza doppioni): dopo l'attesa il server cerca nella posta inviata per destinatari, oggetto, ora e testo; Gmail la rimanda solo se non c'è, perché salva l'inviata insieme all'invio. Niente Message-ID: `gws +send` non sa impostarlo e la documentazione non dice se Gmail lo conserva. Exchange non la rimanda mai da sola se non la trova (copia l'inviata solo dopo averla spedita), e lo stesso oggetto con un testo diverso, o una mail con lo stesso oggetto registrata da una richiesta fatta dopo, resta a una persona; in quei casi la card lo dice una volta. Il server la rimanda al massimo una volta, e dopo una scadenza della CLI aspetta che il processo che spediva sia davvero uscito prima di guardare.
- T5: prima di toccare una cartella viva il land ne fotografa il lavoro non committato in un ref (`refs/topics/land-carry/…`, mai lo stash condiviso); i file in stage che il merge non tocca non fermano più il land.

## Non ancora specificato
- Se WhatsApp perde un messaggio in arrivo nei ~200 ms fra conferma della libreria e salvataggio durante uno stop (non provato).
- Se `bun install` a turni vivi sul nodo rompe un turno già partito (non provato; le worktree delle card non sono toccate dal checkout).
