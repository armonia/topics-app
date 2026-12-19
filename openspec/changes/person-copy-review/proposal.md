# Testi di sistema per persone, senza hash né id

## Perché
I commenti di sistema sulle card parlavano per chi li ha scritti: «Anteprima IDENTICA (md5 5a175dee)», «corsa 0f7d8323». Una persona non sa cosa farne.

## Cosa cambia
I testi passano da `shared/person-copy.ts` (funzioni pure) e il test `tests/unit/person-copy.test.ts` fallisce se un testo contiene hash esadecimale, path assoluto, ora ISO o nome di tool in backtick. Gli id restano nei campi del commento, non nella frase.

## Inventario e prima → dopo
| Dove | Prima | Dopo |
|---|---|---|
| shared-previews (anteprima doppia) | Anteprima IDENTICA (md5 `5a175dee`) a quella del task `5444ec4d-…` | L'anteprima è la stessa immagine di un'altra card, «titolo» |
| task-dispatcher-remote-node (avvio) | gira sul nodo «X» (corsa `0f7d8323`) | gira sul nodo «X» |
| node-late-comment | arrivato alla corsa nuova `0f7d8323`. | arrivato alla corsa nuova. |
| task-dispatcher-remote-node (copia vecchia) | copia della consegna precedente (corsa `0f7d8323`) | copia della consegna precedente |
| task-dispatcher-remote-node (ramo) | il ramo `topics/x` è stato piantato su `5a175dee` | il ramo è arrivato in questo checkout |
| tasks-land-unmeasured | CI senza verdetto su `5a175dee` | CI senza verdetto sulla consegna |
| tasks-land (rifiuto, riallineo) | … su 5a175dee; misurato `5a175dee` | … sulla consegna |
| tasks-land-proof | Già su main: `5a175dee` lo prova | Il lavoro è già su main |
| stale-checks-note | misurato `5a175dee`, consegna su `0f7d8323` | misurato una versione precedente |
| auto-land | verde sul commit consegnato (`5a175dee`) | verde sulla consegna |
| task-automerge (2 note) | scatto approvato era `5a175dee`; non raggiungibile da `topics/x` | consegna approvata |
| tasks/worktree | topic `a1…` -> `b2…` | l'agente è un altro |
| review-checks (riga nel thread) | verdi su `5a175dee`: `typecheck` | verdi: «typecheck» |

## Secondo giro: notifiche, Punto, attese, errori del nodo
| Dove | Prima | Dopo |
|---|---|---|
| server/services/node-branch-plant.ts:196 (base mancante) | il commit di base `01234567` non è in questo checkout… (fetch del ramo di base) | il punto di partenza della consegna non è in questo checkout… Aggiorna questo repo e riprova |
| node-branch-plant.ts:207 | `git branch: fatal: … /srv/…` | non sono riuscito a creare il ramo della consegna |
| node-branch-plant.ts (bundle, fetch) | git uscito con 128 dopo 0.0 s: stderr con path | il pacchetto del nodo non è valido / il ramo non si è potuto scaricare |
| node-branch-plant.ts (ramo locale, worktree) | commit `ab12cd34`, worktree sporco: `/path/…` | lavoro proprio senza hash; copia di lavoro con modifiche non salvate |
| server/services/tasks/status.ts:1319 (attesa) | …riprovo tra ~15 min | …riprovo tra circa 15 min (stesso testo, ora in person-copy e testato) |
| server/services/tasks/status.ts:241 (attese esaurite) | testo inline | waitedOutNote, testato |
| server/push-triggers.ts:150 (notifica) | L'agent ti sta chiedendo una cosa | L'agente ti sta chiedendo una cosa |
| server/digest/render.ts (Punto) | già senza id: testo fisso e righe da titolo card | coperto dal test (intestazione, rimando, gruppi) |

Il rilevatore ora vede anche hash di sole lettere (`deadbeef`), path a più segmenti (`/srv/runner-1/…`) e qualsiasi nome snake_case o comando in backtick. Il test passa su ogni testo inventariato, notifiche, Punto, attese e errori del nodo compresi.

## Fuori
Messaggi per l'agente (rimandi in review, kickoff, `red-bounce`, ripasso a orario): contengono il commit apposta, è il riferimento di chi deve agire. Gli avanzamenti Discord sono sul ramo a parte.
