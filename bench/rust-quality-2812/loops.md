# I giri a orologio del Rust (commit d7f28e58)

Appendice al punto 6. La lista grezza di ogni `sleep` dentro un ciclo e di ogni `interval` la dà
`measure/clock.py` (una riga per sito). Qui i giri che durano quanto il processo (o quanto una
connessione), letti a mano: periodo e che cosa fanno quando non c'è niente da fare. Le altre righe
grezze sono attese a termine (un figlio da raccogliere con scadenza, un tentativo da ripetere, un
turno da aspettare): non pesano a server fermo.

Percorsi relativi a `native/`; `app/` = `native/server-app/src/wire/`.

## Server: sotto il secondo e fino a 5 s

| dove | periodo | a vuoto |
|---|---|---|
| app/attention/notices.rs:592 | 200 ms | passa su un thread bloccante, prende il lock, guarda se un timer è scaduto |
| app/chat_api/approvals.rs:179 | 500 ms | confronto in memoria con la prossima scadenza |
| app/system_around/jobs/timers.rs:112 | 500 ms | legge il load e misura il ritardo del ciclo |
| app/people.rs:532 | 1 s | scorre in memoria i codici di accoppiamento |
| server-rs/src/memory.rs:45 | 1 s | chiede a jemalloc di restituire le pagine di tutte le arene |
| app/system_around/jobs/timers.rs:144 | 1,2 s | guarda se il bundle della UI è cambiato e si è fermato |
| app/attention/boot.rs:292 | 2 s | query `tasks JOIN topics` sulle attese esterne, poi ricompone |
| native/server-attention/src/local_waits/service.rs:348 | 2 s | query delle attese locali aperte |
| app/projects.rs:148 | 2 s | niente se nessuno è collegato o non c'è icona da seguire |
| app/fleet/processes/loops.rs:158 | da 2 s | passata sui servizi; senza servizi aspetta un colpo |
| server-terminals/src/live/socket.rs:148 | 2 s **per socket** | query dei diritti del dispositivo |
| server-browser/src/socket/standing.rs:63 | 2 s **per socket** | stessa query (copia) |
| app/agents.rs:159 | 3 s | senza client niente; con un client, una query, poi il canale se è collegato |
| app/fleet/processes/loops.rs:228 | da 4 s a 32 s | riconcilia shell in sfondo e cerca server nei terminali |

## Server: da 5 a 30 s

| dove | periodo | a vuoto |
|---|---|---|
| app/agents_around/remote_children.rs:685 | 5 s | guarda i figli che girano su un nodo |
| server-attention/src/post/waits/service.rs:135 | 5 s | query delle attese di posta |
| server-attention/src/inbox/inbox.rs:339, inbox/rules/engine.rs | 5 s | battito dell'inbox e delle regole |
| server-fleet/src/primary/lease.rs:335 | 5 s | tick del lease del principale |
| app/machine/self_check.rs:160 | 5 s | solo mentre non ha il lease |
| app/dispatcher.rs:174 | 10 s | `reconcile` della bacheca (DB); ogni 55 s pesa le card |
| app/capacity.rs:119 | 10 s | **su macOS lancia 3 processi** (vm_stat, sysctl × 2), poi storia in DB |
| app/metering/money/heat.rs:454 | 10 s | legge la tabella dei processi e scalda/raffredda |
| app/metering/money/machine.rs:396 | 10 s | campiona il governatore, rilegge la quota job dal DB |
| app/system_around/jobs/freezer.rs:580 | 10 s | valuta memoria e swap |
| app/usage.rs:157 | 10 s | legge consumi e processi per il peso delle card |
| app/nodes.rs:97 | 10 s | `tick` dei nodi |
| server-metering/schedule + app/metering/schedule/timers.rs:70 | 15 s | lavori programmati dovuti |
| app/system_around/hub_live.rs:103 | 15 s | solo con un client e da principale |
| app/fleet/processes/loops.rs:274 | 20 s | abbassa la priorità ai processi degli agenti (elenco PID) |

## Server: 30 s e oltre

| dove | periodo | a vuoto |
|---|---|---|
| app/fleet/machines/timers.rs:66 e :80 | 30 s | battito macchine; revoche da ritentare |
| app/metering/schedule/timers.rs:43 | 30 s | risveglio `pmset` dei lavori programmati |
| app/review.rs:2020 | 30 s | spazza le luci dei check rimaste accese |
| app/system_around/jobs/timers.rs:75 | 30 s | keep-awake: legge impostazioni, censisce il lavoro |
| app/remote_agents.rs:598 | 30 s | battito degli agenti remoti |
| app/chat/stale.rs:289 | 30 s | stream muti |
| server-browser/src/service.rs:1096, :1110 | 60 s, 30 s | pulizia pannelli; salva lo stato solo se è successo qualcosa |
| server-review/src/ci/pr_waits.rs:399 | 30 s | attese sulle PR |
| socket e SSE: terminals/live/socket.rs:150, browser/socket/mod.rs:617, hub/transport.rs:101, app/chat_api/turn.rs:326 | 30, 30, 30, 20 s | ping, per connessione |
| app/providers/holds.rs:100 | 90 s | ricontrolla i turni trattenuti |
| app/relay.rs:110, metering/money/machine.rs:351, translation.rs:144, terminals/live/reconcile.rs:232, native-agent/session/provider.rs:519, fleet/nodes/disk_service.rs:372 | 60 s (dischi 2 min) | riallineamenti e parcheggio inattivi |
| server-rs/src/watchdog.rs:85 | un terzo del timeout del gestore servizi | ping al watchdog |
| sweeps: chat/sweeps.rs:226, db.rs:106, review.rs:2037, metering/schedule/timers.rs:31, fleet reaper | 5 min | pane finiti, copia di `ui_state`, anteprime ferme, cron, figli orfani |
| app/attention/digest.rs:339; fleet salute (app/fleet/machines/timers.rs:94) | 5 min | digest se attivo; salute dei nodi |
| 10 min: tasks/reconciler.rs:227, review.rs main watch, notices.rs:611, leftovers.rs:139, chat/sweeps.rs:254, forecast.rs:79, incremental vacuum, landing/sweeps.rs:394/422/462 (10–31 min), bridge claude `startup.rs:252` | 10 min | riconciliazioni, CI di main, pulizie, previsioni, land |
| 15 min e oltre: prefs/connections.rs:157 (15 min), memory watch (1 h), dependency audit (1 h), figli archiviati (1 h), transcript keeper (6 h), censimento orfani (6 h), pulizie media/temp (6 h), db.rs:100 (24 h) | | |

Periodo deciso a runtime (letto il chiamante, non il valore): discord presence
(`jobs/discord.rs:123`), tracker e heartbeat del motore Claude (`session/tracker.rs:970`,
`engine/process.rs:904` 10 s, `engine/settings.rs:51` 4 s, `bridge/client/mod.rs:301` 1 s),
`system-around/processes/bridge.rs:262`, `mcp/held.rs:85`.

## Guscio Tauri, ponti, canali

| dove | periodo | a vuoto |
|---|---|---|
| desktop-tauri/src-tauri/src/browser_win.rs:108, browser_linux.rs:83 | 25 ms | pompa il browser nativo (solo Windows/Linux) |
| src-tauri/src/window_tear_off.rs:345 | 16 ms | solo mentre si trascina |
| src-tauri/src/child_reaper.rs:61 | 500 ms | raccoglie i figli |
| src-tauri/src/sidecar_boot.rs:1544 | 1 s | firma la cartella `public` (stat dei file) |
| src-tauri/src/os_integration.rs:154 | 2 s | manda lo stato del focus alle finestre |
| src-tauri/src/browser_background.rs:228 | 2 s collegato, 15 s no | |
| src-tauri/src/tray_poller.rs:182, :189 | 60 s, 15 s | colonne del tray; nodi |
| src-tauri/src/sidecar_boot.rs:2434 | 60 s | quota |
| pty-bridge/src/bridge.rs:1003, :1086 | 0,2–5 s; 0,5–60 s | orfani e uscita per inattività |
| webrtc-bridge/src/daemon.rs:526 | 30 s | uscita per inattività |
| services/channels: telegram.rs:241, discord.rs:1091, whatsapp.rs:526, cron.rs, main.rs:1184 | long poll; 15 s; 15 s; ≤30–60 s; 5 min | ascolto, salute del socket, cron, battito |
