### Requirement: GATE-49 - La CI di un evento sta nelle macchine dell'organizzazione

L'organizzazione ha 20 job ospitati insieme (5 macOS). Il picco di job contemporanei di ogni evento, calcolato dai
workflow (`scripts/ci-job-peak.ts`: job che la sua `if:` fa girare, il piu' largo insieme in cui nessuno aspetta
un altro, gambe di matrice comprese sotto `max-parallel`), SHALL restare entro il suo tetto: PR normale 6, PR che tocca
l'interfaccia 8, PR larga 17 (di cui `ci.yml` 10), `merge_group` 18 (di cui `ci.yml` 16), push su `main` gia'
giudicato dalla coda 18, push non giudicato 24, notturna 2. La suite unit SHALL girare in un solo job, `unit`: ogni
job in piu' ricompilerebbe il server di prova per 13-18 minuti (run 53163839972, 01/01/2027). Cio' che nessuno aspetta
(notturna, build e cache del push su `main`) SHALL avere un tetto di posti (`max-parallel`).

Il job della suite SHALL chiamarsi `pr-unit` su una pull request e `unit` altrove, e le guardie della CI di una
pull request SHALL girare in un job loro, `pr-guards`: il rosso «ereditato da main» si decide dal nome del job, quindi
cio' che gira solo su una PR NON SHALL avere il nome di un job di main. `verdict` SHALL essere rosso anche quando un
job che l'evento doveva far girare risulta saltato.

#### Scenario: main rosso per un altro test
- **GIVEN** `unit` rosso su main e una pull request che rompe un test suo
- **THEN** il job rosso della PR si chiama `pr-unit`, e il rosso NON SHALL passare per ereditato

#### Scenario: un controllo mai partito
- **GIVEN** un merge group il cui job `e2e` risulta `skipped`
- **THEN** `verdict` SHALL uscire rosso

#### Scenario: un job in piu' oltre il tetto
- **GIVEN** un workflow modificato che rimette gli shard unit
- **THEN** `scripts/ci-job-peak.test.ts` SHALL diventare rosso

> Test: `scripts/ci-job-peak.test.ts` (i tetti), `scripts/ci-job-names.test.ts` (i nomi) e `scripts/ci-supersede.test.ts` (il verdetto).
