# Politica dei backup del database

Esistono DUE famiglie di copie del DB, con regole opposte sulla scadenza. Non si
confondono: il divieto di scadenza automatica vale per la prima e MAI per la
seconda.

| | Backup PRE-MIGRATION | Snapshot PERIODICO |
|---|---|---|
| Nome | `data/topics.db.bak-pre-<slug>` | `data/backups/topics-AAAA-MM-GG.db.zst` |
| Chi lo crea | una persona, a mano, prima di una migration distruttiva | `scripts/db-snapshot.ts`, ogni notte alle 04:10 |
| Scadenza automatica | **VIETATA**: lo cancella chi ha verificato la migration | **OBBLIGATORIA**: 14 giornalieri piu' 8 lunedi', il resto va nel cestino |
| Come si prova | i due controlli sotto | `bun scripts/backup-restore-check.ts` (restore vero) |

La prima meta' di questo file riguarda i backup pre-migration. Gli snapshot
periodici sono descritti nella sezione «Snapshot periodici» in fondo.

## Backup pre-migration: perche' esiste questa regola

I backup creati a mano prima di una migration vengono dimenticati: nessuno li
cancella, nessuno sa cosa proteggevano, e nel tempo si accumulano sul disco.
Il 18/08 erano presenti due backup stantii per un totale di ~920 MB (task
f0b07ae0). La regola qui sotto chiude il buco.

## Copie a mano nella home

`~/.topics/backups` e `~/.topics/db-backups` raccolgono le copie fatte a mano
prima di una riparazione o di una migration. Il 23/10/2026 tenevano 4,6 GB e
614 MB: quattordici copie intere del DB, la piu' vecchia di otto settimane, con
permessi 0644 (dentro ci sono le conversazioni), perche' la regola «una sola, poi
`trash`» qui sotto parla di `data/` e nessuno guardava queste due cartelle. Vale
la stessa regola, scritta per loro:

- **Una copia per operazione**, e vive 7 giorni. Alla scadenza si guarda se
  l'operazione e' riuscita (i due controlli sotto) e la copia va nel cestino con
  `trash`, mai `rm`.
- **Mai l'unica rete**: la rete di ieri e' lo snapshot giornaliero con la sua copia
  fuori dal disco (sezione «Snapshot periodici»), quindi una copia a mano serve solo
  contro l'operazione che sta per partire.
- **Permessi 0700 sulla cartella e 0600 sui file**: `chmod -R go-rwx` subito dopo
  averla fatta.
- **La misura**: `du -sh ~/.topics/backups ~/.topics/db-backups` sta sotto 1 GB
  in totale e nessun file `.db` e' piu' vecchio di 14 giorni. `bun run report:disk`
  elenca le due cartelle nella sezione «Fuori da git».
- Restano senza scadenza i record piccoli di un recupero (un `recovery.json`, un
  `deployment.json`): non sono copie del DB.

## La convenzione

**Nome**: `data/topics.db.bak-pre-<slug-della-migration>` dove lo slug e'
il nome leggibile della migration (es. `pre-amicizia-090`, `pre-push-device-scope`).

**Quando si crea**: solo prima di eseguire una migration distruttiva o
difficilmente reversibile. Una migration additive (aggiunge una colonna
nullable, crea una tabella) non richiede backup.

**Dove vivono**: nella stessa cartella del DB vivo (`data/`). Non vanno
copiati altrove.

**Quanti se ne tengono**: **uno solo** per migration applicata. Appena la
migration e' confermata andata a buon fine (il DB vivo apre e risponde, la
tabella delle migration registra la migration), il backup va rimosso con
`trash`, non con `rm`.

**Chi li cancella**: chi ha avviato la migration. Non e' un'operazione
automatica: si fa subito dopo aver verificato il successo, non giorni dopo.

## Come si verifica che la migration e' andata a buon fine

Prima di cancellare il backup:

```bash
# 1. Il DB vivo apre e risponde
sqlite3 data/topics.db "SELECT count(*) FROM sqlite_master WHERE type='table';"

# 2. La migration risulta applicata
sqlite3 data/topics.db "SELECT name FROM schema_migrations ORDER BY applied_at DESC LIMIT 5;"
```

Se entrambi i controlli passano, il backup e' eliminabile.

## Se una migration si interrompe

Il runner applica ogni migration in una transazione e la registra soltanto
dopo averne eseguito tutto il SQL. Anche `duplicate column name` interrompe
l'avvio: la colonna puo' esistere in un vecchio DB modificato a mano, mentre
altre colonne, indici o aggiornamenti della stessa migration sono mancanti.
La transazione fallita viene annullata, la migration resta non registrata e
la connessione viene chiusa; un nuovo avvio riprova senza dichiarare successo.
Le migration gia' registrate continuano a essere saltate normalmente.

Conservare il backup e identificare il file indicato nell'errore. Il recupero
richiede una verifica specifica dello schema e dei dati: usare un backup
coerente precedente alla migration, verificando anche i dati scritti dopo lo
snapshot, oppure preparare una correzione mirata su una copia isolata. Se non
esiste un backup verificato, aprire un task di incident. Non aggiungere a mano
la riga al registro e non eliminare colonne per forzare il prossimo avvio.

## Scadenza dei backup pre-migration

Se dopo **7 giorni** un backup e' ancora presente, e' un segnale che nessuno
ha verificato la migration. A quel punto:

1. Verificare manualmente i due controlli sopra.
2. Se la migration e' applicata: cancellare il backup con `trash`.
3. Se la migration NON e' applicata: aprire un task di incident.

Non implementare una scadenza automatica (cron, script) PER QUESTI file: la
verifica prima della cancellazione e' intenzionale e richiede un occhio umano.
Il divieto riguarda i `.bak-pre-*` in `data/` e nient'altro. Gli snapshot
periodici qui sotto scadono da soli, per scelta opposta e altrettanto deliberata:
li cancella un conteggio, perche' nessuno li ha creati per una migration
precisa.

## Come si copia

Non con `cp`: una copia del file mentre il server scrive prende il DB a meta'
di un checkpoint, obbliga a copiare anche il `-wal` a mano, e porta con se' le
pagine libere (il 2026-09-07 il DB vivo ne aveva 28.273, cioe' 116 MB di
niente ripetuti in ognuna delle nove copie trovate in `data/`). SQLite ha il
comando fatto per questo:

```bash
sqlite3 data/topics.db "VACUUM INTO 'data/topics.db.bak-pre-<slug>'"
```

Snapshot consistente anche a server acceso, WAL gia' incluso, freelist a zero:
un solo file, grande quanto i dati e non quanto il file. Verifica:
`sqlite3 'file:data/topics.db.bak-pre-<slug>?mode=ro' 'PRAGMA freelist_count'`
deve dare 0.

Niente `VACUUM` sul DB vivo per «recuperare» quelle pagine: le riusa da solo
(~3.800 al giorno con i nuovi blocchi) e in una settimana la freelist e' a
zero senza fermare il server.

## Cosa fare con i WAL

Ogni backup puo' avere un `-wal` accanto (solo se copiato con `cp`: `VACUUM
INTO` non ne produce). Va trattato come il backup stesso: cancellato insieme,
con `trash`.

## Riferimento

- Task che ha generato questa regola: `f0b07ae0-92cb-4efa-8efd-2f2591dda27b`
- Backup rimossi: `topics.db.bak-pre-amicizia-090` (269 MB, 10/08) e
  `topics.db.bak-pre-push-device-scope` (651 MB, 15/08), entrambi verificati
  prima della rimozione (migration applicate, DB vivo).

## Snapshot periodici

Perche': l'ultimo backup completo era una copia a mano di 8 giorni prima, sullo
stesso disco, e l'unico backup periodico salvava la sola tabella `ui_state`
(`server/services/ui-state-backup.ts`). Il server in dev gira con
`TOPICS_SERVER_WATCH=1`: **creare `server/db/migrations/NNN-*.sql` applica
quella migration al DB vivo in pochi secondi**. Senza uno snapshot di ieri, una
migration di dati sbagliata non ha ritorno.

- **Chi li fa**: `scripts/db-snapshot.ts` (`VACUUM INTO` su un temporaneo,
  compressione zstd, rename atomico), lanciato da launchd alle 04:10. Il plist
  e' un MODELLO (`scripts/launchd/com.armonia.topics-db-snapshot.plist.in`) e
  si installa con `bun scripts/install-db-snapshot.ts`, che riempie i
  segnaposto con i percorsi della macchina: il repo e' pubblico e un plist
  concreto ci scriverebbe dentro home e nome utente (ci e' finito davvero il
  22/10/2026, e la CI non lo vede perche' cerca la home del runner). Legge il percorso del
  DB come lo legge il server (`DATA_DIR` / `TOPICS_DATA_DIR`, altrimenti la
  cartella del repo) e scrive in `<cartella dati>/backups/`.
- **Retention**: gli ultimi 14 snapshot, piu' gli 8 lunedi' piu' vecchi di quella
  finestra. Il resto va nel cestino con `trash`, mai `rm`. La potatura tocca solo
  i file `topics-AAAA-MM-GG.db.zst`: i `.bak-pre-*` e gli altri file di
  `backups/` non li guarda.
- **Prova**: uno snapshot non provato non e' un backup.
  `bun scripts/backup-restore-check.ts` prende il piu' recente, lo decomprime in
  una cartella scratch, esegue `PRAGMA integrity_check`, fa girare `initDatabase`
  sulla copia e confronta le migration registrate con i file in
  `server/db/migrations/`. Esce non-zero anche se la copia piu' recente ha piu'
  di 2 giorni: significa che il lavoro notturno non gira. Il launchd lo esegue
  subito dopo lo snapshot.
- **Fuori dal disco**: la copia fuori dal disco del DB e' automatica.
  `scripts/db-snapshot.ts` dopo la potatura copia lo snapshot del giorno nella
  destinazione di `~/.topics/backup-offsite.json`
  (`{"dest":"utente@host:cartella","wake":"comando facoltativo che sveglia l'host"}`,
  file locale, mai nel repo), in 7 slot che ruotano con il giorno della settimana
  (il remoto tiene 7 giorni senza cancellare nulla), la rilegge e confronta lo
  sha256 prima di scrivere la ricevuta `<dati>/backups/offsite.json`;
  `scripts/backup-restore-check.ts` esce non-zero se la ricevuta manca, e' di un
  altro giorno, non corrisponde piu' al file locale o e' piu' vecchia di 2 giorni;
  la verifica non contatta il remoto (la rilettura avviene al momento della copia).
  Il tempo concesso a ogni trasferimento cresce con lo snapshot (almeno 1 MB al
  secondo, mai meno di dieci minuti); una connessione caduta si ritenta una volta
  e la causa di un fallimento finisce in `<dati>/backups/offsite-failure.json`,
  che la verifica riporta. L'invio va su `<nome>.part` e prende il nome del giorno
  solo dopo la rilettura. Se il nome del giorno manca (rinomina interrotta), si
  prende prima `<nome>.old`; `<nome>.part` solo dopo che `zstd -t` lo ha
  trovato integro. Un `.part` non verificato viene tolto, ma solo se esiste il
  nome del giorno o `.old`; `<dati>/backups/offsite.lock` impedisce che due giri
  lo scrivano insieme.

Nota sulla finestra: un backup pre-migration resta il modo giusto per
proteggere UNA migration distruttiva nota in anticipo (restore immediato, nome
parlante); lo snapshot notturno e' la rete sotto tutto il resto.
