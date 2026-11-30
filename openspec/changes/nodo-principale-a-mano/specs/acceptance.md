# Barra di nodo-principale-a-mano

```bash
openspec validate nodo-principale-a-mano                            # la change si legge (avvisi di lunghezza ammessi, come nelle altre change)
bun run lint:openspec                                               # copertura spec-flow: non scende
bun test server/lib/primary-switch.test.ts server/routes/nodes-primary.test.ts server/routes/machines.primary.test.ts
python3 deploy/cloud-node/test_node_pool.py && python3 deploy/cloud-node/test_model_wire.py
# per T11-T19: il test nominato nella MISURA di ogni requisito MACHINE-15..23
```

Ogni requisito MACHINE-12 e MACHINE-15..23 ha il suo test che lo rivendica (`@covers` nei
`.test.ts`, annotazione `spec` negli `.spec.ts`). Ognuno ha una mutazione sul punto critico, che
è scritta nella sua MISURA e deve far diventare rosso il test.

## Scenario d'insieme (spec-flow, con video)

Passaggio vero Mac → server → Mac, cioè la prova T10 (card 1cc597e2). Durante la prova:
- una card è in volo;
- dal telefono fuori rete parte una chat su un progetto clonato sul principale (MACHINE-15, 16);
- un terminale aperto prima del passaggio riceve l'avviso (MACHINE-21);
- un push di prova arriva a un dispositivo iscritto prima del passaggio.

Dopo il ritorno:
- le righe di `tasks`, `messages` e `topics` sono uguali prima e dopo;
- il pacchetto di ritorno pesa meno di 2 GB (MACHINE-22).

Il video sta in `videos/machines/MACHINE-07.webm`.
