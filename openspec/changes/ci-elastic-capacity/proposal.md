## Da decidere

1. **Capacità elastica su Hetzner per i job in coda, con tetto di spesa 40 €/mese (consigliata).** Quando un job resta in coda, un controllore accende un server cx43 (8 vCPU, 0,0256 €/h, 2 runner) e lo spegne dopo 10 minuti senza job. Il modello è quello di testflows/github-hetzner-runners, in produzione da Altinity con circa 100 job concorrenti. Stima dalle misure del 10/12: oltre i posti gratis di GitHub servono fino a 20 runner per circa 10 ore al giorno, cioè circa 77 €/mese IVA inclusa (più l'IPv4, circa 0,5 € per server al mese) senza le altre leve. Dopo T1 e T2 la stima scende sotto i 40 €, ma va misurata. Il tetto è duro: raggiunto il tetto, il controllore non accende più niente e i job tornano alla coda di oggi.
   Alternativa: un secondo cx53 fisso dedicato alla CI, 29,49 €/mese, circa 6 posti in più, nessun codice nuovo, ma non regge le punte (p90 174 job in coda). Alternativa: Ubicloud a 0,00125 $/min, nessuna macchina da tenere, circa 150 €/mese.

«ok» = la consigliata · «ok ma 1 no» = nessuna spesa: si fanno solo T1, T2 e T5 e la coda resta legata alle punte.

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
- **Altinity (ClickHouse) su Hetzner:** runner effimeri autoscalati sulla coda, con riuso del server dentro l'ora pagata e fino a circa 100 job concorrenti. Un runner da 2 vCPU costa 0,022 $/h su Hetzner contro 0,48 $/h su GitHub. È la nostra T3.
- **PostHog, xfa, Anthropic:** con gli agenti la CI cresce di 10-25 volte. Tengono quarantena dei test instabili, selezione dei test (xfa salta il 52 % dei minuti sulle PR) e capacità che segue la coda. Qui le prime due ci sono già (T2, `ci-impact.ts`), manca la terza.
- **GitHub merge queue:** risolve «main rosso», non la coda. Ogni PR paga una seconda suite, quindi resta fuori (come in #2954).

**Cosa cambia.**
- **T1, main giudica la punta** (#2954, lane di lobster-api). Le run di main scendono da 34 a 5 in un'ora di merge: −18 % del calcolo totale.
- **T2, quarantena dei rossi instabili o esterni** (#2952, lobster-api). Un rosso che la PR non tocca non blocca e non fa rifare la run.
- **T3, capacità che segue la coda** (scelta 1). Controllore sul nodo permanente con polling a ETag (come ci-governor), runner JIT effimeri su cx43 creati da uno snapshot già pronto, riuso dentro l'ora, spegnimento dopo 10 min senza job, tetto in € letto dall'API Hetzner con avviso. Le PR da fork non arrivano mai su macchine nostre (regola di oggi, invariata).
- **T4, meno passaggi** (dopo T3). Con posti sempre liberi spariscono prenotazioni ed etichette `pn-*`, `light-placement`, il job `e2e placement` e la corsia dei rilasci: tre passaggi in meno sul percorso critico e un diff netto negativo (`ci-permanent-reserve.sh`, `hcloud-runner.yml`, `light-placement.sh`). Il nodo permanente torna alle card.
- **T5, macOS mai bloccante per fame.** I job macOS girano su main e sulle PR che toccano i loro file. Un job macOS che non ha mai avuto un runner si rilancia, non diventa rosso.

**Barra.** `bun run scripts/ci-queue-report.ts --hours 24 --bar` esce 0 su un giorno feriale: attesa di un job p50 ≤ 1 min e p90 ≤ 3, verdetto di una PR p50 ≤ 15 min. Il 10/12 esce 1 (12,4 / 37,7 / 68). Spesa Hetzner del progetto CI ≤ tetto, letta dall'API. Ciò che è verde resta verde: gli stessi check obbligatori, nessuna suite tolta da main.

**Fuori.** Agenti che atterrano direttamente su main senza PR (modello Tex): è una scelta di processo, e qui le PR passano dalla board. Merge queue di GitHub. Spostare i runner gratis di GitHub: restano la prima scelta, la capacità elastica copre solo l'eccedenza.

## Non ancora specificato

- Quanto scende la domanda dopo T1 e T2: si misura con la barra 24 h dopo il loro merge, prima di dimensionare il tetto di T3.
