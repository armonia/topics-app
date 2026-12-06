# Studio: il motore di Jarvis, leggero e con tutti gli strumenti (03/11)

## Da decidere
1. **Consigliata: Claude Code ufficiale, non modificato, come unico motore per tutte le chat** (proprietario e gruppi), guidato dal servizio Rust con un nucleo di 4 strumenti e tutto il resto a richiesta. È l'unica strada ammessa sull'abbonamento dal 12/11, e misura **4,3k token** per un turno banale contro i 76k di Topics nativo.
2. Alternativa: Topics nativo con una **chiave API** a consumo. Dà il controllo più fine su cache e contesto, ma ogni token si paga a parte.

ok / ok ma 2 no

## Perché adesso
- **Regole Anthropic.** L'accesso OAuth dell'abbonamento serve «ordinary use of Claude Code and other native Anthropic applications». Chi costruisce altro deve usare una chiave API ([legal-and-compliance](https://code.claude.com/docs/en/legal-and-compliance)).
- **Policy in vigore dal 12/11/2026.** Vieta i servizi che «route requests through consumer subscriptions» ([AUP](https://www.anthropic.com/legal/aup)).
- **Topics nativo è fuori da queste regole.** Si presenta come Claude Code con l'OAuth, e nei gruppi fa passare anche i messaggi di altri.
- **Costo misurato.** Un turno banale su Topics nativo costa 76k token: 18,4k di sistema (13,5k sono identità e memoria), 22,7k per i 54 strumenti di Topics, 2,5k per gli strumenti di codice e ~32k non attribuiti.
- **I tool differiti non pesano.** Con 30 tool: 26.448 token se caricati, 471 se differiti (`count_tokens`, misurato oggi).

## Misure di oggi (Claude Code, Sonnet 5.5, effort medium, turno «Rispondi solo: ok»)
| Configurazione | Token | Tempo |
|---|---|---|
| isolato, prompt e tool di serie (com'è ora nei gruppi) | 31.942 | 3,7 s |
| `--tools Bash,Read,Edit,Write` | 6.988 | 4,1 s |
| 4 tool + system prompt nostro | **4.319** | 3,4 s |
| + gateway MCP differito (`ENABLE_TOOL_SEARCH`) | 18.292 | 3,0 s |
| domanda vera sulla board via MCP | 37.848 (2 giri) | 5,0 s, risposta giusta |

I 14k del gateway sono il primo pezzo da tagliare: istruzioni del server e nomi esposti.

## Il progetto
- **Un motore solo, ufficiale.** Il servizio Rust lancia `claude -p --resume <sessione>` per chiave di chat, come oggi fa per i gruppi. Niente binario modificato, niente token presi in mano, niente seconda strada.
- **Nucleo fisso, sempre identico byte per byte, così la cache regge:**
  - `Bash`, `Read`, `Edit`, `Write`;
  - un system prompt nostro con l'identità in sintesi (≤1,5k);
  - una riga per famiglia di strumenti: gmail, board, calendario, Cloudflare, browser, memoria, file da mandare.
- **Tutto il resto a richiesta.**
  - MCP differiti con la ricerca degli strumenti: Topics, gateway e i suoi figli.
  - Le CLI si scoprono da `TOOLS.md` e `--help`. Costano 0 finché non servono, e secondo [Scalekit](https://scalekit.com/blog/mcp-vs-cli-use) sono 10-32× più economiche degli schemi.
  - Le skill entrano a tre livelli (nome, poi testo, poi file).
  - La memoria si cerca (docs-index :3342), non si incolla.
- **Gruppi.** Stesso motore, più il muro già in uso (hook di group-guard e profilo seatbelt) e nessun MCP. Un percorso solo invece di due.
- **Durata.** La coda, i ritentativi e la consegna restano nel servizio Rust (già fatto). Un riavvio di Topics non tocca più le chat.
- **Visibilità.** Le chat restano sessioni di Claude Code sul disco. Topics le può mostrare (rotta `adopt-claude`) senza esserne il motore.
- **Fuori:** un motore agentico riscritto in Rust. Oggi nessuna libreria Rust dà insieme ricerca degli strumenti, compaction e il formato Anthropic: codex-rs non parla Anthropic, goose è un'app intera, rig è pre-1.0 e senza compaction ([ricerca](https://github.com/0xPlaygrounds/rig)). E sull'abbonamento non risolverebbe le regole.

## Barra (si scrive una volta, si esegue sempre uguale)
- turno banale a freddo **≤ 6k token**; a caldo **≤ 1,5k non in cache** (campo `usage` del JSON di Claude);
- tempo del turno banale **p50 ≤ 4 s** su 10 giri;
- **raggiungibilità: 20 compiti, uno per strumento** (mail, board, calendario, Cloudflare, browser, memoria, file, WhatsApp di un altro, ricerca web…), **≥ 19 riusciti**. Diventa `tests/strumenti.rs`, da lanciare a mano perché usa il modello;
- muro: `security` resta bloccato in un gruppo; `acceptance.rs`, `engine.rs`, `compat.rs` verdi;
- servizio ≤ 50 MB, nessun processo di Claude vivo a riposo;
- ciò che è verde resta verde.

## Tracce
1. Gateway snello: istruzioni corte e strumenti differiti (−14k). Barra: turno banale col gateway ≤ 6k.
2. Il motore dei turni passa tutto su Claude Code col nucleo; Topics nativo esce dal percorso. Barra: le misure sopra e `acceptance.rs`.
3. Identità in sintesi più catalogo delle famiglie; SOUL, USER e MEMORY si leggono a richiesta.
4. `tests/strumenti.rs` con i 20 compiti.
5. Chat visibili in Topics da sessione di Claude Code (sola lettura).

## Non ancora specificato
- Se un processo di Claude tenuto caldo per le chat attive (stream-json, chiuso dopo 10 minuti) vale i 200-300 MB che costa: si misura dopo la traccia 2.
