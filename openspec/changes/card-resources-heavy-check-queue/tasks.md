# Tracce

## T1 Albero per card senza check
- [x] 1.1 Letture per processo senza spawn in `server/lib/proc-resources.ts`.
- [x] 1.2 Attribuzione per cwd e campione unico in `server/services/card-resources.ts`, avviato in `server/boot/governor.ts`.
- [x] 1.3 Il `bun` da ~50 MB identificato (turn host) e misurato; alternative in `design.md`.
- **Barra**: `card-resources.test.ts`, `proc-resources.test.ts`, `bench/card-rest-weight.ts`.

## T2 CPU, disco, rete, costo
- [x] 2.1 Tassi CPU e disco per card, rete per interfaccia, costo per campione nel payload.

## T3 Coda dei check pesanti
- [x] 3.1 Picco per comando registrato da `runReviewChecks`; instradamento con soglia in `server/services/heavy-check-route.ts`, cablato in `tasks-checks-delivery.ts`.
- **Barra**: `heavy-check-route.test.ts`, `tasks.heavy-check-offload.test.ts`.

## T4 Peso visibile
- [x] 4.1 `cardResources` e `heavyCheckQueue` nel payload; chip della card e chip `board-test-queue`.

## T5 Seguiti (card a parte)
- [ ] 5.1 Potare il grafo dei moduli di `turn-host.ts` e rimisurare (alternativa 1).
- [ ] 5.2 Rifare il bench sul Mac (footprint, costo del campione con ~600 processi).
- [ ] 5.3 Offload dei check pesanti ai nodi.
