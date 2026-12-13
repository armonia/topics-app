# T3 Gli altri harness

Requisito: CTX-START-03. Barra: `bun test server/context/startup-harnesses.test.ts` + la riga «altri harness» in STARTUP-01.

- **Motore nativo di Topics**: gli strati li assembla Topics (`server/context/assemble.ts`, `server/agents/persona.ts`, l'elenco degli strumenti del turno): misura esatta dei caratteri per strato, token dal conteggio che il motore già registra per il turno. Uno strato per persona (base, regole, agente), strumenti, memoria, envelope.
- **Codex**: le sessioni registrate (`<codex home>/sessions/**/rollout-*.jsonl`) portano le istruzioni e il primo turno; i token dalla prima riga di consumo. Stesso modello a strati.
- **jcode**: se i registri di sessione portano la richiesta, come Codex; altrimenti la riga dice «manca la richiesta registrata» e dove si accende.
- Stesso componente di T1 con un selettore dell'harness; gli interruttori compaiono solo dove l'harness ha una leva documentata (per Codex e jcode al primo giro: nessuna, solo misura).
- Le contraddizioni fra regole già trovate dal controllo esistente si mostrano accanto allo strato del file da cui vengono.
