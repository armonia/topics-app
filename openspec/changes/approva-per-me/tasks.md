# Tracce

- [x] 1.1 **Policy e catena** (PERMPOL-01, PERMPOL-02). `server/lib/permission-policy.ts`, migration `20261223204500-review-permission-policy.sql`.
   Barra: `bun test tests/unit/permission-policy.test.ts`.
- [x] 2.1 **Revisore** (PERMPOL-03, PERMPOL-04). `server/lib/permission-reviewer.ts`.
   Barra: `bun test tests/unit/permission-reviewer.test.ts`.
- [x] 3.1 **Rotta dei permessi** (PERMPOL-05). `server/routes/permission.ts`: verdetto del revisore, segnalata che diventa un no dove nessuno risponde.
   Barra: `bun test tests/unit/permission-review-route.test.ts`.
- [x] 4.1 **Grant di progetto** (PERMPOL-06). `server/lib/tool-grants.ts`, `shared/permission-decision.ts`.
   Barra: `bun test tests/unit/project-tool-grants.test.ts`.
- [x] 5.1 **Mappatura in modalità CLI** (PERMPOL-07). `server/lib/autonomy-mode.ts`.
   Barra: `bun test tests/unit/permission-policy.test.ts -t PERMPOL-07`.
- [ ] 6.1 **Cancelli**. `bun run check:spec-coverage`, `check:migrations`, `check:emdash`, `check:comment-language`, `check:identifier-language`, `check:deadcode` escono 0.
- [ ] 7.1 **Client** (fuori da questa traccia): selettore a quattro modalità e voce «in questo progetto» nel pannello.
