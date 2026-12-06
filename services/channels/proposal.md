# Strato canali nostro, al posto di OpenClaw

## Perché
OpenClaw pesa 3,3 GB sul Mac. Le prove del 02/11 (`private/handover/motore-agenti/valutazione-2026-11.md`) non hanno trovato un candidato che passi la barra: Hermes si avvicina (stima 450 MB con i canali), ma richiede toppe su funzioni interne e non ritenta gli annunci dei cron. il proprietario ha scelto il nostro il 02/11, con un giro giornaliero sulle novità dei concorrenti (cron OpenClaw `e656b305`).

## Cosa cambia
Un processo Rust separato da Topics, `jarvis-channels`, che fa solo canali:
- **Coda di consegna su SQLite:** ogni messaggio in uscita passa dalle regole d'uscita, poi viene scritto su disco e solo dopo inviato. Tentativi a 30 s, 2, 5, 15 e 30 minuti; dopo un crash si riparte dalla coda.
- **Regole d'uscita:** NO_REPLY, narrazione inglese ed errori in italiano, per le risposte e per gli annunci dei cron.
- **Turni:** ogni messaggio ammesso va a un comando esterno (`JARVIS_TURNO_CMD`: Topics nativo, con la CLI ufficiale di riserva), uno alla volta per chat. Il turno è annotato prima di partire e riparte all'avvio.
- **Cron:** importati da OpenClaw e tutti in pausa finché il proprietario non aggancia. A comando con l'argv originale, con agente tramite il comando dei turni.
- **Canali:** WhatsApp (`whatsapp-rust`), Discord (`serenity`), e un canale finto per la barra. I due veri sono feature di compilazione: il nucleo si prova senza.

## Barra
- `cargo test` esce 0, anche sul PC Windows (i test usano il binario come motore finto, niente `/bin/sh`).
- `tools/barra.py` contro il canale finto esce 0: turno che torna, NO_REPLY e narrazione inglese fermati, turno interrotto ripreso all'avvio, mittente estraneo fermato, canale giù 3 minuti con consegna unica al ritorno, cron che annuncia, cron NO_REPLY fermato, cron in pausa mai partito.
- Picco di memoria sotto 300 MB con WhatsApp e Discord collegati e 68 cron, misurato con `footprint` per almeno 2 ore.
- Ciò che è verde resta verde.

## Fuori
OpenClaw resta acceso, numero e bot veri restano scollegati finché il proprietario non dice «aggancia». L'hub resta suo processo: si spostano in Topics solo le viste (primo pezzo sul ramo `wt/attesa-dall-hub`). Lo spegnimento di OpenClaw arriva dopo 7 giorni senza messaggi persi.

## Deciso da me
Rust (scelta del proprietario, 02/11): `rusqlite` 0.39 perché condivide SQLite con `whatsapp-rust`, `croner`, `serenity` senza cache, `whatsapp-rust` senza `simd` (vuole il compilatore nightly). Il primo nucleo in TypeScript resta in `ts/` come riferimento.

**Rischio:** `whatsapp-rust` dichiara macOS «non qualificato» (lo provano solo su Linux). Si scopre all'aggancio col secondo numero; il ripiego è il canale in TS in `ts/`, già scritto. I muri dei gruppi (group-guard) si portano prima di agganciare un gruppo.

## Non ancora specificato
Come Topics espone un turno a un comando esterno (API locale o CLI): da leggere nel codice di Topics prima di collegare il motore vero.
