### Requirement: GATE-46 — La coda si divide le prove coi tempi suoi e si ferma quando e' gia' rossa

Il piano delle shard e2e SHALL usare, per ogni file, il tempo misurato negli ultimi gruppi della coda riusciti
(`e2e-durations-queue.json` sul ramo `ci-state`), e quello della suite notturna solo per i file mai visti in coda: di
notte girano piu' prove per file, e il 30/12/2026 una spec pesava 1548 s contro i 397 veri e teneva un pezzo da sola.
I tempi SHALL essere scritti dal job `e2e-shadow`, che non decide nessun verdetto, solo dopo un giro con tutte le shard
finite, e SHALL avvicinarsi a meta' strada al valore nuovo, cosi' una macchina lenta non rimescola il piano.
In un gruppo della coda, come su una pull request, una shard e2e SHALL fermarsi quando `unit` o `gates` e' rosso nello
stesso tentativo: il verdetto e' gia' rosso, e chi e' in fila dietro non SHALL aspettare la fine delle prove.

#### Scenario: gruppo rosso su gates
- **GIVEN** un gruppo della coda con `gates` rosso al minuto 10
- **THEN** le shard e2e SHALL fermarsi entro un minuto, rosse, col nome del job da guardare

#### Scenario: push su main
- **THEN** le shard SHALL arrivare in fondo anche con `unit` rosso

#### Scenario: nessun tempo della coda
- **GIVEN** `e2e-durations-queue.json` assente o illeggibile
- **THEN** il piano SHALL usare i tempi della suite notturna
