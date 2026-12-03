# disk-frugality

## Perché
Il 01/12 il disco di Topics teneva peso che nessuno usa: il GC giudicava 35 worktree su 169 (54 esterni e 36 orfani restavano fermi perché `gcForeign` era `off` di default), 5 card in review tenevano ~3 GB di cartelle il cui ramo era già su main, e `data/backups` aveva 23 copie DB pre-riavvio (9,9 GB) senza scadenza.

## Cosa cambia
1. `DEFAULT_GC_FOREIGN_MODE` passa a `merged`: un worktree esterno si libera solo se pulito, senza nessuno dentro, più vecchio di 24 h e con il contenuto già su main (antenato, copia o contenuto identico: `branchStatusFromRepo`/`headStatusOfCheckout`). Il ramo resta sempre. `off` resta come scelta esplicita.
2. Il piano GC (`GET /api/worktrees/gc/plan`) mostra `reap` sulle voci esterne che il giro rimuoverà, invece di `keep`.
3. Card in `review` con ramo proprio già su main e cartella pulita: `free-checkout` (cartella via, ramo timbrato e conservato). La card non cambia stato e non riceve commenti.
4. `data/backups`: le copie `topics-YYYY-MM-DD-hhmm-pre-<hash>.db[.zst]` seguono la regola di `db-backups` (ultime `TOPICS_BACKUP_KEEP`=3, mai sotto i 7 giorni, nel cestino interno `~/.topics/trash`, svuotato dopo 7 giorni). Gli snapshot giornalieri restano 14+8.
5. `scripts/disk-budget-check.ts --dry-run`: elenca ciò che poterebbe senza toccare niente. Il job launchd resta NON installato.

## Barra
Vedi `specs/acceptance.md`.

## Fuori
Installare i job launchd (lo decide Attilio). Toccare lo stato delle card. Cancellare rami.

## Deciso da me
- Il «merged» riusa il controllo esistente (antenato + copia + contenuto identico), più largo di `git cherry` e già coperto da test: niente secondo criterio.
- Le card in review liberate non ricevono la nota di servizio (la card non si tocca); il ramo viene comunque timbrato sulla card perché resti landabile.
- Le `topics-pre-<hash>-<data>.db` dentro `data/backups` (pre-migrazione) restano fuori: la regola nuova vale solo per i nomi di `topics-riavvio-unico`.

## Non ancora specificato
Se `data/backups` debba avere un tetto in GB nel budget (oggi è solo misurata).
