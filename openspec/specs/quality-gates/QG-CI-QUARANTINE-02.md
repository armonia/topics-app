### Requirement: QG-CI-QUARANTINE-02 - Un rosso della merge queue su due PR indipendenti apre una sola cura e non rimanda le card approvate

La CI SHALL leggere i gruppi `merge_group` finiti e riconoscere un test rosso in due gruppi indipendenti: senza PR né commit in comune (le PR impilate non contano) e con un diff che non raggiunge il test. Al secondo SHALL nascere una sola card di cura per test, col log, i runner e, se cade su un solo tipo di runner, detto nella card. Il rosso SHALL restare rosso: nessun retry e nessun risparmio. Una card approvata il cui gruppo porta quel rosso SHALL restare approvata e la sua PR SHALL rientrare in coda quando la cura è su main; una PR il cui diff raggiunge il test SHALL essere giudicata come prima.

Un rosso noto SHALL NOT coprire altro: se il gruppo ha anche un job fallito in un passo del codice che non nomina alcun test, la card SHALL essere giudicata come senza rosso noto. L'attesa SHALL scadere dopo 6 ore dall'espulsione: la card è giudicata come le altre e il motivo lo dice; un rosso aperto da più di 6 ore SHALL aprire una card di avviso, senza far diventare rosso il cancello di main. La PR di una card di cura (rosso della coda o di main) SHALL NOT essere trattenuta da un rosso noto. Una cura chiusa SHALL restare chiusa finché il rosso non torna in due gruppi indipendenti successivi alla chiusura: allora la card SHALL riaprirsi una sola volta.

#### Scenario: secondo gruppo rosso indipendente
- **WHEN** lo stesso test è rosso in due gruppi senza PR in comune, e nessun diff lo raggiunge
- **THEN** la board apre una sola card di cura e le card colpite restano in review

#### Scenario: PR impilate
- **WHEN** i soli due gruppi rossi stanno uno sopra l'altro
- **THEN** non nasce nessuna card di cura

#### Scenario: la cura è su main
- **WHEN** la card di cura è chiusa
- **THEN** le PR ferme per quel rosso rientrano nella merge queue da sole

#### Scenario: il typecheck della PR accanto a un rosso noto
- **WHEN** nel gruppo cadono un test già noto e il job del typecheck
- **THEN** la card torna o rientra in coda come se il test non fosse noto

#### Scenario: due cure che si aspettano
- **WHEN** la PR di una cura cade su un altro rosso noto
- **THEN** non resta ferma ad aspettarne la cura

#### Scenario: il rosso ritorna
- **WHEN** la cura è chiusa senza toccare ciò che il test raggiunge e il rosso torna in due gruppi indipendenti
- **THEN** la card di cura si riapre

> Tests: `scripts/ci-quarantine-queue.test.ts`, `native/server-review/parity/ci-phase.test.ts`, `native/server-landing/parity/queue-red.test.ts`.
