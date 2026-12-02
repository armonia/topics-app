# T1 Avvio misurato e interruttori (Claude Code)

Requisiti: CTX-START-01, CTX-START-02 in `../specs/context/spec.md`. Barra: le righe T1 di `../specs/acceptance.md`.

## Da dove vengono i dati (verificato su Claude Code 2.1.334, app desktop)
Un transcript `<config>/projects/<slug>/<session>.jsonl` (config = `CLAUDE_CONFIG_DIR` o `~/.claude`; riusa `claudeProjectsHome()` di `server/memory/stores.ts`, rendendolo sensibile a `CLAUDE_CONFIG_DIR`) contiene, prima della prima risposta, righe JSON con `type`:
- `api-request-shape` (la prima): `shape.system` (blocchi `{type:'text', text}`), `shape.tools` (`{name, description, input_schema}`; un server MCP è il prefisso `mcp__<server>__`; ignora `DeferredToolPlaceholder`).
- `api-request-blob` (`hash`, `message {role, content[]}`) e `api-request` (`params.model`, `version`, `timestamp`, `tail`: gli hash dei blob in ordine = i messaggi).
- `attachment` con `attachment.type`:
  - `instructions`: `files[] {path, type, content}`; `type` `AutoMem` = indice della memoria, gli altri = istruzioni (una riga per file, etichetta = nome del file più la cartella madre, percorso intero nel dettaglio).
  - `skill_listing`: `content`, `names[]`, `skillCount` (righe «- nome: descrizione»; una skill per riga per gli stati).
  - `deferred_tools_delta`: `addedNames[]` (nomi differiti: un elenco, non strumenti).
  - `agent_listing_delta`: `addedLines[]`. `mcp_instructions_delta`: `addedNames[]`, `addedBlocks[]` (una riga per server).
  - `output_style_instructions`: `style.name`, `style.prompt`.
  - `hook_additional_context`: `hookName`, `content[]`; `hook_success`: `hookEvent`, `command`, `stdout` (solo `SessionStart`: è testo che entra nel contesto). Etichetta = il primo eseguibile del comando (basename), mai l'intero comando.
  - `prompt_snapshot.systemPrompt[]`: le sezioni del prompt di sistema (servono solo per i caratteri del prompt dell'harness).
- La prima riga `type:'assistant'` dopo `api-request`: `message.usage` → totale esatto = `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`.
Leggi i file in streaming e fermati alla prima risposta: i transcript arrivano a GB, la parte che serve sta nelle prime decine di righe (ma una riga può pesare 150 kB).

## Strati e gruppi
Gruppi, in quest'ordine: `harness` (prompt dell'harness: blocchi `system` + i blocchi `<system-reminder>` dei messaggi non attribuiti altrove), `tools` (uno strato per server, `builtin` per gli strumenti senza prefisso, chiave di deny = `mcp__<server>` o il nome dello strumento), `instructions` (un file per strato), `memory` (indice `AutoMem`), `listings` (skill, nomi differiti, tipi di agente, istruzioni MCP per server), `style`, `hooks` (uno per hook), `prompt` (la prima richiesta dell'utente: ciò che resta del primo messaggio utente).
Token per strato: caratteri / rapporto per tipo, misurato sul conteggio vero il 02/12 (caratteri per token): istruzioni e memoria dell'utente 2,15; nomi differiti 2,05; elenchi di skill e agenti 2,75; schemi degli strumenti 2,9; prompt dell'harness, istruzioni MCP e stile 3,1; hook 2,6. Poi riscala tutti gli strati per un unico fattore perché la somma sia il totale esatto, e arrotonda redistribuendo il resto sul più grande. Se il totale manca (sessione senza risposta), mostra la stima e dillo.

## Rotte (`server/routes/harness-startup.ts`, registrata come gli altri router in `server/boot/routers-second.ts`)
- `GET /api/harness-startup?session=<id>` → `{ harness:'claude-code', latest: Startup | null, recent: [{session, at, total}] (ultime 10 con la richiesta), settings: { deny: string[], skillOverrides: Record<string,string> } }`. Senza `session`: la più recente. Cache in memoria per (percorso, mtime).
- `POST /api/harness-startup/switch` `{ deny: string, on: boolean }` oppure `{ skill: string, state: 'on'|'name-only'|'user-invocable-only' }` → valida (deny: `^mcp__[\w.-]+(__[\w.-]+)?$` o un nome di strumento `^[A-Z][A-Za-z]+$`; skill: `^[\w.:-]+$`), copia `settings.json` in `<config>/backups/topics-harness/settings.json.<ISO>.bak`, rilegge il file appena prima di scrivere, cambia SOLO quella voce, scrive su file temporaneo + rename, ritorna `settings`. `on:true` toglie la regola di deny, `on:false` la aggiunge; `state:'on'` toglie la chiave da `skillOverrides`. Un file con JSON non valido = 409 e nessuna scrittura. Chi chiama deve essere l'utente locale (stessa guardia delle altre rotte che scrivono file dell'utente: guarda `memory-stores.ts`).

## UI (`client/src/components/System/SystemStartup.tsx`, dentro `SystemHarness.tsx` sopra «Peso per harness»)
- Intestazione: «Avvio delle sessioni», totale esatto grande, «sessione del <data ora>, <cartella del progetto>», menu per scegliere fra le ultime 10.
- Barra orizzontale divisa per gruppo (colori dai token del design system, legenda con nome e token); sotto, per gruppo, le righe dalla più pesante: etichetta, token (`shortTokens`), percentuale, e l'interruttore dove c'è una leva.
- Strumenti: interruttore acceso/spento per server; uno spento resta in elenco (grigio, «spento, dalla prossima sessione») anche se la sessione misurata non lo aveva.
- Skill: la riga «Elenco delle skill» si apre in una lista con per ogni skill un controllo a tre stati: Intera / Solo nome / Solo comando.
- File di istruzioni e memoria: niente interruttore; «dove si cambia» con il percorso, e per la memoria il link a Sistema › Memorie.
- Nota fissa: «Le modifiche valgono dalla prossima sessione.»
- Logica pura in `startupView.ts` (gruppi, percentuali, ordinamento, stato della skill), testata a parte; testi in `i18n-system-it.ts` e `i18n-system-en.ts`; icone lucide, niente emoji; nessun separatore a riga intera fra le righe (usa spaziatura, come il resto della pagina).

## Test
- `server/context/startup.test.ts` con un transcript finto scritto dal test (righe minime come sopra): una riga per server, una per file, l'indice in `memory`, somma = totale, sessione senza risposta = stima dichiarata, lettura che si ferma alla prima risposta.
- `server/routes/harness-startup.test.ts` con `CLAUDE_CONFIG_DIR=$(mktemp -d)`: deny aggiunta e tolta, skill nei tre stati, ogni altra chiave identica byte per byte, copia di sicurezza presente, JSON non valido = 409 senza scrittura, input non valido = 400.
- `tests/e2e/system-startup.spec.ts`: con le rotte finte di Playwright (`page.route`) come in `tests/e2e/system-page.spec.ts`; STARTUP-01 e STARTUP-02 con video in `videos/system/`.
