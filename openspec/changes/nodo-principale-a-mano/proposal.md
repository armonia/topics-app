> **Stato (2026-12-14):** studio rifatto oggi (`studio-2026-12.md`): inventario del codice su main, mappa di ciò che si ferma a Mac spento, stato dell'arte. Il passaggio a mano esiste (`bun run primary switch|claim|reclaim|release`, tray, pre-copia, insieme di lavoro) ma **non è mai stato usato: il server vivo è a epoca 0**. Da oggi il disegno cambia: il principale non viaggia col Mac, **sta fisso sul server**.

## Da decidere

1. **Dove sta il principale: un server suo, cx43 a Helsinki (8 vCPU, 16 GB, 15,99 €/mese lordi, listino Hetzner letto il 14/12).** Il motivo: il nodo permanente oggi ha 0 core liberi per colpa della CI, e il blocco del loop che stiamo curando (#3604, circa 350 all'ora) peggiora proprio col carico. Topics oggi usa circa 0,9 GB di RAM e un DB di 2,2 GB, ma le chat e i turni del principale gli girano accanto. Alternativa a 0 €: il nodo permanente, con la CI chiusa in un tetto di CPU (`CPUQuota`) e Topics davanti (`CPUWeight`), da misurare in F0.4 prima di decidere.
2. **Segreti sul server:** la decisione è già nel Punto (card b9021874), e questa change la segue senza anticiparla. Senza i segreti sul server, a Mac spento canali e cron restano fermi.
3. **Account Claude:** convertire `auto-4` e `auto-5` in token da un anno (`switchboard-token`, un login nel tuo browser per account). Così non c'è nessun refresh conteso fra Mac e server.

«ok» = tutte le consigliate · «ok ma 1 no» = cambio la 1.

# Il principale sta sul server, il Mac è un nodo

**Perché.** Attilio, 14/12: «se spengo il Mac il server deve riprendere tutto, distribuito, che non crasha». Oggi a Mac spento si ferma tutto: board, dispatcher, Jarvis (WhatsApp, Discord, 172 cron attivi), account Claude, coda delle deleghe. Si isola anche il PC, perché raggiunge il principale solo dal tunnel aperto dal Mac. Il passaggio a mano del 17/11 sposta il problema ma non lo toglie: va fatto prima di ogni spegnimento, e un passaggio dimenticato equivale a un Mac morto.

**La scelta (stato dell'arte in `studio-2026-12.md` sez. 4).** Uno scrittore solo, fisso sul server sempre acceso. È il modello di Temporal e di n8n in queue mode: l'orchestratore sta su una macchina che non dorme, e i lavoratori, Mac compreso, prendono il lavoro che sanno fare.
- **Scartato il failover automatico Mac↔server.** Con un portatile che dorme, due principali diventerebbero il caso normale, e servirebbe un terzo votante sempre acceso.
- **Scartati rqlite e dqlite.** Vogliono 3 macchine sempre accese e un altro accesso al DB al posto di `bun:sqlite`.
- **Scartati i DB a più scrittori** (Marmot, cr-sqlite, Turso sync). Perdono scritture o sono fermi o in beta.
- **Scartato LiteFS.** È mantenuto ma ancora in beta, il suo servizio cloud è chiuso da ottobre 2024 e su macOS vuole FUSE.

**Cosa cambia.**
- **Principale fisso sul server** (scelta 1), raggiunto dalla app del Mac e dal telefono (MACHINE-16). Spegnere, aggiornare o portare via il Mac non cambia niente per board, Jarvis, cron e card.
- **Il Mac è un nodo con capacità sue** (MACHINE-20): Promemoria, iMessage, Beeper, iPhone via cavo, cartelle non git, profili browser, schermo. Un lavoro che le chiede aspetta il Mac con il motivo scritto, e riparte quando torna. Questo vale anche per i 25 cron del Mac per natura e i 13 fissati a `host: mac`.
- **Segue il server:** Topics, hub-service e account (un solo titolare dei refresh), jarvis-channels (canali, voce, cron), node-pool, gateway MCP e memoria, il clone della cartella degli script di Jarvis e `~/.topics/agents` con git-crypt, e il tunnel del PC, che lo apre il PC stesso verso il server.
- **Replica fuori dal Mac** (MACHINE-17). Litestream va su R2 o su Hetzner Object Storage, non su iCloud, con una prova di ripristino misurata ogni settimana. La perdita dichiarata è di circa 1 s di scritture.
- **L'epoca vive su R2**, scritta solo con scrittura condizionale (T22, MACHINE-26). Un riavvio del server confronta la sua epoca con quella e riparte subito, senza aspettare Mac e PC che dormono: oggi resterebbe fermo finché tutti i nodi rispondono. Anche jarvis-channels e i cron la leggono (T23), così un server che torna dopo un `claim` non apre un secondo WhatsApp.
- **Se muore il server:** `primary claim` sul Mac dall'ultima replica e dall'ultimo `pack` di jarvis-channels, a mano. È il passaggio del 17/11, che resta come procedura d'emergenza con epoca e fencing già costruiti. Non c'è un subentro automatico: senza un terzo votante sempre acceso sarebbe split brain.
- **Non crasha:**
  - systemd con `Restart=always`;
  - `WatchdogSec` alimentato dall'event loop, così un loop fermo viene riavviato e non solo segnalato;
  - `MemoryHigh` e `MemoryMax`, con un `OOMScoreAdjust` che protegge sshd;
  - un controllo di salute esterno che fa una query vera;
  - ogni mese una prova di guasti su una copia (`kill -9`, disco pieno, rete lenta, ripristino);
  - il governor del dispatcher legge il carico della macchina dove gira. Oggi legge `ps` e la memoria del Mac ogni 10 s, che è la causa dei blocchi di #3604. Il carico del Mac arriverà come quello di ogni nodo (`cpuBusyPercent`).
- **Il Mac offline** (aereo) vede il principale solo quando ha rete. Claude Code, jcode e i file locali funzionano come oggi. Fuori: lavorare sulla board offline e fondere due DB.

**Barra.** Per traccia in `tasks.md`. Quella d'insieme è il passaggio vero e definitivo Mac → server, con video:
- **Durante il passaggio:** una card in volo, un messaggio WhatsApp che arriva al server, un turno su un account Claude fatto dal server e il DB confrontato prima e dopo.
- **Poi 24 ore con il Mac spento**, con almeno un riavvio del server provocato: 0 card perse, nessuna attesa al boot, il brief e il Punto arrivano, i cron fanno il loro giro (`jc cron-list` sul server), il loop resta sotto 1 blocco all'ora oltre 2 s.
- **Infine:** un ripristino da R2 misurato in minuti e `openspec validate nodo-principale-a-mano` che esce 0.

**Fuori.**
- Chiavi API Claude a consumo e crediti sul server: requisito di Attilio del 17/11, invariato.
- Il subentro automatico e la fusione di DB.
- Il PC come principale, perché dorme.
- Nomi, IP e account scritti nel codice.

**Costo.** Circa 195 ore (tracce in `tasks.md`, ±30%, non misurate). Spesa: 15,99 €/mese col server suo, 0 € sul nodo permanente. Le repliche su R2 stanno nei 10 GB gratis, oltre costano 0,015 $/GB.

## Non ancora specificato

- **Account da datacenter:** se l'abbonamento Claude regge da un IP di datacenter. È il primo passo di F0, perché senza questo il disegno non sta in piedi.
- **WhatsApp:** se spostare jarvis-channels con `cutover.sh` tiene collegato il dispositivo WhatsApp senza un nuovo abbinamento.
- **Anteprime per i clienti:** quali delle anteprime oggi servite dal Mac via Tailscale vanno sul server.
