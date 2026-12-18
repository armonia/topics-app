## 1. Piano della flotta
- [x] 1.1 Peso previsto, tipo di lavoro, ordine per urgenza, `planFleetRound` (`server/services/dispatch-fleet-plan.ts`)
- [x] 1.2 Simulazione a 3 macchine e 20 card (`server/services/dispatch-fleet-plan.simulation.test.ts`)

## 2. Dispatcher
- [x] 2.1 Posti di un nodo sul peso previsto della card (`effectiveSlots`, `pickOverflowMachine`)
- [x] 2.2 Tetto del giro per macchina (`overflowCardToFreeSeat`)
- [x] 2.3 Work stealing delle card in Todo messe dal dispatcher (`stealQueued`, `task-dispatcher-claim.ts`)
- [x] 2.4 Work stealing delle corse in coda sul nodo (`task-dispatcher-remote-node.ts`)
- [x] 2.5 Test sul dispatcher vero, rossi sulla base
