### Requirement: QG-CI-QUARANTINE-02 - Un rosso della merge queue su due PR indipendenti apre una sola cura e non rimanda le card approvate

La CI SHALL leggere i gruppi `merge_group` finiti e riconoscere un test rosso in due gruppi indipendenti: senza PR né commit in comune (le PR impilate non contano) e con un diff che non raggiunge il test. Al secondo SHALL nascere una sola card di cura per test, col log, i runner e, se cade su un solo tipo di runner, detto nella card. Il rosso SHALL restare rosso: nessun retry e nessun risparmio. Una card approvata il cui gruppo porta quel rosso SHALL restare approvata e la sua PR SHALL rientrare in coda quando la cura è su main; una PR il cui diff raggiunge il test SHALL essere giudicata come prima.

#### Scenario: secondo gruppo rosso indipendente
- **WHEN** lo stesso test è rosso in due gruppi senza PR in comune, e nessun diff lo raggiunge
- **THEN** la board apre una sola card di cura e le card colpite restano in review

#### Scenario: PR impilate
- **WHEN** i soli due gruppi rossi stanno uno sopra l'altro
- **THEN** non nasce nessuna card di cura

#### Scenario: la cura è su main
- **WHEN** la card di cura è chiusa
- **THEN** le PR ferme per quel rosso rientrano nella merge queue da sole

> Tests: `scripts/ci-quarantine-queue.test.ts`.
