# La selezione delle prove e2e in coda (GATE-48)

Oggi **osserva soltanto**: ogni gruppo della coda fa girare il tier e2e intero. `scripts/e2e-queue/select.ts`
calcola cosa farebbe girare, `scripts/e2e-queue/observe.ts` registra in `e2e-selection.json` (ramo `ci-state`)
cosa avrebbe saltato. L'interruttore è la variabile del repository `E2E_QUEUE_SELECT`, **non impostata**.

## Condizioni per accenderla

Servono tutte. Nessuna è sostituita dal codice.

| Condizione | Stato al 31/12/2026 |
|---|---|
| Zero difetti veri persi nella verifica sui giri passati | Zero difetti probabili o non decisi persi, ma su sole 4 prove |
| Zero difetti veri persi in osservazione | Nessun dato: l'osservazione parte dopo l'unione |
| Una suite intera dopo l'unione, verde, che apre una card quando va rossa | **Manca**: la notturna è rossa (card 2b035c33) e non apre una card |

Il riassunto dell'osservazione si legge così:

```
bash scripts/ci-state-file.sh get e2e-selection.json /tmp/e2e-selection.json
bun run scripts/e2e-queue/observe.ts summary --state /tmp/e2e-selection.json
```

Con la variabile a `1` il push su main non eredita più il verde della coda e rifà la suite intera.

## Verifica sui giri passati, 17-30/12/2026

Tabella completa, una riga per prova fallita: [e2e-queue-selection-runs.tsv](e2e-queue-selection-runs.tsv).

### Cosa si è letto

- 1.640 giri di CI con evento `merge_group`; 345 con almeno un job `e2e (N)` rosso, 574 job rossi in tutto
  (ogni tentativo conta).
- 882 prove fallite (per job, motore e prova), dal riepilogo `N failed` di ogni processo, tolti i caratteri di controllo.
- 43 job rossi non nominano una prova e 7 registri non ci sono più. 2 di questi 50 stanno in un giro che il
  selettore avrebbe ridotto: non si può dire se avrebbe perso qualcosa.
- Il diff di ogni giro parte dal merge-base fra il gruppo e la punta di main a quell'ora (l'ultimo giro `push`
  precedente): la coda è `HEADGREEN` e un gruppo verde porta su main anche quelli davanti.

### Come si giudica una prova fallita

Nell'ordine, vale la prima che si applica.

| Giudizio | Fonte | Prove |
|---|---|---|
| Instabile | stesso commit, stesso job verde a un tentativo successivo | 0 |
| Instabile | rossa anche in un giro che non ha PR in comune | 362 |
| Instabile | tutte le PR del gruppo sono atterrate senza altri commit dopo il rosso | 104 |
| Difetto probabile | almeno una PR del gruppo ha avuto commit (non di merge) dopo il rosso | 343 |
| Instabile | in un altro giro fallisce e passa al ritento | 7 |
| Non decisa (conta come difetto) | nessuna delle precedenti | 66 |

Limiti: «difetto probabile» è largo, perché una PR ribasata dopo il rosso ci finisce dentro. «Rossa senza PR in
comune» comprende sia le prove instabili sia quelle già rotte su main, che il diff di un gruppo non può indicare.

### Cosa avrebbe perso

| Giudizio | Prove fallite | In giri ridotti | Perse |
|---|---|---|---|
| Instabile | 473 | 4 | 3 |
| Difetto probabile | 343 | 0 | 0 |
| Non decisa | 66 | 0 | 0 |

Le tre perse:

| Giro | Prova | Fonte dell'instabilità |
|---|---|---|
| 49963662634 | `topic-visited-first-frame`, riga arrivata via WS (chromium) | #3819, di sole prove, è atterrata senza altri commit |
| 49978492327 | `hub-off`, desktop con hub su e giù (webkit) | rossa anche nel giro 50536881664 |
| 51739481687 | `sidebar-motion`, archiviare una chat (chromium) | rossa anche nel giro 49953259977 |

La regola che manda a suite intera i contenitori (`components/Layout/`, moduli che ne compongono 8 o più) è
stata scelta guardando questa stessa finestra: lo zero sui difetti non la prova fuori campione. Quello lo fa
l'osservazione.

### Quanto avrebbe saltato

Su 4.706 prove (`playwright test --list`, tier `pr`, al commit di questo ramo; una spec cancellata da allora conta zero).

| | Tutti i 1.640 giri | I 22 ridotti (1,3% dei giri) |
|---|---|---|
| Media | 0,9% | 66,5% |
| Mediana | 0% | 64,8% |
| Caso peggiore per il risparmio | 0% | 56,5% |
| Massimo saltato | 82,2% (3.866 prove) | 82,2% |

Il risparmio è quasi nullo perché quasi ogni gruppo, contando ciò che è in coda davanti, tocca un file del
server, condiviso o di configurazione, che per regola vuol dire suite intera.
