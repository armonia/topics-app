# SpecFlow ha guidato il Rust: NO

Sul commit `d7f28e58` (`origin/topics/rust-night-2812`) nessun comando di SpecFlow legge un `.rs`. Il Rust ha le prove
in CI (`server-rs.yml:104`), il cricchetto taglia/cloni di Topics (`check:bloat`) e poco altro: niente clippy, fmt, deny, audit.

**La cosa più importante trovata:** il server Rust riscrive l'intera riga del turno a ogni evento di tool
(`native/server-app/src/wire/chat_api/turn/stream.rs:383-428`: «Every call is written»). Il freno che Bun aveva per
questo è stato portato (`server-chat-around/src/block_persist_throttle.rs`) e non lo usa nessuno in produzione.
Il requisito `MEMGROW-01` (`openspec/specs/performance/spec.md:1813`) chiede che un tool non faccia riscrivere la riga intera.

Rifare tutto: `bench/rust-quality-2812/measure/run.sh <cartella vuota>`; grezzi in `raw/`, i giri a orologio in `loops.md`.
Misure prese il 28/12 su Linux a 4 core; rilanciate sullo stesso commit, gli stessi numeri (i tempi di build no).

## Cure fatte dopo lo studio (28/12)
**8, la build del Mac.** Due cause lette nei log. Con la cache trovata, i 47 crate nostri si ricompilavano tutti: su un checkout
nuovo ogni sorgente è più recente degli artefatti (`Swatinem/rust-cache` quegli artefatti li teneva). Le corse da 36 e 44 minuti
non trovavano nessuna cache: in 14 ore le corse di `server-rs.yml` hanno caricato 88,6 GB (75,2 da PR) in una quota di 10 GB
(`raw/8-cache-uploads.tsv`). Ora: `scripts/ci-source-mtimes.py` ridà ai file invariati (stesso oggetto git) la data di prima, il
job arm64 salva `target/` intero a ogni commit (anche del turn host), le PR non salvano più. Prova locale su Linux
(`raw/8-mtimes-local.txt`): stessi sorgenti 408 s → 1 s; un crate foglia modificato 3 crate in 180 s; seconda corsa 1 s.
**Non misurato sul Mac**: il job parte solo da `main` e `topics/rust-port`.
**9, dipendenze e codice morto.** Via 32 dipendenze e 16 elementi mai chiamati, più import e costanti segnalati dal compilatore.
Delle funzioni `pub` mai nominate ne restano 63 (`raw/9-pub-never-named-after.tsv`): 4 le chiama Bun dall'addon, 28 hanno in Bun
una gemella chiamata (`measure/bun_callers.py`), e fra le altre ci sono ganci mai collegati (`human_hold_changed`,
`reconcile_closed_cards`, `stream_done`, `stream_cut`, `record_start`/`on_start`). Non sono codice morto: sono **collegamenti da
verificare** nel server Rust.
**7, un workspace solo**: non fatta, la coda non è scarica (36 PR aperte su `main` toccano `native/` o `server-rs/`).

## 1. I controlli leggono il Rust? — `measure/checks.sh` (righe in `raw/1-checks.txt`)
| sì | |
|---|---|
| `check:bloat` (taglia e cloni ≥20 righe; 63 `.rs` oltre 800 righe già in baseline) | `check-bloat.ts:68` |
| `check:comment-language` solo `desktop-tauri/src-tauri/src`, non `native/` né `server-rs/` | `check-comment-language.ts:55-73` |
| `check:security` (segreti sì; dipendenze solo `bun audit`), `check:nul`, `check:eol`, `check:backup-residue` | `check-security.ts:174`, `check-nul-bytes.ts:29` |

**No:** `check:dup` (`check-dup.ts:31`), `check:deadcode*` (knip, `knip.jsonc`), `check:mutation` (`stryker.config.mjs:22`),
`check:names` (spec-flow `check-names.mjs:235`, `EXT_LANGUAGE` senza `rs`), `check:quality-bar` (`quality-bar.ts`: esiti CI, `server-rs.yml` non è fra questi),
`check:growth` e `check:route-latency` (avviano **Bun**, `start-test-server.sh:281`), `lint`/`lint:server`/`lint:relay` (`lint.ts:27`),
`check:any*` (`check-any-budget.ts:42`), `check:identifier-language` (`:80`), `check:emdash` (`:41`), `check:ui-isolation` (`:66`),
`check:eslint-disable` (`:43`), `check:sleeps` (`:58`), `check:untraced-tests` e `spec-coverage` (solo `.test.ts`, `check-spec-coverage.ts:270`).
Gli altri (UI, landing, e2e, spec, bundle) non guardano sorgenti Rust.

## 2. Clippy — `measure/clippy.sh && python3 agg.py` (57 crate, famiglie richieste)
218 avvisi, 149 in produzione: `redundant_clone` 116, `perf` 24 (11 `result_large_err`), `large_futures` 6 (tutti `server-mcp`),
`suspicious` 3, `correctness` 0, `await_holding_lock` 0 (19 nelle prove). In più 146 di rustc (84 `dead_code`, 46 `unused_imports`).
Unico crate non linto: `services/channels/vendor/serenity` (vendorizzato, esce 101). Il codice solo-macOS non è compilato su Linux.

## 3. Codice morto — `cargo machete .`, `pubs.py`, `machete_verify.py`
38 dipendenze segnalate fuori da `vendor`: **32 si tolgono** (tolte una per una + `cargo check --all-targets`, su Linux), 6 falsi positivi.
`server-mcp` ha 9 crate interni inutili. `pub fn` mai nominate altrove: 78; nominate solo dalle prove: 40 (euristica per nome: candidate);
`pub` usate solo dentro il proprio crate: 2945 su 12406, perciò rustc non le vede morte. `allow(dead_code)`: 109 (54 nel guscio, 33 in `server-native-agent`).

## 4. Cloni — `npx jscpd@5.4.3 --format rust --min-lines 5 --min-tokens 50` sui sorgenti senza prove (`prep.py`)
504 mila righe non vuote: **874 cloni, 1,39%**. Fra crate diversi 413 gruppi, 4333 righe ridondanti. I 15 più grandi: `raw/4-clones.txt`
(primi: 7×10 righe fra `chat-around`, `claude-code`…; 9×7 fra `browser-api`, `chat-api`, `dispatcher`…; 18×4 `context`/`prefs`/`projects`).
jscpd sottostima la ripetizione vera: `fn truthy` è definita **64 volte**, `quiet_skip` e `js_trim` 25, `js_string` 18; 43 file di aiuti `js*.rs`, 5763 righe (`extra.py`).

## 5. Punti caldi — `hot.py` (`git log` dal 07/12, commit × righe)
Tutto il repo: `services/channels/src/turn.rs` 22×4304, `engine.rs` 18×4035, `sidecar_boot.rs` 14×3284, `browser_panes.rs` 5×5985 …
Solo server: `turn-host/src/turn.rs` 12×690, `server-app/src/wire/review.rs` 3×2701, `server-tasks-api/src/routes.rs` 3×1463 …
File `.rs` >800 righe: 103 (95 di produzione). Funzioni di produzione >120 righe: **181** (`channels/voice/call.rs:349` 1077,
`sidecar_boot.rs:1648` 806, `server-tasks/.../status/update.rs:173` 609). Top 20 e 15 funzioni: `raw/5-hot.txt`.

## 6. Carico scritto nel codice — `load.py`, `clock.py`, lettura a mano
- **Scrittura del turno** (sopra): in più ogni 10 pezzi di testo (`stream/handler.rs:127`) e ogni volta si rilegge la riga (`thread/writes.rs:340`).
- Ogni pezzo di testo copia tutto il testo accumulato 3 volte (`stream/handler.rs:104-129`, `turn/stream.rs:227-232`, `prompt/thread/streams.rs:114`).
- `prepare` 445 contro `prepare_cached` 44 (`server-app` 86 a 2). `query_row` 742.
- Query o `execute` dentro un ciclo: 161 siti (`raw/6-load.txt`), molti dentro transazioni di scrittura o migrazioni: da leggere uno a uno.
- Chiamate bloccanti testualmente dentro `async fn`: 178; senza gli involucri `db.read/write/thread` 123 (54 sul disco). Sono candidate, non
  stalli provati: il turno di chat, per esempio, gira già su un thread bloccante (`chat_api/turn.rs:203`).
- Lista chat e bacheca hanno già la via corta (JSON scritto diretto, conteggi a gruppi). History: la cura l'altro ramo, non l'ho rifatta.
- Orologi: a 200 ms `notices.rs:592`; a 2 s attese esterne e locali, più una query **per ogni socket** aperto; a 10 s su macOS 3 processi nuovi.

## 7. Sicurezza del processo — `safety.py`
Il server è in ordine: `unwrap` in produzione 689, di cui 625 in `services/channels` (quasi tutti `lock().unwrap()`, e lì `panic = "abort"`
esclude il lucchetto avvelenato). In `server-rs`, `gate`, `server-*` e `native/src` di `unwrap` di produzione ce n'è **1** (`native-agent/src/guard/js.rs`); gli `expect` letti sono su costanti.
I due `unwrap` su comandi scritti dall'agente (`turn-host/src/rm_guard.rs:534,538`) sono protetti dal `position` che li precede.
`panic!`/`unreachable!`: 25 (11 in `server-app`). `unsafe`: 515, metà nel guscio (FFI macOS). Non misurati i tagli di stringa per byte.

## 8. Compilare — `locks.py`, `cargo build --timings`, `gh api …/actions/runs/{id}/jobs`
Build: `CARGO_PROFILE_RELEASE_LTO=off CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 cargo build --release --locked --manifest-path server-rs/Cargo.toml --timings`, poi `measure/tim.py`.
Mac: `gh api repos/armonia/topics-app/actions/runs/{id}/jobs` sulle corse in `raw/8-mac-build.tsv` (tempi: non ripetibili al secondo).
52 `Cargo.lock` (46 in server+native), nessun workspace committato (la CI se lo genera: `scripts/rust-port/one-workspace.py`).
Versioni doppie: 42 nomi nel solo `server-rs`; 142 fra i 46 lock. 27 crate di `native/` hanno un `[profile]` proprio, ignorato quando li compila `server-rs`.
Mac (`build (macos arm64)`, 12 corse riuscite): passo Build **1024–2931 s** (run 52194474591: 49 min). Qui, 4 core, LTO off e 16 cgu: 10m49;
i 50 crate nostri sono il 64% dei secondi di CPU; `server-app` (91 mila righe) compila da solo per 175 s, poi `server-rs` 41 s.

# GIUDIZIO: dieci cure, per guadagno su costo
Guadagni: **stime**, salvo dove c'è un numero misurato. «1 PR» = sì se non detto.

## Meno carico mentre gira
1. **Freno sulla scrittura del turno** (`turn/stream.rs:383`, riusare `block_persist_throttle.rs`, onorare `_force`). Guadagno: il commento di
   `server/lib/block-persist-throttle.ts` misura ~450 MB scritti per un turno da 127 blocchi senza freno e ~3× la taglia finale col freno;
   qui si scrive una colonna e non due, quindi stimo da centinaia a ~15 MB. Prova: rifare `server/turn-write-cost.test.ts` contro il Rust.
   Rischio medio: un crash perde fino a 15 s; scrittura forzata su domanda all'utente, fine turno e `flush`. 1 PR.
2. **Delta invece di copie intere** (i tre siti del punto 6). Guadagno: su una risposta da 100 KB in 2000 pezzi circa 300 MB di copie in meno.
   Prova: prova che conta i byte copiati o banco sul turno; le prove di stream restano verdi. Rischio basso. 1 PR.
3. **Notifiche a scadenza, non a 200 ms** (`attention/notices.rs:592`: `sleep_until(next_timer)` + `Notify`). Guadagno: −5 risvegli/s e
   −430 mila passaggi su thread al giorno. Prova: contatore dei giri a server fermo. Rischio medio (un avviso in ritardo se manca un `notify`). 1 PR.
4. **Memoria su macOS senza processi** (`server-capacity/src/capacity/memory.rs:110-118`: `host_statistics64`/`sysctl` da libc).
   Guadagno: −3 processi ogni 10 s (~26 mila al giorno). Prova: contatore `record_spawn`; stessi numeri di `vm_stat`. Rischio basso-medio (`unsafe`). 1 PR.
5. **Attese e diritti a evento** (`attention/boot.rs:292`, `local_waits/service.rs:348` a 2 s; `terminals/live/socket.rs:148` e
   `browser/socket/standing.rs:63` per socket). Guadagno: −1 query/s fissa e −0,5 query/s per socket. Prova: query contate a server fermo;
   revoca di un dispositivo che chiude il socket. Rischio medio-alto sulla revoca (sicurezza): tenere un giro lento di riserva. 2 PR.
6. **`prepare_cached` sui giri e sui percorsi di chat** (prima `server-app`, con `set_prepared_statement_cache_capacity`: oggi 16).
   Guadagno: la compilazione dell'SQL a ogni giro, decine di µs l'una: modesto. Prova: `cargo bench`/profilo prima e dopo. Rischio basso. 1 PR.

## Meno codice (e build più corta)
7. **Un workspace solo** (committare quello che `one-workspace.py` genera, un `Cargo.lock`, `[workspace.dependencies]`).
   Guadagno: da 603 a ~459 versioni da compilare e verificare; clippy, machete e deny in un comando. Prova: CI verde, `locks.py`.
   Rischio medio: conflitti sul lock con molti agenti. 1 PR, a flotta ferma.
8. **Build del Mac** (dopo il 7: cache che tenga anche i crate nostri, `cache-workspace-crates`, o `sccache`; poi spezzare `server-app`).
   Guadagno stimato: da 40-50 min a 15-20 quando cambia poco; che oggi la cache non tenga i crate nostri è il comportamento documentato di
   `rust-cache`, **da confermare sul log**. Prova: durata del passo Build. Rischio basso (cache), alto lo spezzare. 2 PR.
9. **Togliere le 32 dipendenze e il morto** (lista in `raw/3-machete-verified.txt`, poi le 78 `pub fn` e `pub` → `pub(crate)`).
   Guadagno: meno archi nel grafo (9 solo in `server-mcp`), qualche migliaio di righe stimate. Prova: `cargo check` su Linux **e macOS**, test.
   Rischio basso. 1 PR per le dipendenze, 1 per il codice.
10. **Un solo proprietario per le funzioni «come JavaScript»** (`truthy`, `js_string`, `js_trim`, `utf16_len`, date: in `server-core/src/js.rs`).
   Guadagno stimato: −2000/3000 righe e niente copie che divergono (D23). Prova: le prove di parità esistenti, più una tabella di casi
   sulle copie **prima** di unirle. Rischio medio: le copie possono già differire. Non 1 PR: una per funzione.

Lo studio sopra è misurato prima delle cure; le modifiche al prodotto sono quelle della sezione «Cure fatte».
