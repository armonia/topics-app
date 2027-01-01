### Requirement: GATE-49 - La CI di un evento sta nelle macchine dell'organizzazione

L'organizzazione ha 20 job ospitati insieme (5 macOS). Il picco di job contemporanei di ogni evento, calcolato dai
workflow (`scripts/ci-job-peak.ts`: job che la sua `if:` fa girare, il piu' largo insieme in cui nessuno aspetta
un altro, gambe di matrice comprese sotto `max-parallel`), SHALL restare entro il suo tetto: PR normale 6, PR che tocca
l'interfaccia 7, PR larga 16 (di cui `ci.yml` 10), `merge_group` 18 (di cui `ci.yml` 16), push su `main` gia'
giudicato dalla coda 15, push non giudicato 22, notturna 2. La suite unit SHALL girare in un solo job, `check`: ogni
job in piu' ricompilerebbe il server di prova per 13-18 minuti (run 53163839972, 01/01/2027). Cio' che nessuno aspetta
(notturna, build e cache del push su `main`) SHALL avere un tetto di posti (`max-parallel`).

Con gli aggregatori tolti, `verdict` SHALL essere rosso anche quando un controllo non e' mai partito: `check` o
`gates` saltati su un albero non gia' giudicato, `gates-2` saltato fuori da una pull request.

#### Scenario: un controllo mai partito
- **GIVEN** una pull request il cui job `check` risulta `skipped` e nessun albero gia' giudicato
- **THEN** `verdict` SHALL uscire rosso

#### Scenario: un job in piu' oltre il tetto
- **GIVEN** un workflow modificato che rimette gli shard unit
- **THEN** `scripts/ci-job-peak.test.ts` SHALL diventare rosso

> Test: `scripts/ci-job-peak.test.ts` (i tetti) e `scripts/ci-supersede.test.ts` (il verdetto).
