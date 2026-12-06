# Cosa fa OpenClaw oggi e cosa fa il nostro

Inventario del 02/11 da `openclaw.json` (solo instradamento, nessun segreto) e dai nomi degli strumenti chiamati negli ultimi 14 giorni. Una riga per funzione; «fatto» vuol dire con test.

## Canali e ammissione

| Funzione | OpenClaw | Nostro |
|---|---|---|
| WhatsApp, 1 account | sì | scritto; al taglio riusa la sessione di OpenClaw convertita (`importa-whatsapp`, prova su copia vera: 803 prekey, 1147 mappe lid), niente nuovo abbinamento |
| Discord, **2 bot** (Jarvis e Visione), ognuno coi suoi canali | sì | fatto, chi riceve risponde |
| Telegram (1 chat del proprietario) | sì | fatto; il «pairing» degli sconosciuti diventa elenco chiuso |
| DM solo da elenco (WA 5, Discord 1, Telegram) | sì | fatto (`allow`) |
| Gruppi solo da elenco (WA 9 gruppi, 19 mittenti; Discord 28 canali in 1 server) | sì | fatto (importatore) |
| Allegati in arrivo (14 giorni: 331 immagini, 8 vocali) | sì | fatto sui tre canali: salvati in `media/in` (via dopo 14 giorni), immagini lette dall'agente, vocali trascritti con whisper in locale |
| Allegati in uscita | sì (`--media`) | fatto: `invia --file`, `manda --file`, `message send --media` (solo file locali); immagini come foto, il resto come documento |
| Menzione obbligatoria per gruppo o canale, alias di menzione, altri bot ammessi solo se menzionano | sì | fatto, test |
| Istruzioni di sistema per gruppo o canale (`systemPrompt`) | sì | fatto, test |
| Modello per chat (Opus col proprietario, Sonnet altrove) | sì | fatto, test |
| Associazioni chat → agente (14: `main` e `gtm`/Visione) | sì | fatto, test |
| Nei gruppi parte solo ciò che l'agente manda col suo strumento (`visibleReplies: message_tool`) | sì | fatto, test |

## Uscita

| Funzione | OpenClaw | Nostro |
|---|---|---|
| NO_REPLY, anche in coda a un ragionamento | sì (group-guard) | fatto |
| Narrazione inglese tolta o fermata | sì (group-guard) | fatto |
| Errori tecnici in italiano | sì (errori-italiano) | fatto; un turno fallito si dice a chi ha scritto, non si rilancia da solo (come OpenClaw) |
| Coda durevole con ritentativi fino a 45 minuti | no (perde oltre pochi minuti, bug #184289) | fatto, barra |
| Turno ripreso dopo un crash | parziale | fatto, barra |

## Muri nei turni di gruppo (group-guard)

| Funzione | OpenClaw | Nostro |
|---|---|---|
| File fuori portata (`~/.openclaw`, `~/.claude`, Documenti, Mail, Keychain…) | hook sugli strumenti | fatto: `policy.js` così com'è, come hook PreToolUse (`tools/wall.mjs`), 14 controlli |
| Shell dentro `sandbox-exec` col profilo Seatbelt | sì | fatto |
| Comandi negati (`security`, `gws`, `osascript`…) | sì | fatto |
| Proprietario e persone di fiducia senza muri | sì | fatto (muro spento per proprietario e fiducia) |
| Sottoagenti nati da un gruppo ereditano i muri | sì | i sottoagenti di Claude Code girano con gli stessi hook |
| git e gh via broker nei gruppi | sì | fatto: lo stesso `broker.js` di group-guard, acceso per la durata del turno (`tools/bridge.mjs`), controllo nella barra del motore |

## Motore (strumenti usati in 14 giorni)

| Strumento | Chiamate | Equivalente |
|---|---|---|
| exec, process | 603 | Bash di Claude Code |
| sessions_list, sessions_history, sessions_search, session_status | 120 | fatto: gli strumenti di Topics nativo (`read_chat_messages`, sessioni del gateway), solo fuori dal muro; `session_status` non serve (lo stato è nel turno) |
| memory_search, memory_get | 39 | docs-index :3342 (già indicizza la memoria di OpenClaw), come MCP |
| subagents, sessions_spawn, sessions_yield | 50 | Agent di Claude Code |
| web_fetch | 37 | WebFetch |
| message, conversations_send, conversations_list | 31 | fatto: `jarvis-channels send` (solo la chat del turno) |
| heartbeat_respond | 22 | il battito diventa un cron nostro |
| progress_card | 10 | coperto da `jarvis-channels send` (una riga di stato a 15/45/90 minuti); la card che si aggiorna in un messaggio solo non c'è |
| skills_read, skills_search | 10 | skill di Claude Code dall'hub `~/.agents` |
| Modello principale Muse con riserve Claude | — | scelto: i turni su Muse vanno su Claude Sonnet (resa uguale o migliore, costo sull'abbonamento Claude smistato dall'hub) |
| Memoria lunga e compattazione | — | sessioni di Claude Code con ripresa; compattazione nativa |

## Cron

| Funzione | OpenClaw | Nostro |
|---|---|---|
| 59 job attivi importati, in pausa | — | fatto |
| 20 job consegnano all'«ultima chat» | sì | fatto: chat principale = WhatsApp del proprietario, o `principale` nella configurazione |
| Avviso a cron fallito (`failureAlert`) | sì | fatto: un avviso nella chat principale, non ripetuto finché il job non torna a funzionare |

## Confronto misurato (`tools/confronto.py`, esce 1 se il nostro fa peggio)

| | OpenClaw | Nostro |
|---|---|---|
| Memoria (02/11) | 3,7-3,9 GB, sopra soglia in 142 letture su 1096 dell'ultima settimana | 8-10 MB in ombra |
| Consegne fallite, 14 giorni | 40 su 127 | coda durevole, ritenta fino a 45 minuti |
| Ingressi persi | 1 in coda morta (15 giorni fa), transazioni SQLite bloccate fino a 34 s | nell'ombra: confronto chat per chat |

## Passaggio senza perdite

1. **Ombra, solo Discord:** stesso token, registra cosa avrebbe fatto senza mandare né lanciare turni. WhatsApp sulla stessa sessione e Telegram sullo stesso token non reggono due processi: entrano al taglio.
2. **Taglio:** OpenClaw fermo, copia della sua sessione WhatsApp convertita nello store nostro, il nostro esce dall'ombra. Le sessioni Signal coi singoli contatti non si convertono: la prima risposta di ciascuno le rifà con una ricevuta di riprova, quindi il primo messaggio di ogni chat può arrivare con qualche secondo di ritardo. I messaggi arrivati nel mezzo li recupera la storia del canale (WhatsApp li consegna al dispositivo, Discord si rilegge dall'ultimo id visto).
3. **Ritorno:** se una barra va rossa, si rifà il contrario in un minuto; OpenClaw resta installato 7 giorni.
