# Barra di nodo-principale-a-mano

```bash
openspec validate nodo-principale-a-mano                            # la change si legge (avvisi di lunghezza ammessi, come nelle altre change)
bun run lint:openspec                                               # copertura spec-flow: non scende
bun test server/lib/primary-switch.test.ts server/routes/nodes-primary.test.ts server/routes/machines.primary.test.ts
python3 deploy/cloud-node/test_node_pool.py && python3 deploy/cloud-node/test_model_wire.py
# per T11-T19: il test nominato nella MISURA di ogni requisito MACHINE-15..23
```

Ogni requisito MACHINE-12, MACHINE-15..23, MACHINE-25 e MACHINE-26 ha il suo test che lo rivendica (`@covers` nei
`.test.ts`, annotazione `spec` negli `.spec.ts`). Ognuno ha una mutazione sul punto critico, che
è scritta nella sua MISURA e deve far diventare rosso il test.

## Scenario d'insieme (spec-flow, con video)

Il passaggio vero e definitivo Mac → server (T10), poi 24 ore a Mac spento. Durante il passaggio:
- una card è in volo;
- dal telefono fuori rete parte una chat su un progetto clonato sul server (MACHINE-15, 16);
- un terminale aperto prima del passaggio riceve l'avviso (MACHINE-21);
- un push di prova arriva a un dispositivo iscritto prima del passaggio.

Nelle 24 ore a Mac spento:
- 0 card perse;
- brief e Punto arrivano su WhatsApp dal server;
- `jc cron-list` sul server mostra i suoi cron eseguiti;
- sotto 1 blocco del loop all'ora oltre 2 s (MACHINE-25);
- un `kill -STOP` del server viene riavviato entro 6 minuti (MACHINE-18) e riprende a scrivere senza attesa al boot (MACHINE-26);
- su una copia, un server fermato con SIGSTOP mentre il Mac fa `claim` non scrive né invia nulla dopo SIGCONT (MACHINE-26).

Al ritorno del Mac:
- il Mac risulta un nodo e riceve una card con capacità `mac` (MACHINE-20);
- le righe di `tasks`, `messages` e `topics` del server sono coerenti col DB prima del passaggio
  più il lavoro fatto dopo.

Emergenza, una volta, su una copia: `primary claim` sul Mac da R2, perdita misurata in secondi.

Il video sta in `videos/machines/MACHINE-07.webm`.
