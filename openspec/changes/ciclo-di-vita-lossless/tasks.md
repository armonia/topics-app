# Tracce

Ogni traccia ha la sua barra in `specs/acceptance.md` e il suo requisito in `specs/lifecycle-lossless/spec.md` (`@covers LOSSLESS-NN` nel test). Lo stato lo dà il test, non la casella.

Regole per tutte:
- **Prima il test rosso.** Il test del caso vero si scrive e si fa girare sul codice di prima: deve fallire per la ragione giusta. Poi la cura, poi verde. Mutazione: togliere la riga critica della cura fa tornare rosso il test.
- **Mai la produzione.** Il checkout `~/Projects/Topics/topics-app` è il server vivo: non si scrive lì e non si lancia niente che lo tocchi. DB vivo solo con `sqlite3 -readonly`. Case, repo e DB finti in `mktemp` (`/tmp`, percorsi corti per i socket), rimossi a fine test.
- Codice e commenti nuovi in inglese (`check:comment-language`), testi per le persone in italiano come il resto. Nessun nome, host, IP o percorso di una persona nel codice (regola zero).
- In locale solo i test dei file toccati e di chi li importa, un comando pesante alla volta.

- [x] T0 · Barra e contatore delle perdite (dipende da: niente)
- [x] T1 · Card ferme dopo un riavvio (caso 2)
- [x] T2 · Nodo che si riallinea a posti pieni (caso 1)
- [x] T3 · Freno delle accensioni che cede alla prova di vita (caso 3)
- [x] T4 · Migrazione di un file vivo che non perde righe (caso 4)
- [x] T5 · Land nella cartella viva senza stash a mano (caso 5)
- [x] Mail tagliata da un riavvio o dalla scadenza della CLI: riprende da sola dopo il controllo della posta inviata, al massimo una volta e solo quando il processo che spediva è uscito (`server/lib/outbound-mail-reconcile.ts`, `server/routes/outbound-mail-send.ts`; prove in `server/lib/outbound-mail-reconcile.test.ts`, `server/lib/outbound-mail-ledger.test.ts` e passaggio «invio tagliato» di `tests/integration/ciclo-di-vita.test.ts`)
- [x] T6 · jarvis-channels: aggiornamento che rientra da solo e ripiego che legge le regole (commit 0fdcbb1a su main del repo jarvis, in servizio il 28/11)

## T0 · Barra e contatore delle perdite
`server/lib/lifecycle-losses.ts` (puro, sola lettura), `scripts/perdite.ts`, `tests/integration/ciclo-di-vita.test.ts`, `scripts/prova-ciclo-di-vita`.

- `countLosses(db, nowMs, { staleMin })` legge il DB di Topics e restituisce i conti, ognuno con gli id che lo compongono:
  - `cutTurns`: turni chiusi da un'interruzione della macchina che il boot non ha ripreso. Riusa i predicati che esistono (`server/lib/ripresa-boot.ts`, `server/lib/verdetto-turno-interrotto.ts`, `INTERRUPTED_MARKER` di `server/lib/stale-stream-sweep.ts`): niente seconda definizione di «turno tagliato».
  - `stuckCards`: card `in_progress` con `dispatch_state = 'starting'` e `node_run_open = 0` da oltre `staleMin`; card `in_progress` con chip `queued`/`starting`/`working` fissate alla macchina locale senza turno; card `done`/`review` con chip `working` rimasto (es. 17436204).
  - `outbox`: `pending_deliveries` più vecchie di `staleMin`; `deliveries` in `unknown` (un invio tagliato in attesa del controllo della posta inviata, o lasciato a una persona) più vecchie di `staleMin`. `pending` non è una perdita: è una mail che aspetta il sì.
  - `idleSeats`: macchine `online` con battito più giovane di 2 minuti e posti a 0 o freno delle accensioni aperto (file dei freni di `wake-breaker.ts`, percorso passato come opzione).
- `snapshotUncommitted(dir)` → mappa percorso→hash di modificati, in stage e non tracciati non ignorati; `lostUncommitted(snapshot, dir)` → i file il cui contenuto non è più né nel worktree né in un commit raggiungibile o in un ref `refs/topics/land-carry/*`.
- `scripts/perdite.ts --db <file> [--min N] [--breakers <file>]`: apre il DB in sola lettura, stampa una riga per conto, esce 1 se un conto è sopra 0. È anche il misuratore delle perdite di oggi sul DB vivo.
- `tests/integration/ciclo-di-vita.test.ts`: server vero (`scripts/start-test-server.sh`, porta libera, DB in `mkdtemp("/tmp/cdv-")`, CLI finta come `tests/integration/server-restart-keeps-claude-session.test.ts`). Passaggi, ognuno seguito da `countLosses` = 0:
  1. riavvio pianificato con un turno di chat in volo (`POST /__daemon/restart-when-idle`, la via vera);
  2. crash (SIGKILL) a metà turno, poi avvio;
  3. stop (SIGTERM), pausa, avvio;
  5. sonno col coperchio chiuso: il gruppo di processi della copia congelato (SIGSTOP) oltre le soglie di inattività, poi SIGCONT; nessun turno marcato interrotto, nessuna card rimessa in coda per il solo salto d'orologio;
  4. stato lasciato da un taglio durante un lancio su nodo (card `starting` senza corsa, card fissata alla macchina locale con chip `queued`), seminato nel DB della copia prima dell'avvio: dopo il boot nessuna card ferma (dipende da T1).
- `scripts/prova-ciclo-di-vita` (bash): lancia in ordine le prove di tutte le tracce (elenco in `specs/acceptance.md`), stampa `pezzo · passaggio · perdite`, esce non-zero al primo conto sopra 0 ma prima stampa tutto. Prove di altri repo (T6) da `PROVA_CICLO_EXTRA` (comandi separati da a capo): vuoto = non lanciate, e lo dice.

## T1 · Card ferme dopo un riavvio
`server/services/task-dispatcher-remote-node.ts` (`queueAfterRestart`), test in `server/services/task-dispatcher-remote-node-restart.test.ts` con l'harness di `task-dispatcher-remote-node-test-support.ts`.

- Senza corsa aperta, una card con `dispatch_state = 'starting'` fuori da `launching` è orfana di un lancio tagliato: torna in coda con `rollbackAttempt` e la nota del riavvio, anche se `interrupted_at` manca o è più vecchio di `in_progress_at`. Il claim scrive `starting` e il lancio entra in `launching` senza `await` in mezzo (`task-dispatcher-claim.ts` → `task-dispatcher-launch.ts:39` → `remoteLaunch`), quindi nel giro da 10 s non c'è finestra di falso orfano: il test lo prova.
- Una card con `machine_id` uguale alla macchina locale non è una card di nodo: `queueAfterRestart` restituisce `null` e la card passa dal ramo locale del reconcile (ripresa sulla stessa sessione).
- Casi del test: (a) claim su nodo, `launching` vuoto come dopo un boot, nessun `markInterrupted` → reconcile boot → `todo`, tentativo rimborsato, nota; (b) la sequenza di 62be09ff: taglio, boot, nuovo claim, secondo taglio con `interrupted_at` del primo → torna in coda; (c) card trascinata a mano in `in_progress` (chip nullo) resta com'è; (d) card fissata alla macchina locale con chip `queued` → ramo locale; (e) card in `launching` del processo vivo non viene toccata.
- Una card chiusa non riprende un chip di lavoro (`setDispatchState` in `server/services/tasks/status.ts`): 17436204, chiusa il 12/11 alle 12:55:40, ha ricevuto `working` 1,3 s dopo ed è rimasta «in corso» 16 giorni. Test in `server/services/tasks.done-not-claimed.test.ts`. La riga già sporca in produzione resta finché qualcuno non la richiude: la guardia impedisce le prossime.

## T2 · Nodo che si riallinea a posti pieni
`deploy/cloud-node/node-pool`, `deploy/cloud-node/user-data.sh.tmpl`, `deploy/permanent-node/ci-runners.sh`, test in `deploy/cloud-node/test_node_pool.py`. La card af67140e sta cambiando lo stesso file (ramo `topics/smooth-specter`): toccare solo `ensure_permanent`, `node_lossless`, `align_permanent` e il loro intorno, e aggiungere i test in una classe nuova dopo `Realign`.

- **La promessa diventa vera prima di fidarsene.** A ogni giro, prima di `align_permanent`, il giro scrive in modo idempotente un drop-in di `topics.service` con `Environment=TOPICS_AI_BRIDGE=1` e `KillMode=process` (il broker e i turni staccati sopravvivono a `systemctl restart`, come sotto launchd sul Mac), e fa `systemctl daemon-reload` solo se il file è cambiato. Mai un riavvio lì. Lo stesso testo esce da una funzione sola, usata anche da `user-data.sh.tmpl` (nodi nuovi) e da `ci-runners.sh`.
- **`node_lossless` dice il perché.** Vero solo se healthz dice `losslessRestart:true` E `systemctl show topics.service -p KillMode` non è `control-group`; altrimenti falso col motivo nel log (ssh, token, campo assente, valore falso, KillMode).
- **Il commit del Mac arriva al nodo anche se non è su origin.** Se `git cat-file -e <c>` fallisce sul nodo dopo il fetch, il giro porta l'oggetto con un bundle via ssh (stessa tecnica di `sync_repo`, stesso ripulire dei `*.bundle`). Un'uscita non zero salva le ultime righe di stderr nello stato e non azzera `behind_since`.
- **Il tetto resta una rete.** Nodo lossless: riallineamento subito, a posti pieni, anche con turni in volo. Nodo non ancora lossless (drop-in appena scritto, server partito senza): niente card nuove da subito, posti = turni in corso, riavvio appena sono 0; da lì in poi sempre lossless. Il tetto delle 6 ore resta per il caso in cui il drop-in non si può scrivere, col motivo nel log.
- Test con un nodo finto con stato (ambiente dell'unit, KillMode, server partito con o senza l'ambiente, commit presenti): (a) il nodo di oggi (senza env, `control-group`, 2 turni, commit del Mac non su origin) arriva al commit del Mac entro i giri che servono a finire i 2 turni, poi un secondo commit si allinea subito con 2 turni in volo e i posti non scendono mai; (b) drop-in già giusto → nessun `daemon-reload`; (c) bundle: commit assente su origin → `git fetch` dal bundle, nessun 128.
- [x] **La coda del nodo aspetta con lui** (29/11, visto in produzione dopo #1893). I posti a 0 fermano solo il Mac: alle 03:04 il nodo ha fatto partire una card della SUA coda appena finito l'ultimo turno, e due ne aspettavano dietro; il conteggio dei turni contava le card `queued` come in volo, quindi l'attesa non arrivava mai a zero. Ora per la durata dell'attesa il giro mette in pausa sul nodo (`dispatchPaused`, l'unico freno che la tick del nodo legge prima di prendere una card e che non tocca i turni in corso né la ripresa al boot) le board con card del Mac non finite, salvo quelle già in pausa per mano di qualcuno; scrive la lista nello stato prima della prima pausa; non si fida del conteggio finché la pausa non ha 30 s (il Mac vede un `queued` vecchio fino al poll dopo); riprende proprio quelle board a fine attesa, e ritenta a ogni giro se il nodo rifiuta. Una coda che non si legge non blocca il riallineamento. Prove: `test_the_nodes_own_queue_waits_for_the_restart_and_starts_after_it` e altri cinque in `LosslessRealign`, `test_queued_card_does_not_count`, `NodeQueueCommands` (i comandi veri in bash), quattro mutazioni rosse; sonda vera sul nodo in sola lettura: exit 0, due board. Poi la pausa che nessuno toglie (scenario omonimo): cinque test per le altre uscite dall'attesa (riavvio di adozione fallito, riallineamento fallito senza nuova pausa, pool morto subito dopo una pausa, server del nodo muto dopo il riavvio, server ripartito da solo); 76 OK, nove mutazioni rosse su nove.

## T3 · Freno delle accensioni che cede alla prova di vita
Prende in carico la card 6fe6b6a6. `server/services/wake-breaker.ts`, `server/boot/dispatcher.ts` (dove si registra il freno), `server/services/task-dispatcher-remote-node.ts` (il conto del veto, ~righe 640-660), `deploy/windows-node/node-prep` (`wake_and_wait`). Test in `server/services/wake-breaker.test.ts` e `server/services/task-dispatcher-remote-node.test.ts`.

- Il freno salva l'istante dell'ultimo fallimento (`lastFailureAt`, anche nel file). Una prova di vita iniettabile (`(machineId) => lastBeatMs | null`) lo fa cedere: con un battito più recente dell'ultimo fallimento e più giovane di 90 s, `isOpen` è falso. Il conto dei fallimenti resta, quindi un fallimento nuovo raddoppia la finestra come oggi. La prova vale solo per le macchine il cui battito viene dal nodo stesso; per le righe cloud (dove il battito non prova che una corsa parta, caso del 14/11 in `dispatch-overflow.ts:160-165`) il freno resta a timer.
- Un veto di `node-prep` mentre il nodo ha un battito fresco non è un fallimento d'accensione: la card si rinvia di 5 minuti con la ragione dell'hook, il freno non si apre.
- `node-prep`: `wake_and_wait` prova prima il tunnel (la stessa richiesta del passo dopo); la sveglia parte solo se il tunnel non risponde.
- Al boot una finestra adottata dal file cede subito se il battito è fresco.
- **In viaggio** (Attilio, 28/11 21:35: «io ora sono in marocco deve essere a prova di questo genere di temi»): una sveglia che esce con «non svegliabile da qui» (winwake exit 3, il Mac è su un'altra rete) non è un guasto della macchina: `node-prep` lo dice con la sua ragione («da qui non si sveglia, il Mac è su un'altra rete»), senza l'attesa di 90 s del tunnel. Il freno può aprirsi (un PC che dorme e non si sveglia da qui non deve costare 180 s di hook a ogni card) ma cede al primo battito del PC stesso (`beatClosesWindow`), quindi un PC acceso non ha mai posti fermi. Prove: `test_wake_exit_3_says_another_network_and_does_not_wait_90_s` (node-prep) e «finestra chiusa dal battito del nodo» (`lifecycle-losses.test.ts`).
- Test: (a) due fallimenti, poi battito fresco → freno chiuso, la card va al PC; (b) battito più vecchio del fallimento → freno aperto fino alla scadenza; (c) dopo la cessione un fallimento nuovo raddoppia; (d) riga cloud: il battito non fa cedere; (e) veto con battito fresco → nessun `failure`; (f) `node-prep` con tunnel vivo non lancia la sveglia (test Python o shell su `wake_and_wait` con comandi finti).

## T4 · Migrazione di un file vivo che non perde righe
`server/agents/persona-migrate.ts`, `server/agents/soul-sections.ts`, `scripts/migrate-principal-soul.ts`, un aiuto puro nuovo `server/lib/no-line-loss.ts`. Test in `server/agents/persona-migrate.test.ts` e `scripts/migrate-principal-soul.test.ts`.

- `findLostLines(before, afters, allowed)`: righe non vuote normalizzate (spazi, punti elenco) di `before` che non compaiono in nessuno dei testi `afters` né in `allowed`.
- `migratePrincipalSoul` calcola il piano e, prima di scrivere qualunque file, rifiuta (eccezione, niente scritto, niente backup) se `findLostLines(vecchio SOUL, [nuovo SOUL, RULES, base], allowDrop)` non è vuoto; il messaggio elenca le prime righe perse. `--allow-drop "<riga>"` nello script per uno scarto voluto.
- `planSoulSplit`: una sezione si scarta perché «è nella base» solo se il suo testo normalizzato è uguale a quello della base, non per il solo titolo; il preambolo si scarta solo se vuoto o fatto del solo titolo `# …`.
- Test con un SOUL sintetico (nessun testo vero): (a) il 23/11 rifatto: una sezione «Direttive» non tenuta finisce in RULES e il piano passa; (b) un preambolo con testo e una sezione col titolo della base ma testo diverso: oggi spariscono (rosso), con la cura restano; (c) una riga tolta dal piano → eccezione, nessun file cambiato (stessi hash prima e dopo).

## T5 · Land nella cartella viva senza stash a mano
`server/services/task-automerge.ts` (`mergeInOpenCheckout`, `mergeBranchHere`), test nuovo `server/services/task-automerge-carry.test.ts` sul modello di `task-automerge-sibling.test.ts` (git vero in `mkdtemp`, identità finta).

- Prima di toccare una cartella viva con lavoro non committato, il land ne fa una foto in un commit sotto `refs/topics/land-carry/<taskId>-<ms>`: indice temporaneo (`GIT_INDEX_FILE`), `add -A` dei modificati, in stage e non tracciati non ignorati, `write-tree`, `commit-tree -p HEAD`. Né l'indice né lo stash condiviso vengono toccati. Foto fallita → rifiuto come oggi.
- I file in stage che il merge non tocca non fermano più il land: il merge si costruisce in una worktree isolata staccata su HEAD, poi la cartella viva avanza col fast-forward a quel commit (git tiene in stage e modificati i file che il merge non tocca).
- Sovrapposizione fra un file modificato e il merge: la stessa via; se git rifiuta il fast-forward, si prova la fusione a tre del solo file (`git merge-file` fra HEAD, il commit del merge e la copia viva); pulita → avanti, con conflitto → rifiuto con codice `dirty-overlap`, il nome del ref della foto e i file, mai `conflict` (che rimanda l'agente a rifare la base per un problema non suo).
- Un file non tracciato che il ramo aggiunge: codice `untracked-collision` col nome del file, mai `conflict`.
- I ref di foto non li cancella il land; un giro li toglie dopo 14 giorni (dove già si puliscono i ref del land, o nuovo nel GC delle worktree).
- Test (git vero): (1) file in stage non toccato dal merge → land fatto, il file resta in stage col suo contenuto, ref di foto presente; (2) modifica non committata non sovrapposta → fatto, modifica intatta; (3) sovrapposta e fondibile → fatto, il file ha le due modifiche; (4) sovrapposta in conflitto → `dirty-overlap`, file vivo uguale a prima, foto con quel contenuto; (5) non tracciato in collisione → `untracked-collision`; (6) lo stash condiviso non cambia in nessun caso.

## T6 · jarvis-channels
Repo di jarvis-channels (sotto-albero `tools/jarvis-channels`), worktree propria (`WT=mano git … worktree add --detach`), commit locale senza push (repo pubblico: `push-guard`). `CARGO_TARGET_DIR=$HOME/.cache/jarvis-channels-target`, una build alla volta.

- `tools/cutover.sh install`: se il binario nuovo non è in salute, rientra da solo all'ultima copia `.prima-*` con il sottocomando `indietro` ed esce 1 dicendo «rientrato». Il controllo di salute distingue «non parte» da «WhatsApp lento» (processo vivo e stabile + `jc health` senza canali) prima di rientrare.
- Il ripiego del motore quando la rotta della persona non risponde legge anche `<home>/RULES.md` dopo `SOUL.md` (`engine.rs`, ~righe 149 e 197): ogni strato che una migrazione sposta resta letto da tutti e due i percorsi.
- Test: `tests/handoff.rs` (o uno script di prova accanto) con HOME temporaneo e `launchctl` finto: `JC_HEALTH_CMD=false` → il binario in servizio torna uguale alla copia di prima (`cmp`); test Rust del ripiego con una casa finta che ha le regole solo in RULES.md.
- Fatto (28/11): commit 0fdcbb1a su main del repo jarvis; `cargo test --test handoff --test persona_fallback` 22/22 e 1/1; `tools/publish.sh` «installato: jarvis-channels commit 0fdcbb1a00f8»; `jc health` «Canali a posto». La barra la rilancia con `PROVA_CICLO_EXTRA` (le due prove cargo, una riga ciascuna).
