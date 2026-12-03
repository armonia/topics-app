# Tracce

Ognuna ha il suo file in `tracce/` e la sua riga di barra in `specs/acceptance.md`. T1 per prima; T2, T3 e T4 dopo, in parallelo, ciascuna come card sulla board del progetto.

- [x] 1.1 **T1 Avvio misurato e interruttori (Claude Code).** `server/context/startup.ts` legge dal transcript la prima richiesta e la scompone in strati; `GET /api/harness-startup` e `POST /api/harness-startup/switch`; sezione «Avvio delle sessioni» in Sistema › Harness con barra per gruppo, righe per strato e interruttori. Barra: `startup.test.ts`, `harness-startup.test.ts`, `startupView.test.ts`, `system-startup.spec.ts`. File: `tracce/T1-avvio-misurato.md`.
- [ ] 2.1 **T2 Memoria in un sistema solo.** Ruolo per deposito, richiamo da una rotta sola, passaggio di consegne per sessione o card, indice oltre il 60% come problema di Salute, ritiro con archivio dei sistemi che restano fuori. Barra: `roles.test.ts`, `handoff.test.ts`, `index-budget.test.ts`, scenario MEM-01. File: `tracce/T2-memoria-unica.md`.
- [ ] 3.1 **T3 Gli altri harness.** Motore nativo (esatto, da `server/context/assemble.ts`), Codex e jcode dai loro registri di sessione, o la riga che dice cosa manca. Barra: `startup-harnesses.test.ts`. File: `tracce/T3-altri-harness.md`.
- [ ] 4.1 **T4 Strumenti governati da Topics.** Ogni fonte di strumenti in Sistema › Strumenti con peso, uso misurato su 30 giorni e leva (negato, parcheggiato, skill accorciata); la stessa riga in Harness. Barra: `tool-usage.test.ts`, `tool-sources.test.ts`. File: `tracce/T4-strumenti.md`.
