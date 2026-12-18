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

## Fuori
Messaggi per l'agente (rimandi in review, kickoff, `red-bounce`, ripasso a orario): contengono il commit apposta, è il riferimento di chi deve agire. Gli avanzamenti Discord sono sul ramo a parte.
