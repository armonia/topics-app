Verdetto: rimandare

Revisione di sicurezza indipendente della card 023cba88 «Permessi agenti: riservare alla persona solo i controlli», PR #3909 (`topics/petite-village`).
Nota: la head è cambiata dopo la richiesta. Ho rivisto **7dcf3518** (la richiesta citava 524848bef8; in mezzo c'è un solo commit, sui test del mismatch).
Lavoro fatto in un worktree isolato su Linux, solo test unitari: nessun server vivo, nessun `~/.topics`, nessun Mac disponibile.

Test d'attacco: `docs/audits/pr-3909-person-gates.audit.test.ts.txt`. Per eseguirlo va copiato in `server/routes/person-gates.audit.test.ts` su una checkout della PR.
`bun test server/routes/person-gates.audit.test.ts` → **7 pass, exit 0**. Ogni test «HOLE» passa perché il buco esiste.

## Gli 8 punti, con la prova

1. **Chiave nel Portachiavi.**
   - Il crate `keyring` 3.6.3 (`apple-native`) usa il Portachiavi legacy (`SecKeychain`, `keyring-3.6.3/src/macos.rs:32`), con l'ACL predefinita: solo Topics.app è fidata in lettura e nessun ACL viene impostato.
   - Il server legge la chiave con `/usr/bin/security find-generic-password -w` (`server/lib/person-key-store.ts:86`), che non è nell'ACL, quindi macOS mostra un prompt. Ogni errore o timeout di 3 s vale «nessuna chiave» (`person-key-store.ts:92`), e allora vale il compat aperto (`server/lib/person-signature.ts:99`). Il test della PR lo dichiara voluto (`server/routes/person-signature.test.ts:266`).
   - Provato con un `security` finto: exit 44 (voce cancellata) → `isVerifiedPerson=true` per un curl che ha solo il segno; blocco di 10 s (Portachiavi bloccato o prompt) → `true` dopo 3002 ms.
   - Provato: una chiave pubblica scritta dall'agente nella voce (creata prima dell'app, oppure cancellata e riscritta) viene accettata, e la firma dell'agente passa (test AUDIT-1, terzo caso).
   - Sull'ACL e sul fatto che `delete-generic-password` / `add-generic-password -U` possano girare senza prompt: NON MISURATO, perché non c'è un Mac.
   - Nessun file di ripiego su macOS (`person_key.rs`, `cfg(not(target_os="macos"))`). Su Linux e Windows invece vale `person-key.pub` nella home, e la prima registrazione con un curl che porta il segno vince.
   - Allarme: all'avvio l'app confronta la chiave registrata con la sua e mostra Mismatch o Missing (`person_key.rs:210`). Il server invece alla prima lettura dopo l'avvio si limita a registrare (`person-key-store.ts:134`): un cambio avvenuto a server spento non fa scattare niente. Il cambio a server acceso è solo un toast informativo di 8 s (`client/src/components/personKeyAlarm.ts:24,62`).
2. **Il segno è un header.** `X-Topics-Action-Origin: interface` si copia con un curl. Con una chiave registrata, però, il solo segno non basta: test AUDIT-2 → `isVerifiedPerson=false`. Con una chiave registrata la decisione la prende la firma Ed25519, non il segno.
3. **Aggiramenti della prima revisione.**
   - Un job creato con un curl nudo nasce spento (AUDIT-3, primo caso), ma solo con una chiave registrata: in compat nasce acceso.
   - Un PATCH senza `enabled` non riaccende la card pianificata (`person-gates.test.ts`, verde).
   - **BUCO**: `POST /api/scheduled-jobs/:id/run` risponde **202** ed esegue un job nato spento, senza firma (`server/routes/scheduled-jobs.ts:78`; `runNow` controlla `awaiting_owner` ma non `enabled`). Test AUDIT-3, secondo caso: `runs=1`.
   - **BUCO**: `/review decision=approve` non ha nessun controllo della persona (`server/routes/tasks-board.ts:947-954`). Con il token del daemon (credenziale d'agente) e con un curl nudo: **200, status done** (AUDIT-3, review).
4. **Telefono, browser accoppiato, Punto.**
   - Il dispositivo accoppiato del proprietario passa grazie al cookie, il Punto come richiesta interna (`person-signature.test.ts` SIG-03, verdi).
   - Le richieste dell'app portano il segno (`client/src/lib/board.ts:878`, `apiChat.ts:250`, `chatMove.ts`, `scheduledJobs.ts:63`).
   - Revoche, spegnimenti e Annulla restano aperti (test SIG-06 «granted:false», «enabled:false», «Annulla», verdi).
   - Prova end-to-end su telefono reale: NON MISURATO.
5. **Firma.** v2 copre `METHOD`, path+query, sha256 del corpo, ts e nonce (`person-signature.ts:39-41`). Finestra ±60 s (`:33`). Il nonce si usa una sola volta, ma è tenuto solo in memoria (`:37`): dopo un riavvio del server, una firma catturata è di nuovo valida per il resto dei suoi 60 s. Test SIG-02 verdi.
6. **Rust su macOS.**
   - CI: il workflow «Tauri macOS check», run 50203703849 sulla head 7dcf351, passa sia `Cargo check` sia `cargo test --lib person_key`: success.
   - `cargo check` su un Mac locale: **non verificato**, perché nessun Mac è collegato a questa sessione.
7. **Mutazioni.** Con `isVerifiedPerson` che risponde sempre sì, i 9 file di test della PR danno **309 pass / 26 fail**: 9 test di rotta in `person-gates.test.ts` e 17 in `person-signature.test.ts`. Senza mutazione: 335/0.
   - Hanno un test di rotta: move-grant, creazione e PATCH di job, creazione e PATCH di card pianificate, `delegateSightOk`, l'ok a vista nel thread, «Conferma» nel thread.
   - Senza test di rotta (la mutazione sopravvive): **conferma mail/Google dal pannello** (`topics-tool-response.ts`), **approve_task_ids**, il ramo `answerPendingMailFromThread`. E non c'è nessun gate su `/run` né su `/review approve`.
8. **CI e trailer.**
   - `commit-trailers`: success. `git log origin/main..7dcf351 --format=%B | grep -ci co-authored-by` → 0. I 24 commit hanno tutti l'autore Attilio Cianci.
   - Il workflow `CI` sulla head era ancora queued/in_progress (unit, e2e, gates) al momento della revisione: verde NON MISURATO. Sidecar smoke, visual, overlap e Tauri macOS check sono verdi.

## Cosa serve per unire

1. Gate `isVerifiedPerson` su `POST /:id/run` e su `/review decision=approve`, ciascuno con il suo test di rotta.
2. Chiusura in caso di errore: se il Portachiavi non risponde o la voce manca, ma l'app ha già pubblicato una chiave, il server non torna al compat. Per esempio, `TOPICS_REQUIRE_PERSON_SIGNATURE=1` impostato dall'app quando avvia il sidecar, oppure un marcatore «chiave mai vista» separato da «lettura fallita».
3. Una lettura della chiave che non dipenda da un prompt dell'ACL a `/usr/bin/security`: per esempio, l'app passa la pubblica al sidecar all'avvio, oppure la voce viene creata con un ACL esplicito, letta da un helper firmato.
4. Il cambio di chiave visto dal server deve essere un allarme (warning persistente), non un'informazione da 8 s, e va controllato anche al primo sguardo dopo l'avvio, confrontandolo con un'impronta salvata.
5. Test di rotta per la conferma mail/Google dal pannello e per approve_task_ids.
6. Facoltativo: nonce persistito, oppure finestra ridotta, per i riavvii.

## Testo per la card 023cba88 (508 caratteri)

Rimandata dalla revisione indipendente (head 7dcf351). Buchi provati con test: 1) POST /api/scheduled-jobs/:id/run dà 202 ed esegue un job nato spento, senza firma; 2) /review approve non chiama isVerifiedPerson: token d'agente o curl nudo portano la card in done; 3) voce cancellata o Portachiavi illeggibile (bloccato, prompt ACL di security oltre 3 s) = compat aperto; 4) una chiave pubblica scritta dall'agente nel Portachiavi è creduta. Mancano test di rotta per conferma mail/Google e approve_task_ids.
