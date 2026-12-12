> **Deciso da Attilio (10/12, 18:32):** nessuna capacità a pagamento, la CI usa solo il nodo Hetzner e il PC Windows. T3 è riscritta su quei due.

# La CI aspetta una macchina, non i test

**Perché.** Misurato il 10/12/2026, 14,3 ore, 311 run, 4898 job eseguiti (`scripts/ci-queue-report.ts`):
- **La coda non si svuota mai.** In media 21,8 runner occupati, al tetto (20 posti GitHub del piano Free e 5 sul nodo permanente). Job in attesa: p50 94, massimo 223.
- **Un job aspetta p50 12,4 min (p90 38) e lavora p50 2,2 min.** Una PR fa 21 job su 5 passaggi in fila (placement, changes, prepare-e2e, e2e, check). Ognuno paga la coda: sul percorso critico ci sono circa 47 min di coda e 5 di esecuzione. Verdetto di una PR: p50 68 min, p90 126. Su main: p50 180 min.
- **macOS muore di fame.** Dalle 14:00, 24 job macOS su 179 sono stati cancellati senza aver mai avuto un runner (`runner_name` vuoto, nessuno step) e diventano un rosso su ogni PR.
- **Chi consuma:** PR di prodotto 54 %, main 22 % (una suite intera per ogni merge, 45 in 14 h), PR della CI 13 %, lotti di integrazione 11 %. Il 45 % delle run PR finite è rosso, e ogni rosso è un'altra run.
- **La selezione dei test c'è già e funziona.** Replay di `scopeE2e` sulle 117 PR del giorno: 18 vanno sulla suite piena (9 per `.github/`, 8 per `package.json`), le altre 99 girano p50 4 spec. Dimensionare sulla durata i runner degli e2e ridotti toglierebbe circa 150 job su 4898 (3 %). Il guasto grosso è la capacità contro la domanda, non la forma dei job.

**Stato dell'arte (perché questa cura).**
- **Tex (dic. 2026), stesso problema con gli agenti:** attesa di un runner 609 s contro 211 di lavoro. La cura è stata: suite costosa una volta, a lotti, sulla punta di main, e runner sempre pronti. L'attesa è scesa da 10 min a 1-2 s. È la nostra T1.
- **Check (2026):** la coda della merge queue è passata da 66 a 27 min togliendo lo stadio seriale, e i test unit da 25 shard a una macchina sola (26 → 5 min). La lezione: ogni passaggio che paga la coda è tempo perso. È la nostra T4.
- **Altinity (ClickHouse) su Hetzner:** runner effimeri autoscalati sulla coda, con riuso del server dentro l'ora pagata e fino a circa 100 job concorrenti. Un runner da 2 vCPU costa 0,022 $/h su Hetzner contro 0,48 $/h su GitHub. Scartata: costa (decisione del 10/12). Da qui resta solo l'idea dei runner che nascono per una run, che il PC ha già.
- **PostHog, xfa, Anthropic:** con gli agenti la CI cresce di 10-25 volte. Tengono quarantena dei test instabili, selezione dei test (xfa salta il 52 % dei minuti sulle PR) e capacità che segue la coda. Qui le prime due ci sono già (T2, `ci-impact.ts`), manca la terza.
- **GitHub merge queue:** risolve «main rosso», non la coda. Ogni PR paga una seconda suite, quindi resta fuori (come in #2954).

**Cosa cambia.**
- **T1, main giudica la punta** (#2954, lane di lobster-api). Le run di main scendono da 34 a 5 in un'ora di merge: −18 % del calcolo totale.
- **T2, quarantena dei rossi instabili o esterni** (#2952, lobster-api). Un rosso che la PR non tocca non blocca e non fa rifare la run.
- **T3, il PC prende le PR quando è libero.** Il 10/12 il PC (20 core, 5 posti: 4 shard e prepare-e2e) non ha girato nessun job. I motivi erano due. Le PR non lo chiedevano. E il broker cercava solo le run «in_progress», mentre con la coda piena GitHub tiene una run «queued» finché un suo job aspetta: 39 run di main hanno chiesto il PC in 48 h e il broker non ne ha vista nessuna (corretto in `ci-pc-broker`, `live_runs`). Intanto prepare-e2e e gli shard di ogni PR aspettavano p50 14 min un posto su GitHub. Ora `e2e placement` gira anche sulle PR dello stesso repo con PC_CI=1 e prenota solo il PC, mai il nodo (`book_node`). I runner del PC nascono per quella run sola, quindi nessuna PR fa la fila dietro un'altra, che era il problema del nodo condiviso (card 8b459c5b). Il broker tiene PC_CI=1 solo se il PC è libero e non sta già servendo una run (`pc_ci_value`): una PR che il PC non può servire non paga il passaggio in più.
- **T4, meno passaggi** (dopo T1-T3, misurati). Se la coda scende, spariscono le prenotazioni `pn-*` del nodo, `light-placement` e la corsia dei rilasci: passaggi in meno sul percorso critico e un diff netto negativo (`ci-permanent-reserve.sh`, `light-placement.sh`). `e2e placement` resta, perché fa la mappa del PC. Il nodo permanente torna alle card.
- **T5, macOS mai bloccante per fame.** I job macOS girano su main e sulle PR che toccano i loro file. Un job macOS che non ha mai avuto un runner si rilancia, non diventa rosso.

**Barra.** `bun run scripts/ci-queue-report.ts --hours 24 --bar` esce 0 su un giorno feriale: attesa di un job p50 ≤ 2 min e p90 ≤ 10, verdetto di una PR p50 ≤ 25 min. È tarata sulla capacità scelta (GitHub gratis, nodo, PC): una coda che si svuota fra una raffica e l'altra, non sempre vuota. Il 10/12 esce 1 (12,4 / 37,7 / 68). Base misurata sulle 24 h fino al 10/12 19:55: 302 run, 4826 job eseguiti, 1376 cancellati prima di avere un runner, attesa p50 12 min e p90 35, esecuzione p50 2,2 min, verdetto PR p50 69 min e p90 123, 72 PR rosse su 147. Ciò che è verde resta verde: gli stessi check obbligatori, nessuna suite tolta da main.

**Fuori.** Capacità a pagamento (decisione di Attilio del 10/12). Agenti che atterrano direttamente su main senza PR (modello Tex): è una scelta di processo, e qui le PR passano dalla board. Merge queue di GitHub. I runner gratis di GitHub restano: PC e nodo prendono l'eccedenza.

## Non ancora specificato

- Quanto scende la domanda dopo T1 e T2: si misura con la barra 24 h dopo il loro merge, e dopo T3 si decide se servono anche T4 e un posto in più sul PC (oggi 5 su 20 core).
