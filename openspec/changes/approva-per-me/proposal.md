# Approva per me: un revisore risponde al posto della persona sul canale dei permessi

## Perché
Oggi una chat chiede tutto (`ask`), o fa quasi tutto da sé (`auto-apply`, `yolo`). In mezzo manca la modalità che serve davvero: l'agente lavora, e solo ciò che esce dal progetto o non si annulla arriva a una persona. Senza, la persona preme «consenti» senza leggere, che è il modo in cui una domanda di sicurezza smette di essere una domanda.

## Cosa cambia
- **Quarta modalità, «Approva per me» (`review`), ed è il default** di un'installazione nuova. Vive in colonne sue (`topics.permission_policy`, `projects.permission_policy`, `app_settings.default_permission_policy`), perché il CHECK di `autonomy_level` ha tre valori. NULL = segui il livello sopra: chat → progetto → impostazione generale → `review`.
- **Un revisore risponde sul canale dei permessi**: prima regole fisse senza modello (le stesse rifiuti del motore nativo: `rm` fuori cartella, `pkill` con opzioni dopo il pattern, spostare il checkout vivo), poi strumenti di sola lettura e `mcp__topics__*` (tranne `run_command`, giudicato come un Bash), poi un modello economico che legge la richiesta con le regole del progetto in parole semplici e risponde ALLOW, DENY o FLAG. Niente risposta pulita = FLAG, mai un sì.
- **Una segnalata (FLAG)** va alla persona; su una card della board o su un risveglio automatico, dove nessuno può rispondere, diventa un no con il motivo, che l'agente legge.
- **«Consenti sempre in questo progetto»** (`allow_always_project`): una regola che vale per un progetto solo (`project_tool_grants`), stessa forma di pattern di quella globale, solo una persona verificata la concede.
- **Mappatura**: `review` chiede tutto ciò che non è di sola lettura (modalità CLI `default`).

Requisiti in `specs/permission-policy/spec.md` (PERMPOL-01..07); i test in `tests/unit/permission-*.test.ts` e `project-tool-grants.test.ts`.

## Barra
`bun test tests/unit/permission-policy.test.ts tests/unit/permission-reviewer.test.ts tests/unit/permission-review-route.test.ts tests/unit/project-tool-grants.test.ts` esce 0, `bun run check:spec-coverage` esce 0, e ciò che è verde resta verde (`server/routes/permission.test.ts`, `server/lib/tool-grants.test.ts`).

## Fuori
- Il selettore nel client e il pannello «consenti sempre in questo progetto» (card a parte, con l'occhio di Attilio).
- Il revisore non è una barriera di sicurezza: le regole fisse sì, il modello è un filtro che sbaglia verso la persona.

## Da decidere
Niente: nessuna spesa, nessun dato di persone vere, nessuna operazione irreversibile. La migration solo aggiunge colonne e una tabella.
