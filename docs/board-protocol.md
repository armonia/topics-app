# Protocollo board / dispatch

Standard di consegna per gli agenti dispatchati sul board Kanban. **Questa e' la
copia canonica.** Stava in `CLAUDE.md`, cioe' veniva iniettata in ogni chat del
progetto — comprese le tantissime che non toccano mai la board — per 3.781 byte
(~1.600 token) a OGNI richiesta del modello, non a ogni sessione.

Chi lo riceve davvero, e quando:
- **Gli agenti dispatchati**: dall'envelope di `buildKickoff`
  (`server/services/task-dispatcher.ts`), che porta gia' queste regole nel loro
  primo messaggio. Non passano di qui.
- **Chi tocca il dispatcher o l'envelope**: legge questo file. Il testo di
  `buildKickoff` deve restare allineato a cio' che segue, ed e' proprio perche'
  le copie erano due e libere di divergere che quella canonica sta ora in un
  posto solo.

**DUE LINGUE, e non e' una svista.** Dal 2026-08-15 l'ENVELOPE e' in inglese —
`buildKickoff`, il kickoff di fan-out, il resume, il sollecito, e le costanti
di `shared/board.ts` (`PREVIEW_RULE`, `REVIEW_CARD_RULE`, `RECOMMENDED_OPTION_RULE`
vivono per intero nelle descrizioni dei tool MCP e nel resume, e il kickoff porta
una riga di rinvio; `CODE_GATES_RULE`, `VERSION_BUMP_RULE`, `OUTBOUND_TOOLS_RULE`,
`MAIN_CLAIM_RULE`, `MAIN_SYNC_RULE` sono brevi e il testo esteso sta in fondo a
questo file). Il tetto e' misurato da `task-dispatcher-kickoff.size.test.ts`
(16.500 B il kickoff, 7.000 B il fan-out). E' un
contratto di RUNTIME letto da un modello, sta nel codice, e in questo repo il
codice e' in inglese. QUESTA copia resta in italiano perche' il suo lettore e'
una persona, e lo dice la prima riga. Cio' che deve restare allineato sono le
REGOLE, non le parole: se cambi una regola in un posto,
cambiala anche nell'altro.

La lingua della RISPOSTA dell'agente non e' cambiata: `languageLine` mette sempre
una riga nell'envelope, e sull'impostazione `auto` dice esplicitamente di
scrivere all'umano nella lingua del TESTO DEL TASK. Prima quella lingua era
implicita — l'agente imitava l'italiano dell'envelope — e una traduzione senza
quella riga avrebbe cambiato in silenzio la lingua di tutta la board.

**Il CODICE e' un'altra cosa dalla board (deciso il 21/08/2026).** La riga di
lingua parla di come l'agente scrive ALL'UMANO: la board resta nella lingua del
task. Il codice no: identificatori, stringhe e COMMENTI sono sempre in inglese.
La regola sta scritta in `CODE_GATES_RULE` come sesto cancello, ed e' applicata
da `bun run check:comment-language` (`scripts/check-comment-language.ts`).

E' un ratchet, come `check:bloat` e `check:sleeps`, e per lo stesso motivo: il
giorno in cui e' nato l'albero aveva ~95.000 righe di commento in italiano in
1.974 file, e un cancello che nasce rosso viene spento entro una settimana
invece che rispettato. `scripts/comment-language-baseline.json` congela quel
numero per file: un file non elencato deve stare a ZERO, uno elencato non puo'
guadagnarne. Guarire non fallisce mai, e si registra con `--update-baseline`.
Quando l'italiano E' l'oggetto (un messaggio citato, un termine tecnico senza
equivalente, le parole esatte di qualcuno) la riga finisce con
`allow-italian: <perche>`. Per leggere il debito di un file:
`bun run scripts/check-comment-language.ts --list <path>`.

**«Già su main» è un fatto di git, non un'impressione (dal 27/11/2026).**
`MAIN_CLAIM_RULE` chiede all'agente la prova PRIMA della frase: `git fetch origin
main && git merge-base --is-ancestor <commit> origin/main` (exit 0 = sì, exit 1 =
no), col comando e il suo esito nella consegna. Misurato il 27/11: due consegne
nella stessa ora hanno scritto «già su main» o «si chiude senza land» per un
commit che `origin/main` non aveva, portando lavoro vero (138 e 381 righe) — la
worktree dell'agente, partita dal ramo di un'altra card, viene scambiata per
main. Al passaggio in review il server riusa lo stesso controllo del ripasso a
orario (`falseMainClaims`, nessun secondo rilevatore) sulle ultime parole
dell'agente: se la consegna nega il land per un commit che main non ha, la card
riceve una nota di sistema col numero di commit e di file propri
(`mainClaimReviewNote`, in `noteFalseMainClaim`, `server/routes/tasks-ci-phase.ts`).
L'approvazione resta possibile: la nota avvisa, non blocca.

**La suite unit intera la fa girare la BOARD, non l'agente (dal 04/09/2026).**
L'envelope chiede all'agente `bun test <i file toccati e i test che li importano>`;
il `bun run test:unit` completo parte alla consegna, nel suo worktree, e l'esito
torna nel risultato di `update_task`. Prima ogni agente lanciava la suite piena
da sé (spesso con `nohup … &` per poi leggere il log), e la board la rilanciava
alla consegna: con sei agent erano fino a tre suite in parallelo sui tre slot
del gate, più le copie orfane lasciate da un turno tagliato — misurato load 115
su 12 core alle 14:40 del 04/09. Il carico sono i cancelli, non gli agent.

**Un comando lungo si aspetta DENTRO il turno (dal 28/09/2026).** La board
giudica un turno quando finisce, e un tentativo di fan-out e' un turno solo.
L'envelope lo dice con una riga sola, la stessa nel kickoff e nel kickoff di
fan-out (`longCommandsRule` in `server/services/task-dispatcher.ts`): build,
test e install lunghi partono con `run_command` (o `run_script` per uno script
dichiarato; dove `run_command` non c'e', su Windows, solo `run_script`), mai con
`&` o con una Bash in background, e l'esito si prende con `wait_for_process`
nello STESSO turno, richiamandolo finche' risponde `timeout`. Mai chiudere il
turno con uno di questi comandi in corso. Un dev server lasciato acceso per la
tab del revisore non e' uno di questi: resta acceso dopo il turno (con
`run_command` parte con `wake=false`). Prima la riga diceva «in background
(`run_script` o `&`) e ogni tanto `read_process_output`».
Il perche': `run_command` sveglia la topic a fine comando, e a una chat normale
il prompt dice che puo' chiudere il turno e aspettare la sveglia. Una card che
lo faceva spendeva un tentativo e riceveva un sollecito sopra la sveglia, e un
tentativo di fan-out veniva confrontato senza l'esito (28/09). Quel flusso resta
alle chat normali: in una sessione dispatchata il prompt di sistema
(`topicsAgentSystemPrompt` con `boardAgent`, `boardWaits`) e `run_command` nei
profili `dispatch` e `codex-dispatch` (descrizione e risultato,
`command-tools.ts`) dicono di aspettare dentro il turno. Il prompt della board
non consiglia nemmeno di chiudere il turno su un `Monitor` o su una shell in
background: la rete qui sotto copre solo la sveglia di `run_command`, e su
Windows, senza `run_command`, dice la stessa regola con `run_script`. Un'attesa
di una condizione esterna (un servizio che torna, una finestra oraria, un retry
ogni tanto) non e' un comando da aspettare: il kickoff e il prompt la mandano a
`wait_for_condition`, che libera lo slot invece di tenerlo per ore.
«Sessione dispatchata» e' quella di `readDispatchBinding`, quindi anche i
tentativi di fan-out dal 2 in poi, che stanno solo in `task_attempts`.
Un limite dichiarato: con `dispatch_mcp='inherit'` il bridge non ha il profilo
`dispatch`, e descrizione e risultato di `run_command` sono quelli delle chat.
Restano il kickoff («even when the tool says it will wake you») e il prompt di
sistema, che non dipendono dal profilo. Se l'agente chiude il turno lo stesso,
la card aspetta la sveglia e il turno che apre, senza sollecito ne' tentativo
(`commandWaits`): e' la rete, non la strada.

**L'e2e di una consegna la misura la CI della PR, non questo Mac (dal 15/09/2026).**
Perche' l'e2e sta nella consegna: cinque cancelli su sei non contenevano nessun
test end-to-end, e la notte del 05/09 undici card sono arrivate verdi in review
mentre la CI di main si svegliava con undici spec e2e rosse in piu'. Dal 06/09 il
sesto check era `bun run check:e2e-touched` nel worktree dell'agente, cioe'
Playwright con Chromium: la notte del 15/09 gli agenti hanno scaricato Chromium
sul Mac per farlo girare, dove Chromium non deve esserci. Ora la riga della board
e' `github-ci:e2e` (`E2E_CI_CHECK`, KANBAN-84) e non va a una shell: finiti verdi
i comandi locali, il server (mai l'agente) spinge sul ramo il commit che ha
misurato, apre o riusa una PR in bozza e legge i job `prepare-e2e` ed `e2e (1..4)`
della run `pull_request` di QUEL commit (tier PR piu' le spec toccate nello shard
1). Verde solo con tutti i job e2e verdi; rosso con un job `failure`, e il referto
nomina il job e il comando `gh run view --job <id> --log-failed`; ogni altro esito
(nessuna run, run annullata, `gh` non autenticato, conflitto con main, 60 minuti
senza verdetto) e' NON MISURATO. L'attesa non tiene corsia ne' memoria. Se la
modifica non tocca nulla che le shard leggano (solo `docs/`, `openspec/`, `.md` della
radice, il guscio Rust), `prepare-e2e` ed `e2e (0)` girano lo stesso e finiscono
verdi senza eseguire spec: quel verde dice «nessuna shard serve», non «le spec
passano» (`scripts/ci-changes.ts`, GATE-22). Il ramo
diventa pubblico alla consegna, prima della review. `check:e2e-touched --list`
resta il modo di vedere le spec toccate; sul Mac, senza `--list`, lo script esce
97 senza lanciare niente.

**Anche la suite unit di una consegna la legge la CI della PR, se la board lo
dichiara (dal 15/09/2026, risposta «test:unit alla consegna: dalla CI della PR»).**
Una card dentro `test:unit` teneva un albero da 2,4 a 11 GB sul Mac, e la
stessa suite gira gia' nei job `unit` di ogni pull request. La riga e'
`github-ci:unit` (`UNIT_CI_CHECK`, nome `unit-ci`) e sostituisce `test:unit` fra
i check della board. Il verdetto e' la conclusione del passo `Unit + integration
tests` del job `check` (dal 30/09 un job piccolo che tiene solo i verdetti dei
job `unit` e `gates`, e non aspetta nient'altro), nella stessa run `pull_request` del commit consegnato che
la riga e2e legge: verde solo con quel passo `success` su quello sha; rosso con
`failure`, e il referto porta `gh run view --job <id> --log-failed`; passo saltato,
annullato, assente, o job `check` finito prima del passo e'
NON MISURATO, mai verde. Con entrambe le righe dichiarate c'e' UNA spinta, UNA PR
in bozza e UN giro di sondaggi. L'envelope lo dice con la riga
«UNIT TESTS RUN ON GITHUB CI, NEVER HERE»: niente `test:unit` sul Mac, `bun test <file>` mirato resta ammesso.

**E durante il turno l'agente non lancia e2e su questa macchina, qualunque sia la
board (dal 15/09/2026, scelta «Solo in CI» di `mac-usabile-sotto-carico`).** La riga
qui sopra sposta solo il check della consegna; il lavoro piu' pesante partiva prima.
In 15 ore del 15/09 gli agenti avevano lanciato da se' 21 `check:e2e-touched`, 71
`playwright test` e 27 build del client, 99 su 119 in background con `&`, fuori
dalla portata del kill del turno, mentre il Mac arrivava a load 253. La regola sta in
`CODE_GATES_RULE` («E2E NEVER RUNS ON THIS MACHINE»): niente `check:e2e-touched`
(tranne `--list`), niente `playwright test`, niente build del client fatte per gli
e2e, nessun browser installato o avviato; l'agente scrive o cambia la spec.
`bun test <file>` mirato resta ammesso. Chi misura quella spec dipende dalla board,
e l'envelope lo dice con una riga sola: con `github-ci:e2e` la CI del ramo, letta
alla consegna; senza (le board degli altri progetti) nessuno, e la riga
«E2E IS NOT MEASURED BY THIS BOARD» chiede all'agente di scriverlo nel commento di
consegna con il percorso della spec. Prima la regola affermava su ogni board che la board
leggeva la CI del ramo, anche dove nessuno spinge e nessuno legge niente.

Il passo della CI che sceglie le spec toccate misurava il vuoto fino al 15/09: il
checkout della PR e' profondo un commit, `git merge-base` usciva 1 e lo script
contava solo `git status` («1 changed file(s)» su una PR da 32 file, exit 0). Ora
il passo fa `git fetch --unshallow` del base e del commit in prova, e senza merge
base lo script esce 2. Due guardie sulla stessa strada: un'eccezione del lettore
della CI e' NON MISURATO (prima diventava «nessun gate» e la card entrava in
review), e un verdetto vale solo per il commit che ha misurato (una gamba arrivata
su una head nuova durante l'attesa risponde pending e il giro riparte). Il push
della consegna passa dalla guardia `pre-push` dei nomi tolti dalla storia anche da
un worktree: l'elenco `.personal-terms` si legge dal checkout principale.

**Il tetto vero e' il PIANO, non la CPU (dal 04/09/2026).** Otto agent nativi e
le chat della persona stanno sulla stessa OAuth del piano Claude: alle 13:00Z
la finestra di 5 ore era al 100% e per tre ore ogni turno rispondeva 429. Ora
il server legge l'endpoint di utilizzo (`server/providers/native/usage-window.ts`)
e con una finestra esaurita registra un hold (`server/lib/provider-hold.ts`):
niente dispatch, niente riprese, cartello con l'ora del reset in chat e nella
status bar. Con la finestra settimanale sopra il 90% il tetto degli agent va
tenuto a 2-3, altrimenti al 100% si fermano TUTTI, chat comprese, fino al
reset settimanale. `runtime.integration.test.ts` chiama l'API vera e spende
turni del piano: e' opt-in (`TOPICS_REAL_API_TESTS=1`), non gira nei gate.

**Il settimo cancello sono i NOMI (dal 04/09/2026).** `check:comment-language`
legge i commenti e non vede un identificatore: nella notte del 04/09 trentacinque
nomi italiani di test e costanti sono passati verdi da tutti i cancelli della
board e hanno reso rosso `bun run check:identifier-language`
(`scripts/check-identifier-language.ts`, ratchet in
`scripts/identifier-language-baseline.json`). L'envelope ora lo nomina come
settimo cancello: ogni nome NUOVO dichiarato deve essere una parola inglese, o
entrare in `PROJECT_WORDS` con un motivo; la baseline si riscrive solo in
discesa. Nota per chi imposta la board: i check pre-review (`reviewChecks`)
restano sei slot, e i cancelli statici vanno incatenati in uno solo
(`STATIC_RAILS_CHECK` in `server/services/review-checks.ts`) perche' la
board li esegua davvero prima del land.

Standard di consegna per gli agenti dispatchati sul board Kanban (worktree isolato
per task, un agente = un task, fino allo stato `review`). Vale sia per chi lavora
un task sia per chi tocca il codice del dispatcher/envelope: il testo dell'envelope
in `server/services/task-dispatcher.ts` (`buildKickoff`) deve restare allineato a
queste regole.

1. **Consegna = lavoro COMMITTATO sul branch.** Non "implementato": committato. Il
   server rifiuta il passaggio in `review` con worktree sporco (`review_needs_commit`,
   409 in `server/routes/tasks.ts`). Una consegna è: commit sul branch del task +
   spostamento in `review` fatto DALL'AGENTE (`update_task(status="review", summary=…)`).
   Il `summary` entra da solo nel thread: un commento che lo ripete è un giro di
   modello in più. L'umano approva; l'agente non porta mai a `done`.

   La consegna può portare una domanda per la persona: `human_ask` = cosa deve
   guardare o decidere, insieme alla consegna. **Una domanda per una
   persona si dice da sé**, nella consegna come in un commento che la chiede:
   `human_ask_short` (la domanda in una frase, max 90 caratteri) e, se è una
   scelta (`human_ask_kind: "choice"`, di fabbrica), le risposte
   (`human_ask_options`, `options` su un commento: 2-6, la consigliata per prima
   con ` (consigliata)`) e `human_ask_yes` (cosa succede col sì, max 140). Se non
   è una scelta: `open` (parole libere), `password`, `phone`, `hands` (un suo
   gesto), `news` (niente da decidere, solo «Ho letto», fuori dai conti).
   Una domanda chiede una cosa: la frase breve è un periodo solo e finisce col
   suo unico «?», il testo lungo ne ha uno solo; ciò che sta fra virgolette non
   conta. Chi scrive «niente da decidere» manda una `news`, senza risposte.
   `human_ask_topic` facoltativo: stessa chiave, mostrate insieme. In `short` e
   `yes` niente numeri di card o PR, id, percorsi, file di codice né comandi fra
   apici inversi (date, versioni, siti ed «e/o» passano). Il server **rifiuta**
   ciò che manca o non si legge (`ask_incomplete`), con tutti i motivi insieme e come
   riscriverlo; le forme vietate e «una domanda, una cosa» valgono anche per
   `ask_open_question` e `ask_user_question`. I campi
   restano legati alla loro domanda: un `human_ask` riscritto li lascia cadere.
   Su una card già aperta si scrivono senza toccare la domanda, lo stato o
   l'agente con `PUT /api/boards/:projectId/tasks/:id/ask-fields`, mandando la
   `human_ask` letta (se è cambiata, rifiuta); resta scritto chi l'ha fatto. Vale anche un commento dell'agente
   con `options` (il blocco ```question```) che sia l'ultima parola del thread al
   momento della consegna: la domanda diventa il suo `human_ask`. Le opzioni che
   sono solo azioni della board («Landa su main») non sono una domanda. Ogni
   card consegnata aspetta una persona (non esiste più una colonna «AI review»).
   Il coordinatore chiude con `update_global_task` anche le card che ha aperto
   lui: la sua sessione non ha un progetto, e lì `update_task` risponde
   `no_project`.

   Uno script che chiede su una card e legge lui la risposta apre il blocco con
   ```` ```question no-resume ````: né la domanda né i suoi bottoni spostano la
   card o fanno ripartire il suo agente. Parole diverse dalle opzioni rimandano
   la card come sempre.

1-bis. **Una card in review si deve poter LEGGERE senza rileggere il diff.**
   Quando un turno viene tagliato prima che l'agente commenti (riavvio del
   server, watchdog, sessione morta) la card sale in `review` con un ramo
   addosso, una descrizione vuota e un avviso di servizio come ultima riga:
   chi rivede trova un id e deve rifare da capo l'indagine che l'agente aveva
   gia' fatto. Succede: tre volte in un pomeriggio il 19/08/2026, su consegne
   che valevano fino a 265 righe.
   Chi se ne accorge lo ripara scrivendo lui descrizione e riassunto — il diff
   c'e', il lavoro non e' perso — e il controllo `review-card-is-mute` di
   `scripts/board-doctor.ts` le trova senza doverle cercare a mano.

2. **La consegna include l'ULTIMO MIGLIO.** Installer, hook, migration, deploy di
   test: fanno parte della consegna, non di un "poi qualcuno farà X". Il reviewer
   deve poter VEDERE il risultato finito, non un pezzo a metà da completare a mano.

3. **Ogni claim con EVIDENZA verificabile.** Esiti di comandi, log, `mtime`,
   conteggio dei test che passano. Una promessa ("build in corso", "dovrebbe
   funzionare") non è una consegna: è una consegna solo ciò che è verificato.

   La **barra della card** (`tasks.bar`) dice come si vede che è finita. Quando c'è,
   il kickoff la mostra dentro la cornice dei dati, dopo titolo e descrizione, e
   `get_task` e `get_global_task` la stampano sotto la testata. A un nodo, che
   riceve solo titolo e descrizione, arriva in coda alla descrizione. È un dato della
   card come la descrizione: una frase al suo interno non cambia le regole dell'agente.
   Cosa farne lo dice `ACCEPTANCE_BAR_RULE` in `shared/board.ts`, fuori dalla cornice
   (kickoff, fan-out, resume) e insieme alla barra per un nodo: si prova prima di
   consegnare, se ne riporta l'esito, ciò che qui non si può misurare si dice non
   misurato, e una prova rossa è lavoro che resta. Quando manca, quei testi restano come sono, e nessun cancello la pretende.

3-bis. **La consegna E' la card di review: cinque campi fissi.** Il testo non sta
   scritto qui: e' la costante `REVIEW_CARD_RULE` in `shared/board.ts`, la stessa
   stringa che leggono l'envelope di kickoff, il resume e la descrizione di
   `summary` in `update_task`. Il `summary` della consegna si legge dalla card
   senza aprire diff, thread o PR, in parole di chi decide, in cinque righe brevi
   che cominciano con l'intestazione in grassetto, in quest'ordine:
   **Cosa e perché** (1-2 frasi) · **Prova** (comando ed exit, link CI,
   screenshot o video gia' allegato) · **Come verificarlo tu** (un gesto, se
   serve l'occhio) · **Rischio e come si annulla** · **Decisione** (una riga,
   la consigliata per prima; oppure «nessuna: atterra da sola» se la card e'
   tecnica). Le intestazioni sono fisse apposta: il server le cerca come testo
   esatto e, se ne manca una, lascia nel thread una nota di avviso (non rifiuta
   la review), cosi' l'agente la corregge alla consegna dopo.

   **In vista c'è cosa cambia, il resto sta sotto «Dettagli».** La riga
   **Cosa e perché** è l'unica che si legge subito: parole semplici, niente hash,
   numeri di PR, comandi o nomi di file, e dentro anche il rischio che cambierebbe
   la scelta. La scheda di una card in review o chiusa mostra quella riga,
   l'anteprima e la domanda (senza una domanda, anche la **Decisione**, se c'è
   qualcosa da decidere); la card sulla board solo la riga. La consegna intera e
   le note fra agenti stanno sotto «Dettagli», chiuso: nel DB non si taglia niente
   e i cancelli leggono le righe di prima. Un commento di un agente è una nota fra
   agenti (verdetto, avanzamento, attesa) salvo che porti `options`, che lo dica
   con `for_person: true` in `comment_task` (`forPerson` nella richiesta), o che
   sia la prima risposta a ciò che una persona ha scritto. La marca è la colonna
   `task_comments.agent_note`: non si deduce mai dal testo, e le righe scritte
   prima restano in vista. Un verdetto che rimanda indietro la card si scrive
   con `for_person: true`: uno che approva resta una nota. Con una domanda aperta
   restano in vista anche rischio e decisione.

4. **Anteprima = evidenza DUREVOLE, e il ramo si sceglie con un criterio
   misurabile.** Il testo della regola **non sta più scritto qui** (ed è in
   inglese, come tutto l'envelope): è la costante
   `PREVIEW_RULE` in `shared/board.ts`, ed è la STESSA STRINGA che leggono
   l'envelope di kickoff, quello di resume, la descrizione di `preview_image`
   nello schema del tool MCP e il braccio `board-sim` del benchmark. Riscriverla
   in uno di quei posti è il modo in cui, fino al 10/08/2026, cinque copie
   dicevano cose diverse — con due soli rami, entrambi su UI, e una consegna
   senza superficie renderizzata (un piano, un'architettura) che finiva nel ramo
   «statica»: l'agente FOTOGRAFAVA il documento. I rami ora sono tre —
   **screenshot** (superficie renderizzata che entra in una schermata, `h/w`
   entro la soglia oltre cui la card taglia), **video ≤20s** (servono due o più
   STATI per dimostrarla), **diagramma `.svg`** (nessuna superficie renderizzata:
   si disegna la struttura) — con un cancello solo: *a 268px di larghezza devi
   ancora saper dire cosa mostra*. `server/services/task-dispatcher.test.ts`
   verifica che le copie siano ancora la stessa stringa e che non ne nasca una
   sesta.

   Attorno alla regola, ciò che la board fa da sé: il video è reso coi controlli
   (drawer) e in loop muto (card); un allegato del commento di consegna viene
   PROMOSSO ad anteprima se la card è ancora cieca (`promoteReviewPreview`), ma
   non se è troppo alto per la card — in quel caso resta una nota nel thread e la
   consegna prosegue lo stesso, perché non è un cancello di review. Una TAB del
   task (`open_browser_pane`) è solo un EXTRA dal vivo (dev server, pagina) ed è
   EFFIMERA — muore col server che la serve: la prova che resta è l'anteprima.
   Un URL o una descrizione scritti solo nel thread non bastano.

   **Anteprima viva automatica: come si aggiunge a un progetto.** Alla consegna il
   gestore (`server/services/preview-manager.ts`) avvia il progetto dalla worktree
   della card su una porta 3400-3450 e allega lo scatto. Il comando lo sceglie
   `server/services/preview-command.ts`: lo script `preview:worktree` del
   `package.json` se c'è (costruisce ciò che serve, usa dati propri, ascolta su
   `$PORT`; può scrivere in `$PREVIEW_DEEP_LINK_FILE` la pagina da fotografare),
   altrimenti il primo tra `preview`, `dev`, `start`. Nessuno script = nessuna
   anteprima, in silenzio; un avvio tentato e fallito lascia una nota col motivo.

   **Niente browser aperto a mano per filmare o fotografare.** Una tab del task che nessuna finestra mostra gira in un browser
   headless (`open_browser_pane` con `forceOpen:false`, poi `chromium.launch`), e
   `screencapture -R` filmerebbe lo schermo di chi lavora, non quella pagina.
   `PREVIEW_RULE` ammette `screencapture -V <secondi> -R <x,y,w,h> <file>.mov` solo
   su una superficie GIA' a schermo, e per una pane browser solo dopo
   `browser_focus_tab`. Screenshot e video si producono dalla spec e2e del
   progetto: `page.screenshot` a piu' larghezze, `test.use({ video: 'on' })`,
   eseguita col comando e2e del progetto; se una guardia della macchina la ferma,
   si segue cio' che stampa. Per card che chiedono piu' larghezze o un confronto
   affiancato la prova sono le immagini della spec, allegate con
   `comment_task media`. La spec va nominata nel commento di consegna.

   **Come nasce un video ≤20s, senza tagliarlo dopo.** `tests/e2e/helpers/clip.ts`:
   `clipDiConsegna` apre un contesto DEDICATO con `recordVideo` acceso sul solo
   tratto utile. Il setup — l'app che parte, il progetto che si apre — sta nel
   `prologo`, su una pagina il cui video viene buttato; il browser è suo, perché
   `slowMo` è un'opzione di LANCIO e non di contesto e nessun `newContext` se la
   toglie di dosso. Alla fine MISURA il `.webm` (`helpers/webm-duration.ts`, EBML
   letto a mano: `ffprobe` non è garantito su nessuna macchina) e ALZA se sfora
   il tetto. Si accende con `E2E_CLIP=1`, che non è `E2E_EVIDENCE=1`:

       E2E_CLIP=1 ./node_modules/.bin/playwright test board-recapture-preview -g RECAPTURE-01

   `E2E_EVIDENCE=1` resta il modo storico — `slowMo: 300` e video su OGNI test —
   e produce clip che contengono il setup. Con quello `board-recapture-preview`
   usciva a 26,9s ed è finita tagliata a mano con `ffmpeg`, scegliendo a occhio
   l'istante di partenza: chi taglia male consegna una clip che comincia dopo il
   click, e non lo scopre nessuno. Con `E2E_CLIP=1` la stessa scena esce a
   13-15s misurati, senza nessun taglio.

5. **Azioni sull'ambiente dell'umano: mai senza ok esplicito.** Relaunch dell'app,
   deploy in prod, uso di credenziali → prima si chiede. Le credenziali non si
   scrivono MAI in chiaro (thread, file, commit): se ne servono, ci si ferma e si
   chiede.

5-bis. **Quando chiedi una decisione, la TUA scelta va per prima e lo dice.**
   Il testo non sta scritto qui: e' la costante `RECOMMENDED_OPTION_RULE` in
   `shared/board.ts`, la stessa stringa che leggono l'envelope di kickoff e le
   descrizioni di `options` in `comment_task` e `comment_global_task`. L'opzione
   che sceglieresti e' il primo elemento di `options` e la sua etichetta finisce
   con « (consigliata)», o « (recommended)» se stai scrivendo in inglese; la
   domanda su una riga dice in poche parole il perche'. Solo quando davvero non
   hai una preferenza lo dichiari, e nomini cosa la scioglierebbe.
   Misurato il 15/09/2026 su 2.486 commenti degli agenti in 45 giorni: 78
   decisioni sono uscite come bottoni e solo 13 dicevano quale opzione avrebbe
   preso l'agente. Un elenco neutro scarica sull'umano una decisione che chi
   scriveva era nella posizione di prendere. Il pannello in chat ha il campo
   `recommended` (un chip); le opzioni della board sono stringhe semplici, quindi
   il segno vive nell'etichetta.
   **E per questo il segno si ferma alle etichette riservate.** «Landa su main»,
   «Landa e pubblica», «Approva il piano», «Da rivedere» e le quattro dei
   sottotask parcheggiati sono un contratto che il server confronta PER VALORE
   (`normalizeActionLabel`, §6 qui sotto): il suffisso e' fatto di lettere, quindi
   sopravvive alla normalizzazione e cambia l'etichetta. Una «Landa su main
   (consigliata)» smette di essere un'azione di board — il click risveglia
   l'agente invece di fondere su main — e una «Approva il piano (consigliata)»
   non arma piu' `tasks.plan_comment_id`. Su quelle si offre il testo esatto e la
   propria scelta si dice con l'ORDINE, mettendola per prima. Misurato il
   16/09/2026 sul DB vivo: 1.166 commenti su 1.451 con una fence `question`
   portano «Landa su main», 34 «Approva il piano» — e' il ramo normale, non un
   caso raro.

5-ter. **Posta e Google sono STRUMENTI, e la conferma la impone il server.**
   `send_mail(to, subject, body, account?, attachments?)` manda da una delle
   caselle che questa installazione dichiara; `google_call(service, resource,
   method, params?, body?)` legge e scrive Drive, Calendario, Fogli, Documenti,
   Attivita', Contatti e Gmail da una porta sola sopra la CLI `gws`. Il testo
   della regola nell'envelope e' `OUTBOUND_TOOLS_RULE` in `shared/board.ts`: e'
   quella stringa che legge l'agente, non questo paragrafo.

   - **La conferma non e' un passo dell'agente.** Prima di ogni invio e di ogni
     scrittura il SERVER apre la domanda (commento con risposte rapide nel
     thread della card; pannello sulla riga dello strumento in una chat) e non
     spawna niente finche' non arriva la risposta. Un agente che «chiede prima»
     per conto suo nel thread fa aspettare la persona due volte.
   - **Un si' vale per QUEL messaggio.** La domanda porta un digest del
     contenuto: una risposta che non lo porta non e' un consenso, e nessuna
     regola di «consenti sempre» puo' coprire un invio. E' anche il motivo per
     cui non passa dal canale dei permessi, che e' fatto apposta per poter
     smettere di chiedere.
   - **Le letture Google non chiedono niente**, le scritture si', e un metodo
     che il server non sa classificare conta come scrittura. La posta pero' NON
     passa da li': `gmail users messages send` e `gmail users drafts send` sono
     rifiutati con un rimando a `send_mail`, perche' un atto ha una porta sola e
     quella che sa mostrare il messaggio esiste gia'. Le altre scritture si
     leggono in parole: un `raw` in base64 viene decodificato in mittente,
     destinatario, oggetto e testo.
   - **Gli allegati si congelano quando si chiede.** Il server ne legge i byte e
     ne manda una copia sua: nella domanda ci sono nome, peso e impronta, e
     sostituire il file mentre la persona legge non cambia cio' che parte - fa
     solo ripartire la domanda. Il ricontrollo gira subito prima dello spawn e
     NON rende l'invio a prova di manomissione: chi gira come l'utente di questa
     macchina e' gia' dentro il confine e puo' chiamare la CLI della posta senza
     passare da Topics. La conferma vale per due cose oneste - impedire gli
     errori e lasciare una traccia - e il testo dell'envelope non promette di
     piu'. La misura della finestra che resta sta in `server/lib/outbound-staging.ts`.
   - **Una conferma per card alla volta.** Il registro delle domande instradate
     e' chiavato sul TASK, e il coordinatore e le sue figlie stanno sullo stesso
     task: se una sessione ha gia' una conferma aperta, la seconda viene
     RIFIUTATA con quella ragione invece di prenderle il posto. La card disegna
     un blocco di risposta rapida solo, e un si' letto su un messaggio non deve
     poterne far partire un altro. Una `ask_user_question` generica invece
     aspetta il suo turno: il bridge ripassa ogni 25 secondi e la sua domanda
     esce appena la prima e' chiusa.
   - **Ogni azione riuscita, rifiutata o fallita lascia una riga sulla card**:
     chi, cosa, a chi, esito. Mai il corpo del messaggio.
   - **La configurazione sta solo nell'ambiente** (`~/.topics-server-env`,
     sorgiato da `scripts/start-prod.sh`): `TOPICS_MAIL_*` e `TOPICS_GOOGLE_*`.
     Nel repo, che e' pubblico, non c'e' un indirizzo ne' un nome di account; la
     casella Exchange si riconosce per indirizzo (`TOPICS_MAIL_EDM_FROM`) e usa
     la CLI sua. Una variabile mancante e' un errore che la nomina, mai un
     ripiego su un'altra casella.

6. **Approve = SOLO accettare il task** (review → done, sblocca i dipendenti). Non
   fa più merge/build/reap "da sotto": il landing è un passo ESPLICITO e separato
   (scorporato 2026-07-19). Le azioni sono tre, ognuna un click umano deliberato:
   - **Approva** → accetta il task, nient'altro.
   - **Landa su main** → accetta + merge LOCALE del branch (mai push). La base e'
     `origin/main`, non il `main` locale: il ramo della card nasce da li' (fetch
     limitato prima, `server/services/worktree-base-ref.ts`), e il land rifa lo
     stesso fetch, confronta il ramo con `origin/main` e lo fonde nel checkout di
     land prima del ramo (conflitto: `base-diverged`, la card non ne paga il
     prezzo). Il `main` locale resta solo dove il risultato atterra, e cio' che
     Pubblica spinge. Fetch fallito: si va avanti con la copia locale di
     `origin/main` (senza nemmeno quella, il worktree nasce da `HEAD`). L'agente lo
     offre come opzione a fine consegna (`comment_task(options=["Landa su main"])`,
     costante `LAND_ACTION_LABEL`) e il server la instrada a `landTask`
     (`server/routes/tasks.ts`), oppure il bottone/endpoint `POST …/tasks/:id/land`.
     Poi: tocca `client/` → rebuild bundle; `server/`/`server.ts` → live al reload;
     `desktop-tauri/` → serve rebuild+relaunch; a merge fatto → reap del worktree;
     **conflitto** → torna all'agente, che rifà la BASE del suo ramo sul main
     aggiornato (`git rebase main`, sul main LOCALE: è lì che il land fonde) — NON un merge di main dentro il ramo — e
     rimette in review. Il divieto «non toccare main» resta (niente push, niente
     merge VERSO main): rifare la base del PROPRIO ramo non lo viola.
   - **Pubblica** (andare online) → push del branch → deploy CI. SEMPRE separato,
     mai automatico, con anteprima del diff. L'agente NON lo esegue né lo propone.

7. **Lavoro futuro fuori scope → task top-level nel backlog** (senza `parent`), mai
   nuovi subtask del task in consegna. Un task con subtask aperti non è approvabile:
   i subtask sono la checklist dello STESSO task, non un modo per rimandare lavoro.
   **Un passo futuro è una card con `blockedByTaskId`, mai una promessa in un
   commento** (incidente 17-24/11: una card madre chiusa `done` con 11 figlie
   aperte mai collegate come subtask veri, una figlia archiviata "unita in" una
   card già archiviata, e i passi successivi che aspettavano una frase in un
   commento invece di un legame strutturale — persi tutti). Il server tiene tre
   cancelli, ognuno con un codice proprio e una frase che dice cosa fare:
   - `open_subtasks` (409) — una card non va in `done` mentre ha sottotask
     diretti aperti (`parent_task_id`, non chiusi né archiviati).
   - `blocks_live_dependent` (409) — una card non-`done` non si archivia mentre
     è ancora il `blockedByTaskId` di una card viva (non `done`, non
     archiviata): archiviarla sbloccherebbe in silenzio chi la aspettava,
     perché il cancello di dispatch legge `archiviata` come `fatta`
     (`server/services/tasks/shared-card-read.ts`). Si sblocca solo spostando
     o azzerando `blockedByTaskId` sulla card dipendente, o chiudendola prima.
     Una card già `done` si archivia comunque: i suoi dipendenti erano già
     sbloccati da quello, non dall'archiviazione.
   - `archive_needs_owner_quote` (409) — un agente non archivia senza consegna una
     card nata da una richiesta del proprietario se la nota non cita le sue parole.
     La nota viaggia nella stessa `DELETE /api/boards/:projectId/tasks/:taskId`,
     come corpo JSON `{"note": "..."}` o come `?note=`, e contiene fra «...» almeno
     4 parole di fila di ciò che ha chiesto (il rifiuto ne propone un esempio). Se
     l'archiviazione passa, la nota resta come commento sulla card. Vale anche per
     la fusione (`POST .../merge`) e per «Archivia i sottotask», con `note` nel corpo.

Regola di prodotto (non numerata: è una riga di kickoff, non una regola di consegna).
Topics è un prodotto per chiunque: niente nomi, percorsi, IP, account o server di una
persona scritti nel codice; ciò che varia fra utenti sta nelle impostazioni, nella
tabella `machines` o in un adattatore configurabile. Un dato personale serve? Va in
configurazione, con un default vuoto che funziona. Copia umana di `GENERIC_PRODUCT_RULE`
in `server/services/task-dispatcher.ts`: tenerle allineate.

Regola dell'orologio (non numerata: e' una riga di envelope, `userClockLine` in
`server/services/task-dispatcher-support.ts`). Sta in TUTTI e tre gli envelope:
il kickoff, il kickoff di fan-out e la ripresa (`buildResume`), con lo stesso
helper e quindi lo stesso testo. L'envelope dice all'agente il fuso dell'utente e
che ora e' li' adesso. Il fuso e' l'impostazione dell'utente
(`app_settings.time_zone`) oppure, di default, quello del dispositivo, riletto a
ogni dispatch e a ogni ripresa (`deviceTimeZone()`): il Mac che viaggia cambia
fuso da solo, e una ripresa arriva ore dopo, magari dopo una frontiera. Si
risolve sul server dell'utente e si scrive nel testo perche' una card che gira su
un nodo remoto vede l'orologio del nodo, di solito UTC. La regola per l'agente:
ogni orario detto all'utente (una scadenza, un «pronto entro», un lancio
pianificato) e' in quel fuso; gli orari che appartengono a clienti o a terzi
restano nel loro. «Ora del dispositivo» si calcola con la tabella del sistema
operativo, mai con una inclusa nel programma (ICU di Node, chrono-tz), che puo'
avere regole piu' vecchie.

8. **Chi chiude la card lo dice un'ETICHETTA, e l'etichetta la deriva il server.**
   Sulla coda di review dell'11/08/2026 la domanda «chi chiude questa?» si
   rispondeva a mano, card per card, aprendo il diff. Il conto, rifatto con le
   classi giuste su una trentina di card: **21 visibili, 7 decisioni, 2
   invisibili**.

   - **Tre classi, non due**, e la regola sta scritta una volta sola in
     `shared/task-labels.ts` (`deriveCloser`), applicata ai file dei commit
     PROPRI del task (`scripts/lib/git/own-commits.ts` — non `main...ramo`: un
     ramo che eredita il lavoro di un altro risponderebbe per conto suo):
     · **`visibile`** — tocca `client/src/**` fuori dai `*.test.*` ⇒ **la guarda
       un umano**. Basta UN file: una superficie che si vede si guarda, il peso
       nel diff non c'entra.
     · **`decisione`** — il diff è solo documenti (`*.md`, `openspec/**`,
       `docs/**`) oppure NON c'è diff ⇒ **la decide un umano, sempre**.
     · **`invisibile`** — codice che nessuno vede (server, shared, script, test)
       ⇒ **la chiude il conduttore**, se la barra è verde per intero.
   - **`decisione` è la classe che serviva davvero.** Con due sole classi i piani
     finivano in «invisibile» e la macchina se li sarebbe chiusi da sola: il piano
     dell'amicizia fra installazioni, la ricerca sulla generative UI, l'iscrizione
     all'Apple Developer Program, la proposta openspec del browser inline. Un
     piano non è invisibile: è invisibile il suo EFFETTO, non la sua importanza.
     L'assenza di diff non è una prova di irrilevanza, è assenza di prova.
   - **La conseguenza operativa.** Una card `invisibile` con la barra VERDE per
     intero (`checksState === 'pass'`: tutti i comandi della board, non alcuni)
     la chiude il **conduttore**. `visibile` e `decisione` restano all'umano
     anche con la barra verde. «Nessun check» (`null`) non è un verde e non
     autorizza nessuno. Il predicato è `whoCloses`, letto dall'atterraggio
     automatico (`shared/land-stops.ts`): la board non lo rilegge, disegna il
     campo `reviewPlace` che il server mette sulla card in review.
   - **Il conduttore adesso esegue (`server/services/auto-land.ts`).** Fino al
     08/11/2026 `conductor` era solo il disegno di un chip: 27 card in review, 2
     con la barra verde, e l'unica uscita era un gesto di Attilio. Dopo una
     consegna (porta dell'agente e porta del nodo) la card atterra da sola se
     TUTTO questo è vero: barra della board verde per intero SUL COMMIT
     CONSEGNATO (`checksCommit` = `deliveryCommit`), etichetta `invisibile`,
     nessun `human_ask` e nessuna domanda dell'agente come ultima parola del
     thread, merge automatico della board acceso, nessun sottotask aperto, un
     commit proprio. Il land parte con `noRealign`: se il ramo è rimasto
     indietro su main NON lo riallinea (atterrerebbe un commit diverso da quello
     misurato) e la card resta in review con la ragione scritta. Se il diff
     tocca `server/`, `server.ts` o `shared/` (il watcher ricarica il server sul
     merge) aspetta ZERO turni aperti. Una card chiusa non lo è da sé: la
     chiude il merge CONFERMATO su main, come per ogni land. Ad Attilio restano
     `visibile`, `decisione`, ogni domanda, barra rossa o non misurata, board
     senza barra o con merge automatico spento. E una barra senza verdetto della
     CI trattiene anche il land CHIESTO da una persona, non solo questo
     automatico: sotto, «CI dopo il land».
   - **Le protezioni del verdetto oltre alle precedenti** (dalla revisione del
     09/11/2026). La card resta in review se: il diff tocca un percorso che una
     persona deve guardare anche quando l'etichetta dice `invisibile`
     (`classifyDelivery`: ogni cosa che non sia testo o test, qui sotto), o se i
     file non si leggono; la corsa è finita su un errore (`dispatchError`: una
     consegna parziale piantata dal PC si guarda, non si misura); una persona ha
     scritto sulla card dopo che è entrata in review. Il land pubblica ESATTAMENTE
     il commit misurato: ramo consegnato sparito, punta spostata da un commit
     aggiunto dopo, o commit di altre card che andrebbero ricopiati →
     `not-as-measured`, nessun merge. Un commit già offerto al land non si
     rioffre a ogni spazzata (un rifiuto non cambia finché non cambia il ramo). Se
     l'agente della card è ancora dentro il suo turno aspetta la fine, quale che
     sia il diff: il land taglia quel turno e una domanda scritta subito dopo
     sarebbe tagliata prima di essere letta.
   - **Il verdetto riguarda UN commit e si rifà subito prima del merge** (terza e
     quarta revisione, 09/11/2026). Barra, card, domande e percorsi si leggono sullo
     sha esatto che verrà fuso (`deliveryCommit`), mai sulla punta di un ramo che si
     muove; si rifanno a ogni battito dell'attesa dei turni e ancora DENTRO
     `tryMerge`, sotto la coda del repo, dopo il fetch e un istante prima del merge
     (`DeliverySnapshot.beforeMerge`, cioè il `recheck` del conduttore): lì si
     rilegge la card (stato, archiviata, `human_ask`, domande in fondo al thread,
     commit consegnato), i percorsi, la barra e i turni aperti. Il
     merge prende lo SHA misurato (`git merge --no-ff <sha>`), mai il nome del ramo,
     e un istante prima si rilegge anche la punta del ramo: se si è mossa, niente
     merge (`not-as-measured`). Se la card è passata a un altro commit non atterra
     niente sull'offerta vecchia e si ricomincia dal nuovo. I percorsi sono il diff
     netto contro main (`git diff --name-only main...sha`,
     `services/landing-files.ts`), senza escludere nulla: il commit di residuo della
     potatura viaggia nel merge e quindi conta; il cancello del land (`noRealign`)
     confronta commit totali e propri anche quando non ci sono altri rami locali.
     La conta dei turni aperti è quella del cancello di riavvio
     (`whatIsStillWorking`) più stream e terminali agente occupati; chiesta da
     dentro il land non conta il land stesso (altrimenti non troverebbe mai il
     server fermo). Un arresto dentro il land scrive «si è fermato prima del merge»
     sulla card e la lascia in review; un arresto non fa dimenticare il commit al
     conduttore, che alla spazzata successiva rilegge e decide da capo.
   - **Chi guarda cosa: due livelli per i percorsi** (quarta e quinta revisione,
    09/11/2026: un elenco di parole non può dire che un file è innocuo, ne passavano
    242 fra cui `agent-env`, `child-env`, `low-priority` che esegue la barra,
    `bounded-spawn`, `serial-queue` del land, `project-store`, `quiescence`,
    `intent-classifier`).
     **Dal 14/11/2026 la regola è rovesciata** (regola di Attilio del 09/11: le
     card tecniche si chiudono da sole). `personPlace` in `auto-land.ts`:
     1. **A una persona** resta solo ciò che una persona sola può giudicare, in
        due parti. La parte GENERICA, uguale per ogni board, sta nel codice
        (`GENERIC_PERSON_PLACES`): file di interfaccia per tipo (`.tsx`, `.vue`,
        `.css`, `.html`…), README e licenze; ciò che raggiunge persone (push,
        presence, notifiche, mail, canali, voce, condivisioni, ospiti); sicurezza e
        soldi (auth, token, segreti, l'ambiente degli agenti, relay, licenze,
        billing, prezzi); dipendenze e runner di ogni linguaggio (`package.json`,
        lockfile, `Cargo.toml`, `go.mod`…); il GIUDICE (`.github/**` e le altre CI,
        gli snapshot) e qualunque file che `bunfig.toml`, `scripts/`, `package.json`
        o `.github/` NOMINANO (`referencedByTheJudge`). La parte DEL REPO sta nelle
        **regole del workflow della board** (`board_workflow_rules`, pannello
        impostazioni → Workflow → «Da far guardare a te», `PUT
        /api/boards/:id/workflow { personPaths }`): un glob per riga col perché.
        Quella di topics-app è `docs/board-workflow-rules.json` (interfaccia
        `client/src/**`, sito, release, `scripts/**`, `tests/**`, ogni `*.json` e i
        file del proprio giudice). Un file di test non conta mai, tranne dentro la
        cartella della CI.
     2. **Da sola** tutto il resto, `server/**`, `shared/**`, `server.ts`,
        `desktop-tauri/**` e le migration comprese (il DB vivo è copiato ogni 10 s
        da Litestream): con la barra verde sul commit consegnato entra nella
        **fase CI** (sotto) e atterra quando la CI del commit di integrazione è verde.
     **Quando la CI incontra il lavoro** è una regola della board a tre valori
     (`ciPhase` nelle regole del workflow, pannello impostazioni → Workflow → «Fase CI»;
     default `before` dal 09/12, dopo la combinazione di 5 card verdi da sole e rossa insieme che atterrò prima di essere misurata; i vecchi `true`/`false` valgono `before`/`off`):
     `before` = la fase CI qui sotto (misura, poi atterra); `after` = atterra subito e la
     CI legge main dopo (sotto, «CI dopo il land»); `off` = nessuna fase, il land è l'unico passo.
     **Fase CI** (`ciPhase: before`)
     (`integration-queue.ts`, colonna `ci` sopra `review`, fuori da
     «Ti aspetta»). Ogni land chiesto (Approva o «Landa» di una persona su una card
     col ramo non ancora su main, l'atterraggio automatico) mette la card in una
     coda per progetto con `tasks.land_intent` = chi l'ha deciso. La coda aspetta
     60 s per raccogliere le approvazioni in raffica, fonde fino a 6 rami su
     `origin/main` in un commit di integrazione deterministico
     (`integration-measure.ts`, date fissate su quelle della base: stessa base e
     stessi rami = stesso sha, quindi un riavvio ritrova la stessa corsa CI), lo
     spinge come `topics/integrazione-<sha8>` con una PR in bozza, legge le righe
     `github-ci:*` della board, chiude la bozza e: verde → atterra le card una
     dopo l'altra col land di sempre; rosso con più card → il lotto si dimezza
     finché la colpevole resta sola; rosso o conflitto di una card → torna
     all'agente col log (`red-bounce.ts`, al massimo 3 giri senza una parola
     umana, poi `human_ask`) TENENDO `land_intent`: la consegna verde successiva
     rientra in fase CI senza passare da una persona. Non misurato → resta in CI e
     la spazzata dei 10 minuti riprova. Un rifiuto con commento di una persona
     toglie `land_intent`, e un suo commento durante la fase la ferma e le restituisce la
     decisione. Una board senza righe CI atterra come prima; anche il trascinamento in
     Done, «Landa e pubblica» e l'Approva con `force` su un rosso atterrano diretti, perché
     sono gesti espliciti di una persona. Una card senza commit proprio (un'analisi) non
     entra nella fase. La riconsegna dopo un ok di una persona si confronta con il commit
     approvato sui SOLI cambiamenti propri della card (`ownChangesBetween`, ciascuno
     contro la sua base): ciò che main ha ricevuto nel frattempo non la rimanda alla persona.
     **CI dopo il land** (`ciPhase: after`, da scegliere: non è più il default). In locale si unisce subito: il land
     è quello di sempre, senza coda e senza aspettare i turni aperti, e la modifica è su main
     (e nell'app) appena è approvata — **solo se la CI non manca**. Un approve atterra subito
     quando la barra ha un esito; se i check sono `unknown` e almeno una riga `github-ci:*` non
     ha misurato niente (la CI non ha dato un verdetto: run chiuse con zero job, GitHub Actions
     giù), il land ASPETTA. Una CI guasta non vale come verde: niente merge, nota sulla card
     «CI senza verdetto su &lt;commit&gt;: il land aspetta che risponda», `land_intent` tenuto, e la
     card atterra da sola quando l'esito arriva verde. Il controllo sta in `unmeasuredStop`
     (`server/routes/tasks-land.ts`), cioè nel collo di bottiglia comune a tutti i land umani:
     il bottone, la quick-reply, il trascinamento in Done e `POST …/land`. Il trascinamento in Done non
     chiude mai la card senza fusione: con la CI senza verdetto resta in review col suo `land_intent`
     e atterra da sola sul verde (`holdDoneForSilentCi`). Lo stop non vale in `before`: il land dopo il
     verde di integrazione parte dalla coda e passa. Si atterra comunque
     solo con un gesto esplicito: `force: true` sull'API, il bottone «Landa comunque» del
     cassetto (che lo manda) e «Landa e pubblica», che è il gesto esplicito per definizione.
     Restano fuori dall'attesa: un approve con `superseded` (non fonde niente), la card che
     ripara una CI rossa di main (`main-ci-red:…`, aspetterebbe se stessa), la modalità
     `before` (misura il commit di integrazione e atterra sul suo verde) e una board senza
     righe CI. Un approve con `superseded` chiude anche le PR della card e cancella i suoi rami
     su origin; con `keepBranch: true` chiude le PR e lascia i rami, anche all'archiviazione. Le run chiuse con zero job sul commit della card vengono rilanciate da sole
     (`services/ci-zero-job-rerun.ts`: una ogni 10 minuti, al massimo 6 per commit, contate
     sulla card così un riavvio non azzera il tetto); una run CON job, anche rossa, non si
     rilancia mai. Esaurito il tetto la card chiede a una persona. Quando main ha CONFERMATO il merge la card porta un segno
     (`tasks.ci_after`, che sopravvive a un riavvio: la spazzata rimette in coda chi lo ha ancora)
     e una seconda coda per progetto (`services/integration-queue.ts` con `landed`) la misura con
     la stessa macchina della fase CI: commit di integrazione su `origin/main`, ramo
     `topics/integrazione-<sha8>`, PR in bozza, righe `github-ci:*` della board. Se la card è già
     dentro `origin/main` (il land ha spinto) il commit di integrazione è un commit vuoto sopra
     main: si misura main com'è. Verde → nota sulla card e fine. Rosso → la card esce da `done`,
     torna in `todo` con il log e l'avviso «il tuo lavoro è già su main, correggi in avanti con
     un commit nuovo» (`red-bounce.ts`, stesso tetto di 3 giri senza una parola umana; la decisione
     di landare resta, e la consegna corretta atterra da sola), poi `human_ask` che offre anche il
     `git revert -m 1`. Un rosso su più card atterrate insieme va a tutte, ciascuna con l'elenco delle
     altre: sono già dentro lo stesso commit, il lotto non si dimezza. Main non si ripristina mai da solo:
     si ripara in avanti. Un land chiesto con «Landa e pubblica» o trascinando in Done non passa dalla
     misura: il push fa girare la CI di main, e a guardarla è il controllo di main (sotto).
     **Nessuno aspetta la CI dopo il land**: l'agente consegna e chiude il turno, e una sessione
     che ha verificato e unito si chiude subito. Il rosso lo raccoglie il flusso: torna alla
     card che ha atterrato quel commit (`bounceAfterLand`), oppure, se il commit è su main senza una
     card (spinto da una chat o a mano, «Landa e pubblica», trascinamento in Done), diventa una card.
     **Controllo di main** (`services/main-ci-watch.ts`, agganciato alla spazzata di `sweepAutoLand`, nessun
     poller): per ogni progetto con righe `github-ci:*` e la CI non spenta guarda il commit più recente di
     `origin/main` che ha un esito della CI del PUSH. Verde → niente. In corso → richiede alla spazzata dopo.
     Rosso → se una card della regola `after` (segno `tasks.ci_after`, la sua misura settled `bounced` su
     quel commit) lo possiede, non si fa niente: lo dice la sua misura. Un segno settled `asked` (la CI
     dopo il land non ha mai dato un verdetto, o i giri di rosso sono finiti e si è chiesto a una persona)
     NON possiede niente: nessuna misura ha provato che il commit sia colpevole, e la card va aperta lo
     stesso (29/11: altrimenti un rosso resta senza nessuno che lo cura). Altrimenti UNA card in `todo`
     «CI rossa su main dopo <sha8>: riparare», con sha, job rossi e link al run, idempotente per sha
     (`tasks.claude_task_id` = `main-ci-red:<progetto>:<sha>`, anche se la card è poi archiviata), che il
     dispatcher prende come le altre; si ripara in avanti.
     **Il rosso torna all'agente da solo** anche fuori dalla fase CI: una card in
     review con la barra rossa sul commit consegnato (tipicamente una consegna
     dal nodo, misurata dopo l'ingresso in review) viene rimandata dalla spazzata
     e dalla misura del nodo, senza che nessuno prema rifiuta.
     Il commento di una revisione AI sulla card (una riga come
     `AI-REVIEW approved <sha>`) non sblocca niente e il conduttore non lo legge:
     il commento lo firma la sessione che nomina l'URL, il loopback è fidato senza
     credenziali e il modello di un topic è una stringa libera, quindi chiunque può
     scriverlo. Una revisione AI potrà sbloccare un posto di una persona solo con
     un'identità che il server verifica (non con un commento), e quando esisterà
     sarà una change a parte.
  - **Cosa tocca una persona senza passare da `client/src`: `human_ask`.**
     L'etichetta la deriva dai percorsi, e un testo che una persona legge può
     stare fuori da `client/src` (notifiche push, presence Discord, messaggi ai
     canali). Il kickoff (`buildKickoff`) obbliga l'agente a mettere `human_ask`
     quando la consegna tocca spesa, pubblico, dati di persone vere,
     irreversibile, login o un testo letto da una persona: una card con
     `human_ask` non atterra da sola.
   - **La porta del nodo consegna come una locale.** Il ramo piantato dal PC
     prende le etichette dai suoi commit propri e, se la barra della board è
     fatta solo di righe CI (`github-ci:*`), la barra misurata sul commit
     piantato (checkout usa-e-getta del ramo, push e PR in bozza come per una
     locale). Una barra con comandi locali non si misura lì: niente
     `node_modules`, il rosso direbbe «non è installato» e non «è sbagliato».
     Una corsa sul nodo con ZERO commit propri, messa lì dal sistema (non da una
     persona), torna in `todo` con `stay_local`: sul PC mancano strumenti che la
     card usa.
   - **Quanto vale la scorciatoia, onestamente: 2 card su ~30.** Il grosso della
     coda è roba visiva e resta di Attilio. L'etichetta serve lo stesso — 2 card
     al giorno diventano tante in un mese, e soprattutto il FILTRO «solo le
     visibili in review» è la lista che gli serve davvero.
   - **L'agente può alzare la mano, mai abbassarla.** Con `label_task` può
     chiedere `visibile` o `decisione` (due modi di passare la card a una
     persona) e mettere le etichette di genere (`bugfix` `feature` `chore`
     `misura`, che non decidono niente). `invisibile` è **rifiutato con 403**:
     marcare invisibile il proprio lavoro sarebbe firmarsi il permesso di
     chiudersi le card da solo.
   - **Anche il GENERE si deriva alla consegna** (`deriveKind`, stessi file dei
     commit propri). Al 12/08/2026 `task_labels` aveva 50 righe e **zero** di
     genere: il vocabolario esisteva e il filtro sulla board era già disegnato,
     ma nessuno scriveva il dato, quindi il filtro girava a vuoto. Chiederlo
     all'agente era la scommessa che aveva già perso una volta.
     · **`misura`** — la card tocca SOLO test (`tests/**`, `*.test.*`, `*.spec.*`).
     · **`chore`** — SOLO impalcatura (`package.json`, i lock, `tsconfig*`,
       `*.config.*`, `Cargo.toml`, `.github/**`).
     · **`feature`** — fra i file di prodotto ce n'è uno **nato** in questi
       commit (`A` in `--name-status`); ne basta uno.
     · **`bugfix`** — solo modifiche a codice che esisteva già.
     Test e config non spostano il genere quando c'è del prodotto sotto,
     altrimenti ogni card sarebbe `chore` per via di `bun.lock`. Una card di
     soli documenti, o senza diff, **non prende genere**: è una `decisione`, e
     `chore` su un piano sarebbe una bugia che il filtro poi propaga.
   - **Il limite, detto:** `feature`/`bugfix` guarda se un file è nato in quei
     commit, che è una misura e non una diagnosi. Una funzionalità scritta per
     intero dentro file che esistevano già esce `bugfix`. Per questo il genere si
     scrive `derived`: è un default su cui filtrare, e la correzione a mano vince.
   - **L'umano corregge sempre**, dal chip nel drawer, `invisibile` compreso — e
     una correzione a mano non viene più sovrascritta dalla consegna successiva.
     Vale per famiglia: chi chiude e che genere è sono due domande indipendenti,
     e correggere la prima non congela la seconda.

## Chi ha aperto la card, e la card che nessuno ha preso

- **`created_by`** (migration `20261028163640`): chi ha aperto la card, come testo.
  `human` = una persona dall'interfaccia (la UI manda `X-Topics-Action-Origin:
  interface` e il corpo non può dire altro; l'intestazione la sceglie il chiamante,
  quindi vale solo senza credenziale d'agente: chi presenta il token del demone o
  del gateway è sempre automazione, e `human` nel corpo non lo accetta nessuno); `agent:<nome>` = un agente o uno
  script; `cron:<nome>` = una pianificazione. Chi chiama la board dall'API può
  dire chi è con `createdBy` nel corpo della POST (`agent:jarvis`); se non lo dice
  o lo scrive male prende `agent:api`, perché la UI non arriva mai senza
  intestazione. Le card nate dalla superficie agente (`create_task` MCP) prendono
  `agent:session`, quelle del coordinatore globale `agent:coordinator`, quelle di
  `scheduled-cards` `cron:scheduled-card`. NULL = card nata prima del campo o da
  un percorso interno. La card lo mostra come «aperta da …» solo dove dice qualcosa: una card
  non chiusa aperta da un agente o da una pianificazione con un nome (niente per
  `human`, per il `agent:api` anonimo, per `done`, per NULL: una card senza chip
  resta alta com'era). Serve a una cosa: sapere chi deve chiuderla
  (`created_by_topic_id` resta il legame col topic).
- **Conferma della card nata da una chat**: quando la card nasce dalla sessione di un progetto o dal coordinatore globale (`agent:session`, `agent:coordinator`) con una chat d'origine, quella chat riceve una riga d'assistente «È diventata una card: «titolo». [Apri la card](/task/<id>)» (`services/card-origin-notice.ts`). La riga non sveglia nessun turno. È una riga di servizio (marcatore `card-born`): nasce a turno aperto, quindi resta sotto il resoconto e chi legge l'ultima parola della chat la salta. Il coordinatore la legge nel log attività (`category=board`, «card aperta da una chat»). L'avviso dopo 10 minuti in backlog è quello sotto, invariato.
- **`task:unowned`**: una card in backlog da oltre 10 minuti (`UNOWNED_BACKLOG_MS`)
  senza assegnatario, senza topic dell'agente, senza padre, senza bloccante e
  senza chip di dispatch, aperta da un agente o da una pianificazione (le card
  `human` sono il parcheggio di una persona e non scattano). Lo controlla il
  `reconcile` del dispatcher (già ogni 10 s, nessun cron nuovo), una volta per
  giro: `unowned_alerted_at` è il dedupe e non tocca `updated_at`, quindi la card
  riscatta solo se qualcuno la tocca di nuovo. L'evento esce sul socket
  (`task:unowned`, non disegnato dalla board) e come riga di `activity_log`
  (`category=board`, `level=warn`), che un coordinatore non collegato legge con
  `GET /api/activity/log?category=board`. Il controllo sta prima del
  cancello dell'auto-dispatch globale: una card senza padrone lo è anche a
  macchina spenta, quindi l'evento esce comunque.

## Testo esteso delle regole che l'envelope cita

L'envelope di `buildKickoff` e del fan-out porta di queste regole solo la riga
corta (D23 livello 3: una regola vive in un posto). Il testo completo, con le
misure che lo hanno motivato, sta qui. **Principio: una regola senza un controllo nel
codice NON vive solo qui**, perche' nessun agente legge questo file: sta nel
kickoff o nella descrizione del tool che l'agente usa in quel momento. I cancelli
li riesegue il server alla consegna SOLO sulle board che dichiarano dei check
(`reviewChecks`: `review-checks.ts`, `checks-gate.ts`; oggi la sola topics-app,
le altre non riesaminano niente): per tutte le altre li esegue l'agente e un rosso
lo trova l'umano. Per questo il kickoff dice che TUTTI i cancelli valgono prima
di consegnare e li esegue l'agente.

### Cancelli del codice (`CODE_GATES_RULE`)

> THE SEVEN CODE GATES, and ALL of them hold before you deliver — the script names you read in `package.json`, the gates you do not: types (`bun run typecheck`), lint (`bun run lint`), dead code (`bun run check:deadcode`), unit tests (`bun run test:touched`, which picks the tests of your diff by itself: the test files you changed plus every test that imports what you changed, and the whole suite when you touched config, lockfile or test setup; do not choose them by hand; the FULL `bun run test:unit` is what the board measures when you deliver, in your worktree or on the pull request CI as the UNIT line further down says, and its verdict comes back in the `update_task` result: do not run the whole suite yourself, and never in the background with nohup, because under a fleet it is the single heaviest thing on this machine and on 2026-09-04 two orphaned copies of it, left by a cut turn, drove the load to 115 on 12 cores), prose (`bun run check:emdash`), comment language (`bun run check:comment-language`), identifier language (`bun run check:identifier-language`: every NEW name you declare, constants and test fixtures included, must be an English word or go into PROJECT_WORDS with a reason; on 2026-09-04 thirty-five Italian test names landed green through the other six and turned main red).
>
> The fifth one is new and it surprises people: `check:emdash` rejects the long dash in ANY text in the repo, protocol strings and the comments you write in the code included. You do not replace it with a short dash: the sentence the dash was holding together was two sentences, and they split. If the character IS the data, the line ends with `// allow-emdash: <reason>`.
>
> THE REPO IS ENGLISH, and that includes the comments you write. `bun run check:comment-language` is a ratchet: it does not ask you to translate what is already there, it fails when a file gains a NEW Italian comment line. So write the comment in English the first time, because a comment written in Italian will not land. When the Italian IS the subject (a quoted message, a term of art, someone's exact words), the line ends with `allow-italian: <reason>`. This is about the CODE. What you write to the person on the board follows the language line above, which is a separate question.
>
> The third one is the one everybody forgets: for the dead-code gate, a file NOBODY IMPORTS is dead code. So a script you run by hand (a probe, a bench, a measurement) has to be DECLARED among the project entries in the same commit that adds it — with knip: the entry with the `!` suffix in `knip.jsonc` (like `scripts/disk-report.ts!`), and next to it the comment line that says how it is run.
>
> E2E NEVER RUNS ON THIS MACHINE (decided 2026-09-15): do not run `bun run check:e2e-touched` (only `--list`, which launches nothing), `playwright test` in any form, or a client build meant for e2e, and never install or launch a browser, in the foreground or in the background. In 15 hours on 2026-09-15 agents ran 21 `check:e2e-touched`, 71 raw `playwright test` and 27 client builds by themselves, 99 of those 119 backgrounded with `&`, while the board re-ran the e2e at delivery anyway. Write or change the e2e spec under `tests/e2e/` and commit it; whether this board measures it when you deliver is said by the E2E line further down. Targeted `bun test <file>` stays allowed.
>
> FOUR MORE CHECKS THAT SENT CARDS BACK IN REVIEW (night of 29-30/11), each runs BEFORE you deliver: (1) `bun run check:spec-coverage`: duplicate spec ids and `@covers` tags that point at no requirement. (2) If you added a migration: regenerate the manifest (`bun run scripts/gen-migrations-manifest.ts`, or let `bun run migration:new` do it) and run `bun run check:migrations`, which also catches two migrations sharing the same timestamp prefix. In the review thread, say that the card carries a migration. (3) A NEW test must be RED on the base: remove the part of your diff that is not test code and watch the test fail. And it enters through the real entry point (the HTTP route, the boot, the mounted component), never through a helper that the real path may not call. (4) Every card id and commit sha you cite in the delivery must exist: `git cat-file -e <sha>` and a GET on the task. Never write one from memory. A UI card delivered from a node with no screenshot goes back: pin it to the machine that can take the photo before review.
>
> WHEN THE PROJECT HAS SPEC-FLOW (a `spec-flow.config.json` or an `openspec/` folder at the root), WHAT YOU ARE TOLD BECOMES A TESTED SPEC: every behaviour the card, its description or a later comment asks for ("it must do X", "never Y", "when Z then W") is written as a requirement with a scenario under `openspec/specs/<capability>/spec.md` (or in the card's change), covered by a test tagged `@covers <id>` that enters through the real entry point and is RED on the base. `bun run check:spec-coverage` must stay green. It applies when it makes sense: a typo, a rename, a one-off chore, a visual taste call or a decision that is not a behaviour is not a spec, and you do not invent one. A requirement you chose not to write because it does not make sense is not mentioned; one you could not test goes in the delivery's **Prova** line with the reason.

### Bump di versione (`VERSION_BUMP_RULE`)

> A VERSION BUMP IS ONE COMMAND, never the files by hand. The name you read in `package.json` (here `bun run bump [patch|X.Y.Z]`, and `bun run bump sync` to realign a tree that already drifted). The number is written in SEVERAL places and one of them is a GENERATED file (a lockfile): it is the only one nobody ever opens by hand, so it is the only one a manual bump forgets. It has already happened twice in one night. AND ON A CARD YOU DO NOT BUMP AT ALL: the number moves once per release, at landing, by whoever lands. Read on 2026-09-04: with fourteen cards in flight, the first one delivered carried its own bump, and every card bumping in parallel collides on all four files at land time.

### Prova di «gia' su main» (`MAIN_CLAIM_RULE`)

> BEFORE YOU WRITE THAT WORK IS "ALREADY ON MAIN" OR THAT NO LAND IS NEEDED: prove it, do not assume it from your worktree (it may have started from another card's branch). Run `git fetch origin main && git merge-base --is-ancestor <commit> origin/main` (exit 0 = yes, exit 1 = no) and put that command with its exit code in the delivery comment. Two deliveries said "already on main" in the same hour (27/11) for commits `origin/main` did not have, carrying real unlanded work.

### Portare main nel ramo prima della review (`MAIN_SYNC_RULE`)

> BEFORE update_task(status="review"), BRING MAIN INTO YOUR BRANCH AND RE-RUN THE FAST GATES THERE: `git fetch origin main && git merge origin/main` in your worktree (always `origin/main`: on a node the local `main` is old and hides the conflict), resolve and commit, then run the project's fast static gates (here `bun run gates:fast`) and fix what they reject. Most of them are ratchets against a baseline main keeps moving, so a branch green on its own base can be red once merged. Merging main INTO your branch is allowed; merging or pushing TOWARDS main stays forbidden. The server realigns again at delivery as a net, and a red there costs you a round.


### Posta e Google (`OUTBOUND_TOOLS_RULE`)

> MAIL AND GOOGLE ARE TOOLS, and the confirmation is NOT yours to run. `send_mail(to, subject, body, account?, attachments?)` sends from one of the mailboxes this installation declares; `google_call(service, resource, method, params?, body?)` reads and writes Drive, Calendar, Sheets, Docs, Tasks, People and Gmail through one door. Call them with the FINAL text: the server opens the confirmation itself, in this card's thread, and nothing is spawned until a person answers, ONE answer per message (a yes never covers the next one). So do not ask in the thread first and do not wait for a comment before calling: that makes the person answer twice. Google reads run with no question; anything that writes asks. Every send and every write leaves a one-line trace on the card, without the body. Attachments must be paths inside your workspace, and their BYTES are frozen when the question is asked: the person is shown name, size and fingerprint, changing the file afterwards changes nothing except that you are asked again, and a frozen copy that does not match what was confirmed stops the send instead of leaving. That check runs right before the spawn and does NOT make the send tamper-proof: anything running as this machine's user is already inside the boundary and can call the mail CLI without Topics at all, so the confirmation is worth exactly two things - it stops MISTAKES and it leaves a trace on the card. ONE CONFIRMATION PER CARD AT A TIME: if another session of this task already has one open, yours is refused with that reason - come back when it is closed, do not open a second one. SENDING MAIL IS NOT ON THE GOOGLE DOOR: every Gmail call that puts a message on the wire is refused there, use `send_mail`; that door takes API names (letters, digits, dot, underscore) in its four fields and nothing else.
