# Barra del ciclo di vita senza perdite

Un comando solo, sempre uguale, dalla radice del repo:

```bash
scripts/prova-ciclo-di-vita
```

Fa ogni passaggio su una COPIA e stampa `pezzo · passaggio · perdite`. Exit diverso da zero = una perdita sopra 0, oppure una prova che non è partita. Su questo Mac le prove di jarvis-channels entrano con `PROVA_CICLO_EXTRA` (vedi T6).

Le prove che lancia, una per traccia. Ognuna fallisce sul codice di prima (mutazione nel resoconto della traccia):

| Traccia | Prova | Rosso senza la cura |
|---|---|---|
| T0 server | `bun test tests/integration/ciclo-di-vita.test.ts` | un passaggio lascia un turno, una card, una consegna o un posto fermo |
| T0 contatore | `bun test server/lib/lifecycle-losses.test.ts` | ogni conto ha un caso positivo e uno negativo |
| T0 invio | `bun test server/lib/outbound-mail-reconcile.test.ts server/lib/outbound-mail-ledger.test.ts` | una mail tagliata resta «forse partita» per sempre, oppure parte due volte |
| T1 card | `bun test server/services/task-dispatcher-remote-node-restart.test.ts` | card `starting` resta ferma dopo il boot; card del Mac resta `queued` |
| T2 nodo | `python3 deploy/cloud-node/test_node_pool.py` | il nodo di oggi resta indietro o scende a 1 posto |
| T3 freno | `bun test server/services/wake-breaker.test.ts server/services/task-dispatcher-remote-node.test.ts` + `python3 deploy/windows-node/test_node_prep.py` | PC col battito fresco resta a 0 posti |
| T4 migrazione | `bun test server/agents/persona-migrate.test.ts scripts/migrate-principal-soul.test.ts` | una riga del SOUL sparisce senza errore |
| T5 land | `bun test server/services/task-automerge-carry.test.ts` | file in stage fermano il land; lo stash condiviso viene usato |
| T6 canali | nel repo di jarvis-channels (`tools/jarvis-channels`): prova di `cutover.sh` e test del ripiego | un binario rotto resta in servizio; le regole in RULES.md non arrivano al ripiego |

Restano verdi (si leggono dalla CI della PR sul commit giusto): `bun run typecheck:server`, `bun run gates:fast`, i test di chi importa i file toccati.

Misura in sola lettura sul DB vivo, prima e dopo il land (nel resoconto):

```bash
bun scripts/perdite.ts --db data/topics.db
```
