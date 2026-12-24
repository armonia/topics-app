# Sottocard per traccia (rilettura di origin/main 2abade0, 24/12)

Testo pronto da aprire sulla board, una card per blocco. La barra è quella di `tasks.md`, qui riassunta. Stato letto da codice e test, non dalle caselle.

## Fattibili in un container Linux (codice e test)

| Traccia | Esiste su main | Manca | Barra che resta solo dal vivo |
|---|---|---|---|
| T13 Replica fuori dal Mac | stop/start della replica al passaggio (`primary-replica.ts`), salute, claim con `integrity_check` | unità Litestream abilitata al boot, ripristino settimanale con esito, `primary-replica-target.test.ts` | due esiti settimanali verdi da R2 |
| T15 Browser e lavori pesanti | tetto di memoria nella ricetta del nodo | `heavy-placement` e test (MACHINE-19), pesanti delle chat a un nodo | Chromium e WebKit sul server |
| T2 Hub e account | Linux senza `--keychain`/`--shed`, `handoff-accounts`, lock per epoca, test | unità systemd dell'hub | conversione account, 15 cron dal server |
| T6 jarvis-channels su Linux | `systemctl`, `cutover.sh pack/unpack`, test `handoff.rs`, CI | `pack` orario su R2, segreti dal deposito age, «esito incerto» sugli invii | WhatsApp, Discord, chiamata |
| T11 Cartelle per macchina | il nodo trova il progetto dal remote git | percorso per (progetto, macchina), motivo del blocco, test | clone sul server |
| T16 Capacità per macchina | `machine-capabilities.ts`, `requires` nel dispatcher | togliere `MAC_ONLY_PATH`, `requires` sui lavori programmati, controllo segreti prima del passaggio | |
| T19 Chat sui nodi (dopo T11 e T16) | sotto-agenti su un nodo | turno di chat remoto, chiusura se il nodo sparisce, `chat-remote-turn.test.ts` | video |
| T17 Terminali al passaggio | drain di card, chat e lavori | avviso e chiusura dei terminali, `pty-bridge-handover.test.ts`, i 7 test rossi da riverificare | prova di un passaggio |
| T8+T12 App e telefono | menu tray, VAPID nel pacchetto | ingresso TLS, `primary-ingress.test.ts`, app verso un server remoto | macOS, telefono, video |

## Bloccate da accessi che un container non ha

| Traccia | Serve |
|---|---|
| F0.1 Turno vero dal server | accesso al server e un account a token da un anno (`auto-2` o `auto-3`) |
| F0.3 Replica su R2 | il Mac, le chiavi R2, il server |
| T3b Segreti | decisione sulla card b9021874, poi il popolamento sul server |
| T14 parte dal vivo | `deploy/primary/install.sh` sul server, comando di avviso, `gh auth`, `kill -STOP` |
| T21 Governor | terzo giro di 24 h di journal sul server |
| T5 node-pool dal server | installazione sul server (`hetzner-tetto` e `offload-reap` non sono nel repo) |
| T7 Cron per host | i cron e gli script di Jarvis, fuori da questo repo |
