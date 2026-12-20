# Runner governati 1 e 2 nel pool `permanent-light` (GATE-38)

Cosa cambia sul nodo permanente: i runner governati `topics-permanent-node-1` e `-2` portano anche l'etichetta
`permanent-light`, cosi' un job leggero in coda ne sveglia uno quando GitHub e' pieno. I runner 3 e 4 restano solo
per le prenotazioni `pn-*` della merge queue. Gli script della CI (`scripts/light-placement.sh`,
`scripts/ci-permanent-reserve.sh`) valgono da soli appena la PR e' in main: sul nodo serve solo l'etichetta.

## Installazione (dal Mac, dopo il merge)

Nessun riavvio, nessun job toccato: l'API delle etichette aggiorna i runner vivi, quelli in pausa la vedono al risveglio.

```bash
cd ~/Projects/Topics/topics-app && git pull --ff-only
deploy/cloud-node/node-pool permanent-overflow-label     # aggiunge permanent-overflow e permanent-light dove mancano
```

I runner registrati da qui in poi la ricevono da `ci-runners.sh` (`N_GOVERNED_LIGHT=2`).

## Verifica

```bash
gh api 'repos/armonia/topics-app/actions/runners?per_page=100' \
  -q '.runners[] | select(.name|test("permanent-node-[0-9]$")) | "\(.name) \([.labels[].name]|join(","))"'
```

Atteso: `permanent-light` (o `permanent-light-held` se il runner e' prenotato in quel momento) solo su `-1` e `-2`,
mai su `-0`, `-3`, `-4`.

## Ritorno indietro

L'ordine conta: prima le etichette, poi il codice. Se si toglie prima il codice, una prenotazione non sospende piu'
`permanent-light` e un job leggero puo' prendere il runner prenotato.

```bash
R=armonia/topics-app
for n in 1 2; do
  id=$(gh api "repos/$R/actions/runners?per_page=100" -q ".runners[] | select(.name==\"topics-permanent-node-$n\") | .id")
  gh api -X DELETE "repos/$R/actions/runners/$id/labels/permanent-light"      || true
  gh api -X DELETE "repos/$R/actions/runners/$id/labels/permanent-light-held" || true   # se no il rilascio la rimette
done
```

Poi `git revert` della PR via merge queue. Non lanciare `node-pool permanent-ci` né `permanent-overflow-label` fra le
due cose: con il codice di questa PR ancora sul Mac rimettono `permanent-light` ai runner 1 e 2. Dopo il revert, rimanda sul
nodo il `ci-runners.sh` vecchio (`git pull --ff-only` e poi `deploy/cloud-node/node-pool permanent-ci`), cosi' una
nuova registrazione non porta piu' l'etichetta. Un runner registrato nel frattempo la porta dalla registrazione: il
ciclo sopra la toglie anche a lui (il nome e' lo stesso).
