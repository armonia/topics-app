# jarvis-channels

Il servizio che tiene Jarvis su WhatsApp, Discord (Jarvis e Visione) e Telegram, e fa girare i suoi lavori programmati. Dal 03/11/2026 prende il posto di OpenClaw: un binario Rust, 12 MB di memoria.

- Turni del proprietario: motore nativo di Topics (si vedono in Topics, sotto «Jarvis, canali»).
- Turni degli ospiti: Claude Code dentro il muro (`tools/guest-policy.mjs`, `tools/wall.mjs`, `tools/bridge.mjs`). Dal 14/12 l'intero
  processo claude gira in sandbox-exec (`claudeProfile`: legge solo sistema, il suo programma, gli strumenti del muro e le
  cartelle del gruppo; la sua configurazione è isolata per gruppo in `<stato>/guest-claude/`, la chiave la mette il proxy
  degli account di `ANTHROPIC_BASE_URL`, che deve stare su 127.0.0.1). Un secondo sandbox dentro il primo macOS non lo
  apre: i comandi Bash li esegue il ponte (`/run`, `tools/run-client.mjs`) nel profilo del Bash. Ambiente a elenco per
  entrambi (nessun token, identità git di Jarvis). A fine giro il sorvegliante ferma ogni processo rimasto nei profili del
  giro (`detach_run::reap_sandboxed`, col segno in `<stato>/guest-marks/`), anche staccato con `nohup` o `setsid`.
  Il broker di git e gh (`tools/broker.mjs`) dà il token solo per i repo del gruppo (l'origin delle sue `paths`).
  La PR è obbligatoria (16/12): un push crea solo rami nuovi, o manda avanti un ramo creato da un ospite (annotato in
  `<stato>/guest-branches.json` quando GitHub conferma la creazione); mai il ramo principale (letto da GitHub), un ramo
  protetto o del proprietario, tag o altri riferimenti, cancellazioni, storia riscritta (`--force`, `+refspec`: il
  broker legge i commit del pack e vuole il vecchio in cima ai loro antenati). `gh pr merge` e `gh api` non passano.
  Prova: `node --test tools/broker.test.mjs` (anche in CI), con git vero verso un GitHub finto.
  Le righe `MEDIA:` dei turni murati non diventano mai allegati (in `send` si tolgono, nel testo finale restano testo): i file degli ospiti partono solo da `jc s --file`.
- Acme bridge per conto di chi scrive: nel muro c'è `quadra catalogo` / `quadra <strumento> '{json}'`; il ponte (`tools/quadra.mjs`) firma col segreto del Portachiavi `quadra/agent-caller-jarvis`, agisce come il mittente del turno e solo in privato. Indirizzo in `JARVIS_QUADRA_URL`: senza, «non configurato».
- Cartelle degli ospiti (13/12): il muro è a elenco di cartelle PERMESSE (`tools/guest-policy.mjs`). Un turno murato lavora in `<stato>/guest/<canale>-<chat>/` (creata al primo turno, è la sua cwd, con `.tmp` per i file temporanei; l'unica dove scrive) e legge le `rules.groups[].paths` del suo gruppo (`["~/Projects/<cartella>"]`); legge gli allegati del suo turno file per file. Vale per gli strumenti di file (wall.mjs, percorsi risolti) e per Bash (sandbox-exec: lettura e scrittura negate di default, aperti solo i percorsi di sistema per eseguire i programmi). `send --file` manda solo da lì. Una cartella fuori dalla home, nascosta (`~/.claude`, `~/.topics`, …), in `~/Library`, che apre `~/Projects` intero o contiene (o sta dentro) codice che gira fuori dal muro (servizio, strumenti, binario, group-guard) ferma il turno (`engine::path_refusal`).
- Strumenti del muro (15/12): in servizio stanno in `<stato>/tools/` (`cutover.sh install`), una cartella con i soli
  strumenti: claude murato legge la cartella degli strumenti, e accanto al binario ci sono `whatsapp.db`, `config.json`,
  `service.env`. Se la cartella degli strumenti è la cartella di stato o la contiene, il turno ospite non parte
  (`engine::tools_refusal`). Le copie accanto al binario lasciate dagli install di prima restano per un ritorno indietro.
- Nelle `paths` sola lettura (16/12): claude, Bash, Write/Edit e gh del broker le leggono e basta, a ogni profondità
  (`guest-policy.mjs`, `readOnlyRules` e `fileDecision`). Per lavorare su un repo l'ospite lo clona nella sua cartella di
  gruppo (`git clone --no-hardlinks <progetto> <copia>`, poi `git remote set-url origin "$(git -C <progetto> config remote.origin.url)"`: `remote get-url` dà l'indirizzo già riscritto verso il broker del turno),
  committa lì su un ramo suo, pusha dal broker (solo i repo privati del gruppo) e propone con una PR
  (`gh pr create -R <owner>/<repo> --head <ramo>`: fuori dalle `paths` gh vuole il repo con `-R`). Fino al 16/12 l'ospite
  scriveva nel checkout del proprietario, e quattro giri di revisione hanno trovato ognuno un file che un agente del
  proprietario carica o esegue da solo senza che una lista scritta a mano lo nominasse (`.husky/`, `.claude/`,
  `.opencode/plugins/`, `tui.json` di opencode): un checkout che l'ospite non scrive chiude la classe per costruzione,
  qualunque agente e qualunque nome. Il 14/12 un ospite ha lasciato il checkout del proprietario sul ramo che aveva aperto lui.
  Nessuna regola in servizio prima di questa config aveva `paths`. Confine che resta: la cartella del gruppo è
  dell'ospite, e un suo clone porta i suoi `.husky/`, `.claude/`, `CLAUDE.md`; il proprietario e i suoi agenti non ci
  lavorano: la modifica si guarda nella PR, come un contributo esterno.
- File di segreti (15/12): in tutte le cartelle del gruppo (`.env`, `.env.*` tranne `.example`/`.sample`/`.template`,
  `.dev.vars`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `.npmrc`, `.netrc`, `secrets.*`, `*.p12`) non si leggono né
  si spostano: claude, Bash, `send --file` e gh del broker (`guest-policy.mjs`, `isSecretFile`), in ogni combinazione di
  maiuscole. Il kernel (Seatbelt) confronta il nome ripiegato come APFS: `.ENV`, `CHIAVE.KEY` e i nomi col segno Kelvin
  (U+212A) o la s lunga (U+017F) cadono sotto le regole minuscole; i controlli in JS leggono il nome reale su disco
  (`realpathSync.native`: un collegamento `note.txt` → `.env` è `.env`, `chiave.Kelvin-ey` è `chiave.key`).
- MCP per gruppo, dentro il muro: `rules.groups[].mcp` (`{"crm": {"type": "http", "url": "https://…"}}`) dà ai turni murati di quella chat solo quei server (solo http su https); gli altri gruppi restano a `{"mcpServers": {}}`. wall.mjs ammette `mcp__<nome>__*` solo per i nomi del turno (`JARVIS_WALL_MCP`). Un server con OAuth porta `"oauth": "<id>"`: il claude murato non può fare il login (niente browser, e il suo sandbox non apre né il Portachiavi né la cartella del servizio), quindi il login si fa una volta fuori, come un client MCP vero, con l'account dell'agente (`python3 tools/mcp-oauth.py login <id> --url https://…/mcp --email <mail dell'agente> --password <servizio>/<conto nel Portachiavi> [--practice <studio>]`), e i gettoni stanno nello stato del servizio (`<stato>/secrets/mcp-oauth/<id>.json`, 0600). A ogni turno murato con quel server il motore rinnova il gettone d'accesso (`src/mcp_auth.rs`, rinnovo che ruota, lucchetto condiviso con lo script) e lo scrive nell'intestazione `Authorization` del `--mcp-config` del giro, che è un file (`<giro>/mcp.json`, 0600): lo legge solo il sandbox di claude, non Read né Grep (wall.mjs) né il Bash dell'ospite. Mai negli argomenti né nell'ambiente: argomenti e ambiente di un processo li legge ogni processo dello stesso utente (`sysctl KERN_PROCARGS2`, che Seatbelt non filtra), il Bash dell'ospite compreso (misurato il 16/12 con python). Senza gettone valido il server resta fuori da quel turno. `python3 tools/mcp-oauth.py check <id>` dice se il gettone si rinnova (exit 0; 1 = serve il login). Il gettone dura un'ora: un turno più lungo perde il server a metà. Con server nel turno anche `ENABLE_TOOL_SEARCH=false` (ToolSearch nel muro è negato: gli schemi entrano subito). Prova senza canale: `test-turn <chiave> group --config <file> --group-chat discord:<chat> "testo"`.
- Citazioni `@` nei turni murati: `claude -p` allegherebbe da solo i file citati con `@"percorso"` o `@percorso`, senza strumenti e quindi senza wall.mjs (13/12: un ospite leggeva così qualunque file). Il motore lancia ogni turno murato con `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1` (Claude Code 2.1.299+): claude riceve solo il percorso, e Read passa dal muro.
- Proxy degli account (Switchboard): `ANTHROPIC_BASE_URL=http://127.0.0.1:3336` sta nell'ambiente del plist `com.jarvis.channels`. I turni `claude -p` partono con `--setting-sources ""` e non leggono l'`env` di `~/.claude/settings.json`: senza la variabile nel plist andavano diretti ad Anthropic (17/11, spia 3 del giro consumi: 0 chiamate di Jarvis su 73 dal proxy).
- Menzioni del proprietario su Discord, in sola lettura per le app locali (`src/mentions.rs`): ogni messaggio che lo tagga (lista delle menzioni o `<@id>`/`<@!id>` scritto; un ruolo no) entra in `owner_mentions` di `channels.sqlite`, e un suo messaggio dopo nello stesso canale o thread la segna risposta. 14 giorni, al più 5000 righe. `GET http://127.0.0.1:3362/api/mentions?since=<ms o ISO>&unanswered=1` → `{at, items: [...]}` dal più vecchio; solo loopback, nessun token (un `Host` che non è loopback prende 403). Porta in `JARVIS_MENTIONS_PORT` (`0` = spento); gira solo dove il gateway Discord è aperto.
- Stato: `~/Library/Application Support/jarvis-channels` (`channels.sqlite`, `whatsapp.db`, `config.json`, `engine.json`, `jobs.json`). I token stanno nel Portachiavi: la configurazione ne porta solo il nome (`keychain:servizio/uso`).

## Un lavoro che resta guasto diventa una card

Al secondo giorno di fila di avviso per lo stesso lavoro il servizio chiama lo strumento che apre le card, una sola per lavoro (chiave `cron-guasto:<id>`, `--aggiorna` nei giorni dopo). Spento di default; si accende in `config.json`:

```json
"failureCard": { "board": "<id della board>", "tool": "~/percorso/board-card" }
```

## Sviluppare

```sh
cargo build --release                                      # ~5 s dopo una modifica
offload -- cargo test --release --lib --test core --test compat   # ~25 s sul PC, 64 test
cargo test --release --test engine                         # il muro: solo sul Mac (sandbox-exec)
cargo test --release --test bridge_quadra                  # il client Acme bridge del ponte (node)
```

Un turno vero senza toccare il servizio: `jarvis-channels test-turn <chiave> dm "testo"`.

## Mettere in servizio

```sh
tools/publish.sh [commit]                                 # in servizio un commit (default origin/main, scaricata prima), compilato in una copia pulita; --version dice quale
                                                          # poi lancia cutover.sh install: copia datata di quello in servizio, binario nuovo, riavvio
tools/cutover.sh indietro "$HOME/Library/Application Support/jarvis-channels/jarvis-channels.prima-voce"
                                                          # un binario di prima: aspetta che tutto finisca, poi il cambio
```

`cutover.sh install` da solo rifiuta (compilerebbe la cartella di lavoro, con lavoro non committato): override `JC_DA_CARTELLA="motivo"`.
Sul Mac `install` fa girare prima `tools/wall.test.mjs` sui sorgenti che installa e, se è rosso, si ferma senza toccare niente: è il cancello del muro, perché la CI gira su Linux senza `sandbox-exec` (`install_refuses_when_the_wall_test_is_red` in `tests/riavvio.rs`).
`install` lascia il binario che sostituisce come `jarvis-channels.prima-<data>` (al più tre copie datate, nessuna nuova se
quello in servizio è uguale all'ultima; un nome fatto a mano come `.prima-voce` non si tocca). Mai copiare a mano un `.prima-*` al posto
del binario: un binario di prima non sa riagganciarsi ai giri staccati e li rifarebbe accanto a quelli vivi (due claude
sullo stesso turno, un cron con effetti doppi), e non conosce i passi dopo un turno né i giri in più dei lavori.
`indietro` chiama `jarvis-channels staccati --aspetta 600`: ferma la partenza di turni e cron nuovi (restano in coda),
lascia finire giri staccati, passi in `turn_after`, giri in `bg_rounds` e turni a metà consegna, e solo quando non resta
niente per due letture di fila ferma anche i giri in più (segnale `tutto`) e cambia binario. Se dopo 10 minuti qualcosa è
ancora in volo esce 1 e non cambia niente. Anche `rollback` verso OpenClaw passa da lì.

Fra due binari che staccano i giri (da `b025a060` in poi) un riavvio, anche `kickstart -k` a metà turno o un SIGKILL,
non perde niente e non rifà niente. **Dal binario in servizio il 07/11 (prima di `detach-run`) no**: quello uccide al
riavvio i figli del suo gruppo, e il nuovo rifarebbe da capo un cron a comando o un turno nel muro. Per questo `install`,
se il binario in servizio non stacca i giri, aspetta con `jarvis-channels quieto --aspetta 900 --gruppo <pid>` un momento
senza cron aperti, figli nel gruppo del servizio, turni in corso, risposte di un turno ancora in coda, invii a metà né
avvisi di avanzamento aperti, e cambia subito dopo. Su una macchina senza binario in servizio salta l'attesa. Barra: `cargo test --test riavvio` (servizio
vero fermato come lo ferma launchd, claude finto lento, SIGTERM e SIGKILL).

- I turni nel muro (`claude -p` col ponte) e i cron a comando girano staccati, sotto `jarvis-channels detach-run` in
  un gruppo di processi loro: launchd uccide il gruppo del servizio, non il loro. Ingresso e uscita stanno in
  `runs/<giro>/`; il servizio nuovo si riaggancia al giro (`runs/turno-<chiave>`, o `cron_runs.dir`) e ne consegna
  l'uscita. Vivo lo dice il lucchetto (`flock`) che il sorvegliante tiene sul file `lock`, non il pid. Solo un giro
  morto a metà (ucciso da fuori) riprende la sessione con `--resume`, dalla sessione annotata in `inflight.json`.
  Alla scadenza il giro si ferma tutto: SIGTERM al gruppo, SIGKILL dopo 5 s. Finito il comando, il gruppo riceve un
  SIGHUP come da un terminale che si chiude: un figlio lasciato con `&` nudo se ne va, uno staccato con `nohup` o
  `setsid` resta. Non in un turno murato: lì il sorvegliante uccide ogni processo rimasto nei profili del giro, in
  qualunque gruppo o sessione sia passato (`detach_run::reap_sandboxed`, col segno in `<stato>/guest-marks/`), e chi
  toglie la cartella di un giro morto male (`forget`) fa lo stesso. I `wall-<porta>.mark` lasciati dal muro di prima
  (tampone 3) li raccoglie `sweep_wall_profiles` con `wall_reap.rs`.
- La risposta di un turno e l'uscita di un cron si accodano una volta per chiave (`outbox_once`, nella stessa
  transazione delle righe): un riavvio fra l'accodamento e la chiusura non la rimanda.
- I passi dopo la chiusura di un turno (registrare i lavori lanciati, il giro in più per l'ospite rimasto senza
  risposta o per un lavoro staccato) stanno in `turn_after` col passo a cui sono: ripartono da lì, se il turno ha meno di 6 ore (oltre si tolgono con la
  nota `dopo_turno_scaduto`).
- I turni del proprietario girano dentro Topics: ripartono dalla coda con la stessa chiave, e Topics non li rifà.
- I giri in più dei lavori in background stanno in `bg_rounds` finché non finiscono: ripartono con lo stesso testo, entro
  6 ore (oltre `bg_giro_scaduto`). La nota del giro e la sua riga si scrivono nella stessa transazione.
- I messaggi in uscita sono su disco e si ritentano sei volte nella prima ora, poi ogni mezz'ora per un giorno solo se
  il canale non consegna niente a nessuno (scollegato); se intanto consegna gli altri, il messaggio diventa `failed`
  e lo dice `health`. Un destinatario che il canale non sa raggiungere (un nome al posto del numero) si rifiuta
  subito, e `revoke <id>` toglie dalla coda un messaggio non partito. Ogni riga ha un id di consegna fisso: un invio a
  metà quando il servizio muore riparte con lo stesso id, e Discord (`nonce`) e WhatsApp (message id) scartano il
  doppione, anche per file e vocali (`send_message_with_options` di whatsapp-rust 0.7 prende un messaggio qualunque,
  non provato su un account vero). Su Telegram il doppione resta possibile.
- Su SIGTERM il servizio esce in meno di 1 s (al più ~5 s se un invio è appeso): smette di ricevere, lascia chiudere
  i turni che stanno consegnando e l'invio in volo, e non aspetta le chiamate HTTP aperte.

## Avanzamento e reazioni: per capacità, non per nome

Ogni canale dichiara cosa sa fare (`Channel::capabilities`, `src/channel.rs`) e turni e lavori guardano quello, mai il nome:

| capacità | Discord | WhatsApp | Telegram |
|---|---|---|---|
| `edits`: messaggio di avanzamento che si aggiorna e sparisce | sì | sì | sì |
| `reacts`: segno di lavoro sul messaggio d'origine di un lavoro in background | ⏳ → ✅/❌ | ⏳ → ✅/❌ | 👨‍💻 → 👍/🤷 |

Un canale nuovo ha tutto da solo se dichiara la capacità e implementa `progress`/`progress_end` (edits) o `show_activity`
con `Activity::Working` (reacts). Il turno del proprietario mostra i passi in corso (`progress_view`, `src/turn.rs`) ogni 3 s
e solo se cambiano; il ⏳ (`bg_typing`, `src/tick.rs`) non va mai nelle chat a invio esplicito. Telegram per i bot ha una lista
chiusa di reazioni (`ReactionTypeEmoji`, Bot API, letta il 17/11): ⏳, ✅ e ❌ non ci sono, e per «lavoro in corso» la più
vicina è 👨‍💻 (✍ e ⚡ ci sono ma dicono «scrive» e «veloce»). WhatsApp modifica un messaggio solo nei primi 15 minuti (Telegram per 48 ore): quando la modifica non riesce, `Outbox::progress_renewing`
(usato da `refresh_progress`, `src/turn.rs`) toglie il messaggio vecchio e ne scrive uno nuovo col passo di ora, e il flusso
aperto in coda segue il nuovo handle (nota `avanzamento_rinnovato`). Se nemmeno il nuovo parte, il passo si riprova al giro
dopo. Vale per ogni canale. Il ritmo di 3 s è quello già usato per il testo che cresce, e il testo cambia solo a ogni passo nuovo.
Restano legati al nome perché sono differenze di piattaforma, non di funzione: la sintassi delle menzioni (`<@id>`, `tags.rs`,
`outbox.rs`), i thread (`threads.rs`, card nel thread in `bg.rs`), i tetti di lunghezza (`limit_for`, `stream_max`), l'id dei
messaggi di Telegram (`agents_net_key`), le chiamate (`voice/`) e i testi dei prompt su Discord (`engine.rs`).

## Impegni presi a parole: il battito per chat

Un impegno che Jarvis prende a parole fuori da un lavoro registrato («te lo scrivo qui», «l'esito lo porto qui», «ti aggiorno a…», «lancio… ti dico») è una promessa (`promises.rs`), sia verso il proprietario (`owner = 1`) sia verso le persone di un gruppo, clienti compresi (`owner = 0`); se in quella chat non c'è un lavoro aperto e Jarvis tace da 30 minuti, a 30, 90, 180 minuti e poi ogni 240 l'agente della chat riceve un giro in più (mai una riga a template) per guardare lo stato vero e scrivere (`chat_beat.rs`, regola 7 di `tick.rs`). Verso il proprietario il giro deve scrivere; nei gruppi parla alla chat e può tacere se non c'è niente di nuovo. Chiude un «Fatto:» in chat (verso il proprietario anche un testo lungo oltre 200 caratteri) o la riga «CHIUSE: #id» nella risposta del giro, che non parte: l'esito era già arrivato con altre parole. Dopo 24 ore la promessa scade, e `health` lo porta nel diario («promesse scadute senza esito»). Fino al 22/11 il battito leggeva solo `owner = 1`: 31 promesse a clienti e colleghi restavano aperte da giorni senza richiamo. Misura: `python3 a query on the chat database` conta i «?» e «come va?» del proprietario (107 dal 12 al 19/11).

Un messaggio del proprietario rimasto senza nessuna risposta ha il suo battito anche quando l'agente non ha lasciato niente (né promessa, né lavoro, né «?»): se l'ultima riga di una chat (`chat_log`, i canali gemelli dello stesso chat Discord insieme; una riga di un nostro bot vale come risposta) è sua, ha più di 20 minuti e meno di 24 ore, è diventata un turno già chiuso, in chat non c'è un turno in corso né un lavoro aperto, non è una presa d'atto («ok», «grazie», un'emoji), non tagga solo un'altra persona e la chat non è condivisa con altre persone vere (o il messaggio nomina un nostro bot), l'agente riceve UN giro in cui NO_REPLY non vale (`owner_beat.rs`, note `proprietario_battito` e `proprietario_battito_muto`). I turni dei nostri bot non rendono una chat condivisa. Il 02/12 in #zeno-growth un «fatto. …» chiuso in NO_REPLY è rimasto sei ore senza risposta. Le chat private non sono in `chat_log` e qui non entrano.

## Pallini di stato Discord

In `config.json`, `channels.discord.default.statusDots` accende i prefissi solo nel server l'azienda
(`<guild-id>`):

```json
"statusDots": { "enabled": true, "excludeChannels": [] }
```

Un thread mostra ⏳ durante un turno o un lavoro in background nato lì; 🕒 se non lavora ma ha un job
attivo con una prossima esecuzione e consegna in quel thread (destinazione diretta o thread salvato
con `-t`). Senza lavoro né job futuri 🟢 vuol dire solo «tocca a te» (20/11): l'ultimo messaggio di Jarvis chiede
qualcosa a una persona (un `?` fuori da link, codice e «citazioni»; «Da decidere», «ok / ok ma», «dimmi», «confermi»,
«approvi», «se ti va bene», «aspetto il tuo…», «aspetto che <@proprietario>…»; oppure il tag di un'altra persona, che finisce
in [Nome]). Altrimenti è ⏸️ «non tocca a te»: esiti e annunci col solo tag del proprietario («faccio io, ti scrivo l'esito»),
attese di altri («aspetto da AWS»), guasti («❌ Non riesco…»), e un thread dove una persona ha scritto per ultima senza
un turno che la serva. Il tag del proprietario da solo non è una richiesta: `outbox` lo mette per far suonare la notifica. Il registro `bg_jobs`,
lo stesso degli avvisi a 15/45/90 minuti, mantiene ⏳ anche dopo NO_REPLY: finché il lavoro
è vivo e finché il suo risveglio non si chiude. Anche la registrazione dopo il turno e i giri di
risveglio ancora in corso impediscono il passaggio a 🟢 o ✅. Prima di togliere ⏳ si controlla
anche Topics (`/api/scripts` e `live-work`) per i lavori della chat già registrati.

Con una risposta ancora in viaggio nel thread (un turno al lavoro, un messaggio in coda) `chiudi` segna solo la richiesta: il servizio chiude dopo la consegna, perché Discord riapre un thread archiviato quando ci si scrive. Un messaggio automatico in un thread già chiuso viene consegnato e il thread riarchiviato; `pausa` e `riprendi` ritirano una chiusura in attesa.

`jc thread chiudi <id thread>` mette il prefisso ✅ (chiuso da noi) e archivia con una sola PATCH Discord
(`name` con ✅ e `archived: true`): la chiusura resta registrata anche quando un nuovo turno porta ⏳. Quando il lavoro e il
risveglio finiscono, un thread già chiuso torna ✅ e archiviato con una sola PATCH se l’ultimo
messaggio di Jarvis non chiede niente a nessuno e nessuna persona ha scritto dopo.
Con una richiesta (stessa lettura di sopra) torna invece 🟢, con [Nome] se il destinatario non è il proprietario; se una persona ha
scritto per ultima senza risposta torna ⏸️.
Il canale padre viene ricalcolato. Con budget esaurito
il comando fallisce senza archiviare: va riprovato dopo la finestra indicata. I thread già archiviati,
anche a mano da Discord, non vengono mai rinominati, per evitare di riaprirli.

`jc thread pausa <id thread> ["motivo"]` mette il prefisso ⏸️ (canale padre ⏸️-): Jarvis aspetta altro lavoro, non il proprietario; durante un turno o un lavoro resta ⏳ e poi torna ⏸️, un job futuro (🕒) vince, `jc thread riprendi <id>` o `chiudi` la tolgono (tabella `discord_dot_paused`), senza etichette [Nome].

Il canale padre riassume i thread: prima ⏳, poi 🕒, poi 🟢, poi ⏸️, altrimenti nessun prefisso.
`excludeChannels` accetta id di thread o canali padre. Le altre emoji e il titolo restano intatti;
se il prefisso supererebbe i 100 caratteri Discord, il nome viene conservato senza tagli.
I metadati dei thread archiviati o senza attività da oltre sette giorni si rileggono ogni 30 minuti;
per gli altri ogni minuto.

Solo nei thread 🟢, i tag `<@ID>` (anche `<@!ID>`) nell’ultimo messaggio di Jarvis determinano
chi aspettiamo: `🟢 [Luca] Titolo`, oppure `🟢 [Luca, Sara] Titolo`.
Se fra i tag c’è il proprietario, o non ci sono tag, resta `🟢 Titolo`. Il nome usa il primo nome del
nick nel server, poi `global_name`, poi username; messaggi in cache per un minuto, membri per 30 minuti.
Gli eventi di rinomina e creazione thread non sono messaggi del bot. Le assegnazioni della passata
manuale senza tag sono registrate in `discord_dot_assignment`, legate all’id dell’ultimo messaggio:
un messaggio nuovo le supera automaticamente.
Le quadre immediatamente dopo 🟢, con nomi separati da virgola e spazio, vengono sostituite insieme
al pallino; quadre fuori da questo schema restano intatte. I canali padre non ricevono nomi.
Con i destinatari il titolo viene accorciato solo quanto serve per rispettare i 100 caratteri.

Il worker asincrono salva stato voluto e budget su SQLite, accorpa i cambi e fa al massimo due tentativi di
rinomina per destinazione in dieci minuti, anche dopo un riavvio. Un 429 rispetta `retry_after`.
Nessun PATCH se il nome è già corretto; un errore finisce solo nel registro `discord-status-dots`.
Le rinomine non passano dalla coda di consegna né dal client HTTP dei messaggi.

## Chiamate WhatsApp

il proprietario chiama il numero di Jarvis e risponde la voce (Gemini Live, `gemini-3.8-live`, italiano, ~1,1 s dalla fine
della domanda); `jarvis-channels chiama ["motivo"]` fa squillare lui (senza chat = la chat principale; esce 0 quando
squilla, 1 col motivo se non parte, 2 se il servizio non la prende in 20 s). Solo i proprietari della configurazione
(`rules.owners`, voci `whatsapp:`): le chiamate degli altri squillano sul telefono di Jarvis come prima.

- Accesa da `channels.whatsapp.voce` in `config.json` (`gemini`: la chiave dal Portachiavi, `modello`, `nome`: come
  chiamarlo a voce). Senza, niente chiamate. Codice in `src/voice/`, dietro la feature `voce` (codec MLOW in Rust puro
  di whatsapp-rust, niente libopus; `webrtc-sctp` fermo a 0.17.2, la 0.17.1 non compila con whatsapp-rust 0.7).
- A Gemini va solo la voce: il silenzio della chiamata si pagherebbe a ogni turno (rilevatore in `pcm.rs`, fondo =
  il fotogramma più basso degli ultimi 3 s). Contesto a finestra scorrevole (32k token) e sessione ripresa quando
  Google chiude la connessione (`goAway`).
- La voce dell'altro arriva in pezzi lunghi quanto decide il suo telefono (40 ms visti il 10/11): `pcm::Rechunk` li
  rifà da 60 ms prima del rilevatore e della registrazione, che contano fotogrammi da 60 ms.
- 240 ms di voce mentre Jarvis parla lo zittiscono (misurato: 270 ms dalla frase detta sopra). Gemini genera più in
  fretta del tempo reale, quindi l'interruzione si decide qui e non da `interrupted`.
- Ciò che la voce non sa fare (mail, calendario, file, web, codice) lo chiama `affida_a_jarvis`: entra come un
  messaggio del proprietario nella sua chat («📞 (dalla telefonata con Jarvis) …», id `chiamata:<id>:<n>`), Jarvis lavora
  come sempre e risponde in chat; se la telefonata è ancora aperta la risposta torna anche a voce
  (`voice::reply_ready`, chiamato a fine turno).
- **Cervello** (`src/voice/brain.rs`): con un modello Claude in `voce/cervello` (cartella del servizio, una riga, es.
  `claude-opus-5-5`; o `VOCE_CERVELLO`) Gemini fa solo orecchio, voce e turni e ogni frase che non è un saluto va al
  cervello (`chiedi_a_jarvis`) con la trascrizione di whisper e la telefonata fin lì; i lavori con strumenti li affida
  lui. Vale dalla chiamata dopo; vuoto o `0` = Gemini da solo. Banco del 13/11: pensiero mediano 2,4 s, nessuna cifra
  inventata (Gemini da solo diceva «cinquemila euro»). Costa quota Claude a ogni frase. La trascrizione dell'ingresso
  di Gemini ha lingua `it-IT` e vocabolario fissi: frasi capite male 20 → 9 sul banco.
- **Voce veloce** (col cervello acceso): mentre Opus pensa, Groq (`qwen/qwen3.8-27b`, ~0,3 s) scrive una frase a tono
  («Ok, apro le mail») e una seconda sessione Gemini con la stessa voce (la «bocca») la dice: ~0,7-1,2 s dalla fine
  della domanda. Se non parte entro 1,6 s va il registrato «Ok, dammi un attimo»; a 6 s «Ancora un secondo». Mentre
  un lavoro affidato gira, i passi del turno di Jarvis (`progress_ready` dal giro del motore) diventano una frase
  detta dalla bocca, al più una ogni 8 s («Sto leggendo l'ultima mail»). Senza chiave Groq o bocca caduta resta il
  registrato. Niente più tasti di sottofondo (13/11).
- **Motore Topics** (`src/voice/bridge.rs`): con `topics` nel file `voce/motore` (o `VOCE_MOTORE=topics`) la chiamata
  la conduce Topics su `wss://127.0.0.1:3333/ws/voice/bridge` (`VOCE_PONTE`): qui restano la linea WhatsApp, la
  registrazione e i turni dei compiti affidati. Protocollo in topics-app, `openspec/changes/chiamate-vocali/`. Topics
  spento o irraggiungibile in 3 s = la chiamata si fa qui come prima (`ponte_non_raggiungibile` nel registro).
- **Per conto del proprietario**: `jarvis-channels chiama <nome> "messaggio"` chiama un contatto di
  `channels.whatsapp.voce.chiamabili` (nome → numero, li aggiunge solo il proprietario; oggi `mamma`). Jarvis si presenta come
  suo assistente, porta il messaggio, ascolta e chiude; l'esito arriva al proprietario nella chat principale («📞 Ho sentito
  …»), o la trascrizione se la chiamata cade prima dei saluti. In quella chiamata niente `affida_a_jarvis`: chi non è
  proprietario non dà compiti a Jarvis. Se il contatto chiama Jarvis, non risponde (non è proprietario).
- Si chiude: lo dice Gemini dopo il saluto (`chiudi_chiamata`; se l'altro parla ancora dopo, la chiusura si annulla e
  Gemini richiude quando ha finito davvero), 3 minuti senza voce (10 se un lavoro affidato è in corso), 30 minuti in
  tutto, 45 s di squilli senza risposta. Gemini risponde dopo 700 ms di silenzio (`SILENCE_MS`): col suo valore
  attaccava sopra le pause a metà frase.
- Chi risponde parla per primo. Quando chiamano Jarvis (o lo richiamano) saluta lui; quando chiama Jarvis aspetta il
  «Pronto?»: saluta dopo 400 ms di silenzio dall'ultima voce, dopo 1,5 s se l'altro non dice niente, comunque entro 4 s
  (`GREET_*`). Il saluto Gemini lo genera mentre squilla, così parte subito; la voce sentita prima non va a Gemini, e
  durante il saluto non lo interrompe (viene tenuta e passa dopo, se continua). Salutare appena rispondevano finiva
  sopra il «Pronto?», e il secondo di attesa di Gemini faceva ridire «Pronto?» sopra il saluto: tre chiamate in uscita
  su tre il 10/11, più la prova del proprietario.
- L'audio del telefono è scarso: «cosa sai fare?» detto in fretta Gemini lo capisce «pasa a cerrar» (3 su 3, anche
  rimandato da registrazione) e chiudeva. Il prompt (`PHONE`) gli dice che chi parla è italiano e che una frase
  straniera o senza senso va fatta ripetere, mai eseguita; `chiudi_chiamata` solo dopo un saluto chiaro. Per rimandare
  a Gemini una frase di una chiamata vera: `VOCE_FRASE=<wav> cargo test --release --test voce a_phrase -- --ignored --nocapture`.
- **Chiamate di gruppo** (11/11): se il proprietario aggiunge Jarvis a una chiamata in corso con altri, Jarvis entra (la libreria
  mescola le voci). Si fa sentire solo se chiamato per nome («Jarvis», anche storpiato: `names_jarvis`) o entro 8 s
  dall'ultima volta che ha parlato; la risposta aspetta il nome nella trascrizione fino a 0,9 s, poi si butta
  (`non_per_jarvis` nel registro). Compiti e chiusura solo se rivolti a lui (`strumento_ignorato`); niente
  registrazione, gli altri non lo sanno. Le chiamate partite da una chat di gruppo restano escluse.
- La libreria WhatsApp viene dal repository (commit f077a5d4, `Cargo.toml`): la 0.7.0 non entrava nei gruppi su invito
  e buttava il 5% della voce in arrivo (PR 1815 a monte). Da riportare a una release quando esce.
- Una chiamata alla volta. Una richiesta `chiama` fatta durante un'altra chiamata («chiama mia mamma», detto al
  telefono) aspetta in coda («in coda», esce 0) e squilla appena la linea si libera; non trattiene i messaggi della
  chat. Scade se non parte entro 2 minuti dalla linea libera (servizio spento, riavvio) o 35 dalla richiesta.
- **Registrazione** (`voce.registra: true`): le due voci mescolate in `voce/registrazioni/<data>-<verso>[-nome].m4a`
  (WAV scritto mentre si parla, poi AAC con `afconvert`, ~6 KB/s), tenute 30 giorni. Quella di una chiamata per conto
  arriva al proprietario insieme all'esito; a chi è chiamato per conto Jarvis dice subito che la chiamata è registrata.
- Registro: `voce/chiamate.jsonl` nella cartella del servizio (latenze, turni con ciò che ha sentito e detto, affidi,
  interruzioni, costo stimato col piano a pagamento); nel registro del servizio (tabella `log` di `channels.sqlite`)
  `chiamata_iniziata|finita|non_accettata`.
- **Una chiamata in arrivo non presa** si legge in `voce/chiamate.jsonl`, in ordine, sotto lo stesso id: `offerta`
  (`tipo`: `diretta`, `aggiunta` a una chiamata in corso, `chat_di_gruppo`; `rele`; `ripetuta`), i `segnale` arrivati
  prima che fosse aperta (`terminate` o `reject`, col `motivo` e da chi: `un_nostro_dispositivo`, `chi_ha_aperto`,
  `servizio`, `altro`), poi `accettata` o `non_accettata` coi millisecondi. Ruoli, mai numeri o nomi. Una `offerta`
  senza esito e senza altro = esclusa (chat di gruppo, non proprietario, linea occupata) o risposta rimasta appesa.

Prova contro il Gemini vero, senza WhatsApp (voce di macOS a tempo reale): con il proprietario saluto, 17 × 23, affido col
risultato riferito, interruzione, saluto finale; per conto, Jarvis che chiama «mamma», si presenta come assistente e
lascia l'esito col messaggio di lei. ~1,5 min, ~0,05 $; registrazioni in `target/voce-prova/<prova>/`:

```sh
cargo test --release --test voce -- --ignored --nocapture
```

## Limiti noti

- Chiamate: provate contro Gemini con voce sintetica; i pacchetti Opus che un telefono può mandare al posto di MLOW il
  ponte non li decodifica (`opus_non_decodificato` nel registro della chiamata: se compare, va aggiunto libopus). Una
  chiamata alla volta; niente video (una videochiamata si prende solo a voce).

Finestre di microsecondi o millisecondi in cui un riavvio (SIGKILL compreso) può ancora lasciare un doppione o un buco;
non sono coperte.

- Risposta in streaming: il messaggio cresciuto in chat e poi chiuso non ha una chiave in `outbox_once`; un riavvio fra
  la modifica finale e la chiusura del turno la rifà come messaggio nuovo accanto a quello già modificato.
- `guasto_detto`: la nota si scrive prima del messaggio di ripiego (`failure_fallback`); un riavvio in mezzo lascia il
  proprietario senza l'avviso del guasto.
- Giro in più rifatto: la riga di `bg_rounds` si cancella dopo la risposta dell'agente; un riavvio in mezzo rifà il giro con
  lo stesso testo (Topics lo riconosce dalla chiave, un altro canale chiede due volte).
- Conferma di Topics: la domanda girata in chat (`conferma:<id>`) si accoda senza chiave; un riavvio mentre il turno la
  aspetta la rimanda, e in chat compare due volte. Il «sì» arrivato nel mezzo non trova più la conferma in memoria.

## Retrospettive dei lavori finiti

Per ogni lavoro finito il servizio può far fare una retrospettiva su una **copia** (fork) della chat di Topics da cui è nato. L'originale viene solo letto; la copia si vede in Topics come una chat normale e a fine turno si archivia, senza cancellarla. Spenta di default: senza `retrospectives` in `config.json`, con `enabled: false` o con `chats` vuoto non si scrive, non si chiede e non si copia niente.

```json
"retrospectives": {
  "enabled": true,
  "chats": ["discord:<id chat>", "whatsapp:<jid>"],
  "quietHours": 48,
  "maxPerDay": 5,
  "keepDays": 14,
  "splitHour": 4,
  "model": "",
  "name": "Retrospettiva: {chat}, {date}",
  "decisionMarker": "DA DECIDERE:"
}
```

| Campo | Cosa fa | Default |
|---|---|---|
| `chats` | chat ammesse, `<chat>` o `<canale>:<chat>`; vuoto = nessuna, `*` = tutte | vuoto |
| `guests` | anche i messaggi degli ospiti nel muro, nelle chat ammesse; `*` da solo non li comprende | `false` |
| `guestMark` | aggiunto al nome delle chat sugli ospiti; vuoto = niente | `(ospite)` |
| `guestChars` | caratteri di messaggi (ed esito precedente) che entrano in una domanda sugli ospiti; oltre si toglie il mezzo e restano inizio e fine | 40000 |
| `quietHours` | ore senza messaggi prima di guardare un lavoro finito | 48 |
| `maxPerDay` | retrospettive al giorno in tutto il servizio | 5 |
| `keepDays` | giorni in cui restano le righe del diario (`job_diary`) | 14 |
| `splitHour` | ora locale da cui la giornata prima viene divisa in lavori | 4 |
| `model` | modello che divide la giornata; vuoto = quello di `engine.json`. La retrospettiva gira sul modello della chat | vuoto |
| `tools` | gli unici strumenti della copia, coi nomi del motore nativo; i sotto-agenti restano fuori anche se elencati. Di base la copia legge soltanto: con una shell o con le skill può far partire un agente senza limiti passando per una coda di lavori | `read_file`, `grep`, `glob`, `todo_write`, `list_tasks`, `get_task` |
| `name` | nome della copia, con `{chat}` e `{date}` | sopra |
| `instruction` | cosa si chiede alla copia dopo l'elenco dei lavori; `{marker}` è `decisionMarker` | testo generico |
| `decisionMarker` | una riga della risposta che comincia così chiede una decisione: la copia resta aperta. Vuoto = si archivia sempre | sopra |
| `splitPrompt` | come si divide una giornata; la forma del JSON di risposta non si cambia | testo in `src/retro/config.rs` |

La configurazione si legge all'avvio. I pezzi, in `src/retro/`:

- **Diario** (`diary.rs`): le righe delle chat ammesse, perché i testi dei turni chiusi e degli invii riusciti si svuotano. Le risposte sono tagliate a 500 caratteri.
- **Lavori**: un thread è un lavoro, e gli appartengono anche la domanda scritta nel canale e la risposta breve rimasta lì, se quel turno ha avviato un lavoro che ha aperto il thread. Le righe scritte fuori da un thread, anche in un canale che ha thread, si dividono una volta al giorno (`split.rs`): una risposta con id inventati o messaggi non assegnati si richiede una volta, poi quella giornata resta senza lavori e il registro dice perché (`retro_divisione_scartata`).
- **Quando** (`due.rs`): lavoro finito o abbandonato, nessun lavoro in background, nessuna promessa aperta, `quietHours` di silenzio. Un thread chiuso con ✅ salta solo l'attesa. I lavori fuori dai thread ne hanno una al giorno per conversazione, per tutti quelli pronti. Un lavoro che riprende torna aperto, e il giro dopo riceve l'esito di prima.
- **Il giro** (`run.rs`): uno alla volta, ogni passo su disco prima del successivo (`retro_runs`, che tiene il `session_key` della copia per misurarne il consumo). Una chat al lavoro (409) si ritenta al giro dopo.

**Cosa contiene la copia** (CHAT-FORK-07): solo il testo, da 6 ore prima della prima riga dei suoi lavori a 1 ora dopo l'ultima. Topics la riempie fin dove arriva la finestra del modello: circa 1,8 milioni di caratteri su un modello da un milione di token, 330 mila su uno da 200 mila. Se l'inizio non ci sta, la domanda dice da quale data parte la copia (`retro_runs.history_from`). Un Topics più vecchio ignora questi campi e copia tutto come prima.

**Il blocco degli invii** (`quiet.rs`): le sessioni in `quiet_sessions` possono usare solo i comandi di lettura di un elenco esplicito; tutto il resto esce 77, anche dai comandi compatibili e da quelli che verranno. Il controllo guarda `TOPICS_SESSION_KEY`, che solo il motore nativo di Topics mette nella shell dell'agente: le chat su altri motori non si copiano. In più la copia nasce con pochi strumenti (`tools`, CHAT-FORK-06): quelli predefiniti leggono soltanto, quindi la copia non ha nemmeno una shell da cui lanciare i comandi. Il blocco qui sopra serve a chi aggiunge `bash`. La chat che divide la giornata nasce senza nessuno strumento. Se Topics non conferma l'elenco, la chat si archivia e la domanda non parte: la retrospettiva finisce `failed` con una riga nel registro (`retro_fallita`) e le altre proseguono; la divisione si ritenta più tardi.

**Cosa resta aperto**: con l'elenco predefinito la copia legge i file, anche quelli con dati riservati, e ciò che legge può finire nella sua risposta, che resta in Topics. Il resto vale solo per chi aggiunge strumenti. Con `bash` i due blocchi fermano gli errori, non chi li vuole aggirare: da una shell si può togliere la variabile, scrivere nel database, usare a mano le API di altri servizi o quelle di Topics (aprire una chat senza limite, creare una card), mettere un lavoro in una coda che lancia un agente, passare da un'altra macchina. `skill` può portare alle stesse code; `write_file` ed `edit_file` possono scrivere un file che un altro programma esegue. A questo si oppone solo l'istruzione: guardare indietro, non riprendere i lavori aperti, non cambiare niente altrove.

**Gli ospiti nel muro** (`guest.rs`) girano fuori da Topics, quindi non c'è una chat da copiare. Di base restano fuori, con una riga per chat nel registro (`retro_ospite_escluso`). Con `guests: true` le loro righe entrano nel diario segnate `walled` e seguono le stesse regole, sempre da sole: un thread dove scrivono ospiti e altri diventa due lavori e due retrospettive. Lavori in background e promesse di quel posto fermano entrambe, e `maxPerDay` è uno solo. Al posto della copia si apre una chat senza nessuno strumento, col modello di `engine.json`: riceve il testo del lavoro in un blocco dichiarato come scritto da estranei, che un messaggio non può chiudere. Un `@/percorso` scritto da un ospite resta testo. L'esito sta solo in quella chat e in `retro_runs` (`walled = 1`): non torna sul canale. Resta possibile che un ospite influenzi il giudizio scritto nell'esito: chi lo raccoglie lo tratti come testo di estranei. Una chat limitata non riceve memoria, regole né skill del proprietario (CHAT-FORK-08), quindi il testo di un ospite non può richiamarle.

## `send-to`: invio da un adattatore (lavori a orario di Topics)

`jarvis-channels send-to <canale> <chat> [--thread T] [--key K] [--fuori-turno] [testo]` (testo da stdin se manca).

- `--key K`: una chiave, un messaggio. Richiamato con la stessa chiave (anche dopo un riavvio) non accoda niente, stampa «già in coda» ed esce 0. Usa la stessa tabella `outbox_once` del motore cron (`enqueue_keyed`).
- Rifiuto detto: se le regole d'uscita fermano il messaggio (`no_reply`, `vuoto`, `avviso_tecnico`, `narrazione_inglese`) il comando esce **3**, con «non mandato: <motivo>» su stderr e niente in coda. Destinatario non raggiungibile o file mancante: exit 1 o 2, come prima. Il sostituto di `openclaw message send` resta a 0 sul rifiuto, com'era.
- `--fuori-turno`: l'invio non è di nessun turno (origine `manda:` senza id): ignora `JARVIS_TURN_ID` e non si aggancia all'unico turno aperto del proprietario nella chat. Senza l'opzione il comportamento è quello di sempre.

## Spostare su un'altra macchina

```sh
tools/cutover.sh pack stato.tgz          # qui: ~1 s, ~8 MB, database copiati a caldo
tools/cutover.sh unpack stato.tgz        # là, dopo cargo build --release: ~2 s, servizio acceso
```

`unpack` dice quali token mancano nel Portachiavi. Le chat del proprietario restano in Topics, che si sposta a parte.

## La lease del principale

Con la lease del principale di Topics configurata (`src/primary_lease.rs`, traccia T23 di `nodo-principale-a-mano`), il
servizio apre WhatsApp e Discord, manda messaggi e fa girare i lavori con `host: principale` solo mentre la sua macchina
tiene una lease valida. La legge, non la scrive mai: all'avvio, ogni 10 s, e di nuovo subito prima di ogni invio e di ogni
lavoro. Senza lease aspetta prima di aprire i canali, e li tiene aperti finché restano almeno 30 s di lease, come il
server. Se la perde (scaduta, presa da un'altra macchina, R2 muto oltre la lease) chiude come con un SIGTERM ed esce
**69**, mai 75: su Linux l'unità di `cutover.sh` ha `Restart=always` e ferma solo il 75 (`RestartPreventExitStatus`,
«un altro servizio usa già la cartella»), quindi systemd la rilancia; su macOS il plist ha `KeepAlive` vero e launchd
rilancia a ogni uscita. Il servizio rilanciato aspetta la lease prima di riaprire. Con la lease accesa un invio dura al
più 10 s (sotto il margine di 15): un file che ne vuole di più resta in coda e riprova, non parte oltre la lease.
I lavori del principale passano dalla lease anche dove i canali sono chiusi e quando si lanciano a mano (`cron-run`,
`job-fire`, che aspettano fino a `JC_LEASE_WAIT_SECS`, default 75 s, un rinnovo da cui contare).
`TOPICS_PRIMARY_LEASE_MACHINE_ID` non viaggia con `pack`/`unpack`: nomina questa macchina, e `unpack` tiene quello che
la macchina di arrivo aveva già.

Variabili, le stesse del server di Topics più l'id della macchina: `TOPICS_PRIMARY_LEASE_ENDPOINT` (https),
`TOPICS_PRIMARY_LEASE_BUCKET`, `TOPICS_PRIMARY_LEASE_KEY` (default `primary-lease.json`), `TOPICS_PRIMARY_LEASE_REGION`
(default `auto`), `TOPICS_PRIMARY_LEASE_CREDENTIALS_SECRET` (nome `servizio/uso` di un segreto con
`{"accessKeyId","secretAccessKey"}`) e `TOPICS_PRIMARY_LEASE_MACHINE_ID`. Nessuna impostata: tutto come prima. Alcune sì e
altre no: la macchina non è mai principale. Barra: `cargo test --release --test primary_lease`.

## Tornare a OpenClaw

`tools/cutover.sh rollback`

## Comportamenti da sapere

- `health` a mano, o da un agente svegliato da un altro job (che eredita `JARVIS_CRON_JOB`), dice com'è adesso (exit 1 se c'è un problema) e non tocca l'avviso: lo manda solo il job «Salute dei canali», l'unico che lancia `health`. Vale anche col vecchio nome, `openclaw health`; `openclaw health --json` esce 1, il JSON di OpenClaw qui non c'è. WhatsApp che si sta collegando (un riavvio) conta come scollegato solo dopo 2 minuti.
- La risposta mandata è il testo dopo l'ultimo strumento. La narrazione fra uno strumento e l'altro non parte.
- Un incarico in più a un sottoagente già esistente (`send_to_agent`) è un lavoro suo, dall'ora della chiamata: ha i suoi ⏳ e
  il suo esito. Un sottoagente che chiude il turno con un avanzamento (⏳, turno non completato o tagliato) non è «finito»:
  il lavoro resta aperto finché arriva l'esito vero o l'agente sparisce (allora si dice con la sua ultima frase). Dove la
  chat tace, la riga di ripiego porta l'esito scritto dall'agente, non «finito».
  Un sottoagente che torna ancora dopo che il suo lavoro è chiuso (aspettava lavori suoi) non è perso: per 24 ore
  dall'ultimo risveglio letto, la risposta a ogni risveglio nuovo va nella chat del lavoro (`wake.rs`, `later_turns`;
  registro `esito_dopo_chiusura`). Il 24/12 l'esito delle 21:32 era rimasto in Topics e il proprietario ha aspettato 17 ore.
  Ciò che la chat lancia rispondendo a un risveglio entra nel registro da qualunque risveglio, anche a metà lavoro o dopo la
  chiusura, anche di notte e con NO_REPLY (`wake_launches`, ogni 2 minuti; registro `lanci_da_risveglio`). Prima contava solo
  il risveglio che chiudeva: dal 12 al 26/12, 18 agenti su 47 nati così erano sconosciuti e i loro esiti restavano in Topics.
- Ospiti nel muro (14/12): una riga `MEDIA:` di `jc s` non allega mai niente, nemmeno un file delle cartelle del
  turno: `send` la toglie, l'ospite lo legge e il registro ha `allegato_dal_muro_tolto` (murato: `turn::origin_walled`,
  o le cartelle del turno nell'ambiente dell'invio); nel testo finale di un turno murato resta testo. I file degli ospiti
  partono solo da `jc s --file`, che il ponte controlla e copia. Il prompt dell'ospite non porta lo stato git della
  casa dell'agente (`CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS`, e `GIT_DIR` finto per claude).
- Gruppi col muro: ciò che il muro manda con `jc s` mentre lavora resta trattenuto fino alla fine del suo turno (al più
  30 s). Se il turno passa la richiesta a Jarvis (`PER JARVIS:`) nel gruppo risponde solo il lavoro di Jarvis: del muro
  resta al più l'ultimo messaggio come presa in carico, che parte solo se Jarvis non dice niente in 30 s. Le richieste
  passate mentre Jarvis lavora aspettano e partono insieme.
- Un ospite che manda più messaggi di fila (foto e testo, «Jarvis» e poi la domanda) ha un turno solo: il turno parte
  dopo 15 s di silenzio della stessa persona in quella chat, al più 45 s dopo il primo messaggio. Il proprietario no.
- I profili del muro `wall-<porta>.sb` li toglie il ponte a fine turno; quelli rimasti (ponte morto male) li toglie il
  servizio all'avvio e a ogni turno murato.
- Una conferma di Topics (una mail, una scrittura su Google) arriva nella chat. Un «sì» o un «no» detto da solo dal proprietario la chiude.
- Su Discord si vedono:
  - 👀 (🎯 su Visione) all'arrivo, poi ✅ o ❌;
  - un messaggio di avanzamento con gli ultimi 8 strumenti, che sparisce a fine lavoro.
- Dopo un buco di Discord (`ready` nuovo) si rileggono i canali ammessi dall'ultimo messaggio ricevuto. Si risponde a
  ciò che ha al più 6 ore; il più vecchio, fino a 7 giorni, si conta e basta. Un canale non letto per un errore vero si
  riprova a 15 s, 60 s, 5 e 30 minuti, poi al recupero seguente, che riparte dallo stesso punto anche dopo altro traffico o un
  riavvio a metà. Un canale senza accesso non conta. Ciò che resta fuori è una riga `recupero_incompleto` con
  l'intervallo, che `health` porta nel diario; diventa `recupero_ripreso` se un recupero dopo lo legge.
- Un indirizzo di Discord che non risponde non ferma i messaggi (29/12: 76 s di ritardo su ognuno). L'apertura di un
  collegamento HTTP ha 8 s in tutto, divisi fra gli indirizzi (con cinque, 1,6 s l'uno); quella del gateway 3 s per
  indirizzo. La risposta non ha tetto: una richiesta tagliata e ripetuta scriverebbe due volte. `health` dice quando un
  messaggio Discord è entrato oltre 20 s dopo essere stato scritto; di WhatsApp l'ora di scrittura non si conserva.
- La salute dei canali (`health`, job «salute-canali» ogni 5 minuti) dice una riga quando porta un fatto nuovo: un
  messaggio perso, un turno fallito, un lavoro, una caduta. Una coda ferma (messaggi o turni) resta lo stesso fermo
  finché dentro c'è qualcosa di già visto. La memoria sta in `health.txt`. Al proprietario va solo «WhatsApp scollegato», e
  «WhatsApp di nuovo collegato» al primo giro in cui torna. Coda ferma o fallita, turni fermi o falliti, ospiti senza risposta
  e lavori aperti o senza esito vanno nel diario dell'hub, che ricorda un'ora una riga sparita
  (`JARVIS_CHANNELS_DIARIO` cambia il programma che lo scrive). «Senza esito» è ciò che il tick deve ancora consegnare
  oltre la mezz'ora utile: un lavoro a mano non c'è mai, e di notte un gruppo aspetta le 8 solo se il proprietario dorme (nessun suo messaggio da un'ora, in nessuna chat).

Mappa delle funzioni rispetto a OpenClaw: `docs/parity.md`.
