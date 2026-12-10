# Tracce
- [x] 1.1 Regole pure (`shared/ci-quarantine.ts`, `scripts/ci-quarantine-rules.ts`): ingresso solo da main con instabilità provata, sospetti, uscita a 5 verdi, tetto. Barra: `scripts/ci-quarantine.test.ts`.
- [x] 1.2 Runner unit: fino a 3 tentativi, verdetto PR/main. Barra: i test end-to-end (fixture rotta, PR che non apre, mutazione).
- [x] 1.3 CI: `quarantine-update` solo sul push di main, `quarantine-cap` rosso oltre il tetto, `quarantine-daily.yml` per i verdi di uscita.
- [x] 1.4 Cancelli: dipendenze rosse sulle PR, sospetto su main; route-latency solo sul runner di riferimento.
- [x] 1.5 Board: una card per voce col proprietario e una per l'allarme.
- [x] 1.6 spec-flow: D10b `check-quarantine` generico.
