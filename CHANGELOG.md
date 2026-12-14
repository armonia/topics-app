# Changelog

_Generato da `bun run changelog` a partire dalla cronologia git su `main`. Non modificare a mano._

## 2.5.129 — 2026-12-14

### Sotto il cofano
- gli ospiti non allegano file del Mac, non leggono i terminali, non lasciano processi né vedono i segreti dell'ambiente (#3565)
- topics/mild-cocoon (#3539)

## 2.5.128 — 2026-12-14

### Sotto il cofano
- la coda dei runner macOS non annulla più process-groups (#3607)
- Sweep idle native-chat checkouts (31 GB on 14/12) (#3613)

## 2.5.127 — 2026-12-14

### Sotto il cofano
- il 403 di packages.microsoft.com non fa più cadere unit (#3597)
- due test instabili della coda curati alla causa (#3598)
- ogni [LAG] dice in quali funzioni JS si è fermato il loop (LOOPLAG-03) (#3604)
- il principale sta fisso sul server, il Mac è un nodo (studio del 14/12) (#3606)

## 2.5.126 — 2026-12-14

### Correzioni
- **board** · un'azione automatica non firma più come persona (#3596)

### Sotto il cofano
- l'archivio delle chat finite non blocca più il loop (query quadratica) (#3599)

## 2.5.125 — 2026-12-14

### Sotto il cofano
- Barra laterale: la chat che lavora tramite un sottoagente lo dice (#3493)

## 2.5.124 — 2026-12-14

### Sotto il cofano
- Il nodo non pubblica i rami delle card specchiate; una corsa nodo ferma da ore torna in coda (#3560)

## 2.5.123 — 2026-12-14

### Sotto il cofano
- Pannelli macchine istantanei: si risponde con l'ultimo dato e si rinfresca dietro (#3569)
- chi aspetta la barra risponde waiting, tetto unico in land-stall.ts, test che cadono se si toglie una condizione (#3540, su main dopo #3535 e #3552) (#3540)
- Il browser non scansiona più tutta la tabella topics a ogni navigazione (#3575)
- topics/novel-dogwood (#3472)
- con la merge queue accesa un e2e-ci non misurato entra in review (#3574)

## 2.5.122 — 2026-12-14

### Correzioni
- **attention** · il test del recupero dopo il riavvio aspetta la fine della lettura, non un tick fortunato (#3519)

### Sotto il cofano
- niente profilo del proprietario agli ospiti, e la prova delle fughe dal Bash murato (#3531)
- La notturna e2e lanciata a mano su un ramo non scrive le durate su ci-state né apre issue (#3529)
- La prova di atterraggio legge tutte le PR unite del ramo, non solo l'ultima (#3530)
- bench-latency restores the suite's storage baseline after clearing it. Cause of the red nightly: an empty localStorage opens the board on the For you preset, which hides the API-seeded cards nobody owns (0 of 50 painted); the wiped tabsPosition was the earlier click timeout. Also check:safe-area-source compares forward-slash paths so it stops failing on Windows (#3542)
- La barra unit ignora nella /tmp vera le voci di un altro utente (#3547)
- un cancello senza il suo strumento non è un rosso del ramo (#3551)
- jc send-to: rifiuta subito un'opzione al posto di canale o chat (id d'esempio neutri) (#3538)
- runGit risponde 127 se la cartella non esiste (spawn_agent 500) (#3533)
- topics/canny-lyre (#3543)
- le draft dei giri vecchi di una card si chiudono davvero (#3556)
- Consegna in review sotto i 30 s: l'hook di push guarda solo ciò che spinge (#3559)
- Una card che torna all'agente riprende il suo ramo, non riparte da main (#3566)
- Server senza blocchi: niente scansione completa delle chat a ogni navigazione, pid letti una volta per giro (#3584)
- topics/lithe-mantle (#3536)
- con origin/main non aggiornabile il ramo non si giudica più (#3535)
- Le domande scritte dal server restano a una persona (#3552)

## 2.5.121 — 2026-12-13

### Sotto il cofano
- Il node-pool riallinea il nodo spostando main, non con la testa staccata (#3525)

## 2.5.120 — 2026-12-13

### Sotto il cofano
- Il land riconosce la PR del ramo già unita con squash quando il main locale è indietro (#3492)
- I test del land provano anche la testa della PR che discende dal commit consegnato e quello spinto dopo il merge (#3495)
- il PC Windows ammesso sulla RAM misurata (MACHINE-34) (#3463)
- niente menzioni @ dei file nei turni degli ospiti (#3494)
- topics/curious-equator (card bf5e04b9) (#3498)
- Nodo Hetzner: il riallineo dichiara lo spostamento al guardiano del checkout di produzione (#3505)
- topics/still-ember (#3150)
- landing-files: test per riportare la mutation sopra la baseline (#3504)
- topics/elegant-verbena (#3480)
- riga di memoria del Mac sul peso misurato delle card (MACHINE-36) (#3478)
- Il land chiude come atterrata la card con la PR della board unita, anche a ramo pari a main o cancellato (#3511)

## 2.5.119 — 2026-12-13

### Sotto il cofano
- harness-sync: toglie da nodo e PC il privato che la configurazione non elenca piu (#3455)
- Prove visive: tolto il visual-proof.json orfano in radice di _visual-proof-auto (#3461)
- topics/timid-obsidian (#3394)
- Prove visive: tolti i visual-proof.json senza immagini di _visual-proof-auto (#3464)
- topics/meadow-reed (#3395)
- Ok a vista: niente blocco per un brief che solo lo nomina, e un «ok» semplice porta al land (#3466)
- topics/youthful-memoir (card 2e686774) (#3474)
- topics/static-scope (#3393)

## 2.5.118 — 2026-12-13

### Sotto il cofano
- il bump di versione aspetta che la coda di merge sia vuota (#3404)
- Revisione a orario: una card con land deciso o in fase CI non è dovuta e un giro già accodato non scrive (#3419)
- browser di Playwright scritti su main e letti ovunque, librerie senza apt-get update (GATE-39) (#3438)
- topics/tranquil-thimble (#3412)
- topics/massive-chalice (#3388)
- topics/mindful-pyre (card de4d4fe0) (#3275)
- il rosso di e2e (0) di una PR carica screenshot ed error-context (#3427)
- Il sì semplice in review con land già deciso non rimanda la card (55a0c2ef) (#3398)
- topics/still-whisker (#3250)
- notOnMain prova anche la testa del ramo riallineato dopo la consegna (#3435)
- Test dei due server: porte pescate al primo avvio e sonda con scadenza, errore che dice se il processo è vivo (#3443)
- notOnMain prova anche la testa del ramo riallineato dopo la consegna (#3451)
- anche la fine di un gruppo della coda fa partire il bump (#3453)

## 2.5.117 — 2026-12-13

### Sotto il cofano
- topics/epic-moat (card d892b8eb) (#3365)
- Revisione a orario: una card con land deciso o in fase CI non è dovuta e un giro già accodato non scrive (#3350)
- pty-bridge: la sonda di avvio rilascia il suo pty; prune ignora spawn-helper orfani (#3354)
- topics/taut-pewter (#3392)
- topics/piercing-estate (#3346)

## 2.5.116 — 2026-12-13

### Correzioni
- **gate-slot** · make the stale-lock reap atomic against other reapers, with regression tests (#3371)

## 2.5.115 — 2026-12-13

### Sotto il cofano
- topics/crested-cocoon (#3378)
- topics/magic-jubilee (card 15e1e4d9) (#3128)
- Pausa di progetto per quota: la causa si legge nel log, sulla card e nell'API, e l'avviso senza destinatari arriva comunque (USAGE-36) (#3333)
- topics/mottled-heron (#3033)
- un cambio voluto alla coda di merge si dichiara (GATE-37) (#3382)

## 2.5.114 — 2026-12-13

### Sotto il cofano
- Consegne dal nodo: il board aspetta il push quanto il push stesso (KANBAN-142) (#3380)

## 2.5.113 — 2026-12-13

### Correzioni
- **chat** · il pannello della domanda resta visibile se la chat è aperta in una finestra (#3368)

### Sotto il cofano
- claude/card-9bffca9a-916d-r9334a (card 9bffca9a) (#3137)
- con GitHub pieno i job leggeri usano i runner 1 e 2 del nodo (GATE-38) (#3359)

## 2.5.112 — 2026-12-13

### Sotto il cofano
- il piano e2e della PR esce dal percorso critico (GATE-37) (#3356)

## 2.5.111 — 2026-12-12

### Sotto il cofano
- a message joined into the running turn hears back right away (#3132)
- la risposta a una mail mandata da una chat torna in quella chat (#3334)

## 2.5.110 — 2026-12-12

### Sotto il cofano
- node-pool: al nodo solo i commit nuovi, non tutta la storia a ogni card (#3326)
- durate shard e baseline mutation sul ramo ci-state, i push del bot non azzerano più la coda di merge (#3323)

## 2.5.109 — 2026-12-12

### Sotto il cofano
- Fase CI: una nota dell'automazione non ferma il land (#3294)
- topics/electric-puzzle (card 918bc437) (#3274)

## 2.5.108 — 2026-12-12

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-12-12 [skip ci]
- topics/western-valley (#3241)
- message send accetta --file e rifiuta le opzioni sconosciute con exit 2 (#3273)
- harness-sync: al PC solo i file cambiati, non intere cartelle a ogni giro (#3268)
- Dividi il test dei due server in sette file indipendenti che girano in parallelo (#3272)
- topics/hidden-sycamore (card 9154db18) (#3238)

## 2.5.107 — 2026-12-12

### Sotto il cofano
- topics/flowing-anvil (card b3dbfef7) (#3260)

## 2.5.106 — 2026-12-12

### Sotto il cofano
- il primo messaggio in un gruppo con un membro nuovo parte (risolto per LID dopo il 400 del server) (#3266)

## 2.5.105 — 2026-12-12

### Sotto il cofano
- Test daemon-idle-get: attende il file di stato invece di correre contro l'avvio (#3234)

## 2.5.104 — 2026-12-12

### Sotto il cofano
- Card vuote in review dopo errori del provider: tornano in coda ed evitano il provider fallito (#3253)

## 2.5.103 — 2026-12-12

### Sotto il cofano
- progetto in una card con sotto-tab Board, freccia a destra, Automazioni/Agenti/Board su una riga (#3026)

## 2.5.102 — 2026-12-12

### Sotto il cofano
- smistamento leggero, conteggi letti davvero e GitHub quando non si leggono (#3233)

## 2.5.101 — 2026-12-12

### Sotto il cofano
- ci-governor: isteresi sul tetto di carico (#3227)

## 2.5.100 — 2026-12-12

### Sotto il cofano
- Spec della CI di stanotte: requisiti GATE-27..34 e change ci-elastic-capacity archiviata (#3228)

## 2.5.99 — 2026-12-12

### Sotto il cofano
- le PR mettono i job leggeri su GitHub quando ha posto, tauri fuori dal verdict della PR (#3216)

## 2.5.98 — 2026-12-12

### Sotto il cofano
- prepare-e2e saltato sulla PR non rende più «senza esito» la gamba e2e-ci (#3223)
- niente job leggeri sul nodo al tetto del governor se GitHub ha posto (#3190)

## 2.5.97 — 2026-12-12

### Sotto il cofano
- sulla PR gli e2e partono subito dal piano di changes, bundle dalla cache per hash degli input (#3202)

## 2.5.96 — 2026-12-12

### Sotto il cofano
- governor e prenotazione: la merge queue non aspetta il carico del nodo (#3195)

## 2.5.95 — 2026-12-12

### Sotto il cofano
- gates leggero sulla PR, budget e lint intero solo in coda (#3192)

## 2.5.94 — 2026-12-12

### Sotto il cofano
- cache del setup, macOS e tauri solo se toccati, un job di qualità sulla PR (#3161)

## 2.5.93 — 2026-12-11

### Sotto il cofano
- run the push-only checks on merge_group too and give gates the parent commit
- write the unit JUnit on merge_group and dispatch too
- Pin the app version in screenshot tests so release bumps stop breaking baselines
- **e2e** · aggiorna durate shard dal nightly del 2026-12-11 [skip ci]
- Regenerate the phone settings baseline with the pinned version
- gates fetches main at depth 2 so a push keeps HEAD^1 for check-names
- le PR non prendono più i runner del nodo che main prenota

## 2.5.92 — 2026-12-11

### Correzioni
- **chat** · la ripresa dopo il budget dei tool eredita il marchio del turno tagliato
- **chat** · tre falle del marchio unattended trovate in revisione
- **chat** · la ripresa dopo il budget si riconosce dal marchio, non dalle parole
- **chat** · la copia di una sonda gratuita entra nella catena dei reinvii

### Sotto il cofano
- Pillola dell'effort: commento senza sigle per il gate dei nomi
- Coda di merge: stato sconosciuto non è mai «niente coda» e lo stato della PR si legge da GitHub
- La build del client sceglie un node adatto a engines.node, non quello del PATH di chi la lancia
- Maschera anteprima: riferimento alla card del bug di cache
- KNOWN dei difetti di layout con i conteggi, raccolti dalla CI
- Conta app-settings.ts nel tetto dei file lunghi dopo il merge di main
- publish.sh senza argomenti pubblica la testa di origin/main, non il main locale (#3108)
- Coda di merge: commenti più corti in ci-evidence per restare sotto il tetto di check-bloat
- Baseline rifatte dalla CI dopo il merge di main
- **chat** · il Retry di una persona di un sollecito porta byPerson
- Test della build: @covers, env a git, build-node.sh da CODE_DIR
- due campi senza anello di focus nelle impostazioni del telefono
- Prove visive della riga composer rifatte sullo slot fisso, con main e PR affiancate a 1440 in LOW e XHIGH
- Coda di merge: l'ultimo stato noto sopravvive al riavvio e una PR unita si verifica dopo il fetch
- Il test della build passa TMPDIR: bun install non scrive nella /tmp vera
- Prova visiva per BellHistoryTools: solo cambio di token, stesso pixel
- il testo finale di un cron parte nella chat del proprietario dopo un jc s --file (solo file, mai AUTOMATION_FAILED) (#3112)
- Maschera solo sulla riga d'anteprima; il title entra nella chiave dei difetti ma non vale come nome
- **chat** · le sonde gratuite del test incontrano l'API giù, come nel boot vero
- Baseline dalla CI con la maschera ristretta alla riga d'anteprima; KNOWN da ricontare con le chiavi nuove
- i bot spingono su main con la chiave di deploy, pronti per la coda di merge
- l'host del push dei bot in una variabile, il controllo delle stringhe d'istanza lo leggeva come un indirizzo
- il gate di rilascio regge anche con il bump marcato e il padre verde misurato
- KNOWN ricontato con il title nella chiave degli anonimi
- publish.sh di un checkout indietro rilancia la versione di origin/main (#3117)
- il push dei bot tracciato a GATE-22 e il tipo dell'env che il typecheck rifiutava
- tipi e copertura dichiarata nel test del push dei bot
- In attesa e Nuova come in main: --fill-subtle per chip e binario, --brand-claude per yolo, niente sfumatura sulla prima riga a riposo; lo scatto di Cerca aspetta i progetti
- Tab del browser di una chat archiviata: non si riapre più da sola
- Tab del browser archiviate: tipi espliciti al posto di any (tetto any-budget)
- push rifiutato (GH013, chiave, auth) diventa rosso, solo il non-fast-forward resta «main moved»; il test verifica che il file della chiave sparisca
- **visual** · la riga anteprima torna confrontata
- una card che esce dal Mac prende prima il nodo, poi Cloud Claude
- Main red: check-names diffs a push against its parent, WebKit growth bench forces a real full GC
- Baseline del telefono per Cerca e In attesa: i fogli uniformi cambiano solo queste due schermate
- Test tab archiviate: tipo del gruppo completo
- Baseline degli schermi rigenerate
- Test tab archiviate: tipo con closedStack
- nome inglese per il caso non-fast-forward
- il turno pesante libera il posto Cloud solo col PC spento; file di test entro il tetto
- Freno ai segnali nel bash del motore nativo: kill/pkill/killall solo sui processi dell'agente
- Scatti visivi solo a pagina ferma: aspetta animazioni e posizioni stabili per 2 frame
- Scatti visivi: documento sempre a scroll zero, il focus di un campo nel foglio lo spostava di 62 px
- Hetzner (Linux) prima del PC in ordine fisso, ssh solo dove la macchina lo dichiara
- Freno ai kill: chiuse command/builtin kill, unset -f e bash -c; tetto per cwd nel workspace a 20
- la riassegnazione col cloud bloccato va a un nodo, quale lo decide l'ordine fisso
- Tab del browser archiviate: il server le scarta in scrittura e la finestra non le riapre dal suo stato locale
- Baseline del telefono per Cerca e In attesa sopra #3127, rigenerate in CI
- il Mac conta ssh come dichiarato, le card tool:ssh non restano ferme
- lo stesso messaggio non arriva più due volte nella chat diretta col proprietario (#3138)
- ink re-measures once on a red, same budget, so a shared-node stall is not a regression

## 2.5.91 — 2026-12-11

### Correzioni
- **ci** · il tetto dell'attach non cresce alla finestra di silenzio, late-scan non scambia un runner carico per un daemon morto
- **processes** · il watchdog nasce prima del trap su TERM, e un leader già finito non fa fallire il lancio
- **ci** · il commento sul tetto in una riga, ai-bridge-client resta sotto le 800 righe
- **chat** · un'uscita della CLI arrivata prima del rewind chiude il turno dopo il rewind, non a metà
- **chat** · la chiusura dopo la coda aspetta anche un rewind partito mentre la coda era in volo
- **mobile** · lo scroll non stringe più le righe sotto il dito
- **mobile** · il long-press si annulla solo se scorre il contenitore della riga
- **ci** · green the two-speed CI branch (types, inherit-verdict needs, blindspot list)
- **release** · portable link rename on Linux CI, git env in release tests, detached deploy spawn allowed
- **ci** · superseded runs cancel themselves, inherited green is untested, late marks settle, skips judged per job
- **ci** · inherited verdict covers every blocking job, proven tip is green, late marks read the tip's own verdict
- **release** · la finestra dell'app segue il bundle della release, niente più «Build più recente pronta» fisso (#3029)
- **ci-evidence** · conditional gh api GETs with ETag so unchanged CI polls cost no REST quota
- **pty-bridge** · identify the bridge by its own socket, not the first pid lsof lists
- **offload** · un solo tokenizer della shell, offload-strip riusa quello del server (#3063)
- **release** · il bundle della finestra segue anche lo switch, non solo il controllo al riavvio (#3036)
- **gate** · safe-area source exempts only the --sat/--sab/--sal/--sar definitions, and scans all of client/
- **chat** · un turno aperto da un risveglio automatico non mette domande a schermo (#3084)
- **command-process** · niente snapshot ps in /tmp quando TMPDIR manca
- **chat** · un turno senza nessuno davanti non aspetta una persona in nessuna forma

### Sotto il cofano
- topics/ruby-kelp (card 9dfee03d) (#2827)
- Header della colonna: via import e prop rimasti senza uso dopo la home senza barra
- Cerca usa il campo del design system, In attesa non resta mai vuota
- Cerca del desktop: campo senza bordo né anello, niente X nativa; spec rinumerata a MOBILE-CHROME-14
- il banco di prova conosce useId, ErrorState non porta più un @knipignore inutile
- il commento non conta più come misura cruda (body-size al posto di 16px)
- Prova visiva per States.tsx: RetryBoundary mostra ErrorState con Riprova alle quattro larghezze
- Card per progetto: una voce di task-sync o una card di chat va sulla board del progetto che il titolo nomina (card 74545db0)
- Header della colonna: via anche l'import di isTauri rimasto senza uso
- Thread Discord di review solo per domande di persona (card c04d8ee8) (#2834)
- La CI misura il risultato combinato prima dell'atterraggio: default della fase CI = before (2676fe40) (#2814)
- gli avvisi sopra la barra galleggiano senza lastra dietro, al passo di 6 della barra
- il box della pausa del progetto dice cosa, perché e quando riparte, con tasti da 44 del design system; test che nessuna vista scorra di lato
- glifo di avviso del design system e attesa per condizione nel test
- il test vede i riquadri che scorrono di lato, pretende che scorra il blocco di codice, misura la fascia senza lastra e il box da 44; card col vetro coprente, via la classe morta
- il test pretende la riga «quando riparte» del box
- GEOM-04 misura la fascia senza fondo, le righe di chip della board sono scorrimenti dichiarati
- le impostazioni si aprono nel menu del profilo, il test le cerca lì
- ⌘, apre il foglio del titolo, il test lo cerca lì
- il tasto Topics usa il Button del design system, che ora accetta un testId
- nessun tetto di posti, tutti gli account in ordine di priorità (#2587)
- topics/boreal-bog (card aa687d31) (#2838)
- Il checkout di produzione resta su main: il motore nativo rifiuta i cambi di ramo lì e un post-checkout li annulla
- Il watcher non riavvia la produzione se il checkout live non è su main
- start-prod rimette la guardia post-checkout nel checkout live a ogni avvio
- il cancello del reload vede anche reset, staging e rami lasciati sporchi, e le chat native lavorano in un checkout loro
- La lettura git della guardia sta nel modulo della guardia, non in permissions.ts
- PRODUCTION_CHECKOUT_ROOT dal modulo della guardia
- un controllo unico per ogni avvio del server, eccezione per i land non ancora pushati, allarme via Topics, chat native mai in produzione
- mai spenta (ripiego sull'ultimo SHA buono), land riconosciuto dal suo commit consegnato, controllo periodico, cancelli spawn/git-env
- Produzione in ripiego: la radice viva resta quella protetta e controllata, allarme orario, tree di ripiego che si sposta anche sui path linkati, prova end-to-end
- produzione marcata con topics.production (CI e cloni non giudicati), @covers RGATE-14, typecheck, lint e test di start-prod sul nuovo spawn
- marcatore mancante mai silenzioso per chi avvia la produzione, scrittura del marcatore controllata, percorso risolto
- il tipo dei blocchi degli account si chiama CloudAccountBlock (#2854)
- la corsia dei rilasci passa da un runner a cinque, così cinque PR in rilascio non si mettono in fila dietro node-0
- raggruppa le topic di un worktree sotto il progetto registrato (worktreeRoots)
- il server calcola i worktree dei progetti registrati e la sidebar li raggruppa
- la ricerca dei worktree è asincrona (niente git bloccante nella lista)
- Commenti in inglese nei test del checkout live (cancello check:comment-language)
- un runner prenotato esce dalla corsia di rilascio e ci rientra quando la prenotazione finisce
- Telefono senza riga in alto: il pallino del carico è un badge sulla porta Profilo (glifo di nuovo al centro) e i test seguono la nuova home
- Prova MOBILE-CHROME-07/15 a 402x874: scatti a schermo intero della home e della chat col titolo lungo
- topics/mercurial-orbit (card 429380ad) (#2802)
- topics/prosaic-obsidian (card aa2ead10) (#2836)
- lo script di affidabilità vive nel servizio (#2865)
- Main di nuovo verde: css-what 8.1.0 nella landing (GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff)
- **security** · accetta in baseline i tre avvisi css-what della landing
- Cancello dipendenze: accettati i tre avvisi css-what della landing (fix solo in css-what 8, css-select 6 e svgo chiedono ^7); usability audit: sul telefono la campanella si apre dal Profilo
- Scatti 402x874 di home e chat fra le prove visive caricate dalla CI
- la prep spinta resta fuori dalla corsia rilasci, e la prenotazione rilegge le label prima di sollevare permanent-release
- Verifica di Topics: dead man's switch configurabile, un ping a ogni giro (card 3bcae993) (#2837)
- topics/ragged-stable (card 8d7af51f) (#2846)
- topics/strident-forest (card 075f9017) (#2859)
- Test dei worktree: dichiara cosa copre (@covers TOPIC-02)
- Telefono senza riga in alto, seguito: helper che non pretendono la colonna dove c'è il Profilo, link del banner leggibile fuori dalla colonna, tab-titolo con le tab di lato, campo di ricerca del telefono
- Il test del registro migration da 1500 voci ha 90 s: sul runner carico superava i 30 s
- le home dei runner del nodo (/srv/rh-N) sono di macchine, così unit non è più rosso solo sul runner 1
- topics/vast-galaxy (card 93d6c9f4) (#2886)
- riuso dei thread per i seguiti, card figlia nel thread della madre, chiusura doppione (card b32bdaa4) (#2861)
- Il checkout di produzione non si sporca più con la cache di Python, che bloccava i riavvii
- Telefono senza riga in alto, terzo giro: un commento JSX finito nel DOM dell'header desktop, --chat-gutter registrato come lunghezza (il pannello domande non sale sotto la barra), helper che apre la colonna solo dopo il montaggio, pillola e campanella dal Profilo
- spezzatore messaggi senza righe perse e label dal nome vero (#2863)
- Test del controllo di produzione: non ereditano TOPICS_PRODUCTION_CHECK
- Il banco delle rotte torna a misurare: spegne il cancello delle card come il server delle e2e (#2888)
- un repo che l'app GitHub non raggiunge non azzera più i posti né blocca l'account (#2894)
- ci-governor: i runner dei clienti passano davanti a topics-app sui posti liberi (#2896)
- Pubblicazione dal board: cancello che non lascia passare, PR sulla card, nodi remoti e modo per progetto (card d1ad5b71)
- Schemi di test con la colonna publish_mode, test nodi compattato (card d1ad5b71)
- la prenotazione rilegge le label dopo l'attesa e toglie di nuovo la corsia rilasci se una restituzione concorrente l'ha rimessa
- Campanella del telefono dal Profilo anche in attention-inbox e mail-wait (inboxBell), header-gap senza riga sul telefono
- Cloud Claude: il motivo dell'offline si vede anche quando la riga era già spenta (#2867)
- Baseline sicurezza come su main: css-what 8.1.0 (#2880) cura gli avvisi che avevo accettato
- Il test sulla durata del server di test non lascia più vivo l'ai-bridge
- un avviso automatico non è una risposta, e un 402 non si riprova (#2884)
- I sottoagenti finiti escono dalla sidebar da soli (SUBAGENT-32) (#2874)
- Test worktree-roots: git con l'env isolato dei test
- topics/faithful-lily (card 8a226a2d) (#2909)
- topics/urgent-torch (card c6a1138f) (#2883)
- topics/ruby-shawl (card e8375126) (#2899)
- allargato da un telefono, riapre la colonna dalla porta visibile prima della scorciatoia
- Rilancia la CI: e2e rossi su command-palette e PTY, file non toccati dal diff
- topics/playful-juniper (card 54f90560) (#2795)
- Pubblicazione dal board: ramo non risolvibile e commit di consegna non su origin rifiutati, modo publish-script per i progetti pubblicati da script (card 0078b437)
- Soglia bloat del test nodo aggiornata (card 0078b437)
- request_login e import_chrome: scan di tutti i browser Chromium (Helium incluso), browser:all, golden MCP (card 35aa4815)
- Banner di versione sopra la fila in basso anche con una pane davanti sul telefono; e2e: menu desktop dopo il telefono con un reload, LAYOUT-03 sul toggle a schermo, foglio Topics dal Profilo, misura agenti a 375 attesa
- history-filters torna com'è su main: lo cura la PR da main (lane main-e2e-rossi)
- il rilascio dei runner non occupa più posti ospitati (#2927)
- con TOPICS_AI_BRIDGE=0 il server di prova non avvia il daemon ai-bridge (#2930)
- Keychain Helium corretto, pagina di login (non origin) se l'import non inietta nulla (card 35aa4815)
- topics/vast-galaxy (card 93d6c9f4) (#2897)
- topics/passive-thrush (card 628d5b18) (#2915)
- topics/stony-treehouse (card 27bda704) (#2925)
- topics/crimson-olive (card 06559fa7) (#2907)
- Board per titolo: anche un titolo senza prefisso che nomina un solo progetto va su quella board (card f7e78395)
- PALETTE-19 e filtri cronologia sul telefono seguono MOBILE-CHROME-13 (#2928)
- topics/haunted-jasper (card ace708bd) (#2914)
- nei titoli con spazi i numeri restano parole (#2918)
- Test readVersion: include freeDiskGb nel risultato atteso
- la tabella projects entra nel DB di prova delle rotte (card f7e78395)
- Schermi del telefono confrontati come immagini, con invarianti DOM generiche
- Rilascio da versione immutabile: release.sh, current atomico, start-prod in modalità release
- Le spec del telefono smettono di fissare la geometria a mano: la coprono baseline e invarianti
- PR che si sovrappongono: avviso subito sulla PR e id di requisito che non collidono
- main giudica solo la punta, i commit superati ereditano il verdetto
- un rosso instabile o esterno va in quarantena con una card invece di fermare tutte le PR
- PR overlap sul pool light: sugli hosted la coda superava i 4 minuti
- niente più distacchi a raffica e una sola riga di connessione
- unzip e compilatori nell'immagine prima di setup-bun
- release.sh: cancello prima del client, cache del bundle per albero, adopt/leave; test e change openspec
- **ci** · il valutatore di ci.yml conosce github.ref e il caso superato
- posto rapido esente dal governor per placement e changes (spento finché QUICK_RUNNER=1)
- release-immutabile: misure della seconda istanza e comandi di passaggio
- release.sh: log sotto ~/.topics, niente percorsi dell'istanza nel repo
- PR overlap: test fuori dal preload del repo
- PR overlap: tolta la mutazione di prova finita nel commit
- niente cartella del repo nei dati, memoria mascherata, niente retry
- figlia con id corto trova la madre (#2916)
- topics/calm-coyote (card 97876446) (#2941)
- e2e desktop dopo il telefono: la colonna si giudica a schermo (translateX la lascia «visibile» per Playwright) e si riapre dalla sua porta; LAYOUT-03 sul toggle dell'header
- invarianti solo sui bersagli raggiungibili, soft per avere anche la foto
- difetti già su main elencati per riga, angoli concentrici solo a ridosso dell'angolo
- impostazioni solo sul telefono, commento solo se c'è un diff di pixel
- Baseline degli schermi rigenerate (aggiorna-screenshot)
- PROVA DA RIMUOVERE: 8px di margine non voluti
- job leggeri su un runner libero del nodo quando gli ospitati sono pieni (#2931)
- start-prod rilegge ~/.topics-server-env da un ambiente pulito a ogni lancio (#2937)
- Consegne dal nodo ferme in lavorazione: il giro le conclude (review o di nuovo all'agente sul rosso)
- la corsia dei rilasci non resta mai vuota (node-0 tiene sempre permanent-release, un marcatore senza prenotazione guarisce alla chiamata dopo)
- Revert "PROVA DA RIMUOVERE: 8px di margine non voluti"
- modulo caricato prima della foto, valori vivi mascherati, tolleranza 0,1%
- livelli del menu fotografati col campo caricato; il commento col diff non muore sul primo pull
- visual-baselines: tracce aggiornate
- ci-governor: meno chiamate a GitHub (cache ETag persistente, job dei run in corso ogni 2 min) (#2905)
- e2e tabella: a 375 la misura del titolo aspetta il layout invece di leggerlo una volta (#2962)
- **mobile** · il pan del test parte subito come un dito vero
- Consegne dal nodo ferme: test sul rosso più stretto, attesa più lunga con check in corso
- baseline del test del dispatcher dopo le consegne ferme
- Consegna nodo: nome in inglese e schema test con publish_mode (card 175d67c2)
- la corsia dei rilasci non si toglie a nessun runner; ogni marcatore orfano, anche di versioni vecchie, restituisce la sua label
- Test ai-bridge spento: un solo avvio del server, atteso sul segnale di fine sweep
- le regole usate solo dalla CI escono da shared/, il codice morto in produzione torna a zero
- i topic di prova nascono in millisecondi diversi, l'ordine della lista è fisso
- Riga di connessione: firefox fra le parole del progetto, l'e2e misura la barra in basso e la fase dati in cache
- Test delle PR sovrapposte: dichiara i requisiti che copre
- Auto-archivio chat finite: frasi predefinite (off per spegnere), campi su righe separate, mappa della pulizia worktree; tolto il codice estraneo (maintainer, offload-strip, test-placement)
- Mappa della pulizia worktree sui servizi Topics
- Slot del banner: il passo come token (--spacing), niente px a mano in App (gate design system)
- rilancio della CI di #2963 (la push precedente non ha creato nessuna run)
- Indicazioni trasformate in specifiche SpecFlow testabili (#2938)
- ripristina i marcatori permanent-release-held orfani (#2964)
- il cervello riferisce solo ciò che dice il risultato, risultato riconsegnato dopo una ripresa, modello del cervello negli esiti
- baseline rigenerate e spinte da chi lancia il comando (il commit del bot lasciava la PR senza CI); ordine e caricamento fissi
- il bottone Cronologia sotto i 44px, già su main, elencato
- Consegne dal nodo ferme: test del recupero al boot senza marcatori
- Nome in inglese per il buffer dell'output del server
- Baseline degli schermi rigenerate
- anche il tipo Event esce da shared/, changedSince non è più esportato, i git dei test passano gitEnv
- i rilasci non aspettano più un nodo pieno
- Guardia PR sovrapposte: check:req-ids ha il suo motivo, pr-overlap.ts dichiarato come entry point
- scripts/ci-quarantine.ts dichiarato come entry point del workflow
- topics/vermilion-pecan (card 45c34b69) (#2972)
- needs-you-bell (nuovo da main): a 375 la campanella e la pillola stanno in testa al Profilo
- attività dei topic in secondi distinti, foglio fermo prima della foto
- mobile-edge-fade: la chat davanti (cassetto chiuso) e il titolo a schermo, così lo scatto 402 mostra la chat e non la home
- il foglio si aspetta fermo sul suo bordo, non sul body che non si ferma mai
- un solo topic, l'ordine di quattro a pari attività non è fissabile
- sul non scritto nel risultato si affida, non si risponde non lo so
- **mobile** · niente sonno fisso nel pan, il ritmo lo dà il round-trip CDP
- topics/youthful-galleon (card 79f77d93) (#2977)
- commento in inglese
- Riga di connessione: durata dal token di motion, la dissolvenza si spegne sotto .anims-paused
- requisito QG-CI-QUARANTINE-01 con @covers, i test di ci.yml e dei shard conoscono il nuovo job e il suo ambiente
- baseline follows the scores that rose tonight [skip ci]
- topics/ethereal-obsidian (card c1183bdf) (#2981)
- nessuna foto mentre lo schermo carica (scheletri e «Carico»)
- Riga di connessione: icona su size-4 della scala, niente misure grezze
- il testo dell'allarme è per la card, non per l'app (allow-italian)
- Porta Profilo: conteggio notifiche come badge, ripristinati i test 44px e le guardie di MOBILE-CHROME-09
- anche la CPU viva mascherata
- le tab chiuse si archiviano davvero, anche dal tasto destro (#2991)
- Badge porta Profilo: il test dichiara cosa copre
- Porta Profilo: il conteggio apre il nome, la quota resta in coda
- Riga di connessione: icone senza misure numeriche, dimensione dalla scala
- il job di aggiornamento legge i needs, l'upload dei gates ha la guardia, nomi in inglese, il test del runner isolato dall'ambiente della CI
- **e2e** · aggiorna durate shard dal nightly del 2026-12-10 [skip ci]
- Ok a vista con un gesto: un sì di una persona sulla card UI in review la landa invece di rimandarla all'agente (#2984)
- Le regole di layout tornano a 375 e 390 e sullo schermo squadrato, il blocco di codice scorre di nuovo sotto test, e i difetti noti sono corretti invece che tollerati
- Su schermo squadrato i tasti tengono il loro raggio, e i fogli delle impostazioni si misurano quando si fermano
- Baseline bloat: cancello di pubblicazione nel dispatcher nodi (card 175d67c2)
- Reorder the migrations manifest after the merge
- Rilascio immutabile: un riavvio rinviato non torna indietro, salute al riavvio vero, prune dopo ogni rilascio, leave aggiorna public/, supervisore dalla release
- I fogli delle impostazioni si misurano dal localizzatore che apre il foglio
- Riga di connessione: il commento sul bersaglio di tocco senza misure in px
- PR overlap: una query GraphQL, aree per cartella, label ricalcolate su tutte le PR, id doppio rosso su entrambe
- PR overlap: permesso statuses per lo status sulle due PR
- Test di pinned-bun: lo script lo chiede dalla cartella del codice (CODE_DIR)
- si entra solo su main con instabilità provata, sulle PR un rosso resta rosso, uscita a 5 verdi col giro giornaliero, tetto che fa rosso
- il commit su ci-state firma con l'attore della run, non con un indirizzo scritto nel repo
- Riga sotto il composer: sul telefono il chip del modello si accorcia, niente più XHIGH tagliato
- Commento JSX fuori dall'espressione: il typecheck del client torna a passare
- Spec chat: requisito COMPOSER-BAR-02, la riga dei controlli sta nel telefono
- **ci** · English identifier in the supersede test
- PR overlap: restringe il tipo dell'azione status
- Test copertura spec: le asserzioni sulle regole guardano l'intestazione, non il percorso temporaneo
- le PR usano il PC quando è libero, misura della coda (#2990)
- PR overlap: graphql al posto di gql
- PR overlap: queryGithub, nome che il controllo conosce
- Elenco dei terminali: un osascript lento non svuota più Terminal.app (#3000)
- Test del rilascio: pidFile in inglese per il controllo dei nomi
- i test del piano CI sanno che i job di quarantena girano solo su main, il tetto legge il risultato dell'aggiornamento, nome inglese per il proprietario da CODEOWNERS
- le variabili della quarantena non passano ai file di test, così un test che lancia il runner non ritenta i propri rossi
- Riga di connessione: ripristina la graffa di chiusura persa nel merge di index.css
- «Archivia» su un browser chiuso non lo riapre piu' (#3002)
- il menu Topics del telefono si apre dal Profilo, come nella home senza riga in alto
- i lavori avviati prima del thread del turno ne seguono il thread, l'esito non ne apre un secondo (card 6cf9a7e9)
- i job che GitHub non mette mai su un runner si rilanciano da soli (#3009)
- Worktree-roots: git rev-parse con scadenza via runBounded
- PR overlap: i file registro contano solo dove le modifiche si toccano
- Riga del composer sul telefono: gap 6px al tocco, e2e controlla gap, sovrapposizioni e scroll della pagina
- niente token dentro l'URL di visual.yml (gh auth setup-git) e tetto skip a 30: i cinque nuovi sono skip di progetto onesti (solo telefono)
- Prova visiva della riga del composer a 375 e 402, prima e dopo affiancati
- Consegna nodo: nessun fail-open se il controllo di pubblicazione non è collegato (card 175d67c2)
- Safe area da una sola fonte: tutto legge --sat/--sab/--sal/--sar
- commento in inglese (il nome della label sta nel workflow)
- Le porte della barra in basso aprono un solo foglio
- Etichette dei fogli in i18n e commenti in inglese
- abbassa i debiti di lingua che il ramo ha ridotto
- Guardia PR sovrapposte: file di test come registri, area condivisa con file diversi diventa segnalazione debole con label propria
- Il test del cancello safe area dichiara cosa copre
- Fix sintassi della stringa italiana delle frasi di chiusura (virgolette annidate)
- MRA-01: la palette sul telefono è il foglio delle porte, non più una pagina
- rilancio dei job affamati anche per Sidecar smoke
- Browser della chat: chiudere la finestra ferma l'audio delle sue pagine
- topics/urgent-songbird (card 4fdf186e) (#2943)
- topics/resolute-glacier (card cdf01588) (#2917)
- topics/gilded-opal (card 4b7a641b) (#2959)
- topics/enthusiastic-meteor (card 36062c2d) (#2992)
- topics/peachy-sapling (card 5efd2f8e) (#3008)
- topics/grave-shell (card 175d67c2) (#3001)
- topics/celestial-bugle (card d42aeb56) (#2936)
- OpenSpec ci-elastic-capacity: T4 con il cammino critico misurato, T6 merge queue (#3027)
- Offload-guard come hook generico in Topics: testo eseguito dalla shell, pesante/leggero, script annidati, tetto di carico, configurabile e spento di default (card e501b1bd) (#2988)
- Prova visiva della safe area da una sola fonte
- Unifica il parser dei letterali regex tra check-emdash e ui-language-scan (duplicazione sopra il tetto dopo main)
- Un solo header per In attesa; la spec dei fogli aspetta eventi, non timer
- Guardia PR sovrapposte: via prAreas, sostituita da prFiles
- **ci** · continue-on-error is non-blocking only when literally true, changes skipped is red
- Browser della chat: il test del silenzio dichiara il requisito che prova (CHAT-BROWSER-04)
- Riga del composer: la cura vale solo al tocco, il desktop scorre come su main; e2e sullo stato vero del bug
- i job leggeri vanno sui runner del nodo anche quando il governor li tiene in pausa
- light-placement, rischio del runner morto e prova dello stallo nel commento
- Archivio chat finite: conta solo una chiusura netta e non tocca chi lavora ancora
- Design system: niente fallback in px su --sat/--sab (sempre definite in index.css); spec temporanea per la prova visiva
- e2e riga composer: nome in inglese da dizionario per il gate dei nomi
- Archivio chat finite: la frase conta se chiude la sua frase, misurata su 100 messaggi veri
- Prova visiva di PanelGrid a 375/768/1440/3440, catturata in CI
- Guardia PR sovrapposte: playwright.config e i18n come registri, commento con forti e deboli separate
- **ci-evidence** · conditionalApi tests with a fake gh, cache keeps only the fields readers use
- In attesa si misura con la coda piena su tre telefoni veri; scrim e testo su primary diventano token
- Archivio chat finite: non archivia chi aspetta una scelta o ha ancora lavoro acceso
- Il binario delle tab di In attesa non alza l'header oltre 44 sul telefono
- Archivio chat finite: una domanda ovunque blocca, e lo sweep ferma solo l'anteprima
- I bottoni delle righe di In attesa (Jarvis) sono almeno 44 anche in larghezza
- Bottoni delle righe di In attesa: testo e bordo dai token
- Archivio chat finite: il «?» di un URL non è una domanda
- client-bundle sui runner del nodo già prenotati dalla run
- Pillola dell'effort larga quanto il suo testo: XHIGH non esce più dallo sfondo, telefono e desktop; e2e lo controlla con un nome provider più lungo
- anche prepare-e2e sui runner prenotati, governor rilegge subito le etichette pn-
- Il bordo dei bottoni secondari di In attesa torna com'era: il token più vicino lo rendeva invisibile sul foglio
- **offload** · offload-strip reuses substitutions() from shell-exec-text instead of a copy
- ogni container docker sotto la CI sulla CPU
- **ci-evidence** · declare what the ETag tests cover
- Baseline degli schermi rigenerate dopo il merge di main
- data fissa sui messaggi, la home desktop aspetta la chat vera (non lo scheletro), niente focus nella foto
- tentativi esauriti non apre più una card d'indagine
- Allinea il test dei Keychain a Helium e riduce la duplicazione nel baseline
- Baseline rigenerate: chat con data fissa, home desktop con la chat vera, niente anello di focus
- Test archivio chat finite: sessionKey nel candidato
- DoorSheet è solo markup: l'uscita la suonano i suoi host; nomi in inglese nello spec
- **names** · etag is the HTTP entity tag, a known word
- Guardia PR sovrapposte: nomi inglesi negli helper dei test (insertAt, rewriteAt)
- La geometria del foglio sta solo in lib/doorSheet; prova visiva di DoorSheet
- dimensione e safe area anche sui bersagli coperti, angolo concentrico a qualunque distanza col passo di 6, soglia per file a zero pixel, invariante del focus da tastiera
- **ci-evidence** · slimBody fixture carries every field readers use, cache must hold the slim copy
- la regola concentrica giudica solo l'angolo vero (zona di quattro passi)
- KNOWN è un cricchetto (nuovo = rosso, voce che non scatta più = rosso), con test e script che rigenera le voci; debug temporaneo sull'angolo del Profilo
- conta ogni bersaglio con una parte sullo schermo (il tasto del Profilo stava 2px sopra il bordo), focus nel cricchetto, via il debug
- Ogni velo del telefono usa il token bg-scrim; i test lo cercano per token
- Browser della chat: prova visiva per TopicBrowserWindow, a schermo non cambia niente (si sente, non si vede)
- KNOWN in known.json (430 voci, card 161ee06c), il focus si controlla dopo la foto
- le promesse a orario si tengono all'orario, non si chiudono per lunghezza (#3071)
- lo scarto del cervello non passa da un ordine a Gemini, risultati e lavori affidati restano nel dialogo
- via le voci KNOWN che non scattano più (401), baseline col focus controllato dopo la foto
- tolleranza per file misurata su settings (barra del carico) e home-square (pallino di presenza)
- la chat sul telefono si apre davvero (la baseline era la home), lettura delle invarianti finché sta ferma
- Righe chiuse senza cerchio, Automazioni/Agenti/Board/Sistema come schede (#3028)
- KNOWN vuota per rileggere tutte le voci
- un battito non chiude una promessa il cui orario è ancora davanti (#3094)
- Lo spec di In attesa sul telefono segue il foglio unico: 6px dal fondo e dai lati
- KNOWN riletta da zero (427 voci, 31 difetti, card 161ee06c), chat del telefono fotografata davvero
- la chiave KNOWN separa telefono e desktop; tre baseline prese dalla run di confronto (la run di aggiornamento le scattava prima che si fermassero)
- maschera sulla barra del carico, tolleranza per file sulla chat desktop (riga che passa da non letta a letta)
- settings, settings-plan e settings-nodes con la barra del carico mascherata
- Il test dell'accorpamento riparte dalla tabella projects che il DB di prova ora ha già
- Browser della chat: dopo la X resta muto anche il brano che parte dopo (playlist, autoplay, pagina nuova)
- Browser della chat: test che una pagina navigata a finestra chiusa riceve di nuovo la guardia
- il test del cricchetto nomina il requisito; proposta allineata a zero pixel e known.json
- MOBILE-CHROME-10: Cerca si apre nel foglio delle porte; spec e test seguono
- coda di merge su main, suite piena sul merge_group e un solo check richiesto (verdict)
- MOBILE-CHROME-10 resta forte: fondo della superficie DS e geometria del foglio, oltre alla safe area
- Browser della chat: il test di navigazione cattura il hook come gli altri test (regola react-hooks/globals)
- Land del board via merge queue: con la coda su main niente push, la PR va in coda
- MOBILE-CHROME-10 misura ciò che si vede: una riga oltre il bordo dello scroller conta fino al bordo
- tolgo la voce ridondante di e2e-failed-titles (il workflow la rende già entry)
- il piano di una PR include verdict, e la coda non annulla le proprie run
- la riga della chat aperta è letta prima della foto, via la tolleranza della chat desktop
- cricchetto che conta le occorrenze, bersaglio senza nome accessibile è un difetto, focus separato fra telefono e desktop (KNOWN vuota per rileggerla)
- Il nodo chiuso dal disco lo dice sulla sua riga: disco X GB liberi, sotto il pavimento di 12
- Revert "knip: tolgo la voce ridondante di e2e-failed-titles (il workflow la rende già entry)"
- Coda di merge: import dinamico destrutturato e seam di test @internal (knip)
- Baseline bloat: app-settings supera 800 per la colonna delle frasi
- la foto aspetta l'anteprima della riga (era lei a cambiare 240 px, non lo stato letto), sheet fermo per 1,5 s
- Riga composer: prova visiva a 768 e commento senza misure in px per il gate design-system
- Le note del nodo (RAM e disco) arrivano come dati e il client le scrive nella lingua dell'utente
- maschera solo l'anteprima della riga (piena o vuota), al posto dell'attesa che a volte non arriva mai
- Coda di merge: nome inglese nel test
- un messaggio che Topics fa partire come turno suo riceve la sua risposta (#3057)
- Anteprime chat: la cache si valida su ogni scrittura, non su max(rowid)+count
- Pillola dell'effort: slot largo quanto la sigla più lunga, XHIGH resta dentro e cambiare effort non sposta la barra
- main non rifà la suite sul commit già provato dalla coda, e il job verdict non si può ammorbidire
- La palette del desktop torna gialla, ora dal token --search-hit; --border-strong per i tre bordi dei controlli di In attesa
- PR overlap: checkout sparso senza cone mode

## 2.5.90 — 2026-12-09

### Correzioni
- **mobile** · angoli della fila concentrici al vero raggio dell'iPhone, tasti del titolo interi, compositore appoggiato alla fila
- **mobile** · 375x812 torna alla stima, è anche un Pro con lo zoom dello schermo
- **chat** · la riga in attesa cresce col contenuto a ogni larghezza, non sotto un breakpoint

### Sotto il cofano
- i test di handoff tolgono le cartelle lasciate da giri uccisi
- Auto-archivio chat finite: campo nelle impostazioni, test di collegamento, @covers unico
- Collega maintainer-core con un runner e i tre script offload a comandi bun run
- Scioglie il ciclo di import provider-hold -> quota-readings -> quota-sampler -> usage-window: l'account attivo della quota passa in un modulo foglia
- Campo frasi: usa il TextArea del design system
- Dichiara il ciclo di import della frenata quota arrivato da main
- topics/weathered-leopard (card 97539916) (#2737)
- topics/needful-village (card 5ac3de11) (#2731)
- i progetti non aperti seguono il server anche su questo device
- La riconnessione dice cosa sta facendo: fase, da quanto, prossimo tentativo, passo N di 3 e riavvio del server
- Riga di connessione: bottone primitivo, testo che va a capo, formatElapsed nello store
- topics/stormy-vessel (card 5f0656b0) (#2707)
- topics/plush-strand (card e22dffa9) (#2708)
- Chat sul telefono: il conto del turno in attesa non copre più l'obiettivo
- Chat sul telefono: prova visiva del conto in attesa a 375/768/1440/3440
- drop stale import-cycle exemption
- la finestra finta dei test del canale di progetto vive in un helper solo
- Le attese osservate da un comando non tengono un modello acceso: il giro parte solo al cambio di stato (#2704)
- **e2e** · il compositore sulla fila si misura su una chat in primo piano
- Un solo instradatore per i frame ui-state di schede di progetto e tombstone
- Test del mirror indipendente dall'ordine dei file nel processo bun
- touched: i flag del comando offload vengono dalla configurazione (OFFLOAD_ARGS), non dal codice
- Test del mirror senza nomi di macchina
- Il disco libero dei nodi entra nella tabella machines: sotto il pavimento un nodo non riceve card
- **e2e** · commenti in inglese
- **e2e** · la chat del compositore ha un messaggio, vuota lo centra
- Review gate: commits living only on another local branch are refused with the list (card 02ac2a53)
- La CI misura il risultato combinato prima dell'atterraggio: default della fase CI = before
- stray-branches: spec KANBAN-141 and @covers
- Prova visiva della riga di connessione a 375/768/1440/3440 (dati veri sfocati)
- Battito proprietario: salta il messaggio del canale principale già risposto in un thread (card 38a463d0) (#2756)
- le run usano il nodo permanente anche quando i suoi runner sono occupati o in pausa
- Riconnessione solida: una sola macchina a stati, niente grazia, revoca definitiva, nuova perdita col suo orologio, Riprova ora che esce da offline, test sul cablaggio
- touched: il default del comando offload riporta l'etichetta --cosa; OFFLOAD_ARGS documentato nel README
- Spostamento board: una card in review o chiusa porta con sé la chat legata (card 207c5833)
- Card su una macchina muta da più di 15 minuti: passa da sola a una macchina libera che la regge (#2758)
- Lingua dei nomi: «resync» è inglese di rete, entra fra le parole di progetto
- topics/supple-pillar (card 2a344f13) (#2702)
- Review gate: the board publishes the card's branch under its own name or refuses the review (card 2ae8f282)
- publish-delivery-branch test: isolated git env
- Barra in basso del telefono: un set di glifi solo, centrati sull'inchiostro
- titolo a capo, contenuto che sfuma sotto il chrome, home senza riga in alto
- sfumatura piu' lunga (10 passi) e prove visive della change
- **e2e** · aggiorna durate shard dal nightly del 2026-12-09 [skip ci]
- Cancello lingua degli identificatori: debito sceso, baseline aggiornata
- Prova visiva della barra: prima e dopo a 402, ingrandita 3x
- chat sul telefono: la risposta in streaming non fa più scivolare la riga sotto il dito
- chat sul telefono: test tracciati su CHAT-01, niente skip in WebKit
- i job leggeri vanno dove la coda è più corta, e le PR in rilascio hanno una corsia loro (#2807)
- Barra in basso: il test misura il tratto della fila, via il ramo morto del +
- chat sul telefono: react-virtuoso fissato a 4.18.16, la correzione del plugin vale per quel codice
- Verifica #2819: test del telefono dal Profilo, campanella unica, codice morto via, MOBILE-CHROME-14
- aspetta che il gruppo sparisca invece di campionarlo una volta
- chat sul telefono: il dito si alza quando finisce lo scroll, inerzia compresa
- niente riavvio sopra un job e cartella MCP che segue TMPDIR
- chat sul telefono: sotto il dito la risposta cresce di righe, non di una parola
- Lingua degli identificatori: il debito scende di uno (GLIFI)

## 2.5.89 — 2026-12-09

### Sotto il cofano
- Riepilogo delle decisioni: testo numerato di ciò che aspetta il proprietario, inviato alle ore scelte, con risposte corte applicate alle card
- Riepilogo decisioni: la rotta nasce in routers-second, dove il controllo delle rotte la trova
- Sposta il report in scripts: era codice morto lato produzione
- Rilancia la CI: il rosso F14 dipende dallo swap del runner
- Test del check giornaliero: istanti costruiti nel fuso che il servizio legge, non in quello del processo
- Test freno quota: id e nomi finti al posto di quelli reali
- Porta in Topics il nucleo maintainer (card guasto, dead man's switch) e offload-strip, generici
- README e bench/README: stesso intervallo di memoria, con test di concordanza (card abb64bc7)
- spec MEMGROW-03 per il test di concordanza
- Rinomina desc e delim: nomi inglesi richiesti dal cancello
- Job footprint app con soglie di intervallo: rosso se una cifra esce dal README
- Test footprint: dichiara @covers

## 2.5.88 — 2026-12-09

### Correzioni
- **mobile** · finestra progetto senza tabbar e con comandi da dito, fila in basso a un passo anche dal fondo
- **triage** · un feedback che dice già come deve apparire va in todo, non si richiede il gusto
- **ci** · lo shard della CI non arriva più ai test che collaudano il runner

### Sotto il cofano
- **mobile** · niente misure grezze nei commenti
- il job unit diviso in quattro shard per durata, un solo check «unit»
- **e2e** · telefono, progetto con una chat dentro e barra in basso staccata di un passo anche sotto
- **e2e** · i tasti della barra in basso crescono della banda meno il passo d'aria sul vetro
- un'idratazione che tiene stato locale lo rimanda al server
- merge-unit-junit è un entry point del workflow, non un punto cieco
- il progetto rimappato dal server si chiude anche sui client
- **goal** · una lista sola di comandi, glifi sul desktop e righe a misura di dito sul telefono
- Freno quota: margine per le chat dei clienti, riconosciute dalla mappa stabile del bridge e dal client del hub
- topics/wavy-crown (card ee28bd6e) (#2675)
- topics/gratis-leopard (card 7bff966b) (#2683)
- Freno quota: sopra il 70% passano le card con priorita' 1 o piu'
- Push rifiutato dal push-guard: la card torna all'agente con l'elenco, il secondo rifiuto la ferma
- allinea i test del telefono alla finestra progetto senza tabbar e alla fila a un passo dal fondo (#2679)
- MOBILE-CHROME-08, aria sopra e sotto la fila
- push-guard: riconosciuto il formato vero dell'output (intestazione e righe sha file:riga)
- Test freno quota: nomi neutri
- push-guard: marcatore allow-italian sul commento che cita il testo del guard
- Test freno quota: chiavi valide
- **e2e** · phone project window is chromeless since #2679, read its panes off data-project-panes
- Rigenera il manifest delle migrazioni
- Refuse human asks that request leave to restart Topics
- Test the restart ask refusal words
- Pre-review gates: zone check on before/after and feedback checklist
- Rientra nel tetto di righe di app-settings
- Feedback gate: tags only in kickoff, update tests that deliver with human comments
- Report su dove girano i test lunghi, generico e senza macchine personali
- Requisito MACHINE-09 per il report dei giri lunghi
- Requisito MACHINE-30 (09 era preso)
- Freno quota: soglia priorita' 3, il turno di una card non e' una chat cliente viva

## 2.5.87 — 2026-12-09

### Correzioni
- **mobile** · header di una misura sola e dello stesso colore della safe area, fila in basso a un passo dai bordi
- **mobile** · commenti in inglese e niente px grezzi nella fila

## 2.5.86 — 2026-12-08

### Correzioni
- **mobile** · una chat di progetto si apre anche con la board davanti, badge della campanella intero

### Sotto il cofano
- **mobile** · ref del fuoco nelle dipendenze di Effect B
- Un 402 di fatturazione esclude il provider e la chat ripiega su un altro motore (#2673)

## 2.5.85 — 2026-12-08

### Sotto il cofano
- chat che si aprono dal telefono, campanella che non manda in crash, sheet e toast fuori dalla safe area
- toast sopra la barra via CSS, cronologia senza righe doppie
- la riga dell'obiettivo in chat non si sovrappone più
- Test icone campanella: dichiara ATTN-09
- un solo formattatore dei conteggi; commenti nuovi in inglese
- Baseline dei nomi non inglesi abbassata (via compatto)
- Prove visive a quattro larghezze delle superfici toccate; tasto premuto della barra in CSS
- Ignora direct-endpoints.json, stato di runtime come provider-hold e swap-freeze

## 2.5.84 — 2026-12-08

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-12-08 [skip ci]

## 2.5.83 — 2026-12-08

### Sotto il cofano
- anche la riga «chiediglielo in questa chat» del proprietario in privato usa il nome configurato

## 2.5.82 — 2026-12-08

### Sotto il cofano
- il test del fuso legge l'istante con date -d @ sui runner Linux
- i processi a colpo singolo usano il nome del proprietario dalla config
- l'intestazione della memoria centrale usa il nome del proprietario configurato, come il binario di prima

## 2.5.80 — 2026-12-07

### Correzioni
- **checks** · mount the swap floor through one builder so the boot window cannot be dropped silently (#2646)

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-12-07 [skip ci]
- Test del lancio vero del delegate dal route di spawn: il preambolo di lavoro diretto arriva al figlio (#2645)
- Test del cablaggio: le card specchiate nascono con publishedOnly sul lancio singolo e sul fan-out (#2647)
- topics/regal-spruce (card c6d45542) (#2631)
- idempotent installer with dry-run diff and missing hook target check (#2628)
- topics/sparkling-ballad (card d7624d12) (#2632)
- ci: il job gates della CI rigiocato in locale prima del push (#2637)
- topics/weary-mile (card 648a1468) (#2644)
- topics/sepia-chimney (card ff8fc348) (#2641)
- topics/slender-dwelling (card 448b4c40) (#2643)
- topics/loyal-chimney (card 99359f2d) (#2615)
- Sonda heap: una finestra aperta prende l'armamento senza ricarico (#2648)
- topics/latent-crayon (card 4b693feb) (#2599)
- topics/helpful-amber (card 71910df1) (#2607)
- topics/lacquered-zircon (card 80296b19) (#2603)
- Test istanza: la regola temp-hygiene è per macchina, non viaggia nel cambio primario
- il pavimento di disco o di RAM è un problema per macchina, non una card per ogni card ferma
- il test del tetto giornaliero torna a coprire la causa resources, con quattro cause diverse
- node-disk-guard: tieni le revisioni Playwright chieste dai pacchetti (#2658)
- Governatore CI: sveglia il runner che ha un job in coda su GitHub (#2661)

## 2.5.79 — 2026-12-07

### Sotto il cofano
- Spec CHAT-NTOOL-08 e @covers per la guardia kill del bash nativo
- Spec and coverage tag for the card context ceiling
- Modelli gratuiti per le card meccaniche (free-router via jcode) con cancello a pagamento (#2621)

## 2.5.78 — 2026-12-07

### Sotto il cofano
- provider LLM gratuiti verificati a dicembre 2026, cosa è in free-router e cosa resta fuori (#2622)
- Card agents over the context ceiling are compacted before the next turn
- Guardia pkill/pgrep/killall nel Bash del motore nativo
- Rename provider type for the identifier-language gate
- porta dal vecchio crate lo stop ai termini privati nei gruppi (0dc56c55), il vecchio ora è chiuso
- topics/witty-lime (card 385917c5) (#2625)
- i test dello script di migrazione passano anche fuori dalla CI (radici sincronizzate di default nel test)

## 2.5.77 — 2026-12-07

### Sotto il cofano
- Tetti settimanali per progetto con attribuzione alla board e blocco che propone (#2594)

## 2.5.76 — 2026-12-07

### Sotto il cofano
- Requisito TOPIC-DONE-01 per l'archivio delle chat finite
- Rientra nel tetto di righe di app-settings
- Ponte Mac→cloud (senza esporre il Mac) e cloud prima di default (#2597)
- le card che citano un repo compagno lo clonano come seconda source (#2604)

## 2.5.75 — 2026-12-06

### Sotto il cofano
- un pesante in volo e la board claude-code:auto non tengono più le card lontane dal cloud (#2589)
- Sonda heap: dopo un rilancio rapido la nuova finestra riprova a prendere la corsa
- Test della ripresa: dichiara il requisito che copre
- Riavvio senza perdite: corse e consegne dei nodi, avvio più corto, comandi che conoscono la chat (#2438)
- Guardiano del loop del server e replica continua del DB dentro Topics (portati da Jarvis)
- Test del guardiano e voce knip
- Archivia da sole le chat che dicono di essere finite (frasi da impostazione)
- Requisito LOOPLAG-02 e @covers del test del guardiano
- Commento in inglese

## 2.5.74 — 2026-12-06

### Sotto il cofano
- Audit atterraggio: storia intera per gli squash e opzione topics.publishMain per origin non pubblici
- Prova visiva di Sistema > Memorie a quattro larghezze e spec MEM-01 anche su WebKit
- Test del land: la PR del caso deadline ha la CI verde
- identità git esplicita per la CI
- Cloud node seats measured and managed by Topics itself
- identità git esplicita e filler via fast-import
- Drop unused type export

## 2.5.73 — 2026-12-06

### Sotto il cofano
- Tab progetto: niente riga per-pane accanto alla somma del progetto
- Il guard della macchina giudica anche run_command e run_script di ogni agente (#2574)
- fix/nodo spazio (#2573)
- Nome inglese del comando riscritto dal guard (check:identifier-language) (#2576)
- un nodo addormentato con sveglia fallita non è un posto libero
- Docker rootless per offload sotto offload.slice, con tetto di 20 GB e pulizia nel guardiano del disco (#2579)
- Barretta nodi nella striscia tray: una porzione per nodo col carico misurato (load1/core)
- Il land arma l'unione automatica solo con la CI verde

## 2.5.72 — 2026-12-06

### Sotto il cofano
- Fallback su piano esaurito: la nota «passa a <provider>» sopravvive al cartello di rate-limit e scatta anche sulle chat col provider fissato; test da finalizeStream
- dopo il kill per passo fermo il turno non riparte da capo e non segnala due volte
- touched sul nodo dà il verdetto vero: la copia ha il suo commit (dal manifest di offload) e «offload» è un account di servizio (#2557)
- Agenti nativi: NODE_OPTIONS col preload dei browser nell'ambiente di ogni comando (#2549)
- touched anche nel WSL del PC: bun si installa la prima volta, devsrv è un account di servizio (#2561)
- Sonda heap: una corsa lunga sopravvive al riavvio dell'app e non si ferma in silenzio
- se origin/main è avanti si fonde nel main locale e si ritenta il push (conflitto: abort e file nominati)

## 2.5.71 — 2026-12-06

### Sotto il cofano
- Spawn del turno staccato: oltre il tetto di 90 s si prende l'ack tardivo invece di ripiegare nel server
- il test del tetto per passo dichiara cosa copre
- Card che lascia il nodo: corsa fermata e swept; «serve il Mac» dichiara requires os:macos e l'overflow non la rifissa
- Fallback al provider successivo quando il piano è esaurito (usage limit, finestra d'uso, credito)
- le domande tecniche degli agenti tornano all'agente invece di aspettare una persona
- Spawn tardivo: compatta il blocco per restare sotto la soglia di 800 righe
- Import dei canali (services/channels) alla revisione 38ab6560 del vecchio repo, senza storia
- Card che lascia il nodo: un solo ramo per la corsa da fermare, test con @covers
- touched esegue i test via offload sul nodo: né gli agenti né il controllo pre-review li fanno più girare sul Mac (#2536)
- Spec e @covers per il fallback su piano esaurito
- Cloud Claude: il login di una cartella dedicata si legge anche dal Portachiavi (#2540)
- la spec del classificatore e il @covers del suo test
- parole del dominio del servizio importato in names.allow
- Il ritorno dal nodo applica l'attesa dichiarata: card in todo con rinvio, corsa chiusa; il boot riprende in_progress+waiting
- Anteprima delle card sul nodo via devremote: il server di prova non gira più sul Mac, il Mac fa solo lo screenshot sulla porta del tunnel (#2541)
- Il nome del vecchio gateway è ammesso nel servizio dei canali importato (strato di compatibilità)
- Cloud Claude: script che misura quante sessioni insieme accetta un account (card 015a6d64)
- Main verde: lo spawn del Portachiavi di #2540 entra nella lista di sync-spawn-scan col suo perché (#2545)
- touched passa da offload --posix: sceglie offload, il nodo pieno mette in coda invece di uscire 75; il test che mancava a #2536 (#2546)
- os:macos già filtrato da machineFitsRequires; prova che il DELETE della corsa spazza il worktree

## 2.5.70 — 2026-12-06

### Sotto il cofano
- Test e2e del mirror nativo: aspettare l'evento, non il tempo (CI rossa su main)
- Nodo fisso: il lavoro degli agenti frena a 12G e sshd sopravvive all'OOM (#2486)
- una genitrice che aspetta una persona o un evento non apre card parent-idle
- le cartelle dell'agente CLI sul runner non sono scritture dei test fuori da TMPDIR
- Prova visiva della tab bar con la RAM per tab e progetto
- **e2e** · aggiorna durate shard dal nightly del 2026-12-06 [skip ci]
- tetto per passo che nomina il passo fermo, ~/bin nel PATH del harness
- output comando con inizio e coda, parole dell'utente dopo la potatura, delegate senza seconda delega, errore no_project con la cura
- Dichiara cosa coprono i test nuovi
- Parole dell'utente dopo la potatura: file a parte per restare sotto il tetto di righe

## 2.5.69 — 2026-12-06

### Sotto il cofano
- Il popup di login apre i suoi popup e si chiude davvero (#2516)
- Il freno swap dei controlli non si apre nei primi 10 minuti dopo un riavvio

## 2.5.68 — 2026-12-06

### Sotto il cofano
- Watchdog di un comando con tetto: sleep da un secondo, nessun orfano che trattiene il codice di uscita
- Test del watchdog: nessuno sleep lungo quanto il tetto
- preset «Per te» al posto di «Il mio lavoro», niente piega «più avanti»
- con «Per te» la card in corso della persona resta visibile
- i contesti nuovi tengono il preset «Tutto» della suite; via l'orizzonte della piega
- con «Per te» passa anche la card in review (aspetta la persona)
- Test «Per te»: la card con domanda porta waitOnPerson (il campo di T2)
- Demo della landing: la board si apre su «Tutto» perché le card canned non chiedono nulla a nessuno
- Demo della landing: il seed non importa taskFilter, chiave del preset letterale
- write D20 visual proof for 4 file(s)
- una consegna già piantata e tagliata in misura non torna in coda
- Riavvio in misura: la consegna piantata va in review senza misura
- Avvio misurato del motore nativo: strato strumenti del turno
- Il riallineamento prima dei check tiene la fusione nel worktree se un cancello è rosso
- Pulizia allegati: il log va tra i file di stato non portati dal cambio di principale
- Niente export inutilizzato di turnToolsSize dall'indice del contesto
- Riga e tab: «lavora da» e «ti aspetta da» sono due tempi distinti, il tempo dall'ultimo aggiornamento dice «fa»
- «Ti aspetta» passa dal catalogo i18n invece di restare in italiano fisso
- Ti aspetta: icona campanello al posto della clessidra, che ha un solo uso ammesso
- Riga e tab: prova visiva dei tre stati (lavora, ti aspetta, ferma)
- campanello visibile per «ti aspetta»; parole uguali su riga e tab; «fa» sulle righe progetto, terminale e browser
- Sistema › Strumenti: ogni fonte con peso, sessioni che l'hanno chiamata in 30 giorni e interruttore, anche in Harness (T4 di contesto-e-memoria)
- Sistema › Strumenti: nomi e commenti in inglese per i cancelli di lingua
- Strumenti per sorgente: prova visiva di SystemTools e ToolSourceList a quattro larghezze
- tool-sources.json tra i file di istanza non trasportati
- una consegna senza check accoda la barra invece di rifiutare
- il peso heavy resta appiccicoso, niente rimbalzi in coda
- Test peso appiccicoso: dichiara @covers
- Chat staccata: voce «Riporta nella finestra principale» e request_login senza pop-out se la principale mostra già la chat
- Scheda task: decisione sopra il compositore, pannelli della testa con tetto proprio, e2e desk
- Prova visiva: voce per TopicTree
- topics-check e2e: reopen the detail and count the voices as one retried step after a resize
- write D20 visual proof for 5 file(s)
- Pulizia allegati: una copia per gruppo di doppioni resta, cancello sul principale, chat fissate e progetti attivi protetti
- Land rifiutato: una riga per commit e motivo (once) con test
- Riporta chat staccata: prova visiva per TabSheetBody
- Test già-su-main: la riga di rifiuto ora è quella della barra accodata (rosso su main)
- intestazione AGENTS.md reale, strato strumenti, lettura limitata; jcode senza suggerimento senza leva
- Sottoagenti remoti: la risposta intera nei commenti della card, il padre li riceve
- write D20 visual proof for 2 file(s)
- Allarme fseventsd: dimezza i posti agenti e avvisa una volta del riavvio
- Spec e @covers per l'allarme fseventsd
- Rami delle card sul nodo: nascono da origin/main pubblicato e la consegna misura da lì
- Budget di tempo dei test toccati allungato dallo stesso margine di carico dei timeout (#2508)
- Rinomina buf in chunk (identifier-language)
- Test CI: trash e keeper ermetici, gate di latenza senza env del runner, costo indice in forma relativa

## 2.5.67 — 2026-12-06

### Sotto il cofano
- Revisore a orario: meno card a una persona, prova di chiusura più stretta
- Solo-Mac: il classificatore decide se la card tocca file di questa macchina, la regex resta ripiego; fuori dal ramo il lavoro non correlato
- Account e crediti in Topics: archivio reversibile, chiavi di riserva, crediti in scadenza, limiti per modello e abbonamenti spenti, nella pane account e nella tray
- Ammette jcode (nome di prodotto) in names.allow
- topics-check: a working card with no open run is a cards signal, never requeued
- Litestream 0.3.14: patch the checkpoint race that leaves restores malformed
- track litestream-replica.md, the cause and patch of the malformed restore
- Requisito HOLD-33 e @covers per il test delle note esterne
- restoring a Litestream replica kept in iCloud Drive (evicted segments)
- Dedup della nota CI per rientrare nella baseline dei cloni
- Reorder the migrations manifest after the merge
- Account e crediti: correzioni del revisore (rinnovo non è scadenza, un solo importo, Muse spento senza previsione, Ripristina come i bottoni vicini, Codex, nota degli archiviati)
- Il test dell'episodio di attesa esterna segue la nota che si sostituisce
- Account e crediti: prova visiva per accountCardParts e dollars nel lib (fast refresh)
- write D20 visual proof for 2 file(s)
- Account e crediti: negli archiviati la nota dice di chi è il token, come nella tray
- Machine 24h spend limit carries a value and a unit (currency), same shape as a project limit
- Declare what the spend limit test covers
- Keep tasks.ts within its ceiling: unit check lives in limitPatch
- Account e crediti: la riga breve sotto un archiviato va a capo, non si taglia

## 2.5.66 — 2026-12-05

### Correzioni
- **preview** · WebKit install gets a deadline and a system-extractor fallback
- **preview** · spawn deadline for the WebKit installer runner
- **triage** · commenti backlog-triage nella lingua della board

### Sotto il cofano
- la soglia della cura del nodo muto sta sotto quella rossa di seats
- Baseline dup riallineata dopo il merge con main (5418)
- Reorder the migrations manifest after the merge
- Spinner sulla tab aperta: requisito ATTN-17 e @covers del test
- baseline di latenza separata per i nodi light, rosso non attribuibile annotato
- Stay-local sweep runs every self-check round; dispatcher pin expires after 6 hours
- Dispatcher mac-only pin is permanent again; only the sweep expires stale pins
- Test that the stay-local sweep is a step of the self-check round
- Requisito spinner tab aperta: id ATTN-18
- Declare the requirement covered by the sweep wiring test
- Topics a riposo: meno CPU del server e misura che legge giusto il tempo CPU (#2373)
- Smistamento backlog: il verdetto ask non sposta la card, prompt nella lingua della board
- Fine sotto-agente: chiusi i server wake=false rimasti orfani
- commento riportato sopra il test giusto
- Rientra app-settings sotto le 800 righe dopo il riallineamento
- Foto della campanella a 375, 768, 1440 e 3440
- Foto della campanella a 3440
- write D20 visual proof for 1 file(s)
- **preview** · declare what the WebKit install test covers
- Misura a riposo: la memoria si legge sul footprint, non sulla RSS (#2381)
- Carico degli altri attribuito ai progetti per cwd (solo misura)
- write D20 visual proof for 3 file(s)
- Test dei wake di fine comando: l'attesa di quiete è per topic, un wake fermo su un altro turno non la tiene 25 s
- Test del wake fermo: chiude il turno col suo handler
- Baseline CI: la capacità di dispatch misura il tubo del runner a 1,61 ms
- tasks-guards.ts a 813 righe con eccezione scritta (rilettura check PR, card 8a2fe7e4)
- Test dei comandi: ogni attesa di quiete è per topic, un wake fermo altrove non fa sforare i 30 s
- col Mac sopra soglia il bash degli agenti nativi non esegue in locale suite e calcoli lunghi (decide offload-guard via hooks.json) (#2393)
- split dei job cron per il bundle ridotto (card a0a12e3b)
- Stay-local sweep keeps the visible-cards router pin; a second empty run skips both nodes past the pin
- disk-budget-check: keep 60 daily samples so growth per folder is measurable (#2397)
- Test dei gruppi: timeout 30 s per l'attesa di 10 s, così la barra esce 0
- Le card e i job dichiarano cosa serve loro, le macchine cosa hanno (MACHINE-20)
- Attribuzione per cwd: requisito e @covers per il test (realign con main)
- write D20 visual proof for 13 file(s)
- Avvio delle sessioni: motore Topics, Codex e jcode misurati nello stesso modello a strati, selettore dell'harness (T3 di contesto-e-memoria)
- Peso per harness: dice che conta solo i file di istruzioni, non la prima richiesta misurata
- Una voce del registro segue la sua card e si chiude con lei (T4)
- Test dei processi: un'attesa scaduta fallisce col suo nome, non con un 'running' ambiguo
- write D20 visual proof for 2 file(s)
- censimento della memoria quando il footprint supera 2/4/8/16 GB
- Prova del freno: dieci lavori pesanti estranei chiudono l'ammissione
- Log dei processi: la riga mai chiusa ha un tetto
- exec start e args completi non riscrivono piu l'intera riga
- **e2e** · aggiorna durate shard dal nightly del 2026-12-05 [skip ci]
- E2E loader tab progetto: lo spinner c'è anche sulla tab aperta
- il numero di quota sulla riga del progetto porta l'icona Claude e il tooltip dice che sono punti Claude
- allinea lo split del bundle ridotto alla seconda passata (14+5 candidati, 12 mac), barra non chiusa (card a0a12e3b)
- Continua e lettura dei punti seguono il cambio di unità del limite di progetto
- la corsa programmata scaduta senza partire torna in coda (cura missed-run)
- Sonda heap: la corsa lunga sopravvive al ricarico della finestra
- il passo di un genitore uscito dal lavoro diventa una card a sé
- Adozione gate check-names (spec-flow 0.10.0) (#2305)
- un 429 da limite di richieste aspetta la sonda gratuita, non rimanda il messaggio
- minimatch 11.0.10 (GHSA-3924-r96c-gp9w)
- Browser degli agenti sul PC: il server si collega al run-server di pw-remote (#2392)
- La chiusura della voce con la sua card gira anche nella lettura di hub-live (T4)
- Indagine memoria: una chiave per macchina, non per card
- la vista aperta dipende dai file toccati dal diff; senza vista, nessuna foto generica
- esenta pickPreviewView dal cancello deadcode-prod
- Spec PREVIEW-VIEW-01 e @covers sul test della vista anteprima
- Fase risparmio: il messaggio scritto a mano in un progetto non lavorativo chiede conferma (#2413)
- Abbassa la baseline di check:dup dopo il riallineamento a origin/main
- Commenti in inglese in machine-capabilities per il cancello di lingua
- Meno commenti di sistema: card incompleta solo etichetta, sessioni esterne in uno slot, land rifiutato una volta per commit e motivo, Verifica dal cancello
- la cura parent-idle copre anche il passo in lavorazione che nessuno tiene
- Spec MEMGROW-01/02 e @covers per i test della memoria
- un piano esaurito non apre più una card di indagine (serve una persona)
- Capacità card: i posti dei ragionamenti dalla RAM misurata, i controlli pesanti prezzati 4 GB l'uno
- Revisore a orario: regola di board reviewerCovers e tabella degli esiti
- Revisore a orario: con reviewerCovers decide invece di passare a una persona
- Replay a secco del revisore a orario sulle card passate in review
- Un esito di CI non diventa una domanda per una persona (con reviewerCovers)
- Spunta le voci 5.1-5.4 della traccia T5

## 2.5.65 — 2026-12-04

### Sotto il cofano
- Open the Tools level straight to reach the Downloads list
- Visual proof of the denied-folder line in the Downloads list, from the CI shots
- Rimette verdi i cancelli: resolver dell'attenzione in un file a parte, baseline dup
- Baseline design: un bottone in più nella campanella (raw-control 12)
- Name the probe file constant in English words
- Runner fissi: copia tra file system diversi accettata nel test, libssl-dev e pkg-config nel provisioning
- update_task verso review: hook e sonda lenti non bloccano più la consegna (fail open con log)
- Un elenco per ciò che aspetta una persona: DockCountMode in shared, bottone Apri unico (baseline non alzate), e2e della campanella e voce di prova visiva
- Abbassa la baseline dup a 5404 dopo il realign
- Commento e2e in inglese per il cancello lingua
- update_task verso review: cattura lenta fuori dalla risposta, poi broadcast e fase dopo-consegna
- update_task verso review: helper unico per cattura lenta, riallineato a main
- update_task verso review: tipo del broadcast senza any

## 2.5.64 — 2026-12-04

### Sotto il cofano
- Rimisura dei check (test relay instabile sotto carico)
- **e2e** · aggiorna durate shard dal nightly del 2026-12-04 [skip ci]
- Rilancia la CI: rossi del runner (zip mancante, tempi del filesystem, latenza), non del codice
- gate-coverage: tsc parte con il runtime corrente, non serve node nel PATH
- Rimisura CI: il banco latenze sul runner e' rumoroso
- Catchup con id già presente sostituisce in posto invece di duplicare
- usa applyCatchupToMessages nel gestore
- impostazioni della pulizia fissa e riga «allegato tolto dalla pulizia del <data>» nella chat
- boot-reader legge waitOnPerson come card-sync (parcheggi failed/blocked e review del revisore restano spenti al riavvio)
- i controlli della pulizia usano le primitive del design system
- update_task verso review: tetto di 30s anche sulla ricerca del checkout, test sul ramo hook
- la lista non scansiona le descrizioni quando ownerNames è vuoto (latenza rotta)
- Say why a finished download is not in Downloads when macOS denies the folder
- hub-tutto-in-topics: lo stato torna con la misura (C1 e C2 già fatti, R3 a 7 letture su 10)
- Photograph the Downloads list when the folder is denied
- Upload the native Download menu shots so they can become its visual proof
- Pulizia allegati: scansione asincrona, protezioni fail-closed, lista di cosa esce, «tolto» anche per i video, default 3/1 giorni
- Test dei file di sistema indipendenti dal clock e dall'ambiente del runner (icona, trascrizioni, cestino, zip)
- Rinomina variabile di test
- Residuo non committato, messo al sicuro dalla potatura
- un elenco e un numero per ciò che aspetta una persona (needs-you, dockCount, finishedSeenAfterHours)
- Collapse the phone drawer before opening the Downloads list from the pane title
- Freno in % : menu mostra il limite impostato, colonna Dashboard rinominata, notifica a due tasti con Allunga e unità nei testi, test del lettore impostazioni
- Lint e nomi
- Nome inglese nel test
- Pausa progetto: test a due finestre con un limite vero e Allunga
- Fold the phone drawer by tapping beside it, after the app is up
- Riallineo su main: baseline dup per i campi impostazioni specchiati, hook di patch impostazioni, helper di test
- update_task verso review: tetto di 30s anche sulla cattura della consegna
- Open the app with the phone drawer folded instead of tapping around it

## 2.5.63 — 2026-12-04

### Sotto il cofano
- le righe dei tooltip passano il cancello sulla lingua della UI
- Cambio di tab: la spec misura clic → primo frame con il server a 5 s e tiene la barra dei 100 ms (TABSWITCH-04) (#2270)
- topics/zenith-haze (card f858e3a3) (#2259)
- topics/cheery-cedar (card 015a6d64) (#2255)
- Archiviare o eliminare un progetto toglie il suo fissato dalla barra laterale (#2277)
- photos of the consumption limit menu and Settings field at 375/1440/3440 (card 64b1f052)
- topics/unruly-acorn (card 3996520c) (#2173)
- e2e photos: a fresh project per test so «before» is really unconfigured (card 64b1f052)
- prova visiva per lo spinner sulla tab di progetto aperta
- Reorder the migrations manifest after the merge
- i sotto-agenti di Topics contati e frenati sul loro progetto (#2283)
- Test del budget hub: dichiara il requisito che copre (USAGE-30)
- USAGE-33: id libero per il budget hub
- Dichiara cosa copre il test del budget hub (cancello test non tracciati)
- Land e approve rileggono i check attuali della PR invece del verdetto salvato
- Test del budget per progetto: dichiara il requisito che copre (USAGE-32)
- Il test di land col PR verde dichiara @covers e copre anche approve
- Aggiorna dompurify a 3.5.1: chiude GHSA-qm7q-q8h9-jg8q che teneva rosso check:security
- Aggiorna dompurify a 3.5.1 (avviso GHSA-qm7q-q8h9-jg8q, check:security rosso)
- Alza dompurify per l'advisory che rendeva rossa la CI
- dompurify 3.5.1 per l'avviso GHSA-qm7q-q8h9-jg8q che teneva rossa la CI
- Smistamento del backlog: niente parcheggi
- Nodo fisso: un job CI non sopravvive più a se stesso (#2301)
- la cura del nodo muto scatta prima che la voce seats diventi rossa
- Topics a riposo: server senza tre letture pesanti a ogni giro (#2304)
- l'handle della status item si prende solo dal main thread (crash NSStatusBar)
- Server di prova delle card: vita massima di 3 ore e pulizia degli orfani bun dopo 2 ore
- update_task verso review: i passi senza gamba (hook, sonda worktree) hanno un tetto di 30s e rispondono 409 ritentabile
- Requisito E2E-ISO-02 per la vita massima del server di prova
- Gabbia delle card: query WMI filtrata e scansione handle ogni 60 s, niente elenco completo ogni 5 s
- Baseline instance-strings: nomi di unita systemd (falsi positivi) di 713f89268b
- Cancello instance-strings: i nomi di unita systemd (x@y.service) non sono account
- Hook Bash: respinge grep -r su cartelle sopra 1 GB, memrecall passa
- Spec GREP-GUARD-01 per l'hook sul grep ricorsivo
- Cancello istanze: i nomi di unita systemd (x@y.service) non sono account
- Cancello stringhe d'istanza: le unità systemd con istanza non sono account
- Ratchet account: i nomi delle unità systemd non sono indirizzi email
- Il gate delle stringhe d'istanza non scambia le unità systemd per account
- la pulizia fissa manda nel Cestino le prove inutili (regola spenta di default, anteprima, job ogni 6 ore, 410 con la data)
- Ratchet stringhe d'istanza: i nomi di unità systemd non sono account
- requisito SYSTEM-DISK-02 e @covers del test
- Test vita massima: socket nella cartella di prova, niente scritture in /tmp
- Rilancia la CI: i rossi precedenti sono del runner (zip assente, budget tempo), non della cura
- Baseline instance-strings: i nomi di unità systemd del nodo fisso non sono indirizzi
- Cancello delle card automatiche: il 409 è il default, chiave per causa della CI di main
- i percorsi della pulizia si calcolano all'uso, il router sale anche senza cartella dati
- una sola regola waitOnPerson, ownerNames, classi di human_ask
- merge main, schema condiviso human_ask_class, baseline bloat
- baseline bloat per tool-catalog
- Il gate delle stringhe d'istanza esclude solo il TLD .service finale
- Pulizia allegati: nome inglese per il buffer di lettura
- Rilancia la CI: rossi dal runner (latenza rotte e test di tmp), non dal codice
- Gate instance-strings: i nomi di unita systemd non sono account
- Server a 28 GB: start-prod non passa più al server un BUN_OPTIONS rimasto nella shell (#2313)
- Instance-strings ratchet: systemd unit names are not accounts
- any e lingua UI per i cancelli CI
- Instance-strings: un nome di unita systemd non e' un account
- un turno staccato finito senza conversazione non abbatte più il server
- test allineati alla regola unica (waitOnPerson, parcheggio per persona)

## 2.5.62 — 2026-12-03

### Sotto il cofano
- Cambio di tab: la spec misura clic → primo frame con il server a 5 s e tiene la barra dei 100 ms (TABSWITCH-04)
- lo spinner di caricamento compare anche sulla tab di progetto aperta
- la RAM dei processi lanciati da una chat e la somma del progetto nei tooltip delle tab
- il server Hetzner non compare due volte quando il servizio risponde lento (#2266)
- la cache dei transcript tiene la settimana intera e il ricalcolo della quota non ri-legge più tutto a ogni minuto
- **e2e** · aggiorna durate shard dal nightly del 2026-12-03 [skip ci]
- il caso tab di progetto aperta passa la prop selected, cosi' il test diventa rosso sul codice precedente

## 2.5.61 — 2026-12-02

### Sotto il cofano
- Avvio delle sessioni: anche il server misurato registrato con un id si legge col suo nome
- Avvio delle sessioni: nella colonna stretta (768 px con la barra aperta) nomi leggibili e niente fuori dalla sezione
- Progetti nuovi: le cartelle temporanee non votano dove nascono (#2264)
- Avvio delle sessioni: nella colonna stretta i tre stati delle skill interi («Comando», meno margine nei pulsanti)
- la pausa dei progetti legge la quota condivisa del minuto invece di ricalcolarla a ogni finestra

## 2.5.60 — 2026-12-02

### Sotto il cofano
- contesto-e-memoria, avvio delle sessioni misurato e governato da Topics, memoria in un sistema solo
- openspec contesto-e-memoria: anche gli strumenti, con peso, uso misurato e leva in Sistema › Strumenti (T4)
- Sistema › Harness: avvio delle sessioni misurato strato per strato, con gli interruttori (T1 di contesto-e-memoria)
- Avvio delle sessioni: nomi che il cancello dei nomi riconosce come inglesi (scaleToTotal, SWITCH_RULE, block, baseTools, byWeight)
- Memoria in un sistema solo: ruoli per deposito, richiamo da una rotta, passaggio di consegne per id di sessione o card, problema di Salute sull'indice oltre il 60%, ritiro con archivio (T2)

## 2.5.59 — 2026-12-02

### Sotto il cofano
- le pulizie automatiche non buttano lavoro non unito
- gli scarti degli strumenti non contano come lavoro
- una rinomina da uno scarto a un file vero resta lavoro

## 2.5.58 — 2026-12-02

### Sotto il cofano
- Drop the list-row label (no visual proof here), fix card id in design
- Hook worktree: un create alla volta per repository

## 2.5.56 — 2026-12-02

### Sotto il cofano
- un file prezioso (.env*, *.sqlite*, *.pem…) tiene il worktree anche dentro una cartella rigenerabile
- commenti in inglese e git dei test con l'ambiente isolato

## 2.5.54 — 2026-12-02

### Correzioni
- **schedule** · a job that keeps its chat cannot change agent
- **schedule** · zone-change guard only for once-a-day crons, keep a day not yet served

### Sotto il cofano
- **schedule** · handoverBy e' autodichiarato, lo dice il commento
- the process-run-command wait helper tolerates a loaded runner (8 s to 25 s)

## 2.5.53 — 2026-12-02

### Sotto il cofano
- Test sul chiamante: il tracker drena un transcript da 40 MB una finestra per giro (card 59f8c4a0, causa dei 9 GB non provata)
- Test sul chiamante importSessionTail: transcript adottato da 40 MB importato una finestra per giro (card 59f8c4a0, causa dei 9 GB non provata)
- **mcp** · regenerate tool-surface golden for agent job fields
- le PR non prenotano il nodo condiviso per gli shard e2e, vanno sui runner ospitati

## 2.5.52 — 2026-12-02

### Correzioni
- **schedule** · one run per calendar day after a zone change for local crons

### Sotto il cofano
- **disk-budget** · la scadenza dei backup rispetta il minimo di 3 copie
- domande a git asincrone e con scadenza (runBounded), golden MCP aggiornato
- light-placement fork-safety: eight jobs on the node after check and client-bundle moved to hosted runners
- Test unpushed-lands-settle: tag @covers LAND-14
- Taste floor also lifts full Sonnet/Haiku ids, with tests
- **deps** · ws 8.23.1 e minimatch 11 sotto typescript-estree, via le due voci accettate

## 2.5.51 — 2026-12-02

### Novità
- **processes** · time cap on background run_command, services exempt
- **schedule** · agent and model on an agent job's action, validated at the API
- **schedule** · command concurrency cap 32 by default, setting TOPICS_SCHEDULE_MAX_COMMANDS
- **agents** · turn persona composed fully in Topics (walled, owner, private)
- **schedule** · agent job fails with the id when the agent left the registry; agent and model on the list row

### Correzioni
- **schedule** · un lavoro in prova non possiede il suo id (R33)
- **schedule** · wall-clock watchdog for scheduled commands, sleep included
- **schedule** · uscita dall'ombra registrata con chi e perché, test MCP sui lavori in ombra (R33)

### Sotto il cofano
- Rinumera la migration briefed-at: versione già usata su main
- Automation gate merges re-worded repeats; replay can assert expected born and merged ids
- Verifica di Topics: la riga della pausa di una board resta finché la macchina non risponde (letta da topics_check_paused_pins)
- shared fold horizon across columns, way back from «never fold», e2e with the 30-day card
- Il cancello unisce per somiglianza solo titoli lunghi e con gli stessi numeri
- Test servers switch the automation gate off so e2e seeds with repeated titles are not merged
- **e2e** · aggiorna durate shard dal nightly del 2026-12-01 [skip ci]
- **security** · accetta in baseline gli avvisi ws e minimatch comparsi il 01/12
- il nuovo tentativo riparte dal ramo del precedente, niente doppi lanci, scout su sonnet
- disk-frugality: GC dei worktree esterni già su main di default, card in review già su main liberate, scadenza delle copie DB pre-riavvio, disk-budget-check --dry-run
- carryover dichiara cosa copre
- Commenti in inglese come vuole il gate del repo
- disk-frugality: commenti in inglese come vuole il cancello del repo
- niente percorsi dell'harness
- disk-frugality: niente percorsi del harness nella change
- ci-impact: a wide PR change is cut to 24 specs (smoke + most reached) instead of the whole e2e tier; the lot runs the rest
- disk-frugality: nessuna cartella rimossa o liberata con file ignorati suoi, commento sulla card in review liberata, TOPICS_BACKUP_KEEP minimo 3
- Sessioni autonome: compattazione a 200k (CLAUDE_CODE_AUTO_COMPACT_WINDOW)
- tetto di 15 min e GOMAXPROCS=4 sul typecheck (tsc nativi appesi saturavano il runner Hetzner)
- Commenti in inglese, tipo dell'env
- si riprende un tentativo solo se il ramo è sicuro, il rinvio non pulisce il worktree ripreso
- disk-frugality: nome in inglese riconosciuto dal cancello
- commenti in inglese come vuole il gate
- test carryover: git con l'ambiente isolato
- disk-frugality: test del controllo dei file ignorati legato a WORKTREE-STD-03, scenari aggiornati
- disk-frugality: test della card in review compattati, eccezione di dimensione motivata per il runner del GC
- disk-frugality: runner del GC di nuovo entro 800 righe, niente eccezione
- disk-frugality: niente percorsi del harness nel commento del controllo
- ripresa fail-closed, nel dubbio si riparte dalla base; scout sonnet solo sotto un genitore Claude
- nome in inglese per il gate
- Sweep delle card unpushed: ognuna giudicata su origin/main, landed+chiusa o unlanded
- cartella del worktree sparita = si riparte da zero, il motivo nomina il ramo locale
- Il bundle del nodo non si scarta più per una verifica uccisa dal tempo
- check and client-bundle run on GitHub-hosted runners, off the shared node queue
- Main di nuovo verde: fast-xml-parser 5.12.1 nella landing (GHSA-7cfw-w2rf-f3jc)
- Board deferred row: closing it on resume, and the way-back row only where something would fold
- **processes** · declare the requirement covered by the command cap test
- **schedule** · il test MCP in ombra dichiara cosa copre
- Taste floor lifts only sonnet/haiku, tighter taste words, not switchable by design

## 2.5.50 — 2026-12-01

### Correzioni
- **security** · IPv4 filtered keeps the firewall on, IPv6 gap is its own warning

### Sotto il cofano
- **security** · v4-only firewall stays on
- Test sotto carico: import statico in dispatchLoad e timeout largo sul test del cache login
- ci-impact: the integration lot runs the whole tier before the land; ci-latency leaves lots out
- ci-latency test: fixture carries head_branch so the server typecheck stays at 0

## 2.5.49 — 2026-12-01

### Sotto il cofano
- blocked-by chip spec opens the later row to find the folded card

## 2.5.48 — 2026-12-01

### Sotto il cofano
- Keep the download fix in the native shell only: the denied-folder line in the Tauri-only panel needs a visual proof CI cannot shoot
- Rimbalzi automatici: i commenti api/mcp non azzerano il conto; niente riga di tetto indagini sulla card
- Automation gate starts as a warning; replay reads WAL copies and groups main-ci by its key
- ci-impact: a file no spec reaches runs the smoke on the PR, the whole tier stays on main
- Node reports available RAM per platform (vm_stat, MemAvailable), no figure when unreliable; RAM note reaches the capacity line (posti-relativi T1)
- Baseline sicurezza: accetta l'avviso cross-spawn (solo Windows), picomatch risolto
- La pausa della board per un nodo muto scrive la riga di servizio nel report
- Deadline on the vm_stat read, scan lists, rename Linux memory parser
- Sonda heap: censimento del DOM staccato e corsa lunga configurabile
- cross-spawn 7.1: avviso critico nuovo che rendeva rossa la CI
- niente avviso IPv6 con regole illeggibili, porte dei profili ufw
- write D20 visual proof for 2 file(s)
- use the shared Button and Select in the deferred row (design-system gate)
- Revert "Baseline sicurezza: accetta l'avviso cross-spawn (solo Windows), picomatch risolto"
- Test dalla route: un commento via API non azzera i rimbalzi automatici
- e2e for the deferred row; blocked-chip and live-fields specs open the row first
- La cura del nodo muto non apre indagini per le card sganciate e la nota arriva nel report
- write D20 visual proof for 1 file(s)
- specs that seed blocked or snoozed cards turn the fold horizon off
- intake-link spec keeps the chained blocked card in its column
- deferred-row spec opens the board through a real project like its siblings
- card-forma-minima: the approval of the drawer, recorded where taste is kept
- card-forma-minima: every task done, the drawer approved

## 2.5.47 — 2026-12-01

### Sotto il cofano
- Re-run CI: macos runners timed out (card 64b1f052)
- measure PR verdict latency, give runners back outside the run's verdict
- Rilancia la CI: PALETTE-19 rosso senza legame col diff
- fold cards that cannot move yet into a quiet row at the foot of the column
- git-env gate: explicit timeout for the repo-wide scan
- Ceiling on automatic cards: repeats become comments, cures without a reason are refused
- Visual proof entries for the quota menu and settings section (card 64b1f052)
- card-forma-minima, la barra arriva a chi lavora la card e le tabelle morte vanno via
- Automation gate covers the reminder sync: one key per reminder
- card-forma-minima T1: the card's bar reaches whoever works it
- card-forma-minima T3: drop three card tables nobody reads
- card-forma-minima T2: the bar is read and written in the card's drawer
- change «ti aspetta, un solo conto» (una regola, un elenco, un numero, un revisore)
- declare what ci-latency test covers (GATE-26)
- declare what the deferred-cards test covers (BOARD-DEFER-01)
- card-forma-minima T1: the bar reaches a card worked by a node
- card-forma-minima T2: a bar field left alone does not undo one written meanwhile
- card-forma-minima T1: the agent checks the bar before it delivers
- card-forma-minima T2: the bar is read first, and where the delivery is decided
- card-forma-minima T2: one Italian name less in the baseline
- card-forma-minima T2: the field test proves that nothing was saved
- card-forma-minima: first of the details, and a red clause is work left
- attesa del loader derivata dal tempo di tenuta del modello finto
- Taste work inside a card starts on Opus: detect it from the sub-agent prompt
- Take main's version of the unrelated files
- tetto di 10 minuti alla suite dei file toccati, con i file più lenti nominati
- dichiara cosa copre il tetto di durata
- machine-firewall: unexport unused helpers, tidy bloat baseline
- Un nodo muto non sgancia le card e le board solo Mac
- ci-latency: rename a variable for the identifier-language gate

## 2.5.46 — 2026-11-30

### Correzioni
- **tests** · zone fallback marker and two same-name types allowed (red on main)
- **test** · primary-switch-precopy destructures the move result (typecheck red on main)

### Sotto il cofano
- Primary switch: break the import cycle between switch and pre-copy helpers
- Nodo cloud: Node si scompatta con --no-same-owner (#2035)
- Mail rules: migration after the latest one in the manifest
- Mail rules: home labels live in the panel's own catalogue; merge main
- topics/happy-ruby (card 50d5f97c) (#2017)
- topics/tangled-rampart (card a876f46b) (#2001)
- Mail rules e2e: look for a send button, not the word
- la stringa dei posti sulla stessa riga, per non far crescere i18n-it
- posti relativi su ogni macchina, inventario per sessione, congela e sposta (#2044)
- Move the task sub-agent model strings to their own i18n leaf to stay under the bloat ceiling
- il commento non promette più la traduzione in streaming (card 78c94922)
- Reorder the migrations manifest after the merge
- Register the task-model i18n leaves with the UI language scan
- Project limit as a share of the day's quota, with units and an unblock question with three buttons (card 7195a878)
- Project limit share: remaining files
- Project limit: no row means no limit, warn when the day quota is unreadable (card 9a3d5e7b)
- topics/weighty-apple (card 868a88bf) (#2042)
- topics/free-jackal (card 530d7271) (#2049)
- name the four delivery checks that sent cards back (#2046)
- Cancello del checkout vivo: ignora il corpo di un heredoc (#2047)
- Modelli Claude: un CLI trovato solo sul PATH si scansiona davvero (#2053)
- Project quota menu: no row shows none chosen with the default only proposed; honest copy; warning throttled by the given clock (card 64b1f052)
- topics/dusty-equator (card 136e04ec) (#2036)
- topics/comely-acorn (card 45ea106d) (#2045)
- topics/genial-snow (card 4d320826) (#2039)
- topics/casual-hedge (card 938de9c6) (#2013)
- topics/fabled-beacon (card 7befe38f) (#1997)
- Ship only the primary switch's media working set, not the whole folder (#2059)
- Mark readProjectLimits as test-only (dead-code gate)
- topics/pristine-midge (card fbe1beb5) Renumber duplicate spec ids on realign (#2060)
- write D20 visual proof for 2 file(s)
- Residuo non committato, messo al sicuro dalla potatura
- Allow the keep-awake helper in the spawn-deadline list
- node-pool: send anthropic-version in the model token probe
- Record the bloat growth main left unrecorded
- Rename the task-model migration so the subagent sweep test does not pick it up
- node-pool: test that the model token probe sends anthropic-version
- Identifier gate: know nfd and longest, used by the primary switch working set
- Identifier gate: lock in the lower baseline
- Bloat baseline: record the sizes already on main after the realign
- Register the words main left out of the identifier-language list
- MACHINE-19: heavy job placement, Chromium in node recipe, server memory ceiling
- Tail window: a short read is the end of the file, never loop on it
- MACHINE-19: declare heavy-placement as a knip entry until the chat launches use it
- MACHINE-19: declare which requirement the heavy-placement test covers
- A 409 on one retired mirror no longer stops the sweep of the whole node (#2065)
- topics/neat-ocean (card 37db7d1a) (#2050)
- topics/olive-stone (card c78fe0c8) (#2051)
- write D20 visual proof for 4 file(s)
- Bundle budget: total_assets follows the CI measure of main (10.468.005)
- Raise the total_assets bundle ceiling for the sub-agent model setting row
- Bundle baseline: total_assets al valore misurato su main (la cura toglie codice, la deriva viene da main)
- Pairing reuses the machine the server already knew; the boot hold skips the local row
- Open POST /api/nodes/primary/have to the node cookie and surface a refused lookup
- Allow the two scheduled-job wire types and mark the browser zone fallback
- Attachment delivery: long names, NFD, every column, streamed scan
- Test keep-awake release at shutdown
- il ragionamento si traduce all'apertura della riga, non in streaming
- Nodes report free RAM and the overflow cuts their seats to it (posti-relativi T1)
- **dispatch-overflow** · dichiara @covers KANBAN-132
- write D20 visual proof for 1 file(s)
- Regenerate migrations manifest after merge (card 64b1f052)
- Test that a refused pre-copy lookup reaches the switch report and the log
- Fix two guard tests red on main's scheduled-jobs files
- Stage browser downloads and deliver them to Downloads off the main thread
- aspetta la fine del turno tenuto aperto dal modello finto
- Sistema due guardie unit rosse ereditate da main (zona fissa, specchi di tipi)
- **e2e** · aggiorna durate shard dal nightly del 2026-11-30 [skip ci]
- topics/harmonic-eagle (card f33c9d38) (#2094)
- Move the download Finished tests out of browser_panes.rs to keep it under its size ceiling
- Rigenera il manifest delle migration dopo il riporto
- Rinumera il requisito del commento tardivo a KANBAN-133 (130 preso da una change aperta)
- Seats count the running cards on top of the free RAM; stale reading expires (posti-relativi T1)
- solo ricetta Chromium e tetto memoria con test; via heavy-placement non collegato (MACHINE-19)
- Regenerate migrations manifest after second merge (card 64b1f052)
- Fix move() destructuring in primary-switch precopy test (broken on main)
- Fix server typecheck: destructure uploaded in primary-switch-precopy test
- Firewall check: reachable ports per IP family, public IPv6 without filter, firewall named in the detail
- Corregge il tipo di ritorno di move nel test di primary-switch-precopy (typecheck rosso ereditato)
- node port 3300 inside the CI firewall, slots 0 honoured, PATCHes retried after a boot hold
- Corregge il tipo del risultato nei test del precopy (typecheck:server rosso su main)
- Project quota meter e2e: read the share of the limit the meter now shows (card 64b1f052)
- precopy test: read uploaded from move()'s result object
- Machine security: drop dead re-export and parseSsListening, tests import from machine-firewall
- Rename local to pass identifier-language gate
- Project quota meter e2e: Dashboard row reads the share used (card 64b1f052)
- rerun (flaky watchdog TERM test and Cargo PTY test red on main)
- Un nodo spento da ore esce da solo dalle macchine scelte e rientra quando risponde
- topics/lucid-pyre (card 5e7adbea) (#2069)

## 2.5.45 — 2026-11-30

### Correzioni
- **review-sweep** · interrupted measures no longer consume a review try
- **review-sweep** · pause after an interrupted measure too, not only after a verdict

### Sotto il cofano
- Declare what the occupied-ports test covers
- Bloat baseline: one more file over 800 lines (tasks-ci-phase.ts) after the realign
- Fix the drifted migrations manifest and finish the taskSubagentModel setting
- Model token rotation: drained-node one-shot, root-only env file, settings written as topics, real health check, flock; no server change
- Lavori programmati 7/8: modo ombra e convivenza col motore esterno
- Carry bloat/dup baselines through the merge with origin/main (KEEPAWAKE-01)
- force (approve anyway) clears the red-checks gate only, not the merge-off hold
- Specify the ports-in-use requirement the occupied-ports test covers
- Rigenera il manifest delle migration (modo ombra)
- Riporta origin/main: redComment spostato in ci-phase, soglie aggiornate
- Primary switch: skip attachments already pre-copied on the receiver (same size and hash)
- Aggiunge la migration del modo ombra alle liste dei test
- Primary switch: move the pre-copy helpers to their own module
- Misura prima della review: il checkout segue il commit riallineato; test del cablaggio e JSDoc sistemati
- Primary switch: drop an unused import
- Spec-flow come mappa unica: requisiti per «tutto sul server» e id senza doppioni (#2027)
- Primary switch: ignore the pre-copy folder, document RSYNC_RSH
- Primary switch: keep the pre-copy folder name private to its module

## 2.5.44 — 2026-11-29

### Sotto il cofano
- Declare keep-awake spec (KEEPAWAKE-01), share the behaviour toggle, rebase dup baseline after merge
- a measure verdict that answers during a new launch of the card is dropped
- Uno stop macchina su un turno vuoto di un lavoro programmato lascia la nota di stop: la ripresa al riavvio non rimanda il prompt
- Tolto il frame orfano stream:reasoning_translation e provato che il handler non traduce in streaming (card 6c40f660)

## 2.5.43 — 2026-11-29

### Sotto il cofano
- **e2e** · chat-rows-layout keeps the reading the poll accepted instead of measuring again
- Ripasso a orario: cede al freno risorse e a un tetto giornaliero di giudizi
- Lavori agente: un turno chiuso con avviso (rifiuto, max_tokens, vuoto) chiude in errore, non ok
- Ripasso a orario: corsia condivisa col cancello dei check e tetto giornaliero dei giudizi nel DB
- A quiet note never requeues a node card, and Stop during cancelRun never undoes itself
- Test the router's node checkout wiring through an exported factory
- approve closes a card the audit shows on main (witnessed or not), same reading as hasDeliveryToMerge
- Ripasso a orario: tabella dei giudizi in migrazione, test della corsia occupata, commento sul tetto reale
- Bloat and duplication baselines for the node delivery measure; one shared gate leg
- Share the person-speech predicate between auto-land and the node's late-comment gate, and guard requeue against a run already replaced during the cancel await
- Declare the requirement covered by the router node checkout test
- Lavori programmati 5/8: ritenti, tetto di durata e freni per i lavori con agente
- **e2e** · chat-rows-layout scrolls the live row in one atomic page read
- Test that tryLand writes the stale-checks note only for checks on another commit
- Inherited red: map card checks to main's real job names; read the last concluded commit of main
- Fix the type of isPersonSpeech's author field, and the test's host casts
- Ripasso a orario: il trigger sul verde parte dopo che la gamba ha rilasciato la corsia
- Repair-order realign reports back through onRealigned
- Mail rules panel: list, order, new rule, history of actions; e2e spec at 375 and 1440 px
- Declare what the mail rules tests cover
- Share the beat timer, the JSON body reader and the test db tracker so the mail rules code stops cloning other files
- Mail rules panel: shared field controls, visual proof entries; merge main
- Mail rules store: NewRule stays private; merge main
- name the cause when the continuous copy dies
- Mail rules test: local NewRule type
- Mail rules test: import the rule type
- Dà al beforeAll della porta chat un tetto di 60 s contro i rossi sotto carico
- Traduzione del ragionamento solo a riga aperta: niente piu chiamate per frase mentre il modello scrive (card 6c40f660)
- write D20 visual proof for 6 file(s)
- Agents see the ports other projects already hold (list_processes + kickoff line)
- Mail rules: lint fixes (helper name, unused type)
- Node delivery: measure before review detached from the reconcile pass, verdict applied when it answers
- Il tetto di durata chiude il giro timeout dall'esito del drain, non da turnOpen dopo lo stop
- Keep the computer awake while an agent works (setting on by default)
- Declare KANBAN-LAND-NODE-CHECKOUT-01 in the kanban spec
- Mail rules: English helper name
- approve waits for the land only when hasCodeToLand (shared with the client's land button)
- rename evidence type
- Renumber the node-comment requirement to KANBAN-130 (KANBAN-129 is now taken on main)
- Cover the ports wiring: pure owner map, list_processes and kickoff tests, shorter kickoff line
- Pre-review measure: stale verdict dropped, shutdown marks measuring cards, wall-clock ceiling, unmeasured is not green
- Add a configurable model floor for sub-agents spawned inside a board task
- Regenerate migrations manifest; log keep-awake hold once per busy period
- Il tetto di durata ferma il turno dalla route di abort (uccide il processo del provider), non dal solo controller
- check-design-system back to --changed on pull requests until node cards get a visual proof
- Pause gate: a scheduled job body is an automation; one shared definition of a machine turn
- Regenerate the MCP tool surface golden for the list_processes description
- Pre-review measure: unmeasured answer concludes instead of leaving the card in progress, verdict guard checks inFlight/launching, restart guard test
- declare MACHINE-08, the requirement replica-doctor proves
- Model proxy token: root-only EnvironmentFile, two-token rotation with detached swap, real-call health check and rollback
- Hand the reorder commit to the realign caller

## 2.5.42 — 2026-11-29

### Correzioni
- **chat** · an answered question that still reads running keeps its one-line recap instead of auto-opening its card

### Sotto il cofano
- pin the kind of the land note in a test; fix the approve note wording (it/en)
- **e2e** · chat-rows-layout reads the rows in one atomic page read, not through detachable handles
- Ripasso a orario più rapido: 3 posti, parte al verde, un verdetto per commit, log per verdetto
- il goal giudicato durante la pausa riparte con Continua; baseline bloat unita
- Rosso ereditato in attesa invece del rimando; consegna dal nodo misurata prima della review

## 2.5.41 — 2026-11-29

### Sotto il cofano
- nodes/runs: a backlog copy blocked by a live dependent stays claimable, blocks the resend too
- Mail in attesa: la spec chiude il cassetto sul telefono e accetta l'etichetta in elenco
- dup baseline: +7 righe dal cancello di pausa
- Realign su origin/main; test dei lavori agent riusano migratedDb, runsOf e insertJob dei comandi (check:dup sotto baseline)
- Never treat the Stop button's own note as a late person comment

## 2.5.40 — 2026-11-29

### Sotto il cofano
- approve on a not-merged branch with auto-merge off keeps the card in review
- Mail read: read_mail through the adapter, search_mail over received headers, text in a frame it cannot close
- Mail read: one MAIL_TOOLS spread keeps tool-catalog under the bloat threshold
- Mail in attesa: banner su card e chat, elenco delle attese aperte, stati visibili (P6)
- Mail rules (P9): tables, engine, classifier and draft ops, route
- lo step native git status parity manca --timeout, muore a 5s su Windows lento
- Test the mail rules (P9): once, order, own sends, fixed card text, refused saves, no sending kind, model sees no body
- Mail in attesa: rotte della UI in un modulo a parte, nomi in inglese per i gate
- **e2e** · aggiorna durate shard dal nightly del 2026-11-29 [skip ci]
- Re-measure: webkit ask-user-question failed under load 47 on a spec this branch does not touch
- Prova visiva del banner di attesa mail a 375, 768, 1440 e 3440 px
- Mail in attesa: pulsante annulla con il Button della board
- Mail in attesa: il test delle rotte dichiara il requisito
- Mail in attesa: i cataloghi nell'elenco dei cataloghi di traduzione
- Re-measure: browser-host-away and topics-check failed on specs this branch does not touch
- Mail in attesa: il test delle rotte copre MAIL-06
- Re-measure: webkit ask-user-question multi-client flake, a spec this branch does not touch
- Mail in attesa: la spec e2e cerca Annulla dal suo contenitore

## 2.5.38 — 2026-11-29

### Correzioni
- renumber D20 visual-proof requirement to KANBAN-129 after merge clash with the snooze feature's KANBAN-128
- **review** · approve on a board with auto-merge off keeps the card in review unless the work is already on main; land-button words queue the land

### Sotto il cofano
- Fix with a route test: a message sent by an agent is not a person's turn
- Il controllo del commento tardivo esce in un file a parte: il dispatcher del nodo resta sotto il tetto
- Dichiara cosa copre il test fromAgent
- Node row takes the hostname the node reports, so a primary switch finds a node paired through a tunnel
- Devices level: one row per physical machine, hub and board data merged on stable host
- **design** · pin spec-flow 0.8.1 and record the native-tag debt
- Bound the transcript tail reads of the session tracker to a 16 MB window
- Declare the tail window requirement and what covers it
- import di harness alla revisione 2807e6a
- Revert «Merge pull request #1893»: PANE-03b rosso su main solo con questo ramo
- Rename two identifiers the language gate rejects
- slow topics list ignores a cancelled GET; undo of a closed tab refocuses it in the store
- Dichiara il requisito del test sul flusso di rilascio e riallinea main
- Rimette #1893 su main: PANE-03b non era suo
- fix the 3 review-blocking defects on "Nodo principale" (T8)
- Drawer del task: dettagli e consegna in testa, conversazione sotto
- drawer del task con testa compatta, conversazione sempre di default
- commenti e porta del pannello consegna allineati alla testa compatta
- Re-measure the pre-review gate: primary-role-two-servers fails to boot its child servers here, no server or shared file in this diff
- primary-role-two-servers: the spawned servers opt out of worktree isolation so the tunnel port survives when the suite runs from an agent worktree
- video setting moved to file level, Playwright refuses it in a describe group
- Head strip: one open region at a time, capped at 30vh; decision buttons keep the touch target on coarse pointers
- Head strip no longer closes the workspace when a region opens (side by side they coexist)
- primary-role-two-servers: drop the duplicate worktree opt-out main already carries
- e2e F02: the slow tool runs 1200 ms, past the 250 ms anti-flash delay, and the wait names whether the body never opened or never closed
- Re-pairing finds a renamed node by address; credentials-dir identity accepts the ACL mask; reported hostname is cleaned
- Rename new identifiers to English words
- Mail waits: raise dup baseline 5397 -> 5406 after merging main's drift
- Tail window: tighten the log threshold comment
- Re-measure the delivery: the previous commit got no CI verdict
- Rilancia la CI: l'ultima corsa non ha avviato i job
- Mail waits: regenerate migrations manifest in version order after merging main
- Re-measure: previous CI run had no jobs
- Il riallineamento riordina il manifest delle migration anche quando main è già dentro il ramo (fusione a mano con merge=union)
- Re-run CI for the node hostname and identity fixes
- Riporta sotto i tetti di bloat il riordino del manifest
- Test the real nodeDeliveryCheckout closure, not a stand-in
- Il commento tardivo e la sua nota escono dal dispatcher del nodo: il file torna sotto il tetto
- una macchina fisica, una riga, abbinata sull'id del server del provider o sull'host riportato dal nodo
- start every card preview from an empty database
- Il riordino del manifest migration funziona anche sui rami piantati senza worktree
- Lavori programmati: porta della chat vera per l'azione agent, esecutore registrato al boot, testo finale su stdout_tail, archivio al spegnimento
- Il commento tardivo vale anche dopo un riavvio del server; le corse delegate non vengono cancellate
- Il riordino del manifest migration controlla il commit e la rigenerazione, e lo dice nel log
- Rilancia la CI: F02 (animazione tool in chat) rosso a vuoto, estraneo a Dispositivi
- Regenerate the embedded migrations manifest for node_run_briefed_at
- Re-measure: e2e F02 red on an unrelated spec
- Re-run CI: e2e chat red unrelated to the node hostname and identity changes
- Realign su origin/main; agent-chat-door test dichiara @covers SCHED-05
- Bound the group scan's mkdir retry so a dead TMPDIR cannot spin a leader forever
- Auto-land and node meter say why a card is stuck on stale checks
- trace the empty-database test to a spec requirement
- a live body follows its content height instead of stepping; swap-exhausted test waits for the round, not a clock
- the content follower keeps its height across renders
- keep the callback ref in an effect (lint)
- Head strip: the one «more» toggle is a known raw control in the design baseline
- follow a content change in the layout phase of its render
- Rilancia la CI: l'unico rosso e' F02 di chat-transcript-motion, che questo ramo non tocca
- the open/close animation starts from its first painted frame
- a fold uses a curve that is gentle at the start, so a late first frame does not step
- the fold clock starts two frames after the fold is made
- Re-run CI on top of main with the e2e fixes
- Place node_run_briefed_at at the end of TASKS_DDL and fill it in the all-columns fixture
- swap-exhausted test: dump the state when the third round does not start (temporary diagnostic)
- swap-exhausted test: the third round is a third registered run, not a marker file the shell may touch twice
- Re-measure: F02 chat-transcript-motion failed on a commit this branch does not touch
- Rilancia la CI sul main aggiornato: i rossi e2e sono estranei a Dispositivi
- nodes/runs: an idle backlog or changed-request copy is replaced by the new run instead of replayed
- nodes/runs: a queued todo copy whose archive is refused is an error, not a second run

## 2.5.37 — 2026-11-29

### Sotto il cofano
- ciclo di vita: una mail tagliata da un riavvio riprende da sola, senza doppioni
- ciclo di vita: il git sincrono del contatore delle perdite e' dichiarato nell'elenco
- retirePreviousRun legge node_run_id dal DB; test corsa solo nella colonna
- la card a calendario sceglie il fuso fisso dal controllo a segmenti
- check-bloat: i18n-en.ts registrato a 3860 con le stringhe del fuso
- Il requisito del commento sul nodo diventa KANBAN-129: il 128 era gia' preso dal rinvio

## 2.5.36 — 2026-11-28

### Sotto il cofano
- change ciclo di vita: niente percorsi della cartella privata
- ci-evidence: reuse the pull request already measuring an identical commit
- Boot wait of a returning primary: every paired node must confirm the epoch, pairing stays open, and the wait is visible with a way out
- Name the fake node behavior in American English, as the identifier gate expects
- Show the boot wait of a returning primary at the top of the app, with the way out by hand
- Il nodo cancella e riaccoda la corsa se una persona commenta dopo la nascita del brief
- Fix the two gate findings of the boot wait: a test typed its fake identity too narrowly, and a store name the identifier gate does not know
- Name the requirement the boot-wait tests prove, so the spec coverage sees them
- il pin vale solo per le card in todo
- Time zone follows the user: local schedules, long-lived processes, clock line in every envelope, setting in Appearance
- Dichiara il requisito KANBAN-128 per il test del commento sul nodo
- ciclo di vita: le 14 perdite trovate dalla revisione, e l'invio tagliato resta aperto per Attilio
- Recalculate local cron schedules when the zone changes; read hour histogram and floating iCal times in the user's zone
- Release held turns together, announce owner alert asynchronously, pin agent messages vs check-ins and quota routes in sw.js
- Record the size of i18n-en and tasks/status after the pause strings, with live exceptions
- @covers MACHINE-08 on the primary tray test, add the delta spec
- Renumber the time zone migration: 20261128110000 was taken by the card snooze on main, so the live DB would have skipped it
- Fix CI reds: outbound set with primary:hold, deadline on claim command, banner without raw px
- ci-evidence: fix review red after merging origin/main
- fuso con lo stesso nome in ogni motore e card che scelgono il fuso fisso

## 2.5.35 — 2026-11-28

### Correzioni
- **board** · asse memoria, il padding sinistro cresce con le cifre del massimo

### Sotto il cofano
- Follow the branch tip for a node checkout when deliveryCommit is stale
- niente fusione su un file in parte in stage, niente scritture sopra un agente
- wiring test for the 15 s beat
- node-pool: il bundle porta al nodo solo i commit che origin non ha
- barra del ciclo di vita: posti fermi come li vede il freno, sonno e Mac in viaggio
- Write every time shown to the user in the device time zone, not a fixed one
- ciclo di vita: T0-T5 chiuse con la barra verde, T6 resta da applicare nel repo jarvis
- Nodo principale submenu (who commands, since when, silent primary, hand over by hand with confirmation); /api/machines names the primary (T8, 1fd5c33b)
- **board** · DISPATCHDASH-06 cerca il grafico dentro il pannello impostazioni
- **board** · DISPATCHDASH-06 un test per larghezza e massimo, navigazione fresca
- **board** · DISPATCHDASH-06 accetta il massimo arrotondato dell'asse
- findLostLines accanto al suo unico utente, perdite.ts dichiarato script a mano

## 2.5.34 — 2026-11-28

### Correzioni
- D20 proof runs even behind own evidence or a dead page, git identity covered
- **land** · lint:design-system --changed uses a lone comma, not an empty string
- **schedule** · close review gaps on the agent job action (R15-R20)
- red CI static guards after D20 merge -- reuse holdsOwnEvidence, drop stale sync-spawn-scan entries

### Sotto il cofano
- node-pool: handover gate on Linux, best-effort local machine id write (T5 review)
- Fix sweep remeasure losing the realign's commit for a planted node branch
- Mail waits: realign with origin/main, record status.ts growth and dup baseline after merge
- continuations are automations (hookNudge gated), push buttons and alert ranking, check-in gate test, restart caveat, minor fixes
- record D20 visual-proof wiring growth in the bloat baseline
- Rename ranking identifiers to English words
- Mail waits: use example.* domains in address.ts RFC 5322 comment
- Keep client/public/sw.js identical to public/sw.js
- Mail waits: add wait_for_mail and cancel_mail_wait to TOPICS_BRIDGE_TOOLS
- ciclo di vita senza perdite, sette tracce e una barra sola
- il viaggio dentro la barra (altra rete, sonno, fuso)
- migrazione del SOUL: rifiuta di perdere righe prima di scrivere
- una card lanciata su un nodo non resta ferma dopo un riavvio
- freno delle accensioni: cede al battito del nodo, il veto a nodo vivo non conta
- nella cartella viva fotografa il lavoro e non chiede lo stash
- node-pool: il nodo si riallinea a posti pieni, anche col commit solo sul Mac
- barra del ciclo di vita: contatore delle perdite e passaggi su una copia

## 2.5.33 — 2026-11-28

### Correzioni
- **board** · one rerun per run, yes needs a green github-ci row, intent at birth on session and MCP
- D20 visual proof self-commits, costs less, and the PR gate reads its real base
- **land** · static design-system gate matches ci.yml's --changed "" form
- **board** · skipped CI is not green, agents may only send no, tests for the settings guards and the board-door birth

### Sotto il cofano
- wake_at migration after the review-remeasure one
- Mark the two test-only exports of the primary claim internal, so production dead code stays at zero after the merge with main
- visual proof for the popover (card-snooze)
- Etichetta famiglia: il figlio in piccolo (token mini), la madre a token compact
- Regenerate migrations manifest after merging main
- Mail waits: RFC 5322 sender, DMARC bound to the sender's domain, claim held on the wait, cancel releases the card
- Visual proof of the pause strip at 375/768/1440/3440 for the touched UI files
- Test del cablaggio del riallineamento sul checkout di nodo e conteggio deriva senza i commit di main
- Mail waits: claim hold on the scheduled_by line, English comment and name in mail-wait tools, lower dup baseline
- Regenerate the embedded migrations manifest after the wake_at rename
- send_mail chat confirmation: end-to-end wiring test, prefer the pending twin, one entry for question and answer, 400 on an empty answer
- Pastiglie riga Board: il nome della madre viene dall'indice completo, mai dall'id nudo
- Mail waits: tag the right rules, catalog the two new MCP tools, test the forged-sender parser
- Fix gates-ci red on the agent action of scheduled jobs
- Test del drift falso dopo due riallineamenti (card f8d676eb): i commit di main non contano come aggiunti dopo
- Fix type narrowing on RealignOutcome.commit for the unmeasured-gates fallthrough
- UTC-normalized wake, fresh mandate on release, beat wiring tested, sturdier sweep tests
- trim status.ts under the bloat ceiling

## 2.5.32 — 2026-11-28

### Sotto il cofano
- Solo Mac: ritira la corsa vecchia sul nodo prima di tornare in locale
- type retirePreviousRun
- Primary claim, review fixes: the claiming node boots as the primary on the restored copy, the claim needs a fresh call from the primary, only a paired node can retire this server, and a returning primary holds every write until a node answers at its epoch
- Mail waits: split tool defs out of tool-catalog, trim status.ts, refresh golden, English names
- viewer-zone chip, primitives in the popover, KANBAN-127
- send_mail chat confirmation after a restart: the click is bound to the message (digest), not to the chat row
- node-pool: role from the server's own machine id, no empty-registry primary, tunnel liveness tied to our ssh (T5 review)
- Project quota: limit_none arrives by its own additive migration (table is live since 20261119); test from the live schema
- Drop unused join imports
- Trace live-schema test to USAGE-29

## 2.5.31 — 2026-11-28

### Novità
- write visual-proof.json automatically on delivery, re-enable the PR form of check-design-system

### Sotto il cofano
- **board** · suffix the second KANBAN-93 variant
- Primary claim: a node takes the place of a primary that died without warning, from the last replica of its DB, and the old primary stops writing at the first node answer that names a newer epoch
- send_mail chat click on a row the register already settled: answer done, touch nothing (no error painted on a sent mail)
- Land gates: install ceiling is a total budget, tests follow runBounded, route unmeasured path tested
- **e2e** · aggiorna durate shard dal nightly del 2026-11-28 [skip ci]
- Move noteStaleChecks out of tasks-ci-phase.ts to clear the bloat gate
- Mail waits: wait_for_mail writes one row, one wake, one deadline

## 2.5.30 — 2026-11-28

### Correzioni
- **board** · read red and rerun across every workflow a CI row names; refuse an empty github-ci job

### Sotto il cofano
- Land gates: unmeasured is not a conflict in the pre-review realign, install has a ceiling, wiring tested
- Pane store snapshot: exit flush always writes, dedupe tests, LEAK-03 spec describes the real mechanism
- send_mail confirmation in chat after a restart: the click on the panel sends from the register row
- Node meter: reattach the checkout to the realigned commit before measuring
- node-pool: one writer on the primary, the Mac as a node through its own outbound tunnel (T5)
- **board** · move the workflow-row tests to their own file (bloat ceiling)

## 2.5.29 — 2026-11-28

### Novità
- **usage** · owner guard, live-session refusal, deadline and incremental scan for top sessions
- **board** · per-check and per-card auto-merge beyond topics-app
- **board** · a github-ci row can name its workflow file (github-ci:<file>.yml/<job>)

### Correzioni
- **usage** · type the transcript line instead of any (any budget)
- **node-delivery** · widen the install-call slice for the restored detached checkout
- **schedule** · watchdog test signals the right subshell on macOS sh
- **subagent** · worker profile inherits model outside board tasks
- **design** · drop App.tsx raw-size drift past the check-design-system baseline
- **ci** · run check-design-system --changed on pull requests too
- **usage** · bytes-read counter as a scan argument, not a prod-dead export
- **db** · move the auto-merge intent migration after the latest one
- **design-system** · TopSessionsSection uses Button/TextField primitives

### Sotto il cofano
- Give PreviewButton its own key: it shared topic.id with ChangedFilesStrip
- **spawn-deadline** · list the detached session resume
- Comment in English in the rss growth spec
- Record the land guard's size as a live exception, not a silent bump
- Keep cards reachable when an aliased board id still holds cards
- Rename an identifier the language gate did not know
- LEAK-03, the pane store is written only when localSeq moves
- RSS growth spec: keep only the topic-switch loop that CI can drive
- Chat previews: memory admission, cap on live chat previews (default 2), button closes the oldest
- rename helper
- fix helper calls
- **design** · spec-flow 0.8.0 turns on check-design-system
- RSS growth spec: the bar is the snapshot write count, the RSS slope is informational
- Send a mail once even if the server restarts
- Primary switch: launches on their way to any machine are parked before the snapshot, the VAPID keys live in the state folder the switch collects, and nothing a switch leaves in a checkout is seen by git
- Add the agent action to the scheduled-jobs engine
- **board** · trace the auto-merge intent spec to KANBAN-127
- Pane store snapshot: write on every sequence tick but skip identical content (fixes remote updates not persisting)
- Primary switch: the receiver refuses before the commit a replica it cannot stop or a folder it cannot write, a failed replica stop throws before anything moves, and the sender retires only once the new primary confirms its restore; a failed restore is dropped and the sender stays the primary
- Pane store snapshot: leave the lastSeq counter out of the content comparison
- Project pause: no limit for rowless projects until 64b1f052 (single point: resolveProjectLimit)
- design-baseline: registra TopSessionsSection (debito di un file nuovo di main)
- node-pool: resolve HERE through symlinks, slots from env
- Mail inbox: declared mailboxes, a receiving round with a cursor, a Gmail reference adapter
- use design-system primitives (gate)
- Node delivery meter runs up to 3 checkouts at once; review remeasure count persists on the card
- Primary switch: the receiver asks again after the replica stop and right before the rename whether anyone holds the DB, the CLI prints a switch warning and exits 3, the legacy VAPID keys are copied and left in place, and the owner-only restore test runs on the new flow
- il selettore del dropdown segue la classe max-h-75
- Revert "TopSessionsSection: use design-system primitives (gate)"
- Design baseline: TopSessionsSection raw controls (primitives would raise deadcode-prod)
- Sidebar top sessions: use design-system Button and TextField, clearing the red design gate on main
- Review checks: put the repo's pinned Bun first in the child PATH
- Declare what the pinned-bun test covers
- REVIEW-BUN-01
- fast static gates on the realign merge before pushing
- Primary switch: the replica and the marker files get modules of their own so the switch stays under the size threshold, the lsof spawn is listed with its reason, the gitignore test runs git in the isolated env, and the CLI test names what it covers
- Mark the ui kit exports that the production graph now reaches but does not use
- Remeasure store: fix reserved-word alias, add real-DB test, regenerate manifest, order TASKS_DDL columns
- Record pre-existing design-system debt for TopSessionsSection (main merge)
- Pause tests: explicit 10 point limit row (no row means no limit)
- Mail inbox tests declare the requirements they cover
- Primary switch: the tests import the replica settings and the restore status file from their own modules, so production keeps no export only a test reads
- Revert "fix(design-system): TopSessionsSection uses Button/TextField primitives"
- Land gates: move static gates out of task-automerge, keep bloat under ceiling
- Solo Mac vince sul machine_id lasciato da un nodo; test del pin alla creazione
- Review sweep: remeasure store is required, tasks.test fixture covers remeasure columns
- Mail inbox: Gmail reads in chunks, the lease outlasts the longest round, tests catch doubles
- Project quota: meter shows spend with no limit; brake-born rows leave the limit unset (limit_none); docs aligned
- Land gates: install deps in the realign worktree, unmeasured verdict, pre-review gates
- Primary switch: after the rename the copy set aside is asked who holds it, and a replica a supervisor restarted while lsof answered undoes the rename and refuses
- baseline follows the scores that rose tonight [skip ci]
- Drop DEFAULT_LIMIT_24H_PCT (unused in production)

## 2.5.28 — 2026-11-28

### Correzioni
- **client** · stop the local pane-store write storm on every tab switch

### Sotto il cofano
- Spec project-merge: la colonna progetto della tabella vive solo nella vista di tutte le board, coperta da project-family-label
- Extract chat preview flow into preview-chat.ts
- Lavori programmati 3/8: job: spento dalla porta seen, esito di consegna nel giro, segreti fuori dall'adattatore
- Native child braked only by the real memory floor; refusal counts the parent's live children (card a2459567)

## 2.5.27 — 2026-11-28

### Correzioni
- **ci-evidence test** · make the detached→branch integration test actually bite
- **schedule** · watchdog TERM handler kills its sleep via $!, restore 20s test windows

### Sotto il cofano
- Adatta i test di task-automerge alla guardia del land per sovrapposizione
- Remove on-demand node-pool slots, keep the permanent node only
- Preview seed: correct the proven cause and lock it with tests
- Lavori programmati 3/8: registro di tool e spawn aggiornati per l'adattatore
- Run the foreign-probe of a mixed-ancestry land on an isolated worktree, never on the live checkout

## 2.5.25 — 2026-11-28

### Sotto il cofano
- Primary switch receiver: replica stopped and started around the DB swap, files before the DB with the role file last, room checked before the commit, one list of instance files (topic memory, waiting items, cloud runs, VAPID keys now travel)
- Make the walkFileTree yield test load-independent
- **schedule** · widen real-command wait windows to stop CI flake
- Dichiara il requisito coperto dai test dell'etichetta madre · figlio
- Primary switch: context files and agent engine settings travel with the instance list, a no_space refusal leaves the sender the primary (test), the probe resumes by session id and asks the real door
- Dispatcher node lane: the primary switch park and runsOn logic moves to its own module, bringing task-dispatcher-remote-node.ts back under the bloat ceiling
- merge in an open checkout unless the index is dirty or a modified file overlaps the merge
- Trace the systemd-temp-entries test to GATE-13 so check:untraced-tests passes
- Primary switch: the replica command spawn is listed with its reason, and the secret store file from main is named among the files that never travel
- Preview photo: the announced page is the contract, not the bare home

## 2.5.24 — 2026-11-28

### Sotto il cofano
- node-pool: realign the permanent node without draining slots
- cut-run test falls back to lsof on macOS and always kills the runner group
- Primary switch: a node launch counts as running on its machine from the moment it starts, is waited for or parked, and a run born under the fence is cancelled
- node-pool: AI bridge on the nodes and a cap on new cards when behind

## 2.5.23 — 2026-11-28

### Sotto il cofano
- Primary switch: destination runs parked, new primary id on the epoch, newer transcript wins, primary_moved under the fence, attachments travel, retired DB under another name, real-fence probe

## 2.5.22 — 2026-11-27

### Correzioni
- **node-mirror** · a null attachment is gone for good, not a hiccup to retry forever

### Sotto il cofano
- **openspec** · archive tetto-contesto-agenti; CHAT-COMPACT-06 joins the chat spec
- Catch a land denial with no sha, and reorder a misplaced docblock

## 2.5.21 — 2026-11-27

### Correzioni
- **native** · the agent's ceiling is checked when a turn starts; a lightened argument stays as it was
- **native** · an agent's ceiling never clips fresh tool results; token-audit bounds the markers too
- **native** · an agent's ceiling applies only on a turn a person opened; a resume keeps its request
- **native** · the ceiling skips a continuation, not every turn nobody typed in the composer
- **native** · a wake is a continuation too; one list of machine marks for continuation and sentByPerson
- **tests** · close the race between retiring the orphan guard and re-arming it

### Sotto il cofano
- Trace the main-claim review check to KANBAN-11, not a card id
- **openspec** · tetto-contesto-agenti, the ceiling at turn start and its three new scenarios
- node-pool: repo copy gets the drain fix (needs_input and waiting cards do not count), with a regression test
- Revert "Revert the detached node-check worktree: CI rows can no longer read a branch"
- **openspec** · tetto-contesto-agenti, the ceiling only on a person's turn; T4's bar is the share over 200k
- Primary switch: the fence turns the live DB read-only; scheduled runs drained and parked
- **openspec** · tetto-contesto-agenti, the ceiling skips continuations; a Discord message from Jarvis's channel gets it
- picker keeps projects under ~/.claude, a queued card can move boards, merged parent header shows its name
- Declare coverage of the merged-parent name test
- **openspec** · tetto-contesto-agenti, wakes are continuations
- awaitCiEvidence falls back to the planted branch when the checkout has none
- secret-store: fix three more ways to lose a secret
- node-pool: permanent node gets ci-governor files again (shared PERMANENT_FILES list), with a test
- Renderer growth bar: name the requirement it covers, and wait for the eviction instead of the clock
- Fix ci-evidence.test.ts type error for the detached-branch fallback test

## 2.5.20 — 2026-11-27

### Novità
- **native** · an agent's chats compact at an absolute token ceiling

### Correzioni
- **node-delivery** · move the spawn allowlist entry to where the install call now lives
- **tests** · the two-server test's roots outlive a normal run
- **tests** · retire the orphan guard right after the shared helper's server stops

### Sotto il cofano
- secret-store: mutex per file, derived recipient, Keychain limit and read-back, no env identity, secrets dir, CI age retry
- Preview seed: make the example topic standalone, not project-bound
- Cloud node: install WebKit so a card there can get a live preview screenshot
- review-checks brakes: load gets its own budget clock, only the load reason is released by it (card 9fecea98)
- review-checks brakes test: complete the spent clocks literal (card 9fecea98)
- age is a spawned test binary, not dead code
- Renderer heap growth bar: on-demand snapshot hook + e2e guard
- Prove "already on main" before writing it, and warn review of a false claim
- Preview seed test: declare the requirement it covers (KANBAN-126)
- Exclude systemd PrivateTmp entries from the real-tmp-folder check
- **native** · the ceiling reaches the loop inside the turn's own process
- **openspec** · tetto-contesto-agenti, CHAT-COMPACT-06 and its bar; token-audit measures an agent's calls
- **openspec** · no machine path in the proposal
- Renderer growth: weigh the churn lap in bytes, and give the footprint curve a verdict

## 2.5.19 — 2026-11-27

### Correzioni
- **gates** · record task-dispatcher-remote-node.test.ts growth with a live exception
- **gates** · drop unused nodeTokenPath re-export flagged by deadcode-prod

### Sotto il cofano
- the cut-run mutation is caught at the registration contract
- Card legata a un nodo pieno: il pavimento di memoria del Mac non la nasconde al controllo delle card ferme
- Card ferme: per una card legata a un nodo cade solo il pavimento di memoria del Mac, il disco pieno e la spesa restano un motivo (fermano anche la corsia remota)
- Revert "chore(release):

## 2.5.18 — 2026-11-27

### Correzioni
- **gates** · declare untraced test coverage, split node-client under bloat threshold

### Sotto il cofano
- Test della scala del bundle: un'identità git sua, il runner della CI non ne ha una globale
- Test della scala del bundle: main esplicito, senza config globale init crea master e set-head -a non trova la HEAD
- primary-role test: drop duplicated worktree opt-out after merge (card 9fecea98)
- **spec** · name E2E-GATE-15 for the orphan-guard cut-run test

## 2.5.17 — 2026-11-27

### Correzioni
- **dispatch** · split node-client.ts under the bloat threshold, name the reason for a declined remote claim
- **node-delivery** · widen the install-call slice after the checkout revert's extra comments

### Sotto il cofano
- Nodo senza origin: il bundle del ramo si allarga quando il nodo dice che gli mancano i commit
- Test della scala del bundle: il margine viene prima della storia intera, e «whole» non taglia mai

## 2.5.16 — 2026-11-27

### Correzioni
- **secrets** · pack refuses to write when the secrets file exists but did not decrypt
- **secrets** · read and unpack swallow only the decryption failure

### Sotto il cofano
- **dispatch** · native child ignores card reserve; mutation-killing tests for reservedMemGB
- Node reruns: the system's red/conflict send-back reaches the node brief
- check-bloat: record the overflow test growth of the CI-red bounce cards
- check-bloat: exception for the overflow test grown by the CI-red bounce cards
- **e2e** · aggiorna durate shard dal nightly del 2026-11-27 [skip ci]
- Impianto dei test di overflow in un modulo a parte: main torna sotto il tetto di check:bloat
- Node brief: scheduled-review send-backs and reviewer answers reach the node like the red bounce
- check-bloat: overflow test ceiling follows main down to 1631

## 2.5.15 — 2026-11-27

### Sotto il cofano
- DESIGN.md: approvata la prima riga del telefono sotto il titolo
- Il rimbalzo per CI rossa vale solo finché main è rossa; il testo all'agente dice di verificare il passo rosso

## 2.5.14 — 2026-11-27

### Correzioni
- **dispatch** · reserve per card net of its own measured tree, no double count in the memory brake

### Sotto il cofano
- Una card rimandata dalla CI rossa su main dopo il land non si chiude come già in main

## 2.5.13 — 2026-11-27

### Sotto il cofano
- secret-store: timeout sui comandi e voce nell'elenco degli spawn sincroni

## 2.5.12 — 2026-11-27

### Sotto il cofano
- Revert the detached node-check worktree: CI rows can no longer read a branch
- secret-store test: salta la suite age se i binari mancano
- Revert "secret-store test: salta la suite age se i binari mancano"
- installa age nel job unit per i test del deposito segreti

## 2.5.11 — 2026-11-27

### Correzioni
- **board** · resolve a merged parent's name in the cross-project table too
- **node-meter** · fall back to the planted branch when the delivered commit is not resolvable yet
- **dispatch** · long timeout for createRun, dedupe the silent remote-claim log line

### Sotto il cofano
- Fix queue order drift and false queue notes in the review sweep
- **review-checks** · split the mac-only isMacOnlyDiff coverage into its own file
- Drop the queue note and free a node delivery's local slot early

## 2.5.10 — 2026-11-27

### Correzioni
- **land** · block a manual land while the bar is still running
- **secrets** · age store filters unpack/read by the current allowlist
- **secrets** · age store keeps the whole file map, filters only its outputs, and never rewrites for refused names
- **dispatch** · a branch origin is only ahead on is already there
- **dispatch** · originContains fetches without tags, like fetchRemoteBase

### Sotto il cofano
- **dispatch** · the resting-seat tests fit under the file's bloat ceiling
- Prioritize human-confirmed lands in the review remeasure sweep
- Re-measure on origin/main 542bacb7d: remaining reds reproduce on a clean checkout of it
- Etichetta «madre · figlio» per i sottoprogetti accorpati
- rerun the touched-test check after a load-induced relay flake
- **relay** · retry tsc file listing once under load before judging the program
- Revert "test(relay): retry tsc file listing once under load before judging the program"
- Primary switch: the fence stops internal writers and node polls too
- Primary switch: node runs reattach on the new primary, ignore switch leftovers, finite drain timeout
- Primary switch: declare the requirement the node-run switch test covers
- rerun the review check

## 2.5.9 — 2026-11-27

### Correzioni
- **gates** · a template's chunks end at its backtick, not 400 bytes later
- **dispatch** · free a node seat a waiting run holds forever, log the silent remote claim, cap node calls with a deadline
- **gates** · templateChunks back inside ui-language-scan.ts's 800-line budget
- **browser** · resolve the installed playwright-core entry from its own manifest

### Sotto il cofano
- DESIGN.md: round 3 di tab e sidebar approvato (27/11)
- **review-checks** · cover isMacOnlyDiff and the swap-exhausted mac-only branch
- a riposo la prima riga della colonna sta sotto il titolo

## 2.5.8 — 2026-11-27

### Novità
- **board** · «Rimanda a <data>» — a backlog card wakes itself to todo
- **deploy** · Windows node scripts move into deploy/windows-node, single node-tools list, no personal paths

### Correzioni
- **server** · wire the wake-at release onto the schedule engine's recurring beat
- **nodes** · retry failed attachments, test previewImage, extract delivery mainRef wiring
- **board** · read the clock once per render in the load gauge
- **board** · close the review's 5 blocking gaps on archive/revoke/dedupe
- **land** · close a card whose delivery already reached main

### Sotto il cofano
- **e2e** · «Rimanda a» menu gesture at 375/1440 -- card parks in backlog with chip
- **kanban** · add KANBAN-123 for card snooze, point @covers at it
- Lavori programmati 3/8: correzioni della revisione (pausa R26, timeout adattatore, campanella, ripiego, raffica 24 h, fuso)
- Revisione del round 3: cancelli statici verdi, colonna che riapre l'isola giusta, semafori dalla sola finestra principale
- striscia A3 cumulata, una cifra per provider, orologio sul primo reset, righe attenuate, inchiostro chiaro/scuro (card a123eed9)
- **bump** · versione fissa del test non coincide più con quella reale (card a123eed9)
- **bump** · correzione del major atteso (card a123eed9)
- Riga archiviata in due tempi: prima esce, poi le righe sotto risalgono
- tolto l'aggancio di test che nessun test usa
- **bump** · pin the patch/minor/major case to a 0.x version
- Uscita in due tempi anche per le righe che non sono treeitem, semafori solo dalla finestra principale
- Il test del bump non presume che la versione di partenza sia diversa
- CI della PR: tetto del bundle sulla misura, test di bump senza la bomba del 2.5.7
- drop the packages.microsoft.com apt source before installing Playwright
- Il deposito dei segreti ha il suo requisito, MACHINE-06, e il test lo dichiara
- Il deposito dei segreti è dichiarato in attesa del suo primo chiamante

## 2.5.7 — 2026-11-26

### Correzioni
- **dispatch** · a card at work with no chip keeps its seat (NULL never matches IN)
- **land** · node deliveries with a null checks_state are measured again, and every mute exit of the meter says why
- **review-checks** · give isMacOnlyDiff's git read a deadline and list it
- **browser** · pin playwright-core to the exact locked version, install with integrity and a deadline
- **gates** · ci-impact fixtures no longer read as the file's own @covers
- **node-delivery** · say why on the card, and lock the install call with a test

### Sotto il cofano
- **board** · bloat baseline raises only tasks-land.ts, the one file the scheduled review pushes over its ceiling
- Evict idle hidden browser panes beyond the 2 most recent after 10 min, swap or not
- **e2e** · aggiorna durate shard dal nightly del 2026-11-26 [skip ci]
- a detached watchdog closes the servers and folders a cut run leaves behind
- trace the new archive and blockedByTaskId tests to KANBAN-123/124
- Tetto di spesa: la striscia resta sotto i 768 px; GAUGE-10 con istante relativo
- Remeasure review cards stuck with a null checks verdict, realigned on main
- Tab di lato: un passo sui quattro lati, isole che chiudono la colonna, riga archiviata che esce
- Fix the moved-aside-copy test: sweep the leftover, don't rely on path reuse
- Board settings: backlog triage row gets its icon like the rows above
- **browser** · cover installed-Chromium fallback and frozen lockfile install; silence install output

## 2.5.6 — 2026-11-26

### Correzioni
- **dispatch** · a remote run resting on a wait or a question gives its machine seat back

### Sotto il cofano
- **board** · scheduled review tests declare the requirement they cover; bloat baseline records the land growth
- ci-changes test: teach the evaluator needs.prepare-e2e.outputs.shards (PR value and none)
- G5 conta solo cio' che Topics produce; backup e db-backups tengono le ultime N copie (TOPICS_BACKUP_KEEP)
- La potatura dei backup tocca solo le copie automatiche di db-backups
- Disk budget: ogni cartella nel rapporto con tetti di default e crescita al giorno; potatura db-backups per data nel nome, verso il cestino
- backup-retention test: neutral name for the named-copy fixture
- Bloat baseline: task-dispatcher-overflow.test.ts at 1715 after two cards land together
- Backlog triage test: declares KANBAN-123 and runs git with the isolated env
- **bloat** · give the full-repo baseline check a 120s timeout
- Lavori programmati 3/8: consegna fuori dall'app con un adattatore, avvisi di guasto e strumenti per gli agenti
- Lavori programmati 3/8: gli elenchi degli strumenti includono quelli dei lavori

## 2.5.5 — 2026-11-26

### Sotto il cofano
- sibling-worktree merge is not live; tests assert landedNotLive/checkoutBranch/dirty-checkout
- pty-bridge test: attach the probe's error handler before connecting, so an older Bun does not surface the refusal as uncaught (card 9fecea98)
- primary-role test: let the child server open its tunnel port from a worktree (card 9fecea98)
- late-scan test: give the row 90 s to close, the run takes ~60 s on a loaded Mac (card 9fecea98)
- late-scan test: wider waits for a shard-loaded Mac (card 9fecea98)
- late-scan test: short socket root and a 90 s row wait, so the unit runner's long scratch dir no longer kills the bridge (card 9fecea98)
- Re-measure: the two reds of the last run pass alone under the unit runner (card 9fecea98)
- **e2e** · la nota vocale si ferma solo dopo il primo secondo di registrazione
- late-scan test: take the short root from the tracked helper so the leak check sees it cleaned (card 9fecea98)
- **design** · the owner approved the title tab, the row grammar and the column header

## 2.5.4 — 2026-11-26

### Correzioni
- una card ripresa dopo un land non risulta atterrata per il merge del giro prima (#1703)

### Sotto il cofano
- Follow a symlinked project tab to its real path in pane-store (moved folder, card 6d04b342)
- Integration test: let the spawned server keep its tunnel ports when run from a worktree

## 2.5.3 — 2026-11-26

### Correzioni
- **checks** · a spawnError is unmeasured, not a red bounce
- **dispatch** · count a node seat only by a run the primary still believes open
- **lint** · drop the unused afterAll import in the swap-exhausted check test
- **board** · the new board requirements are in the spec, and the person-owned word list carries its language marker
- **node-checks** · give each run its own checkout folder
- **node-delivery** · measure node deliveries whose bar mixes CI and local checks
- **tests** · stop two-server test fully, loopback-only
- **nodes** · carry node attachments to the primary, read delivery commits against origin/main
- **tests** · the two-server test's cut-run cleanup never ran under bun test

### Sotto il cofano
- close the remaining 26/11 review gaps on archive() and blockedByTaskId
- Auto-land: a land waiting on the pull request's CI forgets the offer so the sweep asks again at the verdict
- Primary switch: gate fixes
- Primary switch: guard the owner-only mode of the restored DB
- primary-role-two-servers: boot the children with the worktree opt-out
- Pace the fake CLI of two re-adoption tests with an in-process timer
- pty-bridge-mjs: attach the probe listeners before connecting
- Project limit: one function the pause gate, the meter and the menu all read
- Declare what the single-source limit test covers
- late-scan-route-grace: keep the daemon socket under Bun's 104 byte limit
- the refusal to archive names the card, and stops refusing for a blocker that stays
- Child watch: skip the stale sweep while the database is closed
- task-diff-file git-hung: give the complete-blob case a long git deadline
- git-watcher test: widen the wait for a broadcast with the machine's time slack
- Re-measure: late-scan and pty-bridge are red on origin/main 63d80238c too
- cache-keepalive test: turn the event loop while settling, the token read is real I/O
- numbered fake CLI: English name for the line end index
- no new command starts while the Mac load is over 2 per core (card 9fecea98)
- il popup di login nasce vuoto, così la pagina madre non lo perde (#1702)

## 2.5.2 — 2026-11-26

### Novità
- **board** · scheduled review reuses the land verdict, judges sense, isolated test env
- **board** · a card stuck without a browser photo is routed to this machine, and only a person-owned question holds the auto-land
- **secrets** · add a single secret-store interface for Mac and Linux
- **board** · a request that repeats an open card is absorbed by it instead of opening a twin
- **board** · scheduled review reads one nonce-bound verdict, no tools, bounded retries, board-set models
- **board** · a card stuck for an hour without a reason gets one service note, and leaves a machine that does not answer
- **board** · a card that spent its attempts with no outcome stays visible in todo with the reason, instead of moving to backlog
- **board** · the question a delivery carries goes back to the chat that opened the card

### Correzioni
- **bloat** · check mode compares the baseline with origin/main; drop duplicate entry, total 153
- **board** · scheduled review gate in the CI phase, fetch before 'already on main', closes on proof, keeps the agent's question until answered
- **board** · drop a stray backspace from the merge-tree conflict regex
- **review-checks** · run touched tests after CI is green, fall back to its verdict after 2 swap stops
- **secrets** · stdin secrets, in-memory identity, configurable allowlist
- **secrets** · keychain write uses -X hex, closing the newline injection in -i stdin
- **ui** · the sidebar's buttons are tabs, and every tab lights under the pointer
- don't let an older comment outrank the newest one when carrying a node's thread
- **secrets** · keychain stores printable b64 payload, so read never gets hex back
- **board** · the stuck-card sweep leaves an in-progress card its dispatch chip explains
- protect every comment of a resend's round, not two rows by position, in node run briefs

### Sotto il cofano
- **spec** · trace the playwright loader test to BROWSER-NODE-DEPS-01
- ci-impact: whole-tree guard tests always ride in a reduced unit plan (replay: any-budget was missed)
- Backlog triage: asks with the system signature, keeps subtasks of live parents, no done without a second model
- Land via PR: auto-merge off on every failed exit, re-read at the deadline, probe failure is a refusal, moved base reported, gh missing falls back to the local merge
- Fix the gh-unavailable pattern word boundary
- never requeue an empty run or bounce a landed card without checking against this Mac's own main
- Backlog triage: system actor for closes, asks and moves through the service, base from origin like the land, subtasks keep their parent
- Land via PR: a GitHub refusal falls back to the local merge, running checks release the queue, settle wait cut to 2 min
- archiving a live blocker no longer silently unblocks its dependents
- **openspec** · board-avanza-da-sola, the seven rules with their bar
- close the three gaps left in archive() by the 26/11 review
- **e2e** · the narrowest column is 248, and the word hides beside the Windows cluster
- a rimando after a land is not a closed card, and a job-level red is not always a preexisting one
- Primary switch: hand the primary to another computer with a drain, nothing lost
- wip
- wip2

## 2.5.1 — 2026-11-25

### Correzioni
- **browser** · fall back to an installed Chromium-family browser when no Playwright Chromium is found

### Sotto il cofano
- Land via PR only on the current origin/main base, switch auto-merge off when the state is unreadable, treat any hook failure as a refusal
- **usage** · top-sessions e2e captures light and dark shots with realistic names
- ci-impact: untraceable files run the whole tier, a failed estimate leaves no judged mark, replay includes --only-changed
- Fix ci-governor selftest race on SIGSTOP/SIGCONT delivery under load
- ci-impact-measure: drop the node_modules junction, its removal followed the link
- Read transcripts by bytes so a cut multi-byte character keeps its line, cap the parsed cache in bytes

## 2.5.0 — 2026-11-25

### Correzioni
- **ui** · one row grammar in the sidebar, and no ground at rest
- **tauri** · the reused browser view passes the island flag too

### Sotto il cofano
- **ui** · the new comments quote the report in English
- **client** · arbitrary px/rem utilities onto the Tailwind scale, design baseline 1681 to 1133
- ci-impact-measure: an unreadable rerun list no longer aborts the replay
- **ui** · the browser tab in the title row is a portal in flow, not a floating surface
- Backlog triage: sorts subtasks (detach, then todo) and cards whose blocker is done

## 2.4.110 — 2026-11-25

### Novità
- **board** · scheduled review of technical cards in review (rule off by default)

### Correzioni
- **browser** · install playwright-core on first use when the server cannot resolve it
- **tauri** · a pop-out window is dressed on the main thread, not on a tokio worker
- **ui** · a project's browser in front is the title, and its page is an island
- **tauri** · corner_plan is macOS-only outside tests, like its neighbours

### Sotto il cofano
- pull requests run the e2e specs and unit tests their diff reaches, main runs everything
- ci-impact: replay reads the commit's own worktree

## 2.4.108 — 2026-11-25

### Correzioni
- **board** · table shows the project first, with its icon, on the design system tokens
- **ci** · main gates green again after two lands
- **ci** · the request_login land and the wait-branch land, made green
- **test** · check-e2e-touched reads the fetch of its own step
- **layout** · with tabs at the side the title is the real tab, and the project column is islands
- **layout** · keep the front on close only on the desktop title
- a new chat comes back after a reload; the queue chip scene leaves flight

### Sotto il cofano
- **design** · a project's window with only its title is approved
- Parse transcripts once and append: the usage meters no longer re-read gigabytes of transcripts into the server heap
- Keep the parsed transcripts of a whole week, not 600 files
- spec-flow D20 design system gate with the recorded debt as baseline
- un contenitore non viene richiesto due volte, e il rimando di una card del nodo torna al nodo
- Declare what the wait-keeps-branch test covers
- Declare the pull request land requirement and the test that covers it
- **e2e** · aggiorna durate shard dal nightly del 2026-11-25 [skip ci]
- Backlog triage: a per-board twice-daily sort of the backlog, off by default
- Write in English the two comments main brought in Italian
- Regenerate the migrations manifest
- List the wait path's git read in the sync-spawn scan with its reason
- Run the quota route test on an empty home, not on this machine's gigabytes of transcripts
- la cura dei contenitori torna d'accordo con i suoi test e con il piano
- clear four unit reds main carries since today's lands
- **design** · the board's table view of 25/11 is approved
- **e2e** · the File section's card is its island, the header a row in it
- **e2e** · the table view's seed reads like a real board
- **e2e** · focus-pane carries the daemon token; the rail step is measured to the File island
- Give the quota route test the room a loaded machine needs
- **e2e** · the parked-children question starts from a step that was being worked
- **design** · the title as the real tab and the project islands are approved

## 2.4.107 — 2026-11-25

### Correzioni
- **tasks** · a declared wait keeps the worktree branch; a phantom delivery branch no longer pins the overflow

### Sotto il cofano
- Build OAuth popups on about:blank so the engine keeps their opener

## 2.4.106 — 2026-11-25

### Correzioni
- **ci-governor** · a starving runner keeps its turn, a real message wakes it
- **dispatcher** · a card cut on an open question is not resumed with the interrupted-turn nudge

### Sotto il cofano
- test expects per-host tab name, tool-surface golden regenerated (card 27cb396b)
- Il rifiuto del land non pretende le righe github-ci nemmeno in modo before: la coda CI le misura
- Ask the pre-push hook about the merge message before GitHub writes it, and cover the pull request land wiring
- Il test dell'adozione passa dal percorso vero: la figlia rilancia, viene archiviata, il servizio del genitore resta vivo
- register browser:login-request in outbound schema tests, undo unrelated json reformat

## 2.4.105 — 2026-11-25

### Correzioni
- **layout** · a project's window shows only its title, which is its tab
- **layout** · no "+" on a project's title, its row in the column has it

### Sotto il cofano
- Il cancello degli intrecci torna nella CI ora che spec-flow 0.7.0 è su npm

## 2.4.104 — 2026-11-25

### Sotto il cofano
- Land through the pull request only when local main can follow it, and turn auto-merge off on give-up
- Una card che gira su un nodo non ha più come worktree il tentativo locale vecchio
- La compressione notturna tocca solo i transcript delle sessioni, non il lavoro degli agenti
- E2E-VIDEO-01: dichiara il requisito dei video e2e e il @covers del test
- Il controllo sui check non misurati non aspetta in modo after le righe github-ci che la CI scrive dopo il land
- one tab per host, MCP tool-list tests know the new tool (card d20d270b)
- Sul Mac la cartella temporanea dei test sta in /tmp: i socket non passano più 104 caratteri

## 2.4.103 — 2026-11-25

### Novità
- **preview** · live preview for chats in their own worktree (ensureForChat, idle and archive teardown, POST /api/topics/:id/preview)

### Correzioni
- **preview** · use the shared Spinner in the chat preview button

### Sotto il cofano
- lower ci.slice memory ceiling and reserve memory for system.slice and topics (card 0ecda178)
- Un figlio che rilancia senza wake il servizio fermato del genitore lo lascia al genitore
- bloat baseline: record chat-handler as an exception after realign
- Split server/services/tasks/shared.ts into six factory modules behind the same barrel
- Split tasks/shared.ts: baselines and unused type exports
- **usage** · trace top-sessions tests to USAGE-29, add the requirement to the usage spec
- Land guard: a card's own branches include its spawned children and worktree branch
- Main verde: covers del test usage-limit e baseline dopo i land della notte
- Land refuses a delivery with null checks on a board that declares a bar
- E2E clips sized to the viewport, not Playwright's 800x500
- Chat nuova: il primo messaggio in volo si salva su disco e torna nel campo dopo un riavvio
- Test di contratto: leggono i moduli di shared/board.ts dopo lo split
- Spazio mancante nell'import di firstSend
- Node deliveries emit task-deliver so the retrospective hook sees them
- Re-measure the pre-review gate: failures are the 401 auth env, same on the parent commit
- Re-measure the pre-review gate after bun install restored jscpd
- mem-report: define G4 (device + server, agents excluded) and print it against the 1200 MB bar
- Land a card by reusing its pull request's own GitHub auto-merge
- Land also refuses a delivery whose bar was measured only in part
- Sub-agent no-news replies on a later turn no longer wake the parent
- seed-before-navigation uses /manifest.json, not /favicon.ico
- Allow shared-task-mapping.ts in the topicsRouting passage list after the shared.ts split
- Lock the lower duplication count in the bloat baseline
- Toglie il re-export morto dei parse dei check e fissa la duplicazione a 290
- e2e-video-size test: spawn the running bun binary so it also works on Windows
- Align bloat baseline and drop dead re-exports after merging main
- La spazzata del land-push spinge main una volta per repo, e ripete un rifiuto solo se cambia
- Una corsa vecchia che il nodo non ha più non si scrive come errore
- Un transcript troppo grande per cercarci un fork si dice una volta, non a ogni giro
- Anteprima button and chat preview tests
- **preview** · reword comments for the English-only gate
- **preview** · declare what the chat preview tests cover
- Land refuses an unmeasured delivery on every path, not only the automatic one
- merge main inside a sibling worktree that already has it open
- Traccia il test dell'adozione da parte del genitore con il requisito PROCESS-13
- Point three contract tests at the modules main split out of tasks/shared.ts
- declare BROWSER-LOGIN-01, move the login branch out of browser-bridge (card 2d18548c)
- Drop unused imports from tasks/shared-constants.ts (lint red on main)
- Land through the pull request only when its head is the commit to land
- Main verde dopo lo split di tasks/shared.ts: import rimasti e test che leggevano il file vecchio
- Point the preview-rule test at shared-previews.ts after the split

## 2.4.102 — 2026-11-25

### Correzioni
- **usage** · read transcripts as a stream, one line at a time, instead of holding them in memory

### Sotto il cofano
- Replace real names in the client with fictitious ones, content (ORBIT, Alfa Impianti)
- Nodo senza GitHub: il ramo della card che c'è solo su origin parte come bundle
- bloat: the baseline only goes down; new or bigger entries need a written exception with expiry, total of offenders capped
- bloat ratchet test: declare coverage and isolate git env
- check-bloat tests: fixtures carry the exceptions the ratchet now requires
- bloat: fix type guard, declare BLOAT-RATCHET-01 in the spec
- Claude CLI usage-limit sentence: read as a rate-limit and hold until the declared reset, so the resume sweep resends the turn by itself

## 2.4.101 — 2026-11-25

### Novità
- **main-ci** · red-main cards carry a fixed recipe and run on Sonnet
- **usage** · who is spending, the heaviest sessions of the last 24 h
- **native** · skip a spent account until its reset and retry the turn on the next one

### Correzioni
- **tests** · run gate-coverage and native-shutdown-notice tests serially
- **worktrees** · no reap, prune or remove loses work the review found exposed
- **restart-gate** · the vacuum and the auto-land read what WORKS, a parked card is not working

### Sotto il cofano
- Fix imports after merge
- serialize process-groups and tauri macOS legs
- Wire the project quota sweep at boot: frame, bell row, owner alert, resume on close
- Disk budget: fix deadcode-prod/untraced-tests gates, make legacy transcript readers gz-aware
- tauri runs whatever process-groups ends with
- Re-measure the delivery: the red files are environment failures that also fail on a clean main
- Re-measure the delivery under lower load
- **restart-gate** · the wiring test reads the split stream count
- **restart-gate** · English name for the vacuum test db
- Replace real names in the client with fictitious ones (ORBIT, Alfa Impianti)

## 2.4.100 — 2026-11-25

### Correzioni
- **sidebar** · a project's tabs show open or closed, and a row opens its own sub-agents
- **worktree-gc** · judge other tools' fresh rows, lift vanished hook locks, keep git off live sessions
- **worktree-hook** · one folder per session, atomic name claim, nothing lost on failure

### Sotto il cofano
- **e2e** · the hand-made land removes a locked worktree the way the reap does
- drop the spec-flow 0.7.0 intersections step until 0.7.0 is published

## 2.4.99 — 2026-11-25

### Correzioni
- **worktrees** · judge what a folder holds now, and never reap what Topics cannot prove it made
- **worktrees** · every cross-node and cross-tool door leaves Topics' proof, and nothing is removed without it
- **split** · count the cells on screen, not the ones the layout remembers
- **sidebar** · a closed row takes no fill under the pointer
- **worktrees** · a Topics worktree whose HEAD left its branch is judged by HEAD

### Sotto il cofano
- dup: keep main's baseline; the lowered one was measured on this Mac, where jscpd counts 360 lines fewer than CI
- **providers** · share the in-flight run registry across the HTTP providers
- **providers** · one stopAllChildren for the codex and muse exec providers
- **browser** · one fitSurface for the select-element overlay geometry

## 2.4.98 — 2026-11-24

### Novità
- **split** · a row of the column splits like a tab, one landing for every pane drop
- **split** · the drop footprint names what lands, the centre is an outline, nothing animates
- **split** · every side and 'even out' from every sheet, and a row opens beside
- **split** · a split cell says what it holds and who has the focus, and the split answers the keyboard
- **split** · a project row maps the splits inside its window

### Correzioni
- **split** · the column's toggle sits on the head of the first cell only
- **split** · an empty chat in a short narrow cell keeps its greeting under the title
- **split** · a narrow cell's empty field stays one line
- **split** · a closed row dropped on the centre of the pool opens there
- **split** · keep the lights inset line and count the project row's map
- **worktrees** · the GC moves only what Topics proves it made, into a quarantine

### Sotto il cofano
- **split** · the split redesign change, from what is measured broken today
- **split** · American names the identifier gate knows, ceilings follow PanelGrid down
- **split** · the seven split scenarios, done the way a person does them
- **split** · the change is done, its seven requirements join the layout spec
- Cancelli rossi della PR cross-nodo: lint del server, codice morto e l'intreccio senza prova
- Hook di Claude Code: il token non sta più negli argomenti di curl
- the project-family backfill script is a manual entry point
- **split** · the narrow-cell check waits on frames and the divider, not on the clock
- **split** · the narrow-cell scenario is SPLIT-03b
- **split** · hand the focus to a divider after the last chat took it

## 2.4.97 — 2026-11-24

### Novità
- **sidebar** · tabs live in one place, with three states for every kind

### Correzioni
- **sidebar** · three states inside project windows, gates green, suite on the old layout

### Sotto il cofano
- Hook dei worktree: la rimozione archivia anche il lavoro non committato
- Porta di registrazione: il GC non cancella più rami e checkout altrui
- Cancelli rossi del ramo: nomi non inglesi e git senza ambiente isolato
- Prova del ramo cross-nodo: e2e delle impostazioni, sonda con il vero Claude Code, tipi dei finti
- an open row's circle closes its tab, the stop test and the target-size audit read it
- Le anteprime accanto al bordo sfumato si caricano da sole: Chromium perde la distanza di caricamento pigro sotto la maschera della riga, e la card saltava di altezza al primo swipe (board-preview-cap rosso 4 su 4)
- Rimette verdi i rossi della PR dei worktree standard

## 2.4.96 — 2026-11-24

### Novità
- **agent** · request_login records a notice linking to the topic, plus a 1440 px e2e

### Correzioni
- bring main's any budget and identifier gate back to green

### Sotto il cofano
- table view, bare empty columns, one column per project, scroll edges
- the detail slider follows a drag (mouse, pen, finger)
- Rossi della CI: celle contate dopo il resize, due any arrivati da main
- name the requirement the keyed listener registry test covers
- Rossi ereditati da main: requisito del registro di ascolto, parole fuori dizionario
- Standard dei worktree e progetti accorpati
- keep the live AI bridge out of the suite
- Porta di registrazione dei worktree e regole di percorso per Windows
- Hook dei worktree di Claude Code e porta per gli altri strumenti
- Worktree di ogni macchina: il nodo riferisce, il primario manda la policy
- Hook dei worktree di Claude Code: i file della traccia, separati da T12
- Intrecci fra funzionalita': ogni incontro dichiarato ha una prova che li nomina tutti e due

## 2.4.95 — 2026-11-24

### Correzioni
- **restart-gate** · a turn waiting for a person is parked, not streaming (#1634)

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-11-24 [skip ci]

## 2.4.94 — 2026-11-24

### Correzioni
- never let an isolated spawn_agent fall back to the remote fast path

### Sotto il cofano
- memory stores: read an agent's deposit from its workspace, readable store names, one grouped problem for unreceived project memories
- Share one keyed listener registry across the client stores
- Share the CLI binary resolver across claude, codex, kimi and muse
- Tetto di spesa: lo dice solo il gauge di In progress
- dup: jscpd ratchet on exact duplicated lines, wired into gates:fast
- Remove internal duplication in files route, grants query, message thread writes and pending actions
- Duplicate detection: description as secondary signal, commit hashes as anchors
- Share the incremental JSONL scanner between the claude and codex transcript titles
- client-bundle job cap above the sum of its step caps, so it never ends cancelled
- long-session growth budget in its own push-only job, so a judged tree still gets it
- a judged push still runs the growth job
- growth job builds the client before its bench

## 2.4.93 — 2026-11-24

### Sotto il cofano
- reload gate: read the migrations registry without a pipe that SIGPIPE can break
- main skips a tree a pull request already judged; Playwright deps cached in unit and gates; client built once per run
- playwright-browsers action: a step name with ': ' broke the YAML of the composite
- tree steps and client-bundle fail open; tests evaluate the proven outputs and guard the bundle fallback
- client-bundle continues on error with short step caps; the board's contract test knows the e2e needs client-bundle
- every step of client-bundle continues on error, so the board never reads it red while the run goes on

## 2.4.92 — 2026-11-23

### Sotto il cofano
- board brakes: a shorter spend chip, so the restart time stays in sight

## 2.4.90 — 2026-11-23

### Correzioni
- **context** · drop the topic directory, switch_topic resolves names

### Sotto il cofano
- tool surface golden: switch_topic takes a name or an id
- security alerts: an ssh server keeps one card instead of a new one every round
- board brakes: the chip says when the 24h spend cap stops the queue
- name the spend amounts in English for the identifier gate

## 2.4.89 — 2026-11-23

### Sotto il cofano
- skill tool: a skill folder linked from outside the root is read; a link to any other file still is not

## 2.4.88 — 2026-11-23

### Sotto il cofano
- Node check checkouts no longer outlive the server that opened them
- A turn-end hook can ask the agent to carry on, like Claude Code's Stop
- Draw the turn-end hook's continuation as one service line
- Prove the hook continuation on the real chat route
- Hook continuation: count the chain on the rows, and never race a newer turn
- Hook continuation: keep a retried hook row marked, and yield only to a turn the goal loop really bought
- A reply the output cap cut is still an answer
- hook-continuation: header comment in English (comment-language gate)

## 2.4.87 — 2026-11-23

### Correzioni
- **security** · BitLocker never turned on answers 0, read it as off
- **security** · keep machine-security.ts at its 813-line bloat baseline

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-11-23 [skip ci]

## 2.4.86 — 2026-11-23

### Sotto il cofano
- LAND-19: il test del checkout di controllo tagliato a meta' dichiara cosa copre (check:untraced-tests rosso su main)
- Mac updates: count from the first skipped fix, not the latest offer
- machine-security.ts a 813 righe entra nella baseline (check:bloat rosso su main da 5b91df71a)

## 2.4.85 — 2026-11-23

### Sotto il cofano
- Test del freno della finestra: rosso nell'ultimo minuto del giorno (#1613)

## 2.4.82 — 2026-11-23

### Sotto il cofano
- ci-governor: mai congelare un Listener che sta prendendo un job
- Give the stray-daemon fixture time to listen on a loaded machine
- System health: jobs with no agent run as main, and problems read in the reader's language
- Keep CI as the off switch of the real-temp check
- ci-governor: dopo il SIGSTOP si rilegge, e se e' arrivato un job il Listener riparte subito
- ci-governor: nel docstring la misura che scarta systemctl stop/start al posto di SIGSTOP

## 2.4.81 — 2026-11-23

### Correzioni
- **security** · ssh-only servers stop timing out to «unknown»

### Sotto il cofano
- Fase CI: la classificazione dei guasti passa in ci-evidence-fault.ts, ci-evidence.ts e il suo test tornano sotto il cricchetto
- Test di untracked-files: git e lo script girano con gitEnv(), come chiede il cancello git-env-nei-test
- names and jobs read from IDENTITY.md in both of its formats
- Fix scripts/slot.ts win32 wiring: output and nested quotes
- System page: own pane type system-page, Select in the Log filters, agents in the Tools e2e stub (T4)
- Test untracked-files: git col suo ambiente isolato
- Select gate: normalise path separators so the exemption matches on Windows
- exec-turn test: fake CLIs for every case, Muse prompt read from its file, hung child exits by itself
- Relay tests: sign host proofs from a test helper, not a shared export
- Nodo cloud: togli usermod dai template, aspetta il via libera sulla sicurezza
- exec-turn test: fake CLI reads the argv prompt file before stdin (Muse never closes stdin)
- stopped-log filters use Shared Select, not native <select>
- Pre-review: run the tests of the touched files on the machine doing the review
- route-table test: add agentPermissionsRouter to GOLDEN_ORDER
- Remove the dead chain-parked unblock cure, fill in the daily-checks doc
- Pre-push e gates:fast di nuovo verdi su main
- Make slot and parallel tests portable: bun -e one-liners instead of POSIX sleep/exit
- Baseline del bloat: ci-evidence.test.ts a 821 righe con i due test della testa ereditata
- Disk budget: test tracciati su SYSTEM-DISK-01, niente verde senza database
- I server SSH non mostrano più lo storico CPU e RAM del PC
- Carry recent board.ts additions into the split modules
- Main di nuovo verde su unit e gates: check:instance-strings motivato, nomi in inglese
- Server fisso: tetto sui job CI in parallelo di tutti i repo (ci-governor)
- Nodo cloud: guardia per le sessioni logind bloccate in closing, ssh condiviso dal Mac
- Land pre-push probe: run the hook through sh on Windows
- Compress aging agent transcripts; opt-in media expiry (debt G5)
- disk-budget-check e' un ingresso di produzione (job launchd notturno), non uno script di sviluppo
- Fix new Italian comment lines flagged by check:comment-language
- Codice morto in produzione di nuovo a 596: il budget disco gira da launchd
- ci-governor: il turno va a chi aspetta da piu' tempo (prima prendevano sempre gli stessi due runner e la CI di topics-app restava in coda)
- the nightly disk-budget check ships, so its two server modules are production code
- Lavoro in corso unico: il server sa di ogni turno, e un agente al lavoro si vede col numero
- Prove di SUBAGENT-30 e BGVIS-10: i due video dell'e2e e i tre momenti della tab, della sidebar e della striscia
- engine-log: example chat ids no longer read as email accounts
- drop the production entry for disk-budget-check, main already excludes its two pure modules
- Security cards stay on the hub that measured the machine
- ci-governor: un runner fermo da oltre 20 minuti passa avanti (fame)
- ci-governor: un Listener ripreso resta sveglio almeno 10 minuti (o fino al job)
- engine-log: gli esempi di chat WhatsApp nei commenti non sembrano piu' indirizzi (check:instance-strings, account 2 > 0)
- Fix card id cited in worktree-discard comment
- node-check-worktree test declares what it covers (LAND-04), and names its real card
- Tools and the phone context follow the System page (T4)
- Trace the node check worktree test to LAND-19
- Widen the spawn cap in the hung-git slim test
- Judge real-temp escapes only on a CI runner

## 2.4.80 — 2026-11-22

### Sotto il cofano
- System page: Health, Harness, Tools, Memories and Log in one pane, with the sidebar row and its problem count (T4)
- cura chain-parked e unknown (T2)
- Nodo cloud: log degli accessi leggibili (gruppi adm e systemd-journal) e misura dell'esposizione con piu' tentativi
- Audit delle dipendenze rosso: una card sulla board degli avvisi, chiusa quando torna verde
- stopped-log reads the engine's real log schema, all 8 stop reasons in words
- Fase CI: i passi che falliscono (push, draft PR) nel log; un guasto della board non rimanda in review una card già atterrata
- machine-health: a node whose build lacks the security route reports unknown checks instead of silence
- Meno @internal: via gli alias di test e i re-export che nessuno usa
- **deadcode-prod** · trace the 596-file baseline to its source
- Fuse duplicated blocks: shared exec-turn helpers for Codex and Muse, MCP connection base class, shared judge helpers for the measurement scripts
- Nodo cloud: gruppi di lettura log anche dallo snapshot, ultima misura di esposizione tenuta con limite di eta'
- Fix scripts/slot.ts: run gates on win32 without /bin/sh
- Audit delle dipendenze: card legata all'id della run, repo dal remote git, token e log
- System page: one shared health reading, Log reads the real engine.log and process.log, @covers on the new tests (T4)
- gate rossa quando ci sono file nuovi fuori da git
- Fase CI: guasto della board solo per timeout, rete o credenziali; primo push di nuovo passeggero; dopo 3 giri con guasto il segno si chiude con una nota
- Shared exec-turn: tests that turn both providers red, deadline entry for the shared spawn, baseline and orphan comments cleaned
- System page: Log lines as time/agent/chat/text with real account parsing and per-file limit; column counts and agent links; Harness where-to-change; per-agent tool access with Limit; named memory stores (T4)
- una card aperta assorbe una nuova run rossa, ancora una sola
- Esposizione nodo: ultima misura in una memoria passata dal chiamante, niente reset di stato di modulo
- fix AGENTS-05 e2e route/locator, open-section-on-phone in one tap, stopped register fits the 768px column
- fix the unknown and chain-parked cures per review
- Meno @internal: test sui moduli veri, via export di sola prova, motivo su ogni seam rimasto

## 2.4.79 — 2026-11-22

### Sotto il cofano
- Add Agents navigation: overview, agent page, Configure with a channel tree
- un figlio nativo si pilota anche da una sessione diversa dal genitore
- Log server degli errori di navigazione nativa, striscia spenta su navigazione riuscita
- per-agent activity from channel turns, validated route edits, English comments (T3)
- overview with To fix on top and filtered activity, agent page Now/Errors/Upcoming/How it is made, Configure summaries, searchable channel tree with threads (T3)
- schedule words comment marked as quoted Italian (T3)
- channel tree on one column grid, human model names, thread title first in activity (T3)
- strings in their own catalogue, readJson in configSummary, e2e testid for scheduled jobs (T3)
- typed readJson calls in configSummary, agents dictionaries listed as catalogues in ui-language scan (T3)
- Codex passa da un proxy locale che salta l'indirizzo morto di chatgpt.com
- Proxy di Codex: URL col segreto costruito per campi, nomi che il cancello conosce
- Permissions route and view, stopped-turns register (T3 follow-up)
- Test del proxy: niente limiti di tempo stretti, reggono un Mac a load 30

## 2.4.77 — 2026-11-22

### Correzioni
- nome inglese per il ref simbolico

### Sotto il cofano
- Rotta dei problemi di sistema: contraddizioni e lavori dal registro, chat dei canali senza nome, regole nel SOUL
- Test dei rami su origin: tetto di 120 s ai test con repo veri

## 2.4.76 — 2026-11-22

### Novità
- **agent** · request_login opens a login tab, raises it and waits for the sign-in

### Sotto il cofano
- Restore live-code tests deleted with dead helpers, rewritten on the live functions; fix Card.test for the removed LiveToolLine
- **e2e** · aggiorna durate shard dal nightly del 2026-11-22 [skip ci]
- bloat lowered only for shortened files; language ratchets re-recorded; test fixes for lint and bloat
- I rami delle card chiuse lasciano origin a ogni giro dell'audit
- **worktrees** · dichiara WORKTREE-17 per la pulizia dei rami su origin
- Destructure the dynamic import so the dead-code gate sees terminal-bridge-socket
- env isolato nel test dei rami su origin
- Rotta unica dei problemi di sistema degli agenti: un tipo per problema con frase, gravità e destinazione
- Spazzata dei rami: i nodi non toccano i rami delle card altrui, e la vita si rilegge prima del delete
- browser-close-keeps-session: seed the session before each test again (the deleted helper also did the seeding)

## 2.4.75 — 2026-11-22

### Sotto il cofano
- Memory stores: the turn of an agent receives its own index (storesForTurn wired into context assembly)
- Dead exports in shared/: test-only guards deleted with their tests, script-used ones tagged @knipignore
- Dead exports in server/lib and server/providers: dead helpers deleted with their tests, script-used and seam ones tagged
- Dead exports in server/services and server/routes: test-only helpers deleted with their tests, the rest tagged
- Dead exports in the rest of server/: test-only helpers deleted with their tests, the rest tagged
- Close the six reasons not to reattach a node run after a restart
- Memory stores tests cover the SYSTEM-PAGE-01 requirement
- Riaggancio dopo il riavvio: i test provano lo slot di run-2 e archived su tutta la catena
- Dead exports in client/src: dead helpers deleted with their tests, repointed barrels, true seams tagged
- Il consumo di un giro su nodo arriva all'origine e conta nei punti del progetto della card
- Giro giornaliero: i test mordono finestra, modello e card, e l'e2e lascia le foto
- Memory stores: GET /api/memory-stores/turn gives an agent its scoped indexes; the turn assembler no longer pushes them
- readVerdict marcato @internal: main tornava rosso su check:deadcode-prod
- Dead exports in server/ and shared/ (rest): barrels repointed to their source modules, test-only helpers deleted with their tests

## 2.4.74 — 2026-11-22

### Novità
- **machines** · security mark codes+i18n, route whitelist, statusVisual colours, no shield on cloud node, renumber MACHINE-09

### Correzioni
- **motore** · credito finito = limite che riprende da solo, non errore

### Sotto il cofano
- Il server degli e2e non scrive piu' nel file di salute della produzione
- Verifica di Topics: ragioni solo sulle card oltre soglia, schema dei test dalle migration vere, catena fino al primo backlog, età dall'ultimo ingresso in todo e da wait_since, nodo spento con corsa aperta, piano esaurito, cause da reason.kind
- Il rosso del riallineamento dice di fondere origin/main, non main
- security i18n leaves are catalogues for the UI-language gate
- Catalogo strumenti con filtro per agente applicato alla rotta del turno
- Persona a strati condivisi fra tutti gli agenti
- Verifica di Topics: ore della catena dalla radice parcheggiata, pesanti in memoria, velocità senza orologio
- Rinomina inv in inventory nel test del filtro strumenti (gate lingua identificatori)
- Le foto della sicurezza si scattano anche a 375 px
- Verifica di Topics: la riga dei task ha un tipo, any-budget torna a 398
- Rinomina Persona in AgentPersona e aggiunge lo script di migrazione del SOUL principale
- Il test del filtro strumenti dichiara cosa copre e perde una funzione duplicata
- Un porto occupato da un altro file non riprova con lo stesso numero
- Persona a cinque strati: regole e profilo separati, AGENTS.md nello strato agente, variante per ospiti nel muro
- Il cartello dice «credito esaurito» invece di «limite di richieste»
- Il tetto del bundle segue la misura della CI (+233 byte del cartello del credito)
- Il filtro degli strumenti dell'agente arriva davvero al turno nativo
- La Verifica di Topics si legge anche sul telefono senza l'hub
- Guardiano del nodo Windows: logica di decisione provata da Pester, config esterna, installer
- Reattach a still-open node run after a server restart instead of always queueing
- Direct unit tests for the filter chain the turn runs
- Guardiano del nodo: salva le prove prima di riavviare e ruota il log del demone
- Guardiano del nodo: la rotazione salta il log tenuto dal demone e non blocca mai l'avvio
- Guardiano del nodo: il percorso del log del demone da config non viene piu' sovrascritto
- Drop the placeholder requirement id from the node-restart reattach suite
- Register the node-restart reattach line growth in the bloat baseline
- Verifica di Topics T2: le cause note si curano da sole, le altre aprono una card d'indagine
- Verifica di Topics: giro giornaliero con una sola lettura AI (CHECK-04)
- topics-check-daily: lint
- fast gira anche sul nodo Windows
- Verifica di Topics T2: le cure toccano solo card in todo senza corsa aperta, un problema per nodo, pin pubblicato, tetto riprovato il giorno dopo
- Il nodo riceve intera la revisione anche dopo un riavvio
- start goes through serve so server.ts stays in the production graph
- Verifica di Topics T2: cure ristrette a card libere, bounce contato dopo la cura, interruttore aperto = attesa, tetto che sopravvive al riavvio, report delle cure in GET /api/topics-check
- Memory stores: list, search, edit and archive every agent/project deposit
- Commenti di node-run-brief a posto per il gate della lingua
- Fix the reattach-on-restart path for a still-open node run
- Commenti di node-run-brief in inglese: main tornava rosso su check:comment-language
- Rename Italian test identifier to pass check:identifier-language
- Unblock check:comment-language on node-run-brief after the main realign
- Verifica di Topics T2: bounce curato e indagine reggono al riavvio, il tetto resta nella riga della Verifica, cablaggio dei deps provato
- un problema sotto il tetto resta capped, non torna curato a giri alterni
- Riga della Verifica: il tetto delle indagini e' nell'e2e, e il numero non sbaglia l'accordo

## 2.4.73 — 2026-11-22

### Sotto il cofano
- Fix any-budget overshoot and import cycle in agents registry
- Verifica di Topics: la causa memoria legge dispatch_error, le attese volute e la coda non sono ore perse (deriveQueueReason), nuova causa nodo appeso, test della route
- Rifiuto per modello: valori senza prefisso come il runner, test su due nodi saltati e su /api/version
- Move backfillAgentAccounts out of the production registry
- declare the requirement covered by dispatch-overflow.models
- Verifica di Topics: il giro legge la ragione della coda da queueReasonOf e classifica per tone; orologio iniettato nella route, età dall'ingresso in todo, nodo appeso da poll/silenzio, catena in backlog, programmata scaduta
- Tag untraced test with its covered requirement (KANBAN-76)
- Il land del modello mancante aveva lasciato rossa la CI di main
- machines integration fakes implement readVersion
- take main's machines integration fakes

## 2.4.72 — 2026-11-22

### Sotto il cofano
- Il sistema degli agenti in due repo: la parte di topics-app (#1486)
- Rifiuto per modello: skip accumulato per macchina, prefissi, Codex/Muse esclusi, versione nel battito via /api/version aperta al nodo

## 2.4.71 — 2026-11-22

### Correzioni
- **machines** · security mark hit area 24px (usability audit target-size)

### Sotto il cofano
- neutralize a merge message the repo's pre-push refuses, keep the id prefix
- Verifica di Topics: stesso predicato del dispatcher (app_settings.auto_dispatch e board_settings.dispatch_paused), test sullo schema delle migration vere, tre test sul confine
- **land** · give the pre-push land test its own git identity for CI
- Spunta T1 in tasks.md: registro agenti già landato in 244072d4fd8
- auth.ts: reflow the test-runner comment so its @internal tag fits under the 800-line ceiling
- Verifica di Topics: CheckResult diventa ProofResult (no-type-mirrors), riga Automazioni allineata alla colonna del chevron (ROWALIGN-02)
- **land** · repo-local identity and a direct hook check in the pre-push land test
- Il nome del progetto in un modulo suo: il registro della campanella non si porta dietro la sidebar
- Un solo risolutore della cartella engine e migrazione per gli account persi
- read core.hooksPath explicitly and run the hook through runBounded
- Con l'hub acceso la campanella chiusa legge le sue liste: hub-off le ammette, e HUBBR-06 dice il numero unico
- **land** · show what the hook answered when it does not refuse
- instance-strings ratchet (check:instance-strings), wired into pre-push; comment-only harness paths cleaned
- Verifica di Topics: la riga Automazioni sta sola sopra il blocco fissato (niente slot chevron, ROWALIGN-03), filtro in sidebar-chevron-column, attesa della riga in sidebar-row-touch
- **land** · surface why the hook did not refuse
- read the hook with the live environment; test pins hooksPath over the suite isolation
- Requirement ids and coverage tags for the agents registry spec
- Nodi dichiarano versione e modelli; un nodo senza il modello della card non la riceve e il rifiuto non parcheggia

## 2.4.70 — 2026-11-22

### Sotto il cofano
- One-line @internal tags: the 136 new four-line blocks said the same thing in one line
- Verifica di Topics: la riga Automazioni e la vista ci sono anche senza hub (solo la Verifica), e2e hub-off aggiornato
- I parser dell'hub fuori dal primo download, e i due test nuovi dicono cosa provano

## 2.4.69 — 2026-11-22

### Sotto il cofano
- Tag test-only hooks with @internal so knip --production skips them; baseline exports 414 -> 250
- Tag test seams with @internal (accessors and tables that exist only for tests); baseline exports 250 -> 227
- Verifica di Topics: soglie sul confine, turno vivo, spostamenti sani non contano, giro unico, stati in attesa e ferma
- Drop four functions only their own tests called (containsWakePhrase, shareFraction, formatMatchCounter, hasConversationMedia) with those tests; baseline exports 227 -> 223
- Agenti e Sistema: la change con barra e scenari, e il feedback del 22/11 nel DESIGN.md
- agenti-e-sistema: canali ad albero, ereditato senza ripetizioni, strumenti e memoria come strati, memorie cercabili
- Verifica di Topics: indice su created_at, lettura della sola finestra, misura ai volumi veri (2,4 ms con 66k commenti e 2.016 campioni)
- La campanella, il Dock e «Ora» dicono lo stesso numero, e le automazioni che aspettano stanno nella lista
- Registro agenti dinamico dalla configurazione del motore canali

## 2.4.68 — 2026-11-22

### Sotto il cofano
- Remove the unwired «Per te» summary sweep and its UI; keep for_you columns inert
- Verifica di Topics: giro dei 5 minuti con tre voci in ore perse, senza modelli
- Mark quoted UI label comments as intentional Italian
- Lavori programmati: le occorrenze perse con il giro ancora aperto sono overlap, e un giro senza card non risulta creato
- Bloat baseline: only the overflow test entry, with its reason
- Drop isGhostScript and hasRunningScriptsInWorktree: nothing in production calls them; baseline 416 -> 414

## 2.4.67 — 2026-11-21

### Sotto il cofano
- a card pinned to a machine at its seats waits in todo without spending an attempt
- Record the new size of the overflow test file in the bloat baseline
- Una card che torna vuota da due nodi di fila resta qui sei ore invece di rimbalzare fra i nodi
- deadcode-prod: scripts and UI gallery are not production, queue the gate, test parseCounts

## 2.4.66 — 2026-11-21

### Sotto il cofano
- **e2e** · wait for sidebar rows before measuring touch heights
- Un nodo rotto resta fuori anche dopo un riavvio, e la card spostata dal sistema lo lascia subito
- Il Cloud col freno aperto non riprende la card che ha appena lasciato
- Split shared/board.ts into five modules under 800 lines behind the same barrel

## 2.4.65 — 2026-11-21

### Novità
- **machines** · security shield beside each node and its four checks in the row (MACHINE-06)

### Correzioni
- **ci-phase** · bisect a red landed batch instead of bouncing every card

### Sotto il cofano
- La sonda Linux legge il firewall di iptables e filtra gli accessi falliti sul server
- Il firewall del kernel vale acceso solo se guarda IPv4 e IPv6 su ogni interfaccia
- **e2e** · wait on the viewport width, not a fixed sleep
- Stop relaunching a hung paired node forever
- Un nodo appeso non riceve più card nuove dall'overflow né le tiene legate
- Drop duplicate knip.jsonc entries and a closed one-off migration
- check-deadcode-prod: avoid non-English identifier
- wire check:deadcode-prod in CI, drop healed blind spots
- deadcode-prod: teach blindspots probe, qa-gate and rails test about production-only patterns

## 2.4.64 — 2026-11-21

### Sotto il cofano
- Disk budget: pure ratio+cap evaluation, a measuring script, and a generic log retention

## 2.4.62 — 2026-11-21

### Sotto il cofano
- Project pause: engine on top of the quota meter (reconcile both ways, turn gate core, routes, sweep)
- Project pause: gate the goal nudge/judge, fix test typecheck, topic-project helper
- Project pause: closing tests on the gate read, burned-since-open log line in the sweep
- a capo vero nella condizione del prep fermo (un \n letterale passava «n» come argomento in più)
- Le righe CI portano la testa del loro giro: un verde della testa precedente non diventa pass della nuova
- Fondi 4 copie di sleep con timer unref in server/lib/unref-sleep
- Land senza niente da fondere: chiude la card solo se il ramo è verificato vuoto; la decisione non si riprova (logica in tasks-land-nothing.ts)
- Project pause: client store, strips in chat and board, red meter, project link
- tasks-land-nothing: tipo del broadcast dal core
- Project pause: gate the boot resume and the command, sub-agent and card wakes (parked, released on Continua)
- Project pause: gate send_to_agent, spawn_agent, agent chat and the /api/chat door (hold, not drop)
- Project pause: English comments and identifiers in the engine files
- Project pause: dispatcher resume gate, queue reason project-paused, node runs refuse a paused project
- Daily dependency audit workflow and 24h reboot-required warning (SEC-01 T4)
- Project pause: keep client types comment in English
- MACHINE-08: servers without Topics measured over read-only SSH
- SEC-02: mask secrets in tool arguments and output before storing and before replaying to the model
- Un check di sicurezza rosso apre una card sola e la chiude quando torna verde (MACHINE-07)
- Project pause: declare test coverage, record bloat baseline for the node tests
- Singular day in reboot-required warning (SEC-01 T4)
- runsOf restituisce RunRow invece di Record<string, any>
- Mark the test-support row type as allowed any (budget)
- --production gives a credible verdict, with a ratchet gate (check:deadcode-prod)
- Una riga CI di un'altra testa si rilegge sulla testa nuova invece di chiudere il giro
- I tipi dei lavori programmati hanno un nome loro, non quello di un tipo del client
- La pulizia dei segreti cerca il DB dove sta davvero
- Project pause: register project:quota, rename the server pause type, deadline on the owner alert
- Declare coverage on the machine security alert tests (gates:fast)
- La pulizia dei segreti non riporta indietro le righe scritte nel frattempo
- move test-only exclusions from ignore to production-only project negations
- Allow fixture words ubuntu, aws, pem in the identifier check
- I test degli avvisi di sicurezza dichiarano MACHINE-07
- Identifier baseline: pem is now an allowed word
- Project pause e2e: shoot each width on a fresh page, 1440 is the hard check
- pem, aws e ubuntu sono parole del progetto per il cancello dei nomi
- Project pause e2e: 1440 shot reuses the open windows, narrow widths on fresh pages
- Nomi inglesi nel test dell'oscuramento dei segreti
- Nodo fisso: la CI ha la precedenza sulla CPU (ci.slice 500, Topics 100) anche in un nodo rifatto da zero

## 2.4.61 — 2026-11-21

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-11-21 [skip ci]
- The board id helper of the root-paths rewrite has English names
- un prep fermo riceve prima la spinta (etichetta riscritta), poi la quarantena; via il watchdog del listener
- Lavori programmati 2/8: comandi a orario e API /api/scheduled-jobs
- Lavori programmati 2/8: rilievi della revisione (morto senza codice = interrotto, codice scritto durante la sonda, trap del watchdog)
- Revert "merge task 68c5aa1c-6a92-4b12-b71f-eed633f0c107: Approvazione senza commit chiude la card in review"

## 2.4.60 — 2026-11-21

### Sotto il cofano
- Land senza niente da fondere: la persona approva e la card si chiude; la decisione non si riprova ogni sweep
- sicurezza presidiata, la sicurezza di server e nodi si vede accanto a loro, apre una card quando diventa rossa, si aggiorna da sola e i segreti non si salvano in chiaro
- The root-paths rewrite moves a home spelled with ~ or $HOME wherever its name ends

## 2.4.59 — 2026-11-21

### Sotto il cofano
- Agenti e dati dell'app vivono nella casa di Topics, una sola radice
- The root-paths rewrite test names the requirement it proves (PROJ-ID-01)
- A rekeyed board leaves its record, so the old id still lands on the moved board
- la quarantena del runner prep rientra da sola dopo 30 min; watchdog sul listener dei runner del nodo
- Lavori programmati: migrazione rinumerata dopo il conflitto con task-for-you
- The rewrite finds a folder that ends the value, and merges a pane retired twice
- Il land usa il main locale quando origin/main è uno specchio senza storia in comune
- Lavori programmati: rilievi della revisione (lavoro guasto non blocca gli altri, lavoro cancellato non parte)

## 2.4.58 — 2026-11-21

### Sotto il cofano
- Il test di detectResultSyntax dichiara CHAT-TOOL-04, e la spec dice dei risultati JSON e diff
- Il testo colorato delle tool card resta a 11px, come il blocco che lo contiene
- **e2e** · aggiorna durate shard dal nightly del 2026-11-20 [skip ci]
- La radice dati vecchia, se e' solo un collegamento, scrive dove punta
- si capisce di chi è ogni card e da dove arriva
- La riscrittura dei percorsi vecchi ha il suo comando, il collegamento un nome inglese
- Gli screenshot della Board si fanno anche su questo Mac, col motore della app; i feedback del 20/11 nel DESIGN.md
- La barra della Board sta nello schermo a 1440 anche coi pannelli aperti
- La barra della Board tiene margine per i font piu' larghi della CI; la Board del 20/11 e' approvata
- Lo schizzo della barra dei filtri, nel commento, in inglese
- Le due estremità dello slider del dettaglio hanno un nome
- Un sotto-agente parte su Claude Code solo se la persona lo chiede
- La riga dei filtri è alta come quella dello scheletro: le colonne non saltano di 4 px
- Al dito il selettore «Il mio lavoro | Tutto» e lo slider del dettaglio sono bersagli da 44 px
- Il selettore «Il mio lavoro | Tutto» torna come approvato; è lo scheletro a copiarne l'altezza

## 2.4.57 — 2026-11-20

### Sotto il cofano
- Il menu del profilo si apre con chi sei in cima: le righe non scivolano più sotto il puntatore
- Toglie il BOM da syntaxHighlight.ts e dal suo test

## 2.4.56 — 2026-11-20

### Sotto il cofano
- Old board id resolves to the moved project's board (card 266a3e1e)
- Declare what the board alias test covers
- Persist board aliases so an old board id reaches the moved project (card 266a3e1e)
- Project quota: strings into the main catalogues, quota row field topicId, migrations manifest regenerated after merging main
- Preview recapture: wait for the seeded deep link long enough under load
- Il test degli aiuti per le immagini delle domande dice cosa copre (ASK-01)
- Avvio fallito: la card dice il motivo; modello sconosciuto rifiutato alla creazione con l'elenco dei validi; motore non pronto = coda
- La spec delle domande con immagini aspetta lo stato di invio, non 600 ms
- una board aperta attraverso un link tiene le sue card
- la spec dell'anteprima card non usa piu' un nome di famiglia nudo, ora rifiutato alla creazione
- i punti di tre giorni fa contano nella settimana, non nelle 24 ore del misuratore
- La spec delle domande con immagini aspetta che il pannello si chiuda e la riga tenga la scelta
- La spec delle domande con immagini porta ogni immagine in vista prima di controllare che sia caricata
- baseline follows the scores that rose tonight [skip ci]

## 2.4.55 — 2026-11-20

### Sotto il cofano
- move HighlightedPre out of ToolCards to stay under the bloat threshold
- **automations** · spread nullable jobs safely in one-shot test
- Translate permissions.ts header comment to English
- dichiara @covers nello spec sidebar-row-touch-768
- Land waits while main is red; file-tree yield test uses the JS walk; Playwright install retries on apt 503 (card 878779bd)
- move Codex spawn_agent ask-user tests to their own file
- Board settings warn when a registered project cannot have a worktree (#1358)
- topics/ivory-sloop (card 10508340) (#1339)
- Per-project quota: correct count (nested transcripts, per-model weight, cards keep their project, one folder one project, single calls), surfaces, 24h limit and a meter in the sidebar and the Dashboard, with no pause
- Pass beforeMerge to tryMerge only when there is something to check; test red-main refusal and repair-card pass (card 98fc16ec)
- trova il checkout dopo uno spostamento e chiude la card già su main (#1371)
- Quality bar: a skipped placement job is neutral, a skipped e2e shard stays red
- Lavori programmati: copia della change in openspec
- Lavori programmati 1/8: un motore solo (tabelle, schedule condiviso, tick, azione card)
- Lavori programmati: fix lint e export inutilizzato
- import RecordedHandler in codex.test.ts after the split
- niente nome di persona
- Cron di jarvis-channels: esiti e consumi dei giri in Topics (tabella cron_runs)
- toglie i sette requisiti NOT BUILT, archivia le change costruite, stato in cima alle aperte
- Lavori programmati: i test dichiarano cosa coprono
- declare @covers SUBAGENT-23 on codex.subagent-ask.test.ts
- riallinea le 50 change aperte al codice, promuove i delta con @covers, archivia le costruite e chiude le superate
- Link Supporto e community nel menu utente (invito Discord in un solo punto, spec USERMENU-11)
- Lavori programmati: messaggi dello schedule condiviso in inglese
- pair remaining bg-white/N and amber tone after main realign
- filter read noise before the window check (a dip just before the window no longer inflates the return); meter table naming
- declare @covers SUBAGENT-23 on permission.test.ts; gate scripts read the right path on Windows
- Revisione automatica delle PR aperte: giro su modello economico, off finché repo e workflow sono impostati
- Lavori programmati: nomi dei tipi senza doppioni client/server
- Il nodo cloud non prende card che non può eseguire: rifiuti per repository e account tornano subito in coda, un avviso per causa
- Test dei rifiuti del cloud (file nuovo, forzato: l'exclude locale ignora providers/)
- Quota history sampler: one series per login, silent while a foreign writer is alive (card 29aa4259)
- Revisione automatica PR: niente raffica all'accensione, una revisione per giro, card in review sui difetti, esito letto da claude -p
- rilascia la prenotazione del nodo permanente se il prep resta in coda oltre 5 minuti
- prep fermo oltre 5 minuti, il runner esce dalla pool permanent-prep e la run viene rilanciata
- Un solo avviso per causa anche quando l'account si scopre dopo il primo rifiuto
- change mostrato-nel-messaggio (M1 spec delta)
- Ciò che l'agente mostra resta nel messaggio: media nel segno dell'apertura, indirizzi giusti, strada per sottoagenti/card/terminale, frasi nuove (M1)
- cards parked for an unresolvable project folder return to todo by themselves
- Rilancio della CI: gli e2e rossi (browser nativo, domande) non toccano il nodo cloud
- La domanda porta l'immagine, anche nelle opzioni (M2)
- Review card readable: Ti chiede block, Rimanda/Chiudi bar, plain-words summary
- Test schema: for_you columns in migration order

## 2.4.54 — 2026-11-19

### Sotto il cofano
- Windows temp cleanup in spawn-child ask tests no longer fails on EBUSY
- Narrow machine-like owner credentials to node by traces, not by name (#1367)
- a drop under 5 points is read noise, not a weekly reset

## 2.4.53 — 2026-11-19

### Sotto il cofano
- Una card che incontra il limite del piano con il reset dichiarato aspetta, e il muro è solo della board (#1360)
- topics/furtive-dahlia (card 8f2d0c9f) (#1362)

## 2.4.52 — 2026-11-19

### Correzioni
- **subagent** · refuse ask_user_question for a Codex spawn_agent child too

### Sotto il cofano
- Name the pairing e2e fixture in plain English
- a secondary server still works the node-run mirror cards from its primary
- Mirror cards: tests that pin the restart blocks, and reserve the node-run key prefix
- Give node pairing credentials their own scope instead of owner (#1364)

## 2.4.51 — 2026-11-19

### Correzioni
- **subagent** · refuse ask_user_question for CLI spawn_agent children, not just native ones
- **subagent** · never surface the ask-user panel for a spawned child, not just refuse its answer

### Sotto il cofano
- Remote children: gh's login is a mac-only resource too (SUBAGENT-28) (#1353)

## 2.4.50 — 2026-11-19

### Sotto il cofano
- la prenotazione degli shard non si perde fra prepare-e2e e la partenza degli shard (#1315)
- release-gate: nota sulla trappola del marcatore che salta la CI nel titolo di una PR (#1346)
- Remote children: gh's login is a mac-only resource too (SUBAGENT-28)

## 2.4.49 — 2026-11-19

### Novità
- **board** · delivery summary is the review card, five fixed fields (#1297)

### Correzioni
- **review-sweep** · the re-measure drops the verdict the gate still retains for that commit
- **automations** · one-shot jobs are tasks, not rows of the automations list
- **native** · rm guard ignores redirections, -- and $TMPDIR when checking temp targets
- **ui** · keep task/orchestrator drawer opaque under native-frost below 1024px
- scheda del task trasparente sulla Board stretta (#1292)

### Sotto il cofano
- Card su un nodo senza corsa: tornano in coda invece di restare in corso per sempre
- **delivery-survives-reload** · the second card of the same test is not a duplicate of the first
- Primary role, proven on two real servers: the secondary claims no card by any road, and a stale epoch is refused on every door
- accept Windows absolute paths for previews and comment media
- Comments in English (check:comment-language)
- highlight JSON and unified-diff tool/shell output automatically
- **delivery-survives-reload** · mark the quoted Italian log line, the comment-language gate counted it as new Italian
- Primary epoch: a higher epoch is adopted only after the caller is authenticated and names a known machine; a state file that cannot be written no longer stops the boot
- **red-bounce** · wait for the bounce, not for a red row that the bounce erases
- Two-server test: an anonymous caller on an exempt nodes path adopts nothing either
- **delivery-survives-reload** · cover the route's call to supersedeEarlierRounds
- review card: the envelope gate knows the five headings by name, and a subtask gets no review-card warning
- machine-health: a node whose build cannot read its memory gets it from its process list
- **gates** · allow the two words the CI phase names use, check:identifier-language failed the PR
- Primary epoch: the model proxy never adopts, an adopted epoch is at most one above and logged, a failed write leaves the role unchanged; the node client sends the epoch from one place and a real pairing proves the node adopts it
- Two-server test: the anonymous claim declares the next epoch, so the one-step ceiling cannot hide an adoption before authentication
- storia di CPU e memoria in linea nella riga, card del giorno come riga di stato, barre senza valore tolte (#1294)
- Primary epoch: a node records the primary that paired it, and only that device carries a higher epoch in, under the machine id declared at pairing; no ceiling, no id from a header, loopback adopts nothing
- righe e tessere a 44px anche a 768 con puntatore touch
- count the Plan loader as span > canvas, the relative :has never matched (#1299)
- **mcp** · pin the tool surface every profile sees in a golden file
- **mcp** · split topics-mcp-server.ts into one module per tool family
- **gates** · record the moved MCP comments and the cured server file
- **gates** · move the MCP server's non-English names with their code
- **claude-code** · characterize the one-shot complete() path before moving it
- **claude-code** · move process record, CLI launch and partial input out of the provider
- **claude-code** · type the moved partial-input event as unknown
- identifier-language: stdin and oneshot are project words (the one-shot complete() path moved to claude/cli-launch.ts)
- identifier-language: baseline down after the oneshot words joined the project list
- an open wake breaker forbids the node even when online, and the card waits until it closes
- Price a worktree card by where its board runs the checks: CI-only boards pay the agent, not the 4 GB list
- prefix every stdout log line with an ISO timestamp
- Spec KANBAN-118: dispatcher log lines carry their time; the timestamp test names it
- finished chats show '· 34m fa' after the preview line
- Retrigger CI after a cancelled runner
- finished-ago outside the truncating span, i18n, e2e at 375 and 1440
- Declare the spec requirement covered by the finished-ago e2e
- finished-ago e2e: drive a real finished turn with a long last message
- Primary epoch: the guard lives inside createNodesRouter, so the route-shadowing gate still finds the nodes router factory
- un messaggio rifiutato da un turno già chiuso esce dalla coda da solo (#1287)
- finished-ago e2e: accept the app language of the receipt
- Sub-agents: a finished child no longer looks at work, its result reaches the parent during a provider hold (#1306)
- Primary epoch: the nodes gate is one call into primary-role, so server/routes/nodes.ts stays within the 800-line bloat threshold
- **utils** · pin the app context members and a message round trip
- **utils** · move the message and stream helpers of createAppContext into server/app-context
- **gates** · record the moved utils comments, names and size
- **utils** · drop the imports that moved with the app-context modules
- **utils** · stop exporting the app-context types nobody imports
- **review-sweep** · move the review re-measure and conflict probe out of tasks-land.ts
- topics/ivory-desert (card 7526e05d) (#1322)
- Timestamp test: spell the helper name in full, the identifier gate rejects 'dep'
- auto-land: a technical card stops waiting for a person on two false blocks
- auto-land: land/send-back buttons are approval only when every question above them is approval words
- **landing-files** · pin the scripts/*.json anchors so the mutation ratchet holds
- English paraphrase in the approval-only comment
- autoland-stats: mark the matched Italian status text
- mark the approval word list as data the agents write
- Card preview: the isolated server no longer inherits the live server's ports
- Card preview: drop every TOPICS_* setting of the live server, not just its ports
- Guardia rm: $TMPDIR tra apici singoli resta letterale
- ignore malformed remote entries
- Only the chosen primary can write a node's pairing channel
- A pairing takes a node's channel only with an epoch above the node's
- topics/prompt-pyre (card e830b367) (#1312)
- Rename the integration pairing helper to an English name
- topics/honest-hawk (card 0f8f8b9b) (#1336)
- Require a local loopback session to approve a machine/node pairing
- baseline follows the scores that rose tonight
- Verify the local-session pairing guard with a real integration test
- release-gate: il baseline di mutation del notturno non ferma la release (commit con [skip ci], file ammesso tra misurato e punta) (#1345)
- una card parcheggiata dal nodo sblocca il pin se ce l'aveva messa l'overflow
- Fix race in the group-TERM drain test (143 instead of 0) (#1342)
- Boot sweep keeps recently archived chats in scope so tools orphaned at archive time get closed (#1337)
- **e2e** · aggiorna durate shard dal nightly del 2026-11-19 [skip ci]
- Show the before/after of the node-takeover approval card in an e2e spec

## 2.4.48 — 2026-11-18

### Correzioni
- **ci-phase** · a round without a CI verdict is measured again, and a new round closes the card's earlier PRs
- **review-sweep** · a review card with no verdict on its commit is measured, a green one in conflict goes back

### Sotto il cofano
- provider-hold: lift a plan hold when the account engine has a free account
- provider-hold: ask the engine's selector, lift only the hold asked about, no re-arm flap
- provider-hold: the anti re-arm covers only the very wall lifted, and asks the engine again
- engine-free-account declares what it covers; English-only comment wording
- provider-hold: re-arm probe covers earlier resets of the same window, and a stale probe re-arms nothing
- Primary epoch: the primary sends its epoch to nodes and the receiver adopts the higher one; the gate sits inside the dispatcher tick; empty header means not declared
- every card of a plan made here stays visible under active filters
- the sidebar 'open elsewhere' row only counts windows it can focus, and a failed focus no longer opens the chat here

## 2.4.47 — 2026-11-18

### Sotto il cofano
- Thinking body: no empty space under the last sentence (#1282)
- Client nested in a Topics pane no longer drives the real app (#1285)
- fornitore accanto all'email e frase delle 5 ore nelle schede account (#1283)

## 2.4.46 — 2026-11-18

### Sotto il cofano
- grafici dei nodi con dettaglio al passaggio del mouse, memoria e storia di server e PC (#1279)

## 2.4.45 — 2026-11-18

### Sotto il cofano
- CI evidence: zero own commits is SKIPPED, not NOT MEASURED (#1263)
- **e2e** · aggiorna durate shard dal nightly del 2026-11-18 [skip ci]
- browser pane: bounce size by 1px when a view comes on screen so it never stays black (#1266)

## 2.4.44 — 2026-11-18

### Sotto il cofano
- niente useMemo con dipendenza da store esterno, il caso senza traduzioni esce subito
- Nomi in inglese per il cancello degli identificatori

## 2.4.43 — 2026-11-18

### Sotto il cofano
- Usage ledger: external calls (delegate jobs) name their project and count in it (06fda227) (#1265)
- Thinking tradotto nella lingua della chat, gratis su macOS (Translation di Apple, helper Swift on-device)
- Manifest delle migration riallineato dopo il merge di main
- numeri da una fonte sola, ogni percentuale dice di cosa, agenti per nodo, quote per modello
- ogni riga della panoramica dice quali agenti girano, per quale progetto e in che stato
- Primary role and epoch: a non-primary server keeps dispatcher, scheduled cards and hub off; nodes, model proxy and tunnel refuse a lower epoch
- the 'in another window' card leaves the grid, only the sidebar row stays
- la prova della riga Thinking tradotta in un file suo, con video; il righello dei turni condiviso in un helper
- il test della riga delle fasce misura con i font del Mac
- consumo per progetto con conto giusto, avviso sul telefono e freno al budget
- Reasoning translation: export solo ciò che serve fuori dal modulo
- topics/gleaming-panther (card bb70db88) (#1270)
- spawn dell'helper dichiarati (scadenza, motivo), trattino della regex annotato, registro dei tipi in uscita a 109
- stato chat degli agenti; machine-agents: il dash lungo nella regex diventa escape (cancello check:emdash rosso su main)
- Piano consumi: limite di default di 10 punti per progetto e una conferma sola che sblocca tutto
- a card created from this window stays visible under active filters
- Traduzione del reasoning: il wrapper dell'handler vive nel suo modulo e chat-handler resta a 800 righe; due rossi di main (nome vecchio gateway in una proposal) sistemati
- la riga subordinata del progetto torna a centrare la tab
- apple-adapter: tipo del processo figlio con stderr ignorato (typecheck del server)
- topics/transient-bay (card 6d1e962f) (#1271)
- Traduzione del ragionamento: requisito REASONING-TRANSLATE-01 nelle spec della chat, @covers sui test, binari di sistema dichiarati a knip
- withReasoningTranslation riceve il servizio come gli altri: niente import a namespace che accecava il gate del codice morto

## 2.4.42 — 2026-11-17

### Sotto il cofano
- Consumi per persona: mittente vero dei canali, registro d'uso esterno, «Chi ha consumato» (#1228)
- Pannello delle domande: il tetto toglie anche la barra sopra la pane e ciò che sta sotto (#1234)
- ssh del nodo cloud senza marcatura DSCP: IPQoS=none
- ssh del nodo cloud con DSCP af41, scp senza marcatura
- harness-sync: anche ssh_opts usa DSCP af41
- la card con l'agente al lavoro mostra il loader, non il glifo in corso
- accettato picomatch GHSA-fc5q-39xc-vjpf finché non esce una patch (#1241)
- Un figlio finito è detto una volta sola; la riga della sidebar dice cosa si aspetta (#1237)
- Marcatore persistente per le chat di sistema degli agenti (system_chats)
- l'esempio della foto della tray torna a compilare (#1248)
- Manifest delle migrazioni rigenerato
- stima rivista a metà, 3/4 e fine giro; tempi in min, ore e giorni (#1235)
- il testo lungo via /send arriva intero come paste (TERM-SEND-01)
- i glifi di stato si cercano fra i visibili (il menu del composer ne ha di nascosti)
- una riga per cosa, sottoagenti vuoti nascosti, barra provata col dato vero (#1243)
- topics/tawny-marble (card 7749cf36) (#1247)
- CI evidence: zero own commits is SKIPPED, not NOT MEASURED (#1260)
- Usage ledger: external calls (delegate jobs) name their project and count in it
- light-theme pairs for tints and tones, icons instead of text glyphs
- drawer step count no longer carries the arrow glyph
- fallback chip locator without the arrow glyph
- Chi ha consumato: unire due persone dello stesso umano, stati di caricamento ed errore, etichetta dei record, e2e con video (USAGE-27) (#1262)
- ogni scheda riempie la larghezza, grafici sulla storia che c'è, etichette uguali su tutti i nodi, niente tagli sul dato chiave
- il test della riga di stato misura con i font del Mac, non con la stima delle altre piattaforme

## 2.4.41 — 2026-11-17

### Correzioni
- **board** · un turno di chat non promuove card che la chat ha aperto per sé (#1230)

### Sotto il cofano
- un selettore di vista (kanban, lista, card) e raggruppamento a due livelli per board
- Il loader si trasforma davvero quando l'AI cambia azione, anche nella tray (#1222)
- Pannello delle domande a scelte: resta dentro la pane e scorre dentro di sé (#1229)
- righe di tool, sottoagenti e card sulla stessa griglia (#1227)
- English wording in canSendToAgent/canDecideReview comments
- a comment on an archived node card stays a note
- le spec che aprivano il Piano passano dal selettore di vista (Card)
- Tab e riga di una chat col turno chiuso dicono cosa aspettano (sottoagente, processo, lavoro) (#1225)
- il loader non si ferma più quando apri il menu (#1232)
- an unreachable node says so in three words, not with the transport's timeout message

## 2.4.40 — 2026-11-17

### Correzioni
- **chat** · una card che nessuno lavora non tiene su «in attesa di un lavoro in background» (#1224)

### Sotto il cofano
- node cards hide technical names and link the PC by name
- rewrite the Italian code comments in English so the comment-language gate passes
- a provider firewall in front of a node wins over its own ufw reading
- Add an e2e spec measuring every board button at 44px under a coarse pointer (375 and 768)
- Fix the touch target spec: an empty audit list is the pass, count the board buttons separately
- Widen the sidebar 'action' toggle touch area to 44px
- Make the card preview commands a 44px always-visible target under a coarse pointer
- name the OS tools the security probes read, and spell out a regex the linter counts as hard
- Evidence of a delivery: open at the top of the drawer, full-screen viewer with zoom and before/after divider
- Evidence thumbnails keep a fixed box; viewer layer test and spec names in English
- Declare PREVIEW-02 for the full-screen evidence tests
- Evidence button gets an accessible name; spec waits for the frame to take its shape
- Evidence divider: pointer capture is best effort
- Evidence divider follows the drag with window listeners
- Evidence spec moves the divider through its range input
- Rebase fixup: evidence block in the extracted thread rows
- write the health file where the tray reads it, not in the server's data folder

## 2.4.39 — 2026-11-17

### Sotto il cofano
- node cards say memories, code and security, with small charts
- per-machine security probes and 24h history in machines-health.json for the tray
- harness-sync: put each project's memory where Claude Code on the node looks for it
- **e2e** · aggiorna durate shard dal nightly del 2026-11-17 [skip ci]
- harness-sync: stop rsync --delete from wiping the node's own folders
- nodo principale scelto a mano (analisi, proposta, tracce)
- nodo principale per tutto il sistema agentico (strada completa, mappa, account)
- sul principale i modelli Claude solo da abbonamento, con barra in T2
- harness-sync: raise the open-files limit under launchd
- harness-sync: resend at once what the node lost, without waiting for the 15 minute retry gate
- Drop the empty left column from the Thinking row (#1223)

## 2.4.38 — 2026-11-17

### Sotto il cofano
- Thinking row: label «Thinking», chevron only on hover and focus like the tool rows (#1221)
- cloud-node: carry the Mac's agent rules and memories to the nodes, with the private part encrypted at rest

## 2.4.37 — 2026-11-17

### Sotto il cofano
- verifica cron-gate Spinta, nessuna modifica al repo (falso allarme, soglia sistemata fuori repo) (#1219)

## 2.4.36 — 2026-11-17

### Sotto il cofano
- baseline follows the scores that rose tonight
- F02 transcript motion waits 30 s for the tool body to close on a loaded runner (card d8ee685d) (#1218)

## 2.4.35 — 2026-11-17

### Sotto il cofano
- **git-status-native** · force a fresh generation between the disabled and native rounds (#1216)

## 2.4.34 — 2026-11-17

### Sotto il cofano
- la finestra di fiducia ha 30 s invece di 7 e il log dice a che passo si ferma
- topics/sleepy-phantom (card 3d431e73) (#1210)
- sheet sidebar reopened after reload on phones, Plan status sign may be the canvas loader
- **deploy-outcome** · 2 s deadline cap so a slow shell start still prints before it
- Card 6b93490f: nessuna modifica qui, test riavvio di jarvis-channels già corretto in b7c8a2e1 (attesa del figlio da 3 a 30 s)

## 2.4.33 — 2026-11-17

### Sotto il cofano
- Il loader mostra cosa sta facendo l'AI, ovunque e nella tray (#1204)

## 2.4.32 — 2026-11-17

### Sotto il cofano
- an archived chat that launched work after being archived is alive (#1195)
- Guardia rm per i turni: risolvere i target relativi contro il cwd (#1207)
- in locale si unisce subito, la CI misura dopo e riporta i rossi a chi li ha fatti (#1203)
- topics/brassy-hour (card 2a1f2e84) (#1208)

## 2.4.31 — 2026-11-17

### Sotto il cofano
- Ragionamento in chat: la chiusura automatica avviene in un fotogramma (#1202)
- la scheda della sincronizzazione memorie in un file suo, tray_menu_views.rs torna sotto le 800 righe (#1206)

## 2.4.30 — 2026-11-17

### Sotto il cofano
- Ragionamento in chat: aperto mentre il modello pensa, chiuso quando risponde (#1194)
- topics/patient-badger (card 3c348ab4) (#1191)
- node-pool: cancellando un server a ore si toglie anche la sua macchina dal Mac
- toglie il preset di workflow `armonia` (Triage, AI review, Human review) (#1197)
- Anteprima di review: prepara il worktree, dice perché non parte, serve topics-app da un bundle suo (#1196)
- un nodo per server vero, in ordine di dispatch, e la scheda delle memorie
- heavy-command: cargo tauri build/run/nextest/bench and +toolchain forms enter the heavy-slot line (card 70eca86c)
- Anteprima di topics-app: dati di esempio e pagina da fotografare scritta dallo script (#1200)
- toglie il campo `preset` dal workflow e la lettura di board_workflows (#1199)
- il fallimento di un riallineamento vecchio non resta per sempre, e la frase intera sta nel sottomenu
- note on ghost queued CI runs that the API cannot cancel (#1179)

## 2.4.29 — 2026-11-16

### Correzioni
- **chat** · una riadozione in corso risulta viva al watchdog anche se il figlio è già uscito (#1190)

### Sotto il cofano
- Align the reworded-wait test with agent waits staying in todo

## 2.4.28 — 2026-11-16

### Sotto il cofano
- Agent waits and scheduled cards stay in todo: repeated waits grow the window (15 min, 1 h, 6 h, 24 h) instead of parking in backlog

## 2.4.27 — 2026-11-16

### Correzioni
- **browser** · focus-pane mounts the panel with the same force-open fallback as open-pane
- approve re-captures a missing delivery_commit before deciding CI

### Sotto il cofano
- a reload during a server restart gets one more reload once the server answers (card 10e0dd3d) (#1158)
- La nightly rossa caricava un report che non esiste: ora carica video, trace e screenshot dei test che cadono (#1161)
- worktree-gc: keep worktrees of running or recently ended sub-agents (#1164)
- E2E time slack: discount the load two Playwright processes per runner add by design (#1141)
- **browser** · move focus-pane mount flow into browser-bridge-focus to keep browser-bridge under the bloat limit
- Publish --mobile-chrome-h before first paint so the scroll spacer does not shift on pane return
- Il test del refresh a server giù non trovava le tab perché non trovava la pagina: il banco bloccava il service worker (#1172)
- Split server/services/tasks.ts into tasks/ sibling modules by responsibility (#1165)
- Usage read: say why the plan usage is unreadable (expired token, endpoint refusal) (#1178)
- Delegation nudge: count wait_for_process and browser_eval as inline work, drop the last-step exit (#1177)
- topics/cryptic-chimera (card 638aa944) (#1171)
- **e2e** · aggiorna durate shard dal nightly del 2026-11-16 [skip ci]
- topics/precise-marsh (card b89ed087) (#1183)

## 2.4.26 — 2026-11-16

### Sotto il cofano
- font, icone, margini, icone dei progetti, morti fuori, voci agganciate, PC e Hetzner come il Mac (#1154)
- la card dice da quale canale di Jarvis nasce il lavoro (#1060)
- La issue della nightly diceva «elenco non disponibile» ogni notte: al job esito mancavano checkout e bun (#1155)

## 2.4.25 — 2026-11-16

### Sotto il cofano
- A restart no longer reports a child running on a node as lost (#1151)
- topics/unwary-kindling (card 77006327) (#1137)

## 2.4.24 — 2026-11-16

### Sotto il cofano
- **deps** · spec-flow 0.4.0 (#1148)
- Remote children: read_agent shows the child's own voice, not the node's bookkeeping (#1149)
- topics/vigilant-specter (card 791984dc) (#1081)

## 2.4.23 — 2026-11-16

### Correzioni
- **dispatcher** · archive node mirrors once the card is done or archived (#1146)

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-11-16 [skip ci]

## 2.4.22 — 2026-11-16

### Sotto il cofano
- Remote children: archive the node's run once the branch is home (#1145)

## 2.4.21 — 2026-11-16

### Correzioni
- **board** · add stable deps to two useEffect hooks in KanbanBoardPane (#1142)

### Sotto il cofano
- list the seven flaky e2e tests found by the ledger (#1140)

## 2.4.20 — 2026-11-16

### Correzioni
- **board** · add stable deps to two useEffect hooks in KanbanBoardPane

### Sotto il cofano
- Remote children: adopt the branch the node delivered under (#1144)

## 2.4.19 — 2026-11-16

### Sotto il cofano
- Remote children: resolve a model alias against the node's own catalog (#1138)

## 2.4.18 — 2026-11-16

### Sotto il cofano
- Node child runs: a heavy child waits for the heavy turn like any heavy card (#1135)
- Child bundles carry 200 commits of origin's default for a node that has not fetched lately (#1136)

## 2.4.17 — 2026-11-16

### Correzioni
- **native** · clear /login message when an expired token's refresh fails before the turn (#1125)
- **terminal** · il focus tardivo non ruba la tastiera all'inbox appena aperta (#1126)
- **board** · sveglia comment on a review card rejects and requeues like board_review reject (#1124)
- **usage** · a 401 on the plan usage read recovers the OAuth token once and retries
- **land** · a branch carried to another machine lands or is refused, never accepted (#1028)

### Sotto il cofano
- topics/morose-hickory (card c0809cc6) (#1116)
- Split server.ts into a boot chain: stages in server/boot, front door in server/routes (#1120)
- native write_file: the OS temp dir is always writable
- write-roots tests: refused targets outside the temp dir
- a failed tool with an empty body still carries a message (#1123)
- runtime test: outside-workspace write target not under temp dir
- topics/lofty-ferret (card dbe67d8c) (#1075)
- **e2e** · serialize spec files on the shared test server across workers (#1122)
- Remote sub-agents: refused runs stay local, a node behind origin fetches before planting (#1128)
- Indice solido: mutation score dei moduli critici (spec-flow D9) e bloat che scende solo (#1117)
- voice-call: fix role-flipped dropped-call greeting and repeat-request correction with brain on (#1121)
- **deploy-outcome** · scope the 300 ms spawn cap to the deadline test (#1132)
- Node child runs are not held by the board's heavy turn (#1131)

## 2.4.16 — 2026-11-16

### Sotto il cofano
- same card and same submenu for Mac, PC and the cloud server (#1118)
- every machine submenu opens with its state lines, memory with its unit (#1119)

## 2.4.15 — 2026-11-16

### Sotto il cofano
- the effort band wraps instead of squeezing its text
- Restart and land: a closed card is not relaunched, a squash-merged branch is nothing to land (#1113)
- round token figures read «38k» now

## 2.4.14 — 2026-11-15

### Sotto il cofano
- approve as superseded never enters the CI phase (#1114)
- countdown and weight on a row of their own, singular sub-agent, 40k not 40.0k, no bare «ora» while working; e2e layout guard

## 2.4.13 — 2026-11-15

### Sotto il cofano
- Sotto-agenti 4/5: il figlio gira su un nodo, con stop, lettura e invio rifiutato (#1110)

## 2.4.12 — 2026-11-15

### Sotto il cofano
- countdown e2e: fold the phone sidebar sheet with the sidebar shortcut
- countdown e2e: reopen the phone sidebar sheet before picking the chat
- una corsa parcheggiata sul nodo non blocca più la card (#1108)
- Sub-agent bundle: never adopt a branch that is checked out in the parent or its worktrees (#1109)
- countdown e2e: the chat shot uses a top-level chat of its own

## 2.4.11 — 2026-11-15

### Sotto il cofano
- countdown e2e: click, the context has no touch
- countdown e2e: open the card by its own click event under the phone sheet
- Sotto-agenti 2/5 e 3/5: chi può uscire dal Mac e il pacchetto git andata e ritorno (#1106)
- un gettone per nodo cloud, relay ridistribuito, blocco 3 annotato (#1105)

## 2.4.10 — 2026-11-15

### Sotto il cofano
- countdown e2e: shots of every surface at four widths in both themes, uploaded as a CI artifact
- countdown e2e: close the phone sidebar sheet before opening the card
- Admission preview: a native sub-agent pays its real cost, not a card's floor (#1103)
- countdown e2e: close the phone sidebar sheet by choosing the board row

## 2.4.9 — 2026-11-15

### Sotto il cofano
- topics/small-mist (card 3f078feb) (#1102)
- Admission preview: a native sub-agent pays its real cost, not a card's floor

## 2.4.8 — 2026-11-15

### Sotto il cofano
- countdown e2e: the context chip is context-share
- countdown e2e: reopen the board to read the feed again between steps
- countdown e2e: open the details panel and answer the drawer's own card read
- countdown e2e: answer the drawer read on either task route
- decorate the menu the status item receives, not its idle menu (#1101)
- countdown e2e: on a phone the board opens from the pane store

## 2.4.7 — 2026-11-15

### Sotto il cofano
- countdown e2e: seed through the request fixture and print the refusal
- countdown e2e: the closed cards are closed in the feed, the API refuses to create a done card
- Sotto-agenti: tetto deciso dalla memoria, CLI solo se chiesta (#1095)

## 2.4.6 — 2026-11-15

### Sotto il cofano
- Fase CI: una card senza esito verde proprio sul suo commit si misura da sola (#1084)
- an open question keeps its status through a partial output and a re-announcement (#1059)
- topics/private-raven (card 819c9836) (#1085)
- topics/gloomy-fern (card 2fbdd455) (#1087)
- topics/watchful-marble (card a5acfe57) (#1083)
- topics/peaceful-grove (card 19d684fb) (#1079)
- exact context of the task session in the weight block and on the card
- Sub-agents: countdown and weight on their row, tab, list and the card that launched them
- Work in progress: the same countdown and weight on the sidebar, board tab, bell, agents list and tray
- Work countdown: e2e spec with video and four widths in both themes, naming and lint fixes
- topics/peachy-kelp (card 629398ee) (#1070)
- live-work: route for all chats back after the main merge; bundle ceiling follows the CI measure
- countdown e2e: seed the board of a real project folder

## 2.4.5 — 2026-11-15

### Correzioni
- **subagent-result** · track a Bash the CLI itself moved to the background (#1066)

### Sotto il cofano
- Native runtime: per-turn temp folder, rm allowed there or on files the turn created
- Guardia per turno: tracciamento dei percorsi creati estratto in permissions.ts (bloat)
- note on the night DM quota hold and its probe cure (#1062)
- decision note for daily summary overruns and waits (#1057)
- a busy database goes straight to the caller instead of a second whole-row attempt (#1039)
- topics/open-rivet (card b2b33bf0) (#998)
- countdown to completion and exact session weight on cards and drawer
- task-countdown test: declare covered requirement
- identifier words: countdown
- Node gate: lanes that sign their own branch (Claude cloud) skip the git identity requirement
- identifier baseline: formatCountdown now covered

## 2.4.4 — 2026-11-15

### Novità
- **tray** · native rows and cards look like the original tray (app icons, one symbol family, submenu rows drawn)
- **tray** · account cards wear row icons, state icons and reset arrows as the original tray
- **tray** · state icons for queued and braked projects, provider icons in the limits submenu
- **tray** · process rows carry their second line as the original tray

### Correzioni
- **tray** · machine card flat-detail condition compiles

### Sotto il cofano
- needs_input and name-only assignee are readable on the card, not only in tooltips
- a needs_input card shows the agent's actual question (human_ask) on the card, generic line only when none
- no-reason needs_input says 'Question not recorded' instead of claiming a thread question
- card-assignee governed by task.assignedTo
- **e2e** · aggiorna durate shard dal nightly del 2026-11-15 [skip ci]
- topics/cheery-orbit (card 475724bc) (#868)
- **tray** · machine cards laid out as the original (no frame, brake line, mini-dial legend, flat rows for cloud)

## 2.4.3 — 2026-11-15

### Correzioni
- **heavy-slot** · the cpu ceiling holds even the first request

### Sotto il cofano
- job con Playwright fissati a ubuntu-24.04 (#1049)

## 2.4.2 — 2026-11-15

### Sotto il cofano
- «Continua sulla riserva» sul turno fermato dal motore degli account (#1024)

## 2.4.0 — 2026-11-15

### Sotto il cofano
- an integration checkout left by a restart no longer blocks the next measure (#1019)
- gli agenti di Topics passano il lavoro di esplorazione a sottoagenti e swarm (SUBAGENT-24)

## 2.3.118 — 2026-11-15

### Sotto il cofano
- voice-call: la frase rapida non dice «hai ragione» a una domanda, e il cervello non promette l'esito prima del risultato (#1017)

## 2.3.117 — 2026-11-14

### Sotto il cofano
- banco voce: «chiede_se_ce», per lo scenario di rumore della stanza dopo un risultato (#1015)

## 2.3.116 — 2026-11-14

### Sotto il cofano
- il ramo di integrazione della board non è lavoro altrui (#1002)
- fill the data the Rust menu lacked against the Swift one
- move the local clock helpers out of tray_menu.rs to stay under the size baseline
- mark quoted menu wording in comments
- voice-call: un risultato in mano si toglie dalla coda solo se il cervello l'ha raccontato (#1004)
- i rami vecchi della card non tolgono i suoi commit (#1005)
- audit dell'header della board a quattro larghezze
- attesa riformulata tiene l'orologio; sha-off-main per commit in altri repo (#1008)
- mobile board audit (read-only, no code change)
- Bookmark vecchi dell'hub: :3360/#pagina apre il posto giusto in Topics (#1010)
- voice-call: il rumore non tiene la linea occupata, i «grazie» inventati non chiudono, le frasi corte lette in due modi arrivano al cervello in due modi (#1012)

## 2.3.115 — 2026-11-14

### Sotto il cofano
- voice-call: dalla chiamata vera delle 20:07, eco del saluto, passi ripetuti, risultato detto due volte (#999)
- Cloud node: commits carry the Mac checkout's git identity, not a stale global one

## 2.3.114 — 2026-11-14

### Sotto il cofano
- sei difetti trovati girando ogni schermata a 375px (#967)

## 2.3.113 — 2026-11-14

### Sotto il cofano
- voice-call: ciò che dice sopra il saluto si sente (#991)
- le regole del workflow della board si scrivono e tornano dopo il ricarico (DROP-09) (#995)
- voice-call: conversazione più fluida (ascolto, silenzi, linea caduta, frasi dette piano) (#996)

## 2.3.112 — 2026-11-14

### Sotto il cofano
- una misura che il quadrante non mostra va nella riga sotto (#979)
- fase CI e «chi deve guardare» diventano regole del workflow (#992)
- menu grafico completo (tabella processi, dettaglio PC e server, backup, progetti, limiti, dashboard)

## 2.3.111 — 2026-11-14

### Sotto il cofano
- voice-call: la frase rapida non inventa cosa controlla e non scambia una domanda per una lamentela (#990)

## 2.3.110 — 2026-11-14

### Sotto il cofano
- Chiamate vocali in Topics: il canale porta solo l'audio (#987)

## 2.3.109 — 2026-11-14

### Sotto il cofano
- Artifact purge survives a GitHub 500 on one delete (#983)
- **e2e** · aggiorna durate shard dal nightly del 2026-11-14 [skip ci]
- DESIGN.md nel formato di Google, memoria del gusto di Attilio (#984)

## 2.3.108 — 2026-11-14

### Correzioni
- **server** · a deferred turn write that hits SQLITE_BUSY is retried instead of killing the process (#960)

### Sotto il cofano
- il turno adottato dopo un riavvio chiude il tentativo che aveva aperto (#976)
- topics/ghostly-peacock (card c2908b93) (#971)

## 2.3.107 — 2026-11-14

### Correzioni
- **board** · four misleading buttons (send/note, archive, closed-by-human, approve with unmerged branch)

## 2.3.106 — 2026-11-14

### Sotto il cofano
- i nodi server con la stessa card del Mac, senza doppioni e senza righe sovrapposte (#975)

## 2.3.104 — 2026-11-14

### Sotto il cofano
- riprova dopo timeout Windows non legato al menu tray
- Fase CI: card già su main chiuse, Approva con commento in fase (#972)

## 2.3.103 — 2026-11-14

### Novità
- **ui** · card state glyph family, live spinning half pie and failed variant
- **ui** · chat task card uses the phase glyph map, tray colours match dark tokens

### Correzioni
- **ui** · sidebar agent rows and space cards use the status glyph; tray hues are the Tailwind v4 tokens
- **board** · GET land answers «fase CI» over an older settled ticket (#963)
- **test** · status shots spec names the agent home through LEGACY_DATA_DIR_NAME; rename lig
- **ui** · plan shows the failed glyph, agents pane wears the card glyphs; status shots become evidence (#968)

### Sotto il cofano
- disegno delle schede macchina, quote e backup per il menu (card 1aba05b4)
- wip
- nodo senza domanda, rosso del riallineamento, conferma del rosso in integrazione (#956)
- menu ricco, tabella progetti, glue AppKit, lato client
- Agent tools page uses the compact user-menu row styles, with e2e screenshots next to Devices (card 572f8a09)

## 2.3.102 — 2026-11-14

### Sotto il cofano
- **e2e** · evidence screenshots at four widths beside the sub-agent card, and the clip; card header wraps on a phone
- Preview rule: screenshots and clips come from the e2e spec, not a blanket browser ban
- fase CI a lotti, rosso che torna all'agente, card tecniche che atterrano da sole (#952)

## 2.3.101 — 2026-11-14

### Novità
- **chat** · board cards as cards in the transcript, in the waiting line and in the sidebar, and a wake on their outcome

### Sotto il cofano
- Tray strip: rasterize text with CoreText on macOS, pixel-snapped pens (ab_glyph stays for Windows/Linux)
- Tray strip: CoreText draws with the real NSFont system weights; ink-vs-AppKit tests
- declare what the card tests cover
- card tests declare CHAT-TASK-CARD-01
- pin the status item to the strip's width so neither end is cut (#949)
- turn the working glyph in a native layer instead of redrawing the strip every frame
- **spec** · CHAT-TASK-CARD-01
- **e2e** · open the card through the board API; legibility spec uses a non-card MCP tool
- **bloat** · record tray_quota.rs, already over the threshold on main
- la barra non salta più e il menu resta aperto (#951)
- bloat baseline back to what main has

## 2.3.100 — 2026-11-13

### Correzioni
- **ripresa** · non rimandare in un turno che il registro tiene aperto (#945)

### Sotto il cofano
- agents counted by state with animated working glyph, left of the quota strip
- click overlay follows the full-size strip so the menu opens again (card 066276b6)
- **ripresa** · il wake di un figlio tagliato dalla macchina porta il comando per riprenderlo
- **ripresa** · asserzione sul comando di ripresa con l'id
- **landing** · astro 7.4.12 per gli avvisi XSS e lettura file che facevano rosso il cancello dipendenze

## 2.3.99 — 2026-11-13

### Sotto il cofano
- Flush the turn row before the stall hold reads the running tool
- topics/precise-gull (card 06bf57c1) (#939)
- Machine-cut sub-agent results tell the parent how to resume the child

## 2.3.98 — 2026-11-13

### Sotto il cofano
- Read the Hetzner location from the server, not only from datacenter
- Declare the requirement the Hetzner location test covers
- Write the spec requirement HETZNER-LOC-1 the adapter test declares
- Stall judge: hold while a foreground tool runs; name the machine cut honestly in sub-agent results
- Update lifecycle test for the machine-cut reason
- Declare what the foreground tool hold test covers

## 2.3.97 — 2026-11-13

### Correzioni
- **e2e** · cura la causa dei sette instabili, non il loro timeout

### Sotto il cofano
- Machine slots accept 0: drained machine takes no new card, pinned ones included
- Tray strip: Mac dial and pace gauge, same collapse rule as the original, full 22 pt image size (card 23ec388a)
- Tray quota tests in their own file (size gate)

## 2.3.96 — 2026-11-13

### Sotto il cofano
- adopt-claude with topicId writes a lost binding back into the same chat (#927)
- **e2e** · aggiorna durate shard dal nightly del 2026-11-13 [skip ci]

## 2.3.94 — 2026-11-13

### Novità
- **test** · test:touched runs only the unit tests the diff reaches, with a whole-suite fallback
- **test** · test-touched-measure replays the selector on red CI runs and demands a proof for every miss
- **ui** · unify status colours and icons
- **heavy-slot** · a machine-wide queue for heavy commands, served by Topics
- **heavy-slot** · native sessions queue their heavy bash commands in the machine-wide line (KANBAN-114)
- **ci-evidence** · a redelivery closes the card's superseded PR and cancels its live runs
- **agent-tools** · Tools page in the user menu with GET /api/agent-tools and `topics tools`

### Correzioni
- **machines** · 44px targets for the provider token, fake hub in the e2e
- **profile** · the public page escapes the owner's name in the meta description
- **comments** · English wording in the public-profile escape test
- **worktree-gc** · the GC archives a closed card's commits under a ref instead of merging them into main
- **tests** · the profile escape guard declares its requirement and keeps its comment in English
- **relay** · hold the client close until its write queue drains
- **server** · drain survives a failing sink, exit row settles inside its guard, forget-site reports a failed save (card 79272a55)
- **client** · clear the 9 react-hooks/exhaustive-deps warnings
- **client+e2e+spike** · empty catches disproved by a scan get real reasons
- **landing-audit** · landed means on origin/main, and an undone land is not a land
- **run-git** · name the timeout in stderr; runGitCap and the cloud node git go through runGit; comments and identity test
- **client** · MediaBlocks comment in English, ui-language baseline follows the move
- **client** · English comment, trimmedNote name, loadAdvice test follows the move
- **dispatcher** · a node delivery measures the branch over its base and trusts the worktree HEAD
- **test** · test:touched runs the whole suite for code outside the graph, covers tests/e2e, real-code mutant and more tests
- **client** · split tests follow the moved code, covers tag, floating-surface exit entry, bundle ceiling follows the CI measure
- **client** · log and surface 8 silent catches instead of swallowing them
- **client** · footer memo recomputes when the session key changes
- **test** · test-touched-measure compares with main as it was when CI ran and reports the selection's share of suite time
- **heavy-slot** · reach https Topics, pid leases outlive the renewal TTL, shell acquire/release
- **heavy-slot** · identifier name
- **test-touched** · align the unit kickoff test with the touched rule, isolated git env in the selector test, English name in the measure script
- **heavy-slot** · knip ignore for the test seam
- **test-touched** · knip.jsonc selects the tests that name it instead of the whole suite, path literals with five-letter extensions
- **test-touched** · package.json selects by scripts-only diff, not the whole suite
- **test-touched** · TREE_WALKER recognizes git grep as a tree walker
- **landing-audit** · git env in the origin test, report:landed asks origin/main, candidates keep their column
- **heavy-slot** · native sessions ask the server's line over HTTP, a detached turn-host no longer builds a private one; tests
- **server** · catches that swallowed real errors now log or answer 400
- **identifier-language** · allow GitHub's 'cancelled' conclusion value, refresh baseline
- **relay** · a held 1013 close is cut after a grace and frees its slot; backlog test is event-driven

### Sotto il cofano
- branch/main-on-origin, branch-status/inventory and delivery-sheet use the shared runGit and escapeHtml; restore strip-ctrl and expand-home tests
- Revert the stray merge of card 48588f6e
- spec-flow dal pacchetto npm, la living-doc la ripubblica la CI (#837)
- declare what the expand-home and public-profile escape tests cover
- cover ids that exist in the specs
- Tray menu: tests in their own file (size gate)
- Tray tests: no slashes in a string that reads as a comment
- **client** · UsageRow reads through lib/readJson; guard sees promise-chain and early-return copies; translate a comment
- declare @covers on the three new empty-catch tests
- **client** · media renderers and ImageThumbnail leave MessageContent for MediaBlocks
- **client** · RemoteBrowserPanel hooks move to browserPanelHooks
- **client** · ChatPane slash commands, composer picks, plan and goal hooks into sibling modules
- **client** · KanbanBoardPane toolbar controls, header filters, drag-drop, created flash and worktree status into sibling modules
- topicsRouting passage list follows useComposerPicks
- **client** · TaskDetail delivery band, comments and chat, checks and files, header and metadata into sibling modules
- accept mirrored model its catalog does not list; model rejection requeues the card unpinned
- Map model_rejected status
- **client** · App bootstrap hooks, boot deep-link, sidebar shell, dialogs and first-run/update screens into sibling modules
- Cloud node recipe: sshd drop-ins and origin commit identity
- **unit-shards** · the fake bun reads the file as the last argument
- backup from the service with a cache, five-hour row matched by email, fresh census for the close, prefs keep their keys, defaults on
- **landing-audit** · trace the origin/main audit test to LAND-05
- Prefs default all on, like the old tray
- **client** · readJson guard sees generic, cast and if/return copies
- Trace the cloud node recipe test to LAND-13
- **server** · trace silent-catch test (card 30f7c880), cover chat call site, drop inert delete
- unit: il JUnit della living-doc resta del runner, non dei runner annidati (#846)
- **heavy-slot** · KANBAN-114 names the machine-wide line, and its test says it covers it
- unit: il claim del JUnit dei figli scrive nella cartella del giro, non in /tmp (CI unit rossa su main)
- Tray quota strip: port the original design (uppercase bold names, provider icons, thick bars, +N collapse)
- Tray strip: system faces with synthetic weight, open header tracking, larger reset glyph; parity bar at 2%
- Tray strip: real variable-weight system faces, exact original colours, parity bar at 25% fuzz with colour check and mutations
- Close leftover processes of a finished card run by worktree cwd
- Declare RUNTIME-25 spec and cover it from the leftovers test
- unit: il test CLI parte senza TOPICS_GATE_SLOT_DIR ereditata dal runner esterno
- drop a permanent-node booking once its run has no pending job on the label
- Tray tests: the fake service reads the whole request head before answering
- Tray parity bar: per-column colour check (distance 3), colour mutation
- Landing audit: a merge delivery commit answers empty, so the branch is asked
- Leftover sweep: async process listing instead of sync spawns
- unit: il claim del JUnit per file non passa da /tmp/topics-gate-slots (#882)
- re-measure (unrelated e2e flakes: topbar webkit, first-send chromium)
- ci-changes: heavy-slot-client is a tauri trigger (red on main)
- ci-changes: heavy-slot-client is a tauri trigger
- ci-changes: heavy-slot-client also triggers tauri
- test-unit-shards cli test: drop duplicate gateSlotDir field (red on main)
- test-unit-shards.cli.test: drop duplicate gateSlotDir field
- Toglie il campo gateSlotDir duplicato nel test delle shard (typecheck server)
- Toglie la proprietà duplicata gateSlotDir che rompe il typecheck
- Aggiunge heavy-slot-client ai trigger del job tauri (ci-changes)
- ci-changes: heavy-slot-client è un trigger del job tauri
- Match cloud nodes by the hostname and public IPs they report, never a loopback base_url
- Pulizia a fine corsa: solo gli orfani, mai discendenti del server o del bridge PTY
- Add check:backup-residue rail and sed -i kickoff rule
- strict topics/* ancestors do not hide a card's own commits; no-branch land never reads as accepted
- test comment in English
- node-branch-plant: accept a re-delivery whose local branch has only board realign merges on top
- own old delivery/prior branches excluded from isolation; no-branch land reason says not on main
- layout cache and fastMode mirror failures are visible; a 'data: null' SSE frame no longer aborts the stream
- **processes** · SILENT-CATCH-01, the requirement the silent-catch test declares (card 30f7c880)
- Add backup-residue to qa-gate loop
- **ci** · why the permanent node keeps 4 runners and no per-run quota (measured)
- **ci-evidence** · move supersedePreviousDelivery into ci-supersede.ts, one source for the card tag
- node-branch-plant: read the re-delivery tip from the bundle, not FETCH_HEAD; detach a clean worktree before moving the ref
- **ci-supersede** · declare @covers KANBAN-115 and add the requirement to the kanban spec
- Run the fast static guards (gates:fast) before a delivery opens its pull request
- fast: pass the default test timeout like the other bun test scripts
- a resumed node turn handing back the rejected tip with no summary does not reach review
- Same-tip test: declare what it covers
- Leggi le descrizioni skill scritte come blocco YAML
- Node resend: persist the node run id on the card, archive a finished mirror on POST
- Adopting a Claude Code session keeps the same conversation, in its project and worktree (#903)
- Fill node_run_id in the all-columns fixture
- Count every earlier delivery branch of a card as its own in the land gate
- Rebase past delivery branches migration on current main
- history-limit-cost: count hydrated rows instead of timing the full read
- node-pool: drain the permanent node when it stays behind the Mac commit
- node-pool: keep the behind clock across Mac commits, drain counts only running cards

## 2.3.93 — 2026-11-12

### Novità
- **tray** · hub menu in the Topics tray (quotas, machines, processes, projects, brake, backup) with tested actions
- **machines** · remote machines in Processes and the tray like the Mac, with provider extras

### Correzioni
- **mcp** · read CRLF SSE events and close orphaned stdio children
- **gates** · fold case on every history check
- **tasks** · cards say who really wrote each message
- **tasks** · one agent-author predicate for every delivery reader
- **co-browse** · masking of card fields fails closed
- **nodes** · a node refusing a card parks it with its reason
- **server** · catches that swallowed real errors now report them
- **boot** · the shipped boot.js matches its source again
- **tray** · a machine without the usage service keeps the plain icon
- **tray** · destructured lazy import for the hub row
- **machines** · Gauge in its own module (no import cycle), English identifiers

### Sotto il cofano
- Keep shipped service worker copy identical
- **e2e** · aggiorna durate shard dal nightly del 2026-11-12 [skip ci]
- **gates** · lower the any ratchet to 332
- **e2e** · a reply sent through a tool and closed with NO_REPLY stays in the chat
- **solido** · every empty catch says why, utils.ts loses its any, the any ratchet sees all of server/
- example that shows the quota strip as a status item for a photo
- Barra di parità TS 5 vs TS 7: script, test e config ripristinati, dichiarata in knip
- **solido** · the any ratchet counts server.ts too, and the last any outside it get real types
- **client** · a regression guard that keeps one home per client helper
- sync shipped boot.js with its source (unit gate, c675633f)
- Test acrylic: boot.js shipped copy resynced, catch search tolerates commented handlers
- windows-acrylic test: slice boot.js at a catch that now has a comment
- Regola Topics generica nel kickoff degli agenti
- Test della regola generica: dichiara il requisito che prova (KANBAN-59)
- one escapeHtml and one git runner shared across server/lib and services
- **e2e** · scope the last-line check to the list and repeat the checks after a reload
- **client** · one Files header in the project sidebar, LoadScreen reads through lib/readJson, and a guard that catches every spelling of a copy
- **client** · rename a helper in the guard to an English word
- **server** · silent-catch sites fail for real; warnThrottled forgets expired keys
- declare what the machine overview tests cover

## 2.3.92 — 2026-11-12

### Sotto il cofano
- Piano come quarta vista dello slider, filtri rapidi con conteggio (Serve te, Jarvis, Agenti, Programmate)
- Test dei filtri rapidi: dichiara cosa copre
- Scheletro della board: riga dei filtri rapidi con la stessa altezza
- a message written while a turn runs joins it at the next round
- **steer** · wait on the replayed turn, not on a clock
- native steer v2: nothing lost, nothing read twice, rows stay answered
- native steer: a cut turn never resends the steered row, Stop holds after a restart
- native steer: every read of the person's last row skips a steered one
- Il server topics-fisso diventa topics-permanent-node
- PERMANENT_NODE_CI assente vale acceso

## 2.3.89 — 2026-11-12

### Correzioni
- **browser** · stop stale HTTP poll re-arm and fix screenshot origin under Tauri

### Sotto il cofano
- Pin the flaky find-in-pane and phone chrome e2e to their real conditions
- Register the chat finder in the mounting commit; let a new terminal yield only to a text field
- **remote-browser** · POLL-CANCEL-01 and SNAPSHOT-URL-01 requirements

## 2.3.88 — 2026-11-12

### Correzioni
- **task-browser** · a failed ui-state read no longer lets a later commit PUT over the saved layout/tabs
- do not latch empty channel-titles cache; check-any respects strings

### Sotto il cofano
- Windows open_external: launch via rundll32, never cmd /C start
- declare TITLES-CACHE-01 for the channel-titles cache test

## 2.3.87 — 2026-11-12

### Sotto il cofano
- cap the wait for response headers, retry on a new socket
- CHAT-REL-09, the headers bound the new test covers
- wait out an account-engine hold, count header timeouts per call
- extend the headers wait only for a hold logged for this request
- a hold that already ended still buys one bound, a 429 ends the call only at the hold's end
- a 429 ends the call only on the engine's own give-up, the hold is read once
- the engine's give-up counts only between our request and our 429

## 2.3.86 — 2026-11-11

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-11-11 [skip ci]
- Cloudflare Web Analytics, annunciato in /privacy con la data come la pagina prometteva (#776)
- Chiusura tab progetto: la X chiude anche se la tab non risulta in openPanels
- topics/valiant-tundra (card c1ec9dd1) (#787)

## 2.3.85 — 2026-11-11

### Sotto il cofano
- Card programmata: niente chip «in coda» né timer di grazia all'arrivo in todo (#773)

## 2.3.84 — 2026-11-11

### Sotto il cofano
- CI e nodo Topics su un server Hetzner fisso (topics-fisso, cx53) (#767)
- chiama --prova vive nel repo jarvis (f89337c9): commit vuoto per la misura della CI della card
- Card programmate: chi e quando sul fronte, fuori dalla coda del dispatcher (#772)

## 2.3.83 — 2026-11-11

### Sotto il cofano
- Fable punta a claude-fable-5-2: alias dei sottoagenti, modelli serviti, prezzo
- il reset della demo rimonta anche la barra laterale, così un menu di riga rimasto aperto non copre più il dialogo «Nuova variante» (#769)

## 2.3.82 — 2026-11-10

### Correzioni
- **overflow** · il vincolo «solo Mac» di una corsa vuota sul nodo scade dopo 6 ore (#746)

### Sotto il cofano
- Browser degli agenti nella loro sezione, non nello spazio di lavoro (#744)
- Node 413 becomes payload_too_large: the card parks with the body size instead of retrying forever
- Map payload_too_large in machines upstream status
- topics/ready-equator (card 75dd2d5d) (#742)
- External proxy: relay absolute-form http:// requests instead of answering 501
- retry_of nello schema e nel risultato, la sveglia di un guasto dice di passarlo (#639)
- document tray fetchLive main-thread lag root cause (#661)
- external-proxy.ts a 868 righe registrato nel baseline, il proxy ha preso la gestione del gateway
- topics/global-lance (card ca0c08ca) (#747)
- topics/regal-jay (#706)
- **cloud-nodes** · stato 0.7/0.8 in attesa dell'ok al token
- topics/shimmering-bugle (card 6b29e466) (#717)
- Sample environmental company mockup with fake data (card 6fe51453)
- topics/ancient-sprig (card e7371dbc) (#701)
- topics/briny-badge (card 04c2b10f) (#748)
- Hub, switchboard e tray dentro Topics: change con 13 tracce (#643)
- cloud-nodes Fase 2: pool di nodi Hetzner on demand (#755)
- deploy/cloud-node: fuori il .pyc entrato con la #755 (#757)
- topics/salty-horse (card 8d0492b7) (#709)
- **tauri** · cache dei pacchetti apt webview su ubuntu (#750)
- **unit** · 6 worker invece di 4 (#751)
- Corsa remota persa non riporta in coda una card già in review, done o archiviata (#756)
- Card fermate dalla macchina rientrano in coda da sole (#754)
- **gates** · tre passi lenti su gates-2 in parallelo (#752)
- e2e shards on an ephemeral Hetzner server (#745)
- topics/lavish-plume (card cd972f2f) (#760)
- topics/mild-chestnut (card 485681d6) (#682)
- Cover the wake breaker through the remote lane: two vetoes open it (#762)
- **unit** · torna a 4 worker (annulla #751) (#763)
- confronto contabilita open source vs suite unica (card 7ce15e25)
- Review con domanda, attesa macchina azzerata al cambio, overflow che salta il nodo vuoto e tiene qui le card del Mac (#761)
- e2e su PC, poi Hetzner, poi GitHub (#759)
- Una corsa vuota su una card che usa file di questo Mac torna in coda «solo Mac» anche se mandata a mano, invece di finire in review (#766)
- CI di main di nuovo verde: fast-xml-parser 5.12.0 in landing (GHSA-474x-hrwr-fgx4) e il test exit-grace aspetta l'eco dei rid prima di partire (#768)

## 2.3.81 — 2026-11-10

### Sotto il cofano
- e2e shards back to 8 runners (16 processes), 7 put the median work over its bar (card 3ae7e6a4)
- shard test expects the eight-runner matrix (card cd139870)
- topics/grave-wolf (card cd139870) (#741)

## 2.3.80 — 2026-11-10

### Correzioni
- **tasks** · archiving drops the queued dispatch state (#740)
- **tasks** · English comment for the archive queued reset (#743)

### Sotto il cofano
- topics/transient-glacier (card 25f9832a) (#728)
- Subagent turns end when background reports arrive only as queued commands (#739)
- **e2e** · aggiorna durate shard dal nightly del 2026-11-10 [skip ci]

## 2.3.79 — 2026-11-10

### Sotto il cofano
- esito della traccia R4 (proxy e account nel servizio Rust) (#732)
- topics/primrose-hill (card e12b765a) (#733)
- topics/gusty-flag (card 97e3951f) (#735)

## 2.3.78 — 2026-11-10

### Sotto il cofano
- una cache di compilazione per processo, due Playwright fratelli si leggevano a meta' shared/board (#736)

## 2.3.77 — 2026-11-10

### Sotto il cofano
- Demo della landing: un caricatore piccolo e scenari tipizzati al posto di landing-boot.js
- Demo della landing: via il contesto del vecchio gateway dallo scenario
- strip delle quote disegnata a runtime, dati dal servizio su thread proprio (card c675633f)
- Demo della landing: lo scenario comune è un passaggio nella lista chiusa della preferenza
- nota di consegna della traccia R2 del servizio sempre acceso
- topics/whispering-ether (card 57fe1061) (#712)
- Chiudere una card parcheggia le sue tab di anteprima aperte (#656)
- topics/lithe-kingdom (card a9281987) (#719)
- istruzioni per chat, chi può scrivere e orari dei lavori modificabili (#723)
- nota di consegna della traccia R2 del servizio sempre acceso (#726)
- topics/crested-manor (card 73f93690) (#722)
- **e2e** · board-card-live-fields in serie, il conteggio colonna letto da fermo
- Tab di anteprima nei progetti, e le chat degli agenti fuori dalla barra (#721)
- **e2e** · niente attesa a tempo nel test dello stato
- Card e12b765a: ramo UI unito in un commit, senza gli script temporanei di lead (dati di persone)
- topics/bold-siren (card b1b60a20) (#724)
- topics/timely-grain (card 680ce412) (#718)
- topics/equal-camel (card 511a992a) (#720)
- topics/dawning-frost (card 97e3951f) (#727)
- **e2e** · ogni test toglie le sue card dalla board
- Card e12b765a: parole del progetto e baseline degli identificatori
- Card e12b765a: baseline del bloat per le fixture dello strato UI
- Card e12b765a: tipografia sulla scala, lingua della UI, test dichiarati, check UI nel workflow
- Card e12b765a: guardie unitarie dello strato UI (qa-gate, rails, nomi, eccezioni scritte)
- Il land porta main su origin: prima restava solo su questo disco (#730)
- Card e12b765a: rilancio della CI (unit annullato da un guasto apt del runner)

## 2.3.76 — 2026-11-10

### Correzioni
- **dispatch** · un pesante che aspetta solo la CI remota non tiene la macchina (#699)

### Sotto il cofano
- the sessions at the centre again, no close on a process, the backup in one line
- cloud-nodes: esito 0.7 e 0.8, nodo senza catalogo modelli (#697)
- claude-cloud: un account senza scope delle sessioni non spegne più il nodo (#698)
- anagrafica di Jarvis e Visione modificabile da Topics (#704)
- lint e tetto delle stringhe dopo l'anagrafica (#704) (#708)
- **e2e** · time knobs for the stale-stream tick and the ended sub-agent stay, shorter waits in the slow specs
- **unit** · the stale-stream wiring check follows the pass function
- **unit** · the stale-stream sweeper check reads the pass function
- a channel thread says the channel it lives in, and the threads opened for a card are readable (#713)
- the card shows its due date, red once overdue
- the due date reaches the client (feed no longer drops it), chip row test knows card-due-date, test translate type matches
- corsa vuota su una domanda va in review, non fissata al Mac (#715)

## 2.3.75 — 2026-11-09

### Sotto il cofano
- cloud-nodes: approvata, esito della Fase 0 sul nodo a ore (#694)
- e2e turn-end-still: the sampler waits for a tool body that opened by itself to close

## 2.3.74 — 2026-11-09

### Sotto il cofano
- Stop test: forward-slash paths and tree kill in afterAll, skip on win32
- Unify duplicated git runner, stripCtrl, HTML escape, isConflicted and expandHome
- channel titles per chat and thread, resolved from the channel key
- Agent environment on Windows keeps the CLIs' config folders (#691)

## 2.3.73 — 2026-11-09

### Sotto il cofano
- search, order, confirmed close and the Mac backup box (hub S3)
- inline close confirmation is a group, not a floating surface
- Automations calendar: open the detail of a row from the list tab
- Fix comment language
- esito della traccia R1 (servizio Rust dell'hub)
- outcome note for hub service track R3 (code lives in the jarvis repo)
- name the jarvis commits in the R3 outcome note
- the in-progress card requirement takes id KANBAN-109 (KANBAN-108 was defined twice)
- note the spec id fix in the R3 outcome
- R3 outcome note, CI remark
- Kanban spec: second KANBAN-108 renumbered to 109 (spec-coverage red inherited from main)
- passano i controlli anti-bot di Hetzner (outerWidth/outerHeight e webdriver) (#670)

## 2.3.72 — 2026-11-09

### Sotto il cofano
- the PC and the Hetzner server, read from the hub (#663)
- Account e quote: il test dei tetti prova anche il cambio dollaro-euro (virgola o punto) scritto sul proxy

## 2.3.71 — 2026-11-09

### Sotto il cofano
- archive toggle keeps aria-pressed
- **e2e** · aggiorna durate shard dal nightly del 2026-11-09 [skip ci]
- il test della nota ripiegata legge SystemNoteFold.tsx, dove ora vive
- **e2e** · campanella lato hub, ordine gruppi, Fatto e hub spento
- **e2e** · commenti in inglese

## 2.3.70 — 2026-11-09

### Sotto il cofano
- detail slider requirement KANBAN-107
- Il drag non fa più tremare la card vicina quando il puntatore passa fra due colonne
- board specs drive the detail slider instead of the old layout toggle

## 2.3.69 — 2026-11-09

### Sotto il cofano
- Board per progetto: l'elenco dei progetti del selettore esce da tasks.ts
- Board slider: motion token duration, declare test coverage

## 2.3.68 — 2026-11-09

### Sotto il cofano
- detail slider (projects with counts, list, kanban) replaces the list toggle

## 2.3.67 — 2026-11-09

### Sotto il cofano
- i titoli dei bottoni della toolbar passano da i18n (main rosso su check:ui-language)
- board-remote-node usa la radice tmp canonica, su Windows /tmp non esiste
- spec agents-jobs e board-motion-contract allineate (formato M tok, transizione invertita)
- e2e agents-jobs: il conteggio dei token si legge «2,3 M» col formato unico
- Chiudere una card parcheggia le sue tab di anteprima aperte

## 2.3.66 — 2026-11-09

### Sotto il cofano
- L'atterraggio automatico rilegge tutto prima del merge e non lascia passare file di guardia, spesa o giudizio
- Un sottoagente nativo non vede ask_user_question: le scelte tornano nel risultato al genitore
- Corsie e Piano: un solo ordine (chi aspetta Attilio, poi per nome) e un solo nome per i progetti non registrati
- Migration screen_devices con timestamp dopo quella delle slot (#636), manifest rigenerato
- Il land automatico giudica uno sha solo, rifà il verdetto prima del merge e lascia a una persona tutto ciò che protegge, costa, giudica o cancella
- Schermo del PC: il lavoro mandato va alla sessione dal repo che lo ha mandato, e si marca l'albero dei processi del lavoro
- e2e schermo del PC: l'etichetta del lavoro e' quella di un worktree, cosi' lo piazza solo il repo
- Proxy esterno: tailnet e interfacce proprie rifiutate, relay WebSocket senza perdite, codici di chiusura veri
- Corsie e Piano: i tre rossi della CI (nome vietato nei test, testo italiano condiviso, trascinamento fra corsie lontane)
- Proxy esterno: import inutilizzati nel test, a connessione abbandonata il relay non attende il close di Anthropic
- Intake e2e: wait for the proposal rows before unticking them
- Proxy sessioni esterne: tetti al relay WebSocket (16 relay, 16 MB a messaggio, 1009)
- timeout-minutes on every job, e2e shards 8 to 7
- ci-changes expects seven e2e shards, not eight
- Il land automatico lascia da solo solo testo e test, manda il codice del server alla revisione AI e rilegge la card dentro il merge
- map Claude Code hooks onto jcode events (card ce3a398e)
- move jcode hook mapping out of ignored archive
- Land automatico: via il livello revisione AI, server/** va a una persona
- Punto coordinator: fix lives outside this repo (jarvis ef51752b)
- /send: il testo lungo verso le sessioni Claude arriva come paste e la rotta lo dichiara (pasted)
- isPlainText senza regex di controllo
- /send e live-terminals: il testo lungo verso Claude va come paste, l'Invio separato
- ui-language: baseline riallineato dopo lo spostamento dei bottoni dell'editor

## 2.3.65 — 2026-11-09

### Sotto il cofano
- Multi-project intake e2e: archive whole trees between tests and count only each test's own cards
- helper duplicati unificati (errMessage, readJson, shortTokens, toolbar editor, header File)
- Consumo per sessione: ogni processo ha un proprietario, il condiviso si divide in parti uguali e la riga lo dice
- Schermo del PC e pannello Processi: le sessioni al centro, non i processi
- Strip the silent-reply marker from content and text blocks instead of hiding the turn
- tema chiaro della Board (a7286fe8) torna fuori da main
- Schermo del PC: intestazione e lavori mandati dalla stessa lettura, token/s su finestra vera, rails e spec allineati
- Board per progetto: stesso nome da una sola fonte, domanda sulla card compatta sempre, drop fra corsie rifiutato
- La card invisibile con la barra verde atterra da sola
- Test della lettura del PC: dichiara il requisito che copre
- Toglie un import inutilizzato dal test della porta del nodo
- i test dell'ordine dei progetti seguono il contratto nuovo (per nome, come le corsie)
- known-dirs-cache.test: dichiara cosa copre (PROJECT-11), il cancello dei test senza requisito era rosso su main
- CI di main rossa dopo i land della sera: un test senza requisito e due spec che dipendono dal tempo
- Schermo del PC: schermo come tabella a parte, lavori e sessioni da una sola lettura, orologio della chat dal suo turno, lint e tipi in regola
- L'atterraggio automatico guarda il main che atterra, i percorsi ammessi e l'archivio
- Proxy delle sessioni Claude esterne dentro il server di Topics
- Proxy esterno: CA e stato nella home di Topics, non nel checkout
- the review face keeps the exits again (land first), the menu holds archive; 24px target for the note toggle; model label title back on the chip
- the note toggle is a 44px target on touch
- Schermo del PC: e2e su lavoro intero, da quando e CPU del Mac, e fine lavoro senza fantasmi
- Proxy esterno: upgrade WebSocket inoltrato, CONNECT verso loopback e reti private rifiutato

## 2.3.64 — 2026-11-08

### Sotto il cofano
- Corsie per progetto: l'hook va nel suo file, il lint vuole che un file di componenti esporti solo componenti
- e2e più veloci: due processi per runner, file lento spezzato, instabile peggiore curato (#637)

## 2.3.63 — 2026-11-08

### Sotto il cofano
- Schermo del carico: tolta la parte di board raggruppata e compatta, e' della PR #634
- machine-slots e2e: la lista arriva come { machines }
- Via OpenClaw da Topics (#606)
- Board per progetto: stesso nome e stesso ordine nel Kanban e nel Piano, una sola bozza, domanda sulla card compatta
- Nomi dei progetti: un identificatore che il cancello della lingua accettava prima del merge con main

## 2.3.62 — 2026-11-08

### Sotto il cofano
- card raggruppate per progetto e card compatte, uguali in Kanban e Piano
- E2e sul PC: Chromium con la GPU, le spec a pixel su SwiftShader (#631)
- posti dichiarabili per macchina (slots), PATCH e campo Card insieme
- Board per progetto: una bozza sola, stesso ordine nel Piano, stato e attesa sulla card compatta
- machine-slots.test: @covers
- Smoke di installazione: aggiorna l'elenco dei pacchetti prima del .deb (#635)
- Schermo del carico sui dati veri del PC, e board raggruppata per progetto con card compatte

## 2.3.61 — 2026-11-08

### Sotto il cofano
- una card archiviata mentre lavora non conta più come «al lavoro» (#619)
- Review delle figlie: Kanban, tab, tray e Piano dicono lo stesso numero (#624)
- Tauri è il guscio, non più Electron (#626)
- Parole di stato: una copia sola, «1 aspetta te», l'agente a riposo non è «fermo» (#620)
- conteggi e stati con le stesse regole della Kanban, madri sopra le figlie (#623)
- Radice del repo: archiviate le due revisioni dell'08/09 e tolto lo SVG orfano (#625)
- Sotto-agenti: il brief arriva intero, anche oltre 1022 byte (#627)
- titoli senza emoji, l'icona dal genere della riga (#621)
- il nome OpenClaw sparisce dalla presence Discord e dall'interfaccia (#622)
- Sotto-agenti: la finestra di fiducia della CLI 2.1.310 si accetta (aspetta il piede, 14 tentativi)
- un TERM durante l'attesa dei figli non fa più perdere il codice d'uscita (#628)
- light-theme pairs for bg-white/N and rose/amber text, icons instead of glyphs (#4c7aa382)
- Cartelle ammesse: la cache si svuota quando nasce un progetto o cambia il projectPath di un topic
- Multi-project intake: drop the known-board guard that starved other e2e seeds, and clear both boards before each intake test so earlier cards never count (card a5906c31)
- Cancelli allineati a TS 7: gate-coverage usa typescript7, tolta la barra toolchain senza script
- Remove dead server code (claude-tasks-sync, seed, test-only exports) and fix stale usage_records comments
- Schermo del carico: il monitor del PC mostra Topics, non una finestra PowerShell
- Drop TASKSYNC-01 requirement along with the removed watcher

## 2.3.60 — 2026-11-08

### Sotto il cofano
- i terminali dei sotto-agenti di Jarvis al loro posto, e tab che si chiudono in un modo solo (#617)
- Sotto-agenti: due fratelli non finiscono più sulla stessa conversazione (#618)

## 2.3.59 — 2026-11-08

### Sotto il cofano
- Madri contenitore: niente «Incomplete card» quando ci appendi le figlie (#616)

## 2.3.58 — 2026-11-08

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-11-08 [skip ci]
- the row name stays whole, the tail gives way (#613)
- stato in testa alle tessere e riquadro «Ti aspetta» (#614)
- Madri di raggruppamento: niente finte review, niente archivio a cascata (#615)
- le sessioni degli agenti in una riga loro, divise per agente (#612)

## 2.3.57 — 2026-11-08

### Sotto il cofano
- Piano a tessere: un riquadro per progetto, su più colonne, tutto visibile (#611)

## 2.3.56 — 2026-11-08

### Sotto il cofano
- etichetta «Fatta, da approvare» (#610)

## 2.3.55 — 2026-11-07

### Sotto il cofano
- Plan view: project icons, open work instead of history, no empty groups, actions on hover (#609)

## 2.3.54 — 2026-11-07

### Sotto il cofano
- Vista Piano: Progetto → Area → Milestone → Card → Fonti sopra la board (#608)

## 2.3.53 — 2026-11-07

### Sotto il cofano
- Native turns run in their own process under the AI broker, so a server restart no longer cuts them
- The update scripts can ask the server whether a restart loses turns, and which commit it booted on
- A native card holds the restart again when its turn runs inside the server
- E2E bar of lossless-restart: three native turns in flight survive a SIGTERM
- The broker frees the store of a session killed after its process already exited
- The restart gate asks each native turn where it runs, and the boot trusts a live process over a dead journal
- A detached native turn survives a dropped broker socket, and its effects reach the server
- A reconnect during a native turn's spawn no longer ends the turn as dead
- The broker decodes each socket's bytes as one stream, not chunk by chunk
- The restart gate asks every turn whether it comes back, not whether the broker is on
- A native host's hold lift names the hold it lifted
- The swap freezer and the governor reach a detached native turn's commands
- A failing turn effect no longer stops the journal reader; gate fixes in native tests
- A native turn left by a restart is adopted whole, priced, and never confused with an older one
- A detached native turn's round lines reach the server's stdout log again
- Language gates green on the restart e2e bar: English comment and names
- CI green again: the remote MCP fleet setter is not named like a React hook, and the boot-order tests read the sweep's real argument

## 2.3.52 — 2026-11-07

### Sotto il cofano
- Chat SSE: dopo 40 ms di silenzio la risposta manda una riga di commento, perché WebKit tiene la coda di uno stream finché non arriva il byte dopo
- a fine turno la vista non sale più di 1 px in Chromium né di 56 px in WebKit, perché un pixel dal fondo non è il fondo e il calo di una lista accorciata non è il lettore che risale
- Chat SSE: il colpetto dopo un silenzio si ripete (40 ms, 250 ms, 1 s, 4 s), perché uno solo può arrivare a WebKit insieme alla raffica e restare bloccato con lei
- Chat SSE: dopo una raffica i colpetti vengono ogni 40 ms per i primi 400, poi a 600 ms, 1, 2 e 4 s
- la riga in streaming si incolla nello stesso task in cui Virtuoso la disegna, e il pin di fine caricamento salta Virtuoso solo alla fine di un turno
- e2e chat-turn-end-still: il lettore gira di nuovo la rotellina se il primo giro si ferma prima di 300 px
- Fine turno headless: ogni lettura lascia un solo timer di grazia e lo cancella appena il lettore vince
- Test della grazia headless: dichiara il requisito che copre (KANBAN-07) e fissa la durata di ogni timer a graceMs, così un timer a 0 ms non passa più
- **e2e** · aggiorna durate shard dal nightly del 2026-11-07 [skip ci]

## 2.3.51 — 2026-11-07

### Sotto il cofano
- Native sessions live as long as the 1h prompt cache (#594)
- Card creator: every card shows who opened it (chip that opens the chat through openTabInApp and says when the chat is gone), creator/source/incomplete flag on every creation door, Mine/Others filter, source and bar settable after birth (PATCH, MCP update_task, update_global_task), opener names from one prepared statement (card 841c6eac)
- Card creator follow-up: typed opener/gap rows (any budget back to 336) and a complete step card in the ownership test, so it measures only the review move
- Multi-project intake: a list request is proposed as cards across projects, with parents, and nothing is created before a valid confirmation (one-card escape, composer options kept); the server refuses boards no project owns (card a5906c31)
- Card creator as a small round avatar (person icon, agent initial, bot icon), name and origin chat in the tooltip, click opens the chat (card ad03515c)
- Revert multi-project intake (a64b2c582): its e2e spec is untraced and the bundle is 10 KB over budget, back on card a5906c31
- **e2e** · aggiorna durate shard dal nightly del 2026-11-04 [skip ci]
- Login nativo: il token di setup-token vale anche senza refresh token
- Hub in Topics, traccia 0: /api/hub e /api/switchboard fanno da ponte verso :3360 e :3335, e quote, Mac e servizi arrivano sul WebSocket (hub:live) da un solo lettore invece del polling di ogni scheda
- Hub in Topics, traccia 1: tre varianti Rivet della modalità Sistema (cockpit, editoriale, board) da scegliere a vista
- Hub in Topics, traccia 1: le tre varianti rifatte con la pelle di Topics di oggi (token del client, sidebar, tab dei pannelli, card della board), in scuro, chiaro e a larghezza telefono
- Hub in Topics, traccia 1: versione piccola dell'editoriale scelta da Attilio, il Sistema si apre accanto al lavoro invece di prenderne il tab
- Hub in Topics, traccia 3: striscia di stato in fondo alla sidebar e pannello Sistema accanto al lavoro, nella versione piccola scelta da Attilio
- Hub in Topics, traccia 3: i cancelli di lingua misurati sui file tracciati, e la lista del Sistema non resta vecchia
- Hub in Topics, traccia 3: il tetto di attesa della rilettura con un nome che il cancello dei nomi riconosce
- Hub in Topics, traccia 3: l'e2e del Sistema regge con il browser sul PC, e la riga dei numeri della striscia non taglia l'ultima quota
- Hub in Topics, traccia 3: il Sistema diventa un tipo di pannello vero, uno split accanto al lavoro
- CI di nuovo verde: i tipi dell'hub vivo in shared/, auth.ts sotto le 800 righe
- Cache del prompt: i segni li mette solo applyPromptCache
- CI solo sui path toccati: un job decide quali job pesanti girano
- **e2e** · aggiorna durate shard dal nightly del 2026-11-05 [skip ci]
- Typecheck con TypeScript 7 nativo: da 75 a 7,5 s (lint e Vite 8 provati, lasciati fuori) (#552)
- **e2e** · aggiorna durate shard dal nightly del 2026-11-06 [skip ci]
- main back to green gates: the System pane sizes on the type scale, English comments in prompt-cache and hub-live, the renamed minimatch advisory id
- misura in fascia avvolta, Approva sulla faccia, Archivia nel menu
- model label no longer cut at 300 px, it wraps whole
- **board** · the model must be written on the card face
- **board** · the model is written on the card face, in the measure band
- the review face keeps «Approva», the rest is behind «…»; the measure band wraps and holds «ora»
- English names and comments for the new tests, the blocker label test back to its words
- Multi-project intake: a list request is proposed as cards across projects, with parents, and nothing is created before a valid confirmation (one-card escape, composer options kept); the server refuses boards no project owns; the e2e and unit tests declare KANBAN-105, the panel loads lazily (card a5906c31)
- Multi-project intake: the proposal panel loads through a destructured await import (visible to knip) and carries its own strings, so the eager entry is back under budget (card a5906c31)
- **board** · split the choices tests under the 800-line cap
- Multi-project intake: the first Enter waits for the project index, so a list request opens the proposal instead of creating a card; bundle ceiling follows the measure (card a5906c31)
- **board** · English comments and names in the split choices tests
- Hub dentro Topics: la mappa di dove va ogni sezione dell'hub e i mockup dei posti toccati, da approvare a vista
- Mappa dell'hub corretta contro i dati veri: tolti dai posti i comandi che l'hub non ha, il chip Frenato legge il fermo di Topics, campanella e servizi con le regole che non fanno rumore
- Via il pannello Sistema piccolo e la striscia in fondo alla sidebar: senza hub, o con l'hub giù, Topics non ne porta traccia
- Campanella a gruppi: ciò che tocca a te dall'hub e da Topics in un posto solo, i «decidi tu» per primi
- Campanella come il mockup: il numero è quello di «Decidi tu», le righe con il verbo e l'ora che si legge
- Campanella fedele al mockup: Consenti e Nega sul permesso, Rinnova sul token, la banda dell'hub fermo e la riga vuota
- Processi della macchina: Mac, PC, servizi e log del proxy in una vista sola, al posto di «Questo computer»
- la storia di 24 ore sulle misure, l'hub fermo detto anche a socket muto, e «Questo computer» ridotto davvero
- niente più dato vecchio presentato come vivo, né misure che non tornano
- Account e quote: un livello nella riga col nome, al posto di dover aprire l'hub
- Account e quote: la decisione in cima, un conteggio solo, e niente prosa dell'hub in inglese
- Account e quote: niente settimana gia' azzerata mostrata come piena, la freccia come le righe accanto, e un'icona sola per cosa
- Consumi nella Dashboard: i numeri dell'hub accanto a quelli della board, al posto della pagina Consumi dell'hub
- Consumi nella Dashboard: nomi e commenti in inglese, perche' i cancelli di lingua erano rossi sul commit di prima
- Agenti e lavori: chi lavora in un livello di Sistema, con coda dell'hub e workflow, al posto dell'elenco dentro Prestazioni
- Agenti e lavori: sessioni del proxy distinguibili e mai doppie, la coda dice cosa aspetta, il conteggio di Sistema giusto da subito
- una vista sola per tutte le automazioni, con i comandi dei job di OpenClaw, al posto del pannello Cron
- una riga sola nella colonna, campanella e icona nell'intestazione del telefono, cancelli di lingua verdi
- le righe vengono solo dalle schede che l'hub giudica, cosi' «Decidi tu» conta quello che conta la colonna, e la campanella del telefono porta il numero del pannello che apre
- tipi dei test allineati, cosi' il typecheck resta verde con il modello dell'hub vero nell'hub finto
- Riga del progetto: fermo o in coda col motivo, pallino di budget, % della settimana al passaggio, e priorità e budget nel suo menu, perché i comandi della tray avessero un posto in Topics e la tabella dei progetti dell'hub non fosse la terza copia
- Riga del progetto: il confronto delle cartelle regge anche le barre di Windows, la prova gira anche su WebKit, e i cancelli di lingua sono verdi sui file nuovi
- Riga del progetto: l'hub si riconosce dal nome della cartella e il nome resta intero al passaggio, perché coi dati veri la riga perdeva i progetti o prendeva il freno di un altro
- Riga del progetto: il budget si confronta sulla sola quota Claude e a parità frena, il suggerimento al passaggio mostra parole intere o solo il numero, e il menu non ripete il nome né i numeri del budget, perché la riga accendeva il pallino dove l'hub non frena e tagliava «della s…»
- Contesto degli agenti e Funzionalità: si aprono da Sistema, perché erano due pagine che si vedevano solo sull'hub
- Contesto degli agenti: le regole vecchie si leggono senza markdown, i file che l'hub non elenca si chiamano per di chi sono, e un controllo rimasto in corso scade dopo 20 minuti, perché coi dati veri comparivano asterischi e nomi di file, due AGENTS.md diversi avevano lo stesso nome e un hub riavviato a metà lasciava la rotella per sempre senza poter ripartire; i commenti tornano in inglese e lname diventa leafName perché i cancelli di lingua erano rossi
- Contesto e Funzionalità: le regole si leggono per intero al tocco, la mappa delle funzionalità è in italiano e la riga di Sistema dice «Jarvis indietro su N», perché sul telefono le due regole di una contraddizione restavano tagliate a una riga col resto solo nel tooltip, aree e voci arrivavano dall'hub in inglese e «47 indietro» non diceva chi fosse indietro
- Cmd+K e Board: una voce della palette per ogni posto dell'hub e il chip «Frenato» nella barra della Board, perché Agenti e lavori, Contesto e Log non si raggiungevano dalla palette e le card ferme in Todo per la quota di Claude o il limite di Codex non dicevano chi le teneva ferme né fino a quando
- tolte le esportazioni che nessuno usa, perché il cancello del codice morto le conterebbe
- e2e del chip Frenato: si torna sulla Board aprendola, perché dopo «Account e quote» il ricarico apriva la vista degli account e non la Board
- e2e di palette e Frenato anche su WebKit, il motore della app, come le altre viste dell'hub
- il chip nomina solo chi tiene davvero ferma una card, e la Board lo dice anche nella colonna Todo, su ogni card ferma e sulla riga Board della sidebar, perché il chip guardava solo il muro e diceva «le card di Claude aspettano» mentre quelle su Automatico partivano altrove, e mancavano la striscia, la riga sulla card, il tag e le righe Codex, Muse e Suite del popover approvati nel mockup
- Budget del bundle: total_assets alzato di 20 KB per la striscia, la riga sulle card e le righe del popover del Frenato, tutte nel chunk pigro della Board
- e2e del Frenato: due card ferme davvero su una board che smista, col progetto e il runtime di Claude pronti sul banco, perché senza una card tenuta dal dispatcher il chip, la striscia e la riga sulla card non si potevano vedere; e la Board si riapre ripetendo l'evento, perché su WebKit il primo andava perso
- Board sul telefono: ogni colonna è una slide intera, come Review, perché la Todo del Frenato galleggiava fra due vicine tagliate e il mockup approvato mostra la lista a tutta larghezza
- torna «Togli il freno a Claude» e il tetto nel popover, perché il 94% è il margine di Topics al 90% e non il muro del piano, quindi si può togliere per quella finestra; e la lettura del chip non scrive più il log né lo stato del tick, perché una GET non deve cambiare il dispatcher
- Lint del client verde: il giro dei processi sta in un ref e non in uno stato scritto nell'effetto, il grafico dei consumi impila gli strati con un ciclo invece di riassegnare dentro map, e le altre letture dell'orologio, i primi fetch al montaggio e gli hook accanto ai componenti hanno il motivo scritto accanto, perché cd client && bun run lint usciva 1 con 12 errori tutti nei file di questo ramo
- chiudere l'hub finto aspetta che il lettore dal vivo non abbia più i suoi dati, perché il server di test sopravvive alla spec e per un intervallo serviva ancora l'ultima lettura buona, così l'inbox di attention-inbox, che gira subito dopo account-quotas e agents-jobs e conta senza hub, vedeva l'hub e diceva 1 invece di 9
- e2e, foto vere nella scena dei mockup: la sidebar senza striscia, la riga del progetto e la Board col Frenato si fotografano su progetti con le loro chat aperte, una chat con i messaggi, la Dashboard accanto alle righe e card in Backlog, In corso e Review, perché le foto di prima erano su un banco vuoto («No chats open», una chat sola, la sola colonna Todo) e accanto al mockup non si confrontavano
- Titolo del verdetto di Automazioni e Funzionalità a text-title sotto 2xl, perché text-[18px] è fuori dalla scala e check:typography, che gira in CI, usciva 1 su questi due file
- I chunk pigri di Consumi dell'hub, Inbox, ProjectHub e consumi per progetto si importano destrutturando, perché un import() letto con .X o lasciato nudo è opaco per knip e check:deadcode-blindspots, in CI, usciva 1 con 4 file dove un export morto non si sarebbe visto
- test-skips: baseline a 25, perché il test della campanella con l'hub spento salta solo con WebKit sul runner Windows, che non ha il socket col server di test e quindi non ha la metà Topics da mostrare sotto la banda; gira su chromium ovunque e su webkit sul Mac e in CI
- il servizio fermo in «Si è rotto» ha «Apri in Processi», che chiude la campanella e apre Processi, perché il mockup lo prevede e la vista Processi ora esiste; HUBBR-06 lo elenca fra le azioni e bell-groups lo prova su chromium e webkit
- le risposte in riga sulle card «Decidi tu» di Agenti e lavori restano fuori, perché Approva, Vedi il diff e Ferma vogliono un'API di approvazione che l'hub non ha, e le scelte di una domanda di Topics la riga non le porta, come non le offre la campanella
- e2e Automazioni: il promemoria di oggi dell'hub finto cade prima di mezzanotte, perché a un'ora da adesso dopo le 23 finiva domani e il calendario non diceva più «Oggi» (rosso su chromium e webkit alle 23:15)
- la porta Profilo della fila in basso porta la quota più calda («92%», ambra) dall'80%, come la scheda col nome sul desktop, perché il mockup del telefono la prevede e sul telefono la scheda col nome non c'è; finestra e account vanno nel nome della porta, che è ciò che sente chi non vede. account-quotas lo prova sul telefono, e le foto si fanno nella scena dei mockup (acme-web e studio-x con le chat), col telefono dopo i test desktop perché in WebKit sul PC la riga del menu subito dopo un contesto telefono chiuso non apriva la vista
- e2e con le foto dell'hub: automations, bell-groups, context-features, dashboard-consumi e machine-processes fotografano nella scena dei mockup (helpers/shot-scene.ts), perché accanto al mockup una foto sul banco vuoto («No chats open») non dice se la superficie sta bene nello spazio di lavoro vero; ogni test riparte dalla scena sola, perché una vista aperta dal test prima resta una tab e la sua riga la rimette solo a fuoco
- le voci di Ti aspetta dicono da chi vengono e da quanto aspettano anche accanto alla scadenza, il perché si legge intero (al passaggio e con un clic che lo apre su più righe, anche per avvisi, giri falliti e servizi), «Apri» su un link #automations/<chiave> apre la vista Automazioni di Topics su quella voce anche dal telefono, e c'è «Scrivi a Jarvis» dal hub-config, perché l'hub mostrava tutto questo e in Topics la domanda si leggeva a metà e senza chi la chiedeva. Se solo «Ti aspetta» non risponde la campanella lo dice invece di «niente aspetta te». Cronologia: sette giorni come la pagina dell'hub, riletta ogni minuto a pannello aperto, con lo stato di ogni riga a parole, il conteggio del giorno, filtro Problemi coi conteggi, ricerca, e le righe degli altri scrittori (Freno del Mac, abbonamenti) che la regola dei giri di routine buttava; «Rinnova» manda il nome del file dell'account anche quando il proxy scrive l'email, perché col nome sbagliato il proxy rispondeva 500
- il Mac mostra il disco con i GB liberi, le note delle misure e le righe dell'hub sul perché dello sforzo e su chi è in pausa finché respira, e la riga Processi del menu dice «Mac: sotto sforzo» quando l'hub lo segna rosso, perché chi non apriva la vista non sapeva che il Mac era in affanno e il disco pieno non si vedeva da nessuna parte. Il PC «acceso, ssh chiuso» è ambra e non più «Non risponde» rosso, come nell'hub. Servizi: un servizio vivo con un problema conta fra «da guardare» e il piede non dice più «Tutto acceso» sopra una riga ambra; ogni servizio porta cosa è, il job di launchd, il link alla sua pagina e la memoria con i figli, gli spenti si aprono per nome invece di restare un numero, e gli stati hanno la loro spiegazione al passaggio. Il log va a capo invece di tagliare progetto e ramo in fondo alla riga, ha role=log ed è raggiungibile da tastiera, tiene 400 righe come l'hub e alla ripresa non duplica quelle che il proxy rimanda. Il fake hub porta anche i campi del proxy che usa Account e quote nel commit dopo
- Account e quote: la fascia rossa «Tutti gli account sono esauriti» con quando si libera il primo, l'account in uso che ha passato il tetto lo dice accanto a «in uso», «ultima risorsa» invece di «esaurito» sopra il 90% non pieno, extra usage esaurito e OAuth rifiutato dall'organizzazione con la frase su cosa fare, la pausa solo per Opus, la stima del limite delle 5 ore, «quando torna» anche sotto gli account fermi, la priorità con il suo numero e la tacca della settimana passata sulle barre, perché erano dati che il proxy manda e Topics buttava proprio quando servono. Codex e Muse hanno una scheda per ogni account e un login scaduto si vede invece di sparire. Rotazione e tetti: i tetti globali accettano ogni intero da 1 a 99 come il proxy, ogni regola ha la sua frase, la strategia scelta è spiegata, e ci sono la pausa fra le richieste in fila, il riassunto delle sessioni (che Agenti e lavori legge) e i token nei commit, che dopo il ritiro della pagina dell'hub non avrebbero avuto un posto
- la sezione Per account tiene una riga sola per Codex e per Muse, quella dell'account in uso, perché il lettore ora porta ogni account del provider per le schede di Account e quote e qui le righe si sarebbero doppiate con la stessa chiave. Il test degli account accetta anche la frase della strategia «resta sull'attuale», perché un test prima nello stesso file la cambia sul proxy finto condiviso
- «Scrivi a Jarvis» accanto a «Risolvi tu» sulla voce rotta, con titolo, chiave e motivo già scritti nel messaggio WhatsApp (o Discord) come faceva la pagina dell'hub, perché in Topics dalla voce rotta non c'era modo di scrivergli. I link vengono da hub-config, letti una volta per finestra e condivisi
- i link per scrivere a Jarvis prendono solo indirizzi http dalla hub-config e su WhatsApp portano il messaggio della voce, perché un link javascript: dalla config locale finirebbe dritto in un href
- il commento sul fuoco del pannello perde una riga vuota, perché il file nuovo era a 801 righe e check:bloat lo fermava sopra la soglia di 800
- Budget del bundle: entry_eager e total_assets seguono la misura del ramo rifondato su main, perché sul PC l'entry era 1.026 byte sopra main pulito (958.007) e 978 sopra il tetto, per la quota sulla porta Profilo del telefono, la riga Processi sotto sforzo e «Apri in Processi» della campanella
- agents-doctor in corso resta grigio e si rilegge ogni 8 s, rosso con l'errore del doctor se non finisce, perché Topics contava solo le righe fallite e mostrava «tutti verdi» per un doctor che non aveva ancora risposto o era andato in timeout. Tornano anche le cose che l'hub mostrava e Topics aveva perso: la nota che i token sono una stima e che il testo ha i numeri mascherati, i file raggruppati per chi li carica con conteggio e token, le chip di chi lo carica con la precisazione dell'hub (l'indice della memoria solo nelle sessioni nate nella home), quanto tempo fa è cambiato il file (ambra oltre 60 giorni), il percorso accanto al testo aperto per sapere dove modificarlo, la riga della regola vecchia e «Nessuna data vecchia» quando non ce ne sono, e l'elenco delle skill dalla più pesante, l'unico posto che dice quali descrizioni tagliare
- Riga del progetto: gli agenti al lavoro vengono prima del freno, la priorità si vede come freccia, il freno dice il motivo corto dell'hub e il giorno in cui riparte, e il menu porta cosa è il progetto, la quota per Claude, Codex e Muse su barre, gli agenti con modelli, ritmo dell'ultima ora, «Apri» e l'avviso Opus, e da quando è fermo e chi c'era per ultimo, perché la pagina Progetti dell'hub era l'unico posto con queste cose e un progetto con un agente al lavoro si leggeva «Fermo per il budget» anche dopo la correzione del 27/10. Il budget offre i passi della tray (5-30), così PoP si può mettere al 5%; il ponte arrotonda i numeri che si muovono degli agenti per mandare un frame al minuto e non a ogni lettura
- la pagina Attività dell'hub entra in Topics, perché nella campanella si vedevano solo 8 dei 31 tipi di evento del proxy Claude e solo le ultime 24 ore, una riga per tipo senza motivo né orario. Ora la Cronologia ha il filtro «Account Claude» con tutta la settimana (fino a 100 eventi), ogni evento con le parole della pagina dell'hub, l'ora e il minuto sotto il suo giorno e la gravità come colore dell'icona e in parole; un tipo nuovo compare come «Evento del proxy (tipo)» invece di sparire. Le righe account di «Adesso» dicono come è successo (automatico per un 429, in anticipo, manuale; per quanti minuti; i nomi sotto un tetto; l'errore del rinnovo), separano il tetto su tutti gli account dall'esaurimento, e aprono la cronologia degli account. Il registro del proxy si legge in background ogni minuto, così un token non rinnovato o tutti gli account esauriti nell'ultima ora accendono la campanella a pannello chiuso, e a pannello aperto arrivano gli eventi nuovi e si rileggono automazioni, contraddizioni e link a Jarvis come facevano le pagine dell'hub. La Cronologia esce da InboxPanel.tsx, che era a 799 righe
- Menu del progetto: il budget mostra i numeri senza «%» e «Nessuno» come icona, gli agenti mettono il mix dei modelli e i dati della sessione su una riga loro, perché nello screenshot a 268 px i sette passi del budget si leggevano «N… 1… 2…» e token e quota di ogni agente finivano tagliati
- Automazioni > Calendario: ogni riga si apre su cosa farà, come ti scrive, quando, su quale canale e chi lo esegue, con le istruzioni dell'agente dietro una piega chiusa; un promemoria scaduto resta sul suo giorno segnato «in ritardo» e un compito dice ogni quanto controlla, perché nell'hub queste cose c'erano e in Topics la riga era solo titolo e ora, e un promemoria non partito spariva invece di farsi vedere
- Agenti e lavori: entrano le sessioni che l'hub vede fuori da Topics (Claude Code altrove, Codex, Muse, jcode), i sottoagenti e i workflow vivi con agenti e token sommati, l'icona vera del progetto, i token e la quota della settimana, perché senza l'hub questi lavori erano invisibili e il conteggio «al lavoro» contava solo Topics. Le sessioni del proxy dicono account, strumento al lavoro, attesa di input dopo due minuti, costo stimato e cronologia dei soli riassunti, con la banda di due sessioni sullo stesso file e la riga se il proxy tace o ha il monitor spento; le deleghe ferme dicono perché l'hub le tiene, le righe uguali si piegano tutte in ×N con i totali, il titolo di un workflow viene dal riassunto del giro. Il piede e la card del cancello aprono le Automazioni di Topics (sul Calendario e sull'automazione), non più la pagina dell'hub
- Agenti e lavori: /lavori/<filtro> apre il livello su quel filtro e si consuma come i permalink /tab/, perché l'hub teneva il filtro nell'indirizzo e la tray ci puntava: dopo il merge la tray ha un indirizzo di Topics a cui mandare. L'e2e con l'hub finto prova le sessioni fuori da Topics, la banda del conflitto, la cronologia senza prompt, il link e il Calendario delle Automazioni
- Campanella e Processi: arrivano i segnali che stavano solo nella riga di stato dell'hub, perché chi non apriva Account e quote o Processi non sapeva che Claude finisce prima del reset, che il Mac è sotto sforzo o che il PC non risponde
- Funzionalità: la piramide di ciò che serve a Jarvis, «Cosa manca: deciso» e la voce intera come nell'hub, perché Topics mostrava solo il confronto con gli altri e perdeva cosa serve a Jarvis livello per livello, la decisione presa su ogni voce mancante, la nota su come la fa Jarvis, gli altri sistemi col loro stato (anche no e non noto), le fonti, fino a otto novità, i filtri Novità/Da fare/Scelte, chi guida l'area, i gruppi con la loro quota e quando il watcher ha controllato le novità
- la spec dell'attività del proxy nella campanella gira anche su WebKit, perché il guscio desktop e Safari sul telefono sono WebKit e la campanella con l'hub si prova sui due motori come bell-groups
- Budget del bundle: il lettore del link /lavori si carica solo per quell'indirizzo e total_assets sale a 9.440.000, perché sul PC l'entry era 69 byte sopra il tetto per quell'import e il totale 11 KB sopra per le righe dell'hub, il dettaglio del proxy e il Calendario che si apre, tutti in chunk pigri
- Agenti e lavori: il filtro chiesto da un link si legge nel render e si consuma solo a livello montato, perché su WebKit un render scartato (un figlio che aspetta il suo chunk) se lo mangiava e /lavori/finiti apriva su In attesa
- Funzionalità: i colori delle decisioni in un file a parte, perché eslint (react-refresh/only-export-components) ferma un file di componenti che esporta anche una costante
- «Apri» su una voce che punta a una pagina dell'hub ormai dentro Topics apre Topics (Lavori e sessioni ad Agenti e lavori, Servizi a Processi, Log al log del proxy, Account, Attività e Impostazioni ad Account e quote, Consumi e Progetti alla Dashboard, Contesto, Funzionalità, Automazioni), perché quando la pagina dell'hub rimanderà a Topics quel link avrebbe perso la destinazione, e dal telefono non si apriva affatto. Panoramica e Diario restano link dell'hub: non hanno un posto solo in Topics
- la vista di Topics dice tutto ciò che diceva la pagina dell'hub, perché Attilio ha permesso di spegnerla solo se non si perde niente di utile
- Budget del bundle: total_assets segue la misura della pagina Funzionalità alla pari con l'hub, perché la piramide, le decisioni e la voce intera aggiungono 18.939 byte al solo chunk pigro FeaturesPane e il tetto era 8.484 byte sotto; l'entry resta 959.033
- il calendario dice anche chi esegue ogni promemoria e ogni compito, come la colonna «Esegue» dell'hub, perché senza non si capiva se a scrivere sarebbe stato Jarvis o un altro agente
- Budget del bundle: entry_eager 941.000 -> 942.000, perché la cifra della campanella ora conta anche la previsione delle quote e le macchine e il lettore dal vivo ha due argomenti in più: misurato sul PC 960.051 contro un tetto di 959.820
- filtri per cartella, modello e account con esportazione CSV, input e output separati, cartelle e rami, dettaglio di ogni progetto, Muse per cartella, attribuzione del proxy e curva del risparmio, perché la pagina dell'hub li mostrava e in Topics la dashboard si fermava ai totali. Il freno di un progetto ora si misura sulla quota della settimana Claude come fa l'hub, non sulla somma di tutti i provider; gli account tolti dal proxy restano in elenco col loro consumo, e il piano Ultra conta 200 dollari
- Account e quote: sotto le barre la striscia delle fasce (dal proxy, fuori, ferme, non misurate) con l'andamento e il verdetto interno/esterno, il quadrante del ritmo, la previsione di fine quota, le finestre in più (24 ore, per modello), il bonus, l'accesso e chi ha speso, le sonde e la coda del proxy, e una scheda per gli account con l'accesso da rifare che nessuna card mostrava, perché erano sulla pagina dell'hub e mancavano in Topics. La priorità si cambia coi tasti meno e più accanto al numero; orologio e formati stanno in file senza componenti per il fast refresh
- i segnali dell'hub girano anche su WebKit come le altre spec dell'hub, perché la campanella vive nel guscio desktop e su Safari del telefono
- Budget del bundle: total_assets segue la misura del PC (9.642.915), perché le viste nuove di Account e quote e dei Consumi stanno nei loro chunk pigri e superavano il tetto di 34 KB; l'entry resta sotto il suo
- un link a una voce (dalla campanella, dal Diario) apre davvero quella voce anche quando la vista si monta due volte per lo stesso gesto, perché il primo montaggio consumava la chiave e il secondo restava sull'elenco senza dettaglio; la richiesta si chiude quando la riga è aperta, o scade dopo 15 s
- nel Fuori i pezzi dell'hub che le tracce della parità hanno lasciato, uno per riga col perché, così chi spegne la pagina dell'hub sa cosa non è stato portato e per quale ragione
- Unione delle tracce dell'hub: i cancelli tornano verdi, perché ogni traccia era verde da sola ma insieme no. Il menu del progetto legge l'ora dall'orologio condiviso e non da Date.now() nel render, e i tempi in parole stanno in un file senza componenti (eslint); hubPageHref non ha più chiamanti dopo che Agenti e lavori apre le Automazioni di Topics; il link /lavori si importa con una destrutturazione che knip legge; il catalogo degli eventi del proxy è un catalogo per ui-language; commenti e nomi in inglese; le risposte finte di Agenti e lavori passano in fake-hub-jobs.ts (fake-hub.ts era a 810 righe); total_assets segue la misura unita delle otto tracce
- E2E hub-off: con l'hub che risponde il pulsante della campanella legge il registro del proxy in background (activity e profiles, la traccia Attività), quindi quelle due richieste passano finché l'hub c'è; dopo che è caduto e la pagina si ricarica non ne deve partire nessuna, come prima
- E2E hub-off: anche il telefono con l'hub che risponde lascia passare la lettura in background del registro del proxy, la stessa regola del desktop in un helper solo
- tag the progress line and measure band tests with KANBAN-105, and write the requirement
- Multi-project intake: one send in flight (synchronous lock set before the decision), the one-card path no longer lowers the busy flag, so a list request opens the proposal and a single line makes exactly one card (card a5906c31)
- CI rossa su main dopo lo smistamento dell'hub: quattro cancelli. Lo stato dell'account delle quote si chiama QuotaAccountState, perché AccountState esiste già in shared/account.ts ed è un altro concetto (no-type-mirrors). La conferma del controllo in Contesto è un role=group, perché sta nel flusso e non galleggia (MOTION-04). Nel land della board, scripts/ci-changes.ts va fra i ciechi noti: è un entry point che il workflow esegue (deadcode-blindspots). E planned diventa jobPlan (identifier-language)
- E2E di main di nuovo verdi dopo l'hub e il land della tray: il reset ermetico rilegge la tabella dell'attenzione (il negozio la teneva in memoria e mandava ai socket del file dopo le card in review dei file prima, quindi la campanella di bell-activity contava 4 e non 2); il FilePane che non carica un file tiene la sua barra del percorso come il gemello EditorTabs (server.ts è 409 KB e risponde 413, e FILE-01 passava solo se coglieva lo scheletro prima della risposta); il codice nelle parole della card arriva a 11px (le classi di COMPACT_MD_CLS non vincevano sulla regola globale `code` fuori dai layer: 9,75px), il cartello «Nota di sistema» ha l'inchiostro secondario (4,08:1 in scuro) e il glifo terminal al posto di cpu (4,71 px di linea per px di lato, il limite è 3,33); il filtro «di chi sono le card» e i bottoni della campanella col dito arrivano a 44; le spec della board che seminano una card di una persona lo dicono con X-Topics-Action-Origin: interface, perché dal contratto delle card degli agenti una card senza identità nasce incompleta con una nota di sistema che quegli scenari non riguardano; COLVOL-05/06 a una finestra di 2800, perché con la riga di chi ha aperto la card a 1800 la riga «mostra altre» finiva 805px oltre la colonna; il sottotask si apre cliccando il titolo dell'epica, non il centro della card che ora è la lista dei passi

## 2.3.50 — 2026-11-03

### Sotto il cofano
- GC keeps a worktree whose chat topic is mid-turn or recently active (card dc31628c)
- Node cards: the agent keeps its voice in the mirror, and a slow launch is not a restart orphan
- the topic switch directory can be switched off like the other blocks
- Node deliveries: a lone delivery or comment counts as the agent's summary, agent ids are sanitized, and the node's hand-over line is a quiet note so the agent's question above keeps its buttons (system questions like deploy and parked sub-cards keep theirs: no blanket skip of system rows) (card 02cb1e52)
- Le chat dei canali di Jarvis col marchio vero: WhatsApp, Discord e Telegram (Simple Icons, CC0) e l'orologio per i lavori programmati (#592)
- Board test: the system-question comment in English (comment-language gate)
- Channel brand icons: comments in English (comment-language gate)
- a channel chat (WhatsApp, Discord, Telegram) shows the channel's mark in its colour before the name (#593)
- Identifier gate: systemQuestion in the board test, CSSProperties as a type-only import in the brand icons

## 2.3.49 — 2026-11-03

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-11-03 [skip ci]

## 2.3.48 — 2026-11-03

### Sotto il cofano
- Drawer spec covers KANBAN-104
- Drawer column: review notes and process-exit lines go under Details, session details open as one strip; spec seeds all chronicle kinds (card e6e4d61d)
- wake line and recapture note are read under Details (card e6e4d61d)
- Cap panel follows the approved reference: title with at-most, sky box with next-start line, PC switch with icon, calm wait box, queue order hint
- E2E follows the approved cap panel: new title, no busy line or running row in the budget view
- Re-run CI: chat-turn-end-still red in an area this card does not touch
- Board comments: lock the two-attachment thread contract board_comment relies on
- Capacity choice: replay line in the blue box, no memory-wait line under the queue
- Capacity replay: count cards that fit above the memory floor, not above the apps' share
- Board comment media test: English docblock and a @covers line
- Task column: chronicle filter in its own module with a test per row kind, sub-agent result as in chat, live tool only for the current turn (card e6e4d61d)
- **e2e** · aggiorna durate shard dal nightly del 2026-11-02 [skip ci]
- Declare what the new tests cover (KANBAN-104)
- Board comment media test: English header and the requirement it covers, so main's gates pass
- Task drawer: Session details as a light single row per run, sub-agent result as a free row with a soft band, assistant-written results drawn by the same row
- Chat text and tool commands stream as written: no client reveal delay, CLI text_delta passed through, command updates every 50 ms; real CLI stream test guards the snapshot dedup and the throttle
- Cap choice box: one threshold shared with chart and header, comma decimals, title in normal text colour
- Live chat pieces fade in where they stand: each piece that arrives while a turn is written gets its own span and a 150 ms opacity entrance, with no delay on the text and no layout shift; tool rows born live and the live command fade too. Off under reduced motion and in a window without focus; text present at mount never fades; the tail gate still skips parses (card cd66c3bd)
- Fade-in: the live command recomputes its pieces each render instead of reading a ref during render, and the rehype plugin types its few hast shapes locally instead of importing an unlisted package (CI lint and dead-code gates)
- Identifier gate: rehype is a project word (the markdown pipeline's HTML stage, the live-text fade is a rehype plugin); baseline lowered for the debt it clears

## 2.3.47 — 2026-11-02

### Sotto il cofano
- A card restarted on a node that cannot reach origin carries its branch as a bundle
- Delivery refuses a file that goes from LF to CRLF; .gitattributes normalizes to LF
- Carried-branch tests: the node has no origin at all, and the real /api/nodes/runs route is covered
- Land refuses assistant attribution and foreign authors; card agents start with attribution off
- Auto-dispatch panel follows the approved reference: summary card, chart before queue, one-line queue, closed Advanced and This board
- Board settings: panel widened to 650px, Cautious/Balanced/Pushed cap choice with GB left and PC switch; by number/by resources moved under Advanced
- Cap choice: keep the busy line, guard the GB estimate, update the source test
- Rails back to green: bloat baseline for the files main grew, isolated git env in two test spawns
- Hero line of the dispatch summary uses a named type step
- Guard file back to LF: it had entered main in CRLF
- Identifier names in the land attribution gate are plain English words
- test git spawns carry the isolated env, bloat baseline records what the last merges added
- Fix the e2e reds the auto-dispatch panel redesign left on main
- Drop duplicate gitEnv imports left by the merge
- Cap presets test declares the requirement it covers
- Panel hero on the type scale and chart labels at the 11 px floor: text-base generates nothing here, 10 px fails the audit once the chart has history
- E2E specs follow the new panel: Advanced and This board folds, 650 px width, live count in the choice
- Sub-agent row reads as free text, only the final result sits in a soft band; chevron on hover and focus without shifts
- Identifier gate: email is a project word, rec spelled out in the land attribution gate
- Cap choice shows the live count once; panel width assertion follows 650 px
- Two e2e reds after the sub-agent landing: the observer test needs a row that is really cut, and the known sidebar chevron exception matches axe's longer selector
- GB-left box keeps AA contrast on both themes
- Sub-agent cut spec: tests that need a cut row use text that cannot fit, the resize goes down to 390 px

## 2.3.46 — 2026-11-01

### Sotto il cofano
- Square loader: small sizes drop the grid, leaving squares shrink instead of fading
- Square loader test: English names the identifier gate knows
- Square loader test: last name the identifier gate did not know
- **e2e** · aggiorna durate shard dal nightly del 2026-11-01 [skip ci]
- Fleet usage: count our short-lived children as ours via getrusage(RUSAGE_CHILDREN)
- Gate slot: confirm a stopped holder with a second ps before taking its file
- human_ask only from the card's own side, subtasks never get a workflow column in update()
- Capacity tests: resources formula terms, core-count independent, route wiring scoped to the capacity route
- Accordion e2e: the header is closed near the top of the view, not under the pane's tab bar
- A chat whose turn ran while it was hidden stays at its bottom through Virtuoso's first measure
- Square loader: up to 16px few sharp squares, 20px stays fine and soft
- Board agents can no longer move HEAD of a live checkout
- claude-code.ts back to LF: the Windows node's edit had rewritten every line
- Cloud weekly limit: record the hold, requeue the card, overflow picks the PC
- la richiesta che diventa card si conferma nella chat che l'ha chiesta. Una card aperta dalla sessione di un progetto o dal coordinatore scrive nella chat d'origine una riga «È diventata una card» con titolo e link, senza svegliare nessun turno, e lascia una riga nel log attività per il coordinatore. L'avviso dopo dieci minuti in backlog c'era già (task:unowned) e non cambia.
- commenti in inglese e spec e2e della conferma d'origine
- commento dello spec in inglese, spawn sincrono del guard elencato
- requisito KANBAN-103 e tracciamento dei test (anche due ereditati senza @covers)
- Cloud weekly limit: a card put on the cloud by hand stays in review instead of looping back into the queue
- Comment on a review card delivered by a node requeues it instead of a dead resume
- Fix two reds inherited from main: dispatcher actor type, covers tag on the weekly-limit test
- CI back to green after the batch: server types, listed sync spawn, declared coverage, longer fake turn for WebKit
- Card origin e2e: read the chat through its API, project topics are not in the global sidebar

## 2.3.45 — 2026-10-31

### Sotto il cofano
- Square loader: shape changes glide instead of jumping
- Terminal and chat share one monospace stack: JetBrains Mono in the bundle, no ligatures, 12 px of padding, line height 1.25
- Release builds move to macos-15: GitHub retires macos-14 on 2 November
- e2e turn-end-still: keep the fake turn live 8 s so the sampler can settle on a loaded runner
- Square loader: the ink fade reads the motion token

## 2.3.44 — 2026-10-31

### Sotto il cofano
- Affiancamento prima/dopo della riga di avanzamento della card (card 91a42e8f)
- Effort sempre visibile nel drawer del task e testo AUTO protetto da unit test (card 067a1f5b)
- Dichiara @covers sul test del chip effort (card 067a1f5b)
- Baseline sicurezza: accettato avviso minimatch moderate, dev-only (card 067a1f5b)
- Spec etichette modello: testo del chip senza il badge effort (card 067a1f5b)
- Feedback di revisione intero ai nodi Cloud
- Revisione più recente fuori dal budget del filo
- Load brakes: stopped slot holders, lone card, thaw that lands
- Togli le modifiche a security-baseline non di questa card (card 067a1f5b)
- Chip effort sempre presente: componente EffortBadge e chip sotto il campo del drawer (card 067a1f5b)
- Test del chip effort: regex mirata (card 067a1f5b)
- Baseline sicurezza: accettato l'avviso minimatch che blocca il job gates di ogni ramo (card 067a1f5b)
- an agent's question reaches Human review, a failed wake retries and falls back, moved and withdrawn cards stay visible
- the newest arrival is the one frozen, the governor freezes agents' commands with a ledger that survives a crash, the job-quota sweep spares live sub-agents and its own database's folders
- nothing moves when the loader goes at the end of a turn, in the window you write from too; the tool fold waits, the reader who scrolled up stays there
- a card waiting on a full Mac moves to the PC or Cloud after two minutes, with the reason written on it
- Effort chip: the drawer reads the same tier as the chat, and the AUTO case is rendered by a real test (card 067a1f5b)
- Migrations manifest: restore version order (dispatch-overflow before board-workflows), main was red on three unit tests
- Test schema: tasks columns follow migration application order
- Re-run CI: unit failure was a load-timing flake in late-scan-past-cap, outside this card
- Re-run CI: chat-turn-end-still webkit case is flaky and outside this card
- Re-run CI after a push timeout
- **e2e** · aggiorna durate shard dal nightly del 2026-10-31 [skip ci]
- effort chip reads AUTO when the provider snapshot has no tier; fix bar comment
- Load management: a cached fleet reading counts as one sample, frozen checks hold new starts, one CPU budget in resources mode
- Square loader replaces the Sparkle star across the app
- App icon: steel spinning top, small-size design for 16-64 px, regenerated PWA and -dev icons
- Square loader: stops drawing when the app is in the background, ink follows the state at once
- Square loader: squares on whole pixels at small sizes
- Published icons: steel spinning top
- CI back to green on main: loader comments in English, bundle limit for the loader, column order, dev-only advisory
- Square loader test declares the requirement it covers

## 2.3.43 — 2026-10-30

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-10-29 [skip ci]
- devreap REAP-NOCLIENT per astro/vite senza browser (card 50bf1f38)
- OpenClaw AGENTS.md size analysis and cut proposals
- barra dei controlli dentro la card sotto il campo, margine del form a 8 px (card 067a1f5b)
- Spec barra controlli: dichiara il requisito che copre
- Spec chat: requisito COMPOSER-BAR-01
- Strisce sopra il composer: stesso margine da 8 px del form
- Budget governor: frozen check keeps its deadline stopped, freeze cap, FIFO thaw, group signals
- Fix timing of the frozen-deadline probe
- Drop unrelated files swept into the previous commit
- **e2e** · aggiorna durate shard dal nightly del 2026-10-30 [skip ci]
- barra controlli fuori dal riquadro e piu' bassa, effort sempre visibile (card 067a1f5b)
- Loader unico per chat e drawer: 8 px sopra e sotto, «Esegue: tool», numeri solo al passaggio del mouse (card 045ef721)
- Test del loader: dichiara cosa copre
- Riga meta alta quanto il loader: la fine del turno non sposta la chat
- la riga viva tiene l'ingombro di 14 px della riga finita, il respiro di 8 px sporge
- stellina Sparkle che respira al posto dell'anello; riga di ragionamento riservata dal primo istante (card 045ef721)
- Ragionamento riservato da un segnale vero; stellina anche su righe tool e strisce (card 045ef721)
- Task drawer column: words only, one live status line, system chronicle under Details (card e6e4d61d)
- Rilancia la CI sul commit (card 067a1f5b)
- Nuovo giro di CI sul ramo (card 067a1f5b)
- Translate new reasoning comments to English (card e6e4d61d)
- Declare KANBAN-102 requirement covered by the drawer words-only spec (card e6e4d61d)
- Drawer specs: seed the task session rows, read status trail under Details (card e6e4d61d)
- Land-conflict spec: read the status event under Details (card e6e4d61d)
- agent words as an anchored comment, system explanation read under Details (card e6e4d61d)
- CI di main: commenti del segnale di ragionamento in inglese; il controllo della demo ignora l'avviso di xterm a qualunque ora

## 2.3.42 — 2026-10-29

### Sotto il cofano
- chi l'ha aperta (created_by) e avviso se resta in backlog senza padrone (#508)
- backup fuori disco: aspetta la porta ssh del PC prima dello scp (#509)
- Menu in vetro della demo: fondo pieno che vince in WebKit, sonda su Chromium e WebKit (#511)
- Pannello della board: prima versione con grafico della memoria, riga di stato e coda con «Avvia comunque» (#506)
- Studio revisione UI/UX di task e topic (card 7d221b53), solo documentazione (#512)

## 2.3.41 — 2026-10-28

### Sotto il cofano
- Terminal.app senza Invio risponde 422, non 404 (#507)

## 2.3.40 — 2026-10-28

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-10-28 [skip ci]
- Guardia contro i modelli vecchi, T5 (card b3aeafd9) (#492)

## 2.3.39 — 2026-10-27

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-10-27 [skip ci]
- Finestra browser della topic ridimensionabile, con la pagina che segue dal vivo (#502)
- i repo con git-crypt non fanno piu' fallire l'avvio dell'agente (card 30154f66) (#468)
- Script per misurare i token prima e dopo un riavvio (card 65deecdf) (#494)
- Peso misurato delle card al posto dei 4 GB fissi (card 263fc3c0) (#497)
- una migrazione nuova riporta i costi dei tool sotto il totale del messaggio (card a3af291b) (#498)
- Menu utente della sidebar: carico, nodi, versione col riavvio, Disponi pannelli (card 1fa57533) (#504)
- La sbirciata della card si apre anche se la sessione arriva sotto il puntatore fermo (D5e) (#505)

## 2.3.38 — 2026-10-27

### Sotto il cofano
- il modello dichiarato in ogni passo dei workflow e dei sottoagenti (card f50e49ae) (#472)

## 2.3.37 — 2026-10-27

### Sotto il cofano
- Una card archiviata che torna a done tiene la sua data di chiusura (card 600feca6) (#491)

## 2.3.36 — 2026-10-27

### Sotto il cofano
- Anche un land riavvia la produzione solo a zero turni (card a66a41b2) (#490)
- Kanban chiara su cosa aspetta e perché (card ddd5d334) (#496)
- Lingua italiana anche su Cloud Claude (card c798d16d) (#495)
- Le card vecchie restano dirette anche nel cassetto e nel router (card e9226ab7) (#470)

## 2.3.35 — 2026-10-26

### Sotto il cofano
- Il prezzo di una card in memoria è quello della sua board (#482)
- Dopo un riavvio il nodo non rimanda più la consegna vecchia come nuova (#485)
- Il PC accoppiato non scade più offline cinque minuti dopo l'accoppiamento (#486)
- **args** · guard against empty --setting-sources in Claude spawns (card 803aca76) (#483)
- **missions** · MISSIONS-03, a draft already in the chat is kept

## 2.3.34 — 2026-10-26

### Prestazioni
- porta cache TTL a 1h e keepalive a 4 min
- porta cache TTL a 1h e keepalive a 4 min (#481)

### Sotto il cofano
- OpenClaw AGENTS.md size analysis and cut proposals
- Chiudi i comandi di una card insieme alla card (#454)
- Coda per memoria della kanban: una card locale alla volta quando la memoria è poca (#465)
- Main di nuovo verde: avviso postcss-selector-parser e tetto di bloat del dispatcher (#476)
- Le card su Cloud Claude non aspettano più la memoria del Mac (#473)
- i token dei nodi appaiati in nodes/ non entrano nel repo (#475)
- il B7 della parità di ammissione misura dal t0 dell'harness (#477)
- devreap REAP-NOCLIENT per astro/vite senza browser (card 50bf1f38)
- GET /__daemon/idle, «c'è un turno in volo?» di sola lettura (card fe19d3f9) (#469)
- Card dei nodi: «review» senza ramo aspetta tre giri prima di consegnare vuoto (#478)
- Nodo remoto: il feedback della review arriva al nodo, il cloud consegna il ramo col suo suffisso (#480)
- **args** · guard against empty --setting-sources in Claude spawns (card 803aca76)
- Archiving a done card no longer reopens it (card 47b63de2) (#471)
- **e2e** · acceptance for the board missions side session
- **kanban** · KANBAN-100/101 name what the missions spec proves

## 2.3.33 — 2026-10-26

### Sotto il cofano
- Evita falsi allarmi SHA nelle consegne multi-repo (#452)
- i test che mancavano a #444 (#464)
- topics/doleful-hood (card eba16167) (#446)
- Sposta i check statici su GitHub CI (#459)
- Mobile e2e: no tab strip on the phone, only the pane name (card f0613e3b) (#458)
- declare the model in every workflow stage and subagent (card f50e49ae)
- Card su «Cloud Claude»: una card gira in una sessione cloud di Claude, non sul Mac (#466)

## 2.3.32 — 2026-10-26

### Sotto il cofano
- su una PR gli shard e2e si fermano quando unit o gates sono rossi (#455)
- Prezzi dei modelli: il freno di spesa riconosce i modelli scritti come claude-code:<modello> (#450)
- Proxy dei modelli: nessun token senza un'identità riconosciuta (#463)
- la coda non tagliabile si ri-parsa a costo piatto, e il budget INP del guscio è registrato (#462)
- Barra di qualità: check:quality-bar in qa-gate.sh e creazione chat con model ed effort in un POST (#460)
- **e2e** · aggiorna durate shard dal nightly del 2026-10-26 [skip ci]

## 2.3.31 — 2026-10-26

### Sotto il cofano
- Il PC come seconda macchina di Topics: proxy dei modelli, hook node-run, ponte MCP nel binario (#457)

## 2.3.30 — 2026-10-25

### Sotto il cofano
- Default routing task ON, coerente con la chat (#443)
- i quattro rilievi dopo #398 (ctrl+z per sessione, /send onesta, barra mobile, seed) (#444)

## 2.3.29 — 2026-10-25

### Sotto il cofano
- fast mode al prezzo vero, usage SSE contata una volta, id con prefisso (#448)

## 2.3.28 — 2026-10-25

### Sotto il cofano
- Ritocchi di #427, #430, #431 e #435: contatore commandRisk, CRLF nel tetto al README, usage a zeri (#445)

## 2.3.27 — 2026-10-25

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-10-25 [skip ci]
- ramo già squashato su main risponde nothing, non dirty-checkout (#442)

## 2.3.26 — 2026-10-25

### Sotto il cofano
- Il cancello delle rotte legge lo switch sul metodo e i test annidati come main o meglio, e il 500 del bridge esce sempre (#441)

## 2.3.25 — 2026-10-24

### Sotto il cofano
- topics/winter-wave (card e9226ab7) (#433)
- il rebuild esce dal Mac quando è carico (#432)

## 2.3.24 — 2026-10-24

### Sotto il cofano
- Il reaper degli store WKWebView non gira mai: la rotta data-store-keep-list risponde 404 (#425)

## 2.3.23 — 2026-10-24

### Novità
- **native** · cache del prompt calda mentre si legge la risposta (ping ogni 4,5 min, fino a 15) (#437)
- **chat** · un server della chat aperto alla LAN lo dice, e run_command chiede il bind su 127.0.0.1 (#439)

### Correzioni
- **context** · rimanda il contesto dopo la ricostruzione nativa, tetto al README (#435)
- **native** · storia ricostruita a 110k, sotto COMPACT_AT in token veri (#436)
- **demo** · la demo della landing non va più in crash su impostazioni, rubrica e amicizie (#440)
- **native** · immagini potate a metà in un colpo (20 → 10, 20 MB → 10 MB) (#438)

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-10-24 [skip ci]
- Prezzi dei modelli 5.5 e rilettura della cache per modello: la UI mostrava circa il doppio (#430)
- Test di commandRisk e jcode senza soglie strette in ms: lavoro contato, tempi confrontati, file illeggibili (#427)
- Motore nativo: gli schemi MCP si caricano a richiesta (-37mila token a giro) e una sessione MCP morta si rinnova (#434)
- Il costo delle chiamate di servizio (titoli, giudici, commit) finisce in usage_records e nel pannello consumi (#431)

## 2.3.22 — 2026-10-24

### Sotto il cofano
- Seguiti delle revisioni: -1743 nominato, codice d'uscita, battito, motivo del bridge, iniezione rrweb provata (#429)
- Il cancello delle rotte ora vede l'ombra dentro lo stesso router (#424)

## 2.3.21 — 2026-10-24

### Sotto il cofano
- Bridge browser: ogni 5xx lascia il motivo nel log del server (#421)
- Terminal.app in timeout: un avviso di una riga al cambio di stato, non 20 righe a ogni tentativo (#422)
- **rrweb** · via il ripiego «bundle missing», il registratore è testo dentro il modulo (#428)

## 2.3.20 — 2026-10-24

### Sotto il cofano
- Due letture a timer di tasks scandivano la tabella intera: ora usano un indice (#419)
- Sidecar compilato: il registratore rrweb entra nel binario e il co-browse DOM torna a partire (#423)

## 2.3.19 — 2026-10-24

### Sotto il cofano
- open-pane da terminale: un URL vietato dà 400 col motivo, non 500 con la pane già aperta (#420)
- Parcheggio sessioni: il log stampa solo i cambi, non la stessa riga ogni 60 secondi (#426)

## 2.3.18 — 2026-10-24

### Sotto il cofano
- Topics affidabile: i riavvii non fanno più perdere sessioni Claude (#418)

## 2.3.17 — 2026-10-23

### Sotto il cofano
- T5 (WIP): test isolati, TMPDIR privata per file, runner con controllo (#417)

## 2.3.16 — 2026-10-23

### Sotto il cofano
- pulizia governata (worktree, chiavi, copie DB, cancelli orfani) (#415)
- T9 istantaneo: blocchi markdown, sezioni tenute vive, misura delle interazioni (#416)

## 2.3.15 — 2026-10-23

### Sotto il cofano
- il guscio sale a Tauri 2.12 e la release controlla le proprie firme (#414)

## 2.3.14 — 2026-10-23

### Sotto il cofano
- Il cancello della storia guarda anche i tag, e un termine gia' pubblicato si blocca in avanti (#410)

## 2.3.13 — 2026-10-23

### Sotto il cofano
- La chiave privata del relay era ignorata solo sulla mia macchina (#412)

## 2.3.12 — 2026-10-23

### Sotto il cofano
- Una card nasce dove il land fonde, non dove il land pubblicherebbe (#404)
- L'isolamento di git vive nell'ambiente con cui nasce bun test, e il plist launchd non porta più la mia home (#408)
- Token del gateway: regge il SecretRef di OpenClaw e il bridge MCP usa il token del daemon (#409)
- Pannello Cron: OpenClaw dalle RPC del gateway, non da /tools/invoke (#411)
- **e2e** · aggiorna durate shard dal nightly del 2026-10-23 [skip ci]
- Cinque advisory nuove rendevano rossa ogni card in review, non una sola PR (#413)

## 2.3.11 — 2026-10-22

### Correzioni
- **auth-gate** · il cancello d'origine confronta la porta e legge le origini extra solo dal tunnel (#402)

### Sotto il cofano
- Un turno che lavora non viene più tagliato a 30 minuti, e il verdetto si legge in fondo (#403)
- Il DB ha uno snapshot notturno e una barra che prova davvero il restore (#405)
- Dispatched task agents can read the chat that resolve_tab points them to (#406)
- giornata condivisa (13 tracce, con la barra per ognuna) (#407)

## 2.3.10 — 2026-10-22

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-10-21 [skip ci]
- vite 7.3.7 nel client e 8.3.5 nella landing, per gli avvisi del 20-21/10 (#399)
- Un ctrl+z non congela più un Claude Code nella sua pane (#398)
- **e2e** · aggiorna durate shard dal nightly del 2026-10-22 [skip ci]
- Il ponte PTY non finisce più sul socket del file di test precedente (#401)
- Stop the swap and dead-resize log loops from refilling the error log (#400)

## 2.3.9 — 2026-10-20

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-10-20 [skip ci]
- browser-cross-origin-frame aspetta il mirror ricostruito prima di misurare (#397)

## 2.3.8 — 2026-10-19

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-10-19 [skip ci]
- Il bench del paint della board conta le card come bersagli, ora che la colonna todo si virtualizza (D2f) (#395)

## 2.3.7 — 2026-10-18

### Sotto il cofano
- Un /clear in una pane Claude sposta l'id da riprendere sulla conversazione nuova (#394)

## 2.3.6 — 2026-10-18

### Sotto il cofano
- pty-bridge-mjs: il ponte è pronto quando il socket accetta, non quando il file esiste (#393)

## 2.3.5 — 2026-10-18

### Sotto il cofano
- Via gli spike superati, i file orfani e le note del flag del motore tolto il 04/08 (#391)
- chat.outage-direct-answer: le attese leggono il wake e un test scaduto non trascina più il successivo (#392)

## 2.3.4 — 2026-10-18

### Sotto il cofano
- chat.outage-direct-answer non è più instabile: i test aspettano il wake, non l'orologio (#390)

## 2.3.3 — 2026-10-18

### Sotto il cofano
- il sesto problema del browser, chiuso dalla 2.3.2 (#389)

## 2.3.2 — 2026-10-18

### Sotto il cofano
- Il server chiama lsof per percorso intero: in produzione /usr/sbin non è nel PATH (#387)
- **e2e** · aggiorna durate shard dal nightly del 2026-10-17 [skip ci]
- **e2e** · aggiorna durate shard dal nightly del 2026-10-18 [skip ci]
- Il commit notturno dei tempi e2e non ferma più i rilasci (#388)

## 2.3.1 — 2026-10-16

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-10-16 [skip ci]
- Il pannello dice quale bridge dei terminali risponde e da quando (#386)

## 2.3.0 — 2026-10-16

### Sotto il cofano
- La versione dice che cosa è cambiato: minor e major quando un commit lo chiede (#384)

## 2.2.518 — 2026-10-16

### Sotto il cofano
- WORKTREE-05 non è più instabile: la riscrittura di origin/HEAD non conta come cambiamento (#383)
- Una sessione viva non appare più «terminata» quando il bridge tarda a dare lo storico (#382)

## 2.2.517 — 2026-10-15

### Sotto il cofano
- le descrizioni dei cinque problemi del browser, ora che sono chiusi (#380)
- Il mirror maschera i campi carta anche quando autocomplete ha un prefisso (#381)

## 2.2.516 — 2026-10-15

### Sotto il cofano
- La visita dei file passa dall'addon nativo, circa tre volte piu' veloce (D3f, passo 4 di D3) (#378)

## 2.2.515 — 2026-10-15

### Sotto il cofano
- Il modo video del browser lascia una riga per ogni offerta e il registratore rrweb si legge in un punto solo (D4j, B12) (#371)
- Lo status git del server passa dall'addon nativo quando c'e', con interruttore e contatori (D3d, passo 3 di D3) (#372)
- Le letture di tasks a ogni giro passano da indici parziali invece di scorrere la tabella (D4m, B7) (#374)
- Il clic su un elemento dice il componente e il file, e browser_verify conferma una modifica dopo la ricarica (D4h, B9) (#370)
- Sul viewer gli iframe di un'altra origine hanno un segnaposto che dice di chi sono e che si usano sul Mac (D4k, B10 prima meta') (#373)
- Il numstat dello status git si calcola nell'addon nativo, zero processi git per ricalcolo (D3e, passo 3 di D3) (#376)
- Il server dal checkout puo' usare il bridge dei terminali in Rust, spento di default (D3g, passo 5 di D3) (#377)
- Un file salvato arriva allo stato git in circa 100 ms invece di 350, con la misura che lo tiene (D3h, barra di D3) (#379)
- Sul viewer uno swipe dal bordo torna indietro e va avanti (D4l, B13 prima parte) (#375)

## 2.2.514 — 2026-10-15

### Sotto il cofano
- Le due query lente dell'avvio e della ripresa leggono solo le righe che servono (D4i, B7) (#369)

## 2.2.513 — 2026-10-15

### Sotto il cofano
- Lo status git nativo con gix coincide con git su 30 repo di prova (D3c, passo 2 di D3) (#368)

## 2.2.512 — 2026-10-15

### Sotto il cofano
- Le query SQLite che fermano il loop si scrivono nel log (D4g, B7) (#367)

## 2.2.511 — 2026-10-15

### Sotto il cofano
- Una pane browser nativa ferma da 10 minuti si libera quando la memoria scarseggia (D4f, B11) (#366)
- L'addon Rust con gix si carica dentro il server compilato (D3b, passo 1 di D3) (#365)

## 2.2.510 — 2026-10-15

### Sotto il cofano
- «Mostra archiviate» disegna 25 archiviate per gruppo, non tutto l'archivio (D2g) (#363)
- Misure del 15/10: D3a dopo il giro 4, B8 delle azioni dell'agente (#364)

## 2.2.509 — 2026-10-15

### Sotto il cofano
- Il Mac che va e torna: niente Chromium al riavvio, perso in 15 s, la pagina resta (D4d) (#361)
- L'audit di atterraggio non richiede ogni 30 minuti quello che è già deciso (D3a, giro 4) (#362)

## 2.2.508 — 2026-10-15

### Sotto il cofano
- Le colonne a mano della board si virtualizzano, e il trascinamento resta (D2f) (#356)
- lsof solo col pannello Processi, niente timer sulla radice git: la misura di D3a in produzione (D3a, giro 3) (#359)

## 2.2.507 — 2026-10-15

### Sotto il cofano
- Con la finestra nascosta l'app dorme (D2a) (#342)
- Il chunk iniziale si dimezza: da 546 a 282 KB compressi (D2d) (#341)
- la macchina si prova con una firma che scade, gli ospiti entrano solo con un riferimento dichiarato (D6b) (#347)
- Worktree pronte all'uso: .worktreeinclude, setup/run/archive e una porta stabile (D5b) (#335)
- Il mirror viaggia a pezzi compressi: una pagina grande arriva al viewer (D4a) (#337)
- Primo avvio: una schermata sola per chi apre Topics la prima volta (D6a) (#336)
- L'installato si prova su tre sistemi, avviato come lo avvia l'app (D6d) (#346)
- Ogni terminale acceso sul Mac si vede e si pilota da Topics e dagli agenti (#331)
- processes.session-run: il test aspetta l'uscita dello script che ferma (#350)
- Terminali vivi: tmux visibile sotto launchd, Terminal.app non blocca la lista (#352)
- **e2e** · aggiorna durate shard dal nightly del 2026-10-15 [skip ci]
- Main torna verde: il primo avvio si carica solo quando serve, e la misura di i18n-it entra nel baseline (#354)
- La board mostra cosa fa l'agente di una card senza aprirla (D5e) (#339)
- /btw: una domanda a lato che non tocca la chat (D5d) (#340)
- Il server non lancia processi che nessuno legge, e li conta (D3a) (#343)
- Stato dei sottosistemi: un elenco solo, nel pannello e in /health (D6c) (#344)
- Test instabili, due giri: la clip ripete sotto carico, il follow regge un ridimensionamento (D7d) (#345)
- La porta decide sui principali: ospite o proprietario non lo dice più devices.role (D6e) (#349)
- Il costo in nodi DOM di Topics a riposo, misurato nel notturno (D2e) (#355)
- Le viste singleton di progetto hanno lo stesso id su ogni dispositivo (D7e, PANE-AUTH-04) (#351)
- Sul Mac si vede chi guarda la pagina nativa, e la si può smettere di condividere (D4c) (#353)
- Lo scroll del mirror finisce dove finisce sul Mac, anche con un fling sotto carico (D4b) (#357)
- Il pane-store provato fra due dispositivi, e la chiusura che si perdeva quando la PUT si arrendeva (D7f) (#358)
- the DOM budget spec declares its hermetic boundary, and three tracked files lose a home path (#360)

## 2.2.506 — 2026-10-15

### Sotto il cofano
- Il socket dell'esecutore accetta solo i suoi tipi (#330)
- Card a calendario: una ricorrenza della board crea la sua card all'ora giusta (D5f) (#328)
- I frame di un topic vanno solo a chi lo guarda (D1c) (#329)
- Stato salvato, risorse del mirror e sonda framable con i loro vincoli (#332)
- Una chat aperta attraversa un riavvio del server senza ricaricare (D7b) (#333)
- Il mirror maschera i campi di pagamento e i codici monouso (#334)
- Una chat aperta attraversa lo sleep del Mac senza ricaricare (D7c) (#338)
- TOPIC-BROWSER-01n: la sonda framable non conta come ciclo di vita del browser (#348)

## 2.2.505 — 2026-10-15

### Sotto il cofano
- **competitors** · diff review notes and CI-before-review already existed (#324)
- Git status and file tree served from memory while the watchers are alive (D1a) (#323)
- The external sessions census is no longer sent to clients that do not read it (D1b) (#325)
- Il giudice dell'obiettivo legge la fine dell'ultimo messaggio, dove sta la domanda (#327)
- con la tastiera su, menu, fogli e iframe restano al loro posto (#326)

## 2.2.504 — 2026-10-14

### Sotto il cofano
- la tastiera della chat non porta più via la finestra del browser (#321)
- Una card a metà turno sopravvive al SIGTERM del server (e2e) (#322)
- Misure di partenza del piano daily-driver: rotte, socket a riposo, avvio (#320)

## 2.2.503 — 2026-10-14

### Sotto il cofano
- lo scroll dal Mac non trascina la pagina dello specchio (#318)

## 2.2.502 — 2026-10-14

### Sotto il cofano
- Lo studio di 31 concorrenti e il piano daily-driver (#319)

## 2.2.501 — 2026-10-14

### Sotto il cofano
- L'autofetch di git si spegne davvero dopo due fallimenti (#317)

## 2.2.500 — 2026-10-14

### Sotto il cofano
- Il feed ogni 5 s era il contatore di SwiftBar, non l'app desktop (#316)

## 2.2.499 — 2026-10-14

### Sotto il cofano
- ognuno la sua misura su una pagina ospitata dal Mac (#314)
- Topics spreca meno della CLI: one-shot senza il contesto dell'utente, feed della board rivalidato (#315)

## 2.2.498 — 2026-10-14

### Sotto il cofano
- lo scroll fatto sull'iPad finisce sullo stesso pixel del Mac, senza salto (#313)

## 2.2.497 — 2026-10-14

### Sotto il cofano
- scrivere in un iframe del Mac riprende la pagina dall'iPad (#312)

## 2.2.496 — 2026-10-14

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-10-14 [skip ci]
- l'iPad prende la pagina appena lo usi, non al primo tocco sulla pagina (#311)

## 2.2.495 — 2026-10-14

### Sotto il cofano
- l'iPad che usa una pagina del Mac la riceve alla sua misura, 1:1 (#309)

## 2.2.494 — 2026-10-13

### Sotto il cofano
- una pagina che non arriva dice dove stava andando e perché (#308)

## 2.2.493 — 2026-10-13

### Sotto il cofano
- Browser sull'iPad: immagini solo quando servono, e il mirror fermo non consuma (#306)

## 2.2.492 — 2026-10-13

### Sotto il cofano
- Browser sull'iPad: le modifiche arrivano subito e lo scroll è nativo (#305)

## 2.2.491 — 2026-10-13

### Sotto il cofano
- il Mac resta nativo e l'iPad ne rispecchia il DOM (#304)

## 2.2.490 — 2026-10-13

### Sotto il cofano
- un tocco sul browser condiviso è un clic, non due (#303)

## 2.2.489 — 2026-10-13

### Sotto il cofano
- Browser condiviso: le immagini delle pagine locali si vedono anche dall'iPad (#302)

## 2.2.488 — 2026-10-13

### Correzioni
- **browser** · the idle reaper no longer closes a browser that is starting (#300)
- **tunnel** · a plaintext tunnel port so the iPad keeps its session (#301)

## 2.2.487 — 2026-10-13

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-10-13 [skip ci]
- Refresh istantaneo: i Claude Code restano vivi e tornano anche durante un riavvio (#299)

## 2.2.486 — 2026-10-12

### Sotto il cofano
- Nightly verde: bozza che perdeva il fuoco, server riavviato senza browser, CROSS-04 sull'indice sbagliato (#298)

## 2.2.485 — 2026-10-12

### Sotto il cofano
- Archivia 13 change openspec finite, con le spec allineate (#297)

## 2.2.484 — 2026-10-12

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-10-12 [skip ci]
- /v/<id>: la pagina di una vista non risponde più 404 col tipo jolly (#295)
- Un'operazione dell'agente su una chat senza pannello apre il mini browser (#296)

## 2.2.482 — 2026-10-12

### Sotto il cofano
- Traccia i kill PTY e mostra le sessioni a riposo
- La pane guardata rianima da sola una sessione parcheggiata
- Un ricarico nasconde le pagine native invece di lasciarle a galla
- Ogni riga a riposo riceve il verdetto 4001, anche una shell

## 2.2.481 — 2026-10-12

### Sotto il cofano
- browser nel progetto: la chat si trova anche come chat:<topicId>; e2e del mini browser aperto dall'agente in un progetto
- e2e 04g: si parte dal layout principale vuoto, come 04d

## 2.2.480 — 2026-10-11

### Correzioni
- rendi fluido il trascinamento del mini browser

### Sotto il cofano
- Instrada nel mini browser le aperture agent dalle chat progetto
- nome in inglese americano
- il proprietario nominato vale solo se sa riattaccarsi
- cast di fetch via unknown

## 2.2.479 — 2026-10-11

### Sotto il cofano
- una domanda aperta trattiene il minuto delle chat, non per sempre
- si adotta sul provider che possiede il turno, non su quello dell'instradamento

## 2.2.478 — 2026-10-11

### Sotto il cofano
- Apri il browser accanto alla chat che lo richiede
- browser nel progetto: accanto alla chat che lo chiede, non nel gruppo a fuoco

## 2.2.477 — 2026-10-11

### Correzioni
- mantiene cliccabili le schede browser dense
- **contesto** · dalla 5.5 il milione è di serie, e il nativo non compatta più a un quinto

### Sotto il cofano
- tab-bar-density: requisito LAYOUT-42, scala tipografica, riserva sull'involucro della strip
- tab-bar-density: la barra torna larga, e si ridisegna solo quando cambia il piano
- tab-bar-density: il ref delle tab naturali si aggiorna in un effetto, non nel render (eslint)
- motore nativo: claude-haiku-5-5 nel catalogo (1M, sondato il 11/10)

## 2.2.476 — 2026-10-11

### Correzioni
- **native** · i nomi dei tool registrati da un altro motore tornano all'API come nomi validi

### Sotto il cofano
- token-audit: registrato come probe:tokens, così knip non lo dà per morto
- Adatta le tab allo spazio disponibile
- native-token-economy: requisito CHAT-COMPACT-05 e il test che lo copre
- tab-bar-density: torna la riserva del comando sulla strip (ARIA-3), nomi inglesi per il cancello

## 2.2.475 — 2026-10-11

### Sotto il cofano
- Riduci le riscritture ripetute della cache nativa
- token-audit: le compattazioni già salvate nel DB quando il log non nomina la chat

## 2.2.474 — 2026-10-11

### Correzioni
- **native** · il pensiero adaptive arriva in streaming, niente falso «stream lento»

## 2.2.473 — 2026-10-11

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-10-11 [skip ci]
- **pane-zoom** · i due casi «rossi apposta» sono verdi, il commento dice cosa guardano
- **processes** · il test del server da Bash rimette DATA_DIR a fine file

## 2.2.472 — 2026-10-11

### Sotto il cofano
- **verifica** · giro 4, #278 e T22

## 2.2.471 — 2026-10-11

### Correzioni
- **attention** · anche lo scatto di un cron e il messaggio di un'altra sessione ordinano gli hook
- **attention** · uno Stop che trova il turno già a riposo lo data lo stesso
- **attention** · un comando `!` della modalità bash non apre un turno

### Sotto il cofano
- lo Stop a riposo torna a non ridatare la fase
- le righe della modalità bash tornano a contare come prompt
- **e2e** · aggiorna durate shard dal nightly del 2026-10-10 [skip ci]
- tre residui di cloud-quality-pass (#279)

## 2.2.470 — 2026-10-09

### Novità
- **providers** · un solo passaggio di consegne per le sessioni CLI nuove

### Correzioni
- **attention** · la chat riposa quando il provider le svuota la mappa dei compiti
- **providers** · il budget del passaggio si misura sul testo scritto
- **gates** · «emptied» in una riga, il dizionario resta entro le 800
- **attention** · lo Stop in ritardo non chiude il turno che il transcript ha già riaperto
- **attention** · una riga che apre un turno dopo lo svuotamento tiene la chat sveglia
- **attention** · il turno che il transcript apre prima dello Stop in ritardo si apre anche nello store
- **attention** · lo svuotamento lo annulla la riga che sveglia il turno, non l'ora

### Sotto il cofano
- handoff in PROJECT_WORDS, preamble invece di pre (check:identifier-language)
- baseline identifier-language scesa (handoff ora è una parola nota)
- **attention** · «queueRead» al posto di «enq», che il cancello dei nomi non conosce
- handoff in PROJECT_WORDS su una riga (check:bloat, soglia 800)
- **e2e** · aggiorna durate shard dal nightly del 2026-10-09 [skip ci]

## 2.2.469 — 2026-10-09

### Correzioni
- **muse** · configHome invece di xdgConfigHome (check:identifier-language)

### Sotto il cofano
- **verifica** · giro 3, le PR del 9/10 e l'aggiornamento di prod
- **muse** · MUSE-05, la chat Muse ha i tool di Topics; @covers sui test (check:untraced-tests)

## 2.2.468 — 2026-10-09

### Correzioni
- **attention** · riposo solo quando nessun avviso può svegliare il turno
- **attention** · l'enqueue mette in coda l'avviso, lo chiude la sua sorte
- **attention** · l'hook in ritardo corregge il verdetto dello Stop, datato allo Stop

## 2.2.467 — 2026-10-09

### Correzioni
- **attenzione** · la memoria degli id finiti resta anche a un terminale senza riga, e una fine letta tardi resta tardi
- **attenzione** · le fini lette dal vivo durante la lettura tardiva la aspettano
- **chat** · il kill rimandato non cancella gli handler del successore
- **attenzione** · il turno in watching riposa quando l'ultimo compito esce dal transcript dopo lo Stop

### Sotto il cofano
- **attenzione** · i frame del fixture sono unknown, non any

## 2.2.466 — 2026-10-09

### Correzioni
- **chat** · il replay di una sonda abbandonata non arriva al processo che ha preso il posto del suo
- **attenzione** · la ricomposizione di avvio non dimentica i compiti finiti, e un avviso senza chiamata esce come è stato letto
- **chat** · dopo un kill, i frame di quell'id restano fuori fino allo spawn successivo
- **attenzione** · una storia lunga letta dal riattacco non scaccia le fini lette dal vivo

## 2.2.465 — 2026-10-09

### Correzioni
- **chat** · il silenzio di un list non ricicla il socket finché qualcun altro ci aspetta, anche sotto il tetto
- **chat** · rowHolder, `frameRequest` al posto di `raf` (check:identifier-language)
- **attenzione** · la fine letta dopo i fatti resta senza epoca, e la grazia attraversa la ricomposizione di avvio
- **chat** · resta sul socket solo un list muto, e mai con un daemon senza rid
- **attenzione** · il segno della fine letta dopo i fatti solo quando toglie l'ultimo compito del turno
- **attenzione** · il segno guarda solo i compiti del turno chiuso, non quelli di un turno dal vivo
- **chat** · un attach o uno spawn abbandonati per silenzio all'ultimo tentativo si portano via il socket
- **attenzione** · il segno della fine letta dopo i fatti guarda i compiti di prima del riavvio, non l'ora del turno chiuso
- **test** · turn-write-cost chiude il database ereditato prima di aprire il suo
- **chat** · la sonda del lag in un tentativo tiene il socket, la coda d'uscita lo porta via
- **attenzione** · un compito di prima del riavvio che esce dal vivo rende dal vivo la fine del suo lavoro
- **board** · il follow della conversazione sopravvive al resize del drawer
- **attenzione** · un cron ricorrente cancellato dal vivo non rende dal vivo la fine del turno di prima

### Sotto il cofano
- **chat** · Home con il resto in ritardo lo fa arrivare a lista ferma in cima
- **cloud** · REPORT della traccia T21, test instabili secondo giro
- **cloud** · T21, il ramo che l'ambiente impone nel REPORT
- **cloud** · REPORT di T20, e via le sonde del verificatore

## 2.2.464 — 2026-10-09

### Correzioni
- **attenzione** · un turno chiuso dal vivo si annuncia anche se è il riattacco a liberarlo
- **add-menu** · il fuoco entra nella palette ⌘N nello stesso commit che la disegna
- **chat** · un list scaduto non ricicla il socket sotto uno scan in ritardo, e uno Stop durante la coda di una CLI uscita tiene
- **chat** · la fusione a lista ferma tiene la riga letta al pixel, anche in cima
- **test** · il kill del figlio aspetta il resync della riconnessione

### Sotto il cofano
- **chat** · mergeAtRest.test dichiara cosa copre (CHAT-HIST-01)
- **chat** · CHAT-HIST-01, la fusione a lista ferma e il «↓» che conta solo il fondo

## 2.2.463 — 2026-10-09

### Novità
- **chat** · risalendo, i messaggi precedenti arrivano da soli (CHAT-HIST-01)
- **liste** · la riga «mostra altri» carica da sola entrando in vista (LIST-PAGE-01)
- **liste** · le liste con «mostra altri» caricano da sole, e la barra delle schede del browser della topic scorre
- **chat** · la fusione in cima aspetta la lista ferma e rimette la riga letta al pixel (bozza)
- **muse** · le chat Muse montano il bridge MCP di Topics

### Correzioni
- **chat** · mentre lo scan aspetta il suo ack in ritardo, la rotta non uccide il turno
- **browser** · la barra delle schede della topic scorre invece di schiacciarle (TOPIC-BROWSER-01)
- **chat** · anche il riavvolgimento dopo lo scan aspetta il suo ack in ritardo
- **chat** · la storia arriva solo quando chi legge sale
- **liste** · la riga «mostra altri» guarda il contenitore che scorre adesso
- **attenzione** · un compito finito non tiene una sessione «in corso»
- **chat** · una rotella girata in su chiede la storia anche dove la lista non si muove piu'
- **chat** · anche la coda di un figlio uscito dietro lo scan aspetta il suo ack in ritardo
- **chat** · la rotella chiede la storia da sé solo in cima, e la fusione si misura fino all'atterraggio del passo
- **attenzione** · l'avviso chiude il compito anche prima del PostToolUse, e un Monitor si chiude solo con le parole della CLI
- **chat** · il resto arriva anche con Shift+Spazio, la barra trascinata e l'inerzia, e una fusione a scheda nascosta torna dov'era
- **liste** · la riga «mostra altri» carica solo se il suo contenitore e' a schermo
- **attenzione** · la CLI che ferma un Monitor lo chiude, e un hook in ritardo che toglie l'ultimo compito riporta il turno a riposo
- **chat** · la sonda di boot e la coda di una CLI uscita aspettano anche loro l'ack in ritardo
- **native** · la compattazione scende sotto la soglia invece di fermarcisi
- **native** · commento di COMPACT_TO in inglese (check:comment-language)
- **attenzione** · la guarigione al riattacco non annuncia un turno finito prima del riavvio
- **liste** · tornata da lista a griglia, la colonna della board carica ancora in anticipo
- **e2e** · la correzione su schermo stretto conta solo quando il campo la mostra
- **persist** · una scrittura rimandata dal throttle non sopravvive al database

### Sotto il cofano
- **deps** · react-virtuoso 4.18.16
- **openspec** · change infinite-scroll
- **chat** · late-scan-route-grace rimette DATA_DIR a fine file
- **chat** · liste e barra delle schede passano alla change list-paging, qui resta la chat
- **cloud** · brief della traccia T20, la chat fonde il resto della storia a lista ferma
- **cloud** · brief della traccia T21, test instabili secondo giro
- **chat** · la fusione a lista ferma, la scheda lasciata col resto in volo, il «↓» dopo la fusione

## 2.2.462 — 2026-10-08

### Correzioni
- **chat** · lo scan di una riadozione oltre il tetto aspetta il suo ack in ritardo

## 2.2.461 — 2026-10-08

### Correzioni
- **claude-code** · il segno lo lascia solo uno scan interrotto
- **claude-code** · un riavvolgimento abbandonato restituisce i frame che aveva scartato
- **prod** · il server gira sulla Bun di .bun-version, con un binario solo per Topics

### Sotto il cofano
- **openspec** · VERIFICA del terzo giro, T18 e T19 in un file a parte

## 2.2.460 — 2026-10-08

### Correzioni
- **gates** · check:deadcode-blindspots non cancella più le modifiche fatte mentre gira
- **claude-code** · il segno «live» di una riadozione fallita si spende all'inizio del turno dopo
- **claude-code** · il segno di una riadozione fallita lo spende il primo frame piegato

## 2.2.459 — 2026-10-08

### Novità
- **views** · show_view, the agent sends data and Topics draws it
- **views** · table and timeline views, and the views as MCP Apps resources

### Correzioni
- **browser** · a spawned agent's page opens in its parent chat's window
- **views** · CI gates on #259
- **chat** · ciò che si scrive mentre la chat si apre è ciò che parte
- **views** · the rest of the CI gates on #259
- **claude-code** · la sonda non riattacca un figlio adottato prima che il suo aggancio atterri
- **claude-code** · la coda di un turno il cui figlio esce mentre siamo staccati arriva
- **claude-code** · la fase 2 della riadozione non ripiega i frame dal vivo arrivati prima del suo replay
- **chat** · una piega non mostra più il corpo aperto per un fotogramma quando parte
- **claude-code** · dopo una riadozione fallita il prossimo riattacco parte dalla fine dello store
- **views** · CI-only reds of #259
- **claude-code** · un invio che arriva mentre la coda di un figlio uscito è in viaggio la aspetta
- **chat** · una piega ripremuta mentre si muove torna indietro da dov'è
- **claude-code** · l'invio aspetta la coda solo quando ce n'è una in viaggio
- **native** · un motore fermato non apre più un turno

### Sotto il cofano
- **openspec** · VERIFICA, T18 e il fix della sonda
- **openspec** · brief T19, la coda del turno e la riadozione
- **chat** · TypedInput al posto di Keystroke, che il controllo dei nomi non conosce
- **openspec** · REPORT T19, la coda del turno e la riadozione sotto scrittura

## 2.2.458 — 2026-10-08

### Correzioni
- **chat** · il log di una riga si apre sotto di lei, come suo contenuto
- **ai-bridge** · il riaggancio delle sessioni vive parte con la connessione, chiunque la apra
- **anim** · con il fuoco in una tab browser nativa gli spinner non si fermano piu'
- **stale-stream** · un soccorso che non puo' agire lo dice, con il motivo
- **providers** · con due proprietari della sessione risponde quello che ha il turno vivo
- **gates** · i quattro cancelli statici che i commit T18 avevano fatto diventare rossi
- **gates** · la citazione nello spec B3 in inglese, come vuole check:comment-language

### Prestazioni
- **browser** · lo stato «lista sopra le pagine» in un modulo suo, fuori dal bundle di avvio

### Sotto il cofano
- **browser** · answerAtCenter, non answerAtCentre: check:identifier-language non conosce la grafia britannica
- **openspec** · REPORT T17, bozza con B1-B3 e le tre risposte; barra del dopo in corso
- **openspec** · REPORT di T15, le perdite d'ordine della suite
- **openspec** · REPORT T17, il modulo frameCover e il bundle; barra del dopo in corso
- **openspec** · VERIFICA, T15 e gli spinner fermi con il fuoco in una tab browser nativa
- **claude-code** · un turno aperto dal figlio da solo arriva anche dopo un distacco
- **openspec** · REPORT T17, barra del dopo e il rosso preesistente di system-notices
- **e2e** · la spec della lista sopra la pagina di una tab browser gira anche in WebKit, il motore che esce
- **openspec** · VERIFICA, T17
- **e2e** · un socket del browser che cade a meta' turno torna al turno intero senza ricaricare
- **e2e** · i .deb dei browser di Playwright da una cache, non dal mirror che si ferma
- **e2e** · la cache dei .deb segue l'immagine del runner e non accumula versioni vecchie
- **openspec** · REPORT T18, la chat in corso si riallinea da sola
- **openspec** · REPORT T18, costo finale del sottoagente della barra

## 2.2.457 — 2026-10-08

### Novità
- **chat** · la riga di un comando apre il suo log lì, ad accordion

### Correzioni
- **server** · i processi esterni arrivati con main dentro le guardie di T5
- **test** · cleanupTestDataDir rimette DATA_DIR, system-notices non legge il DB di born-seen
- **test** · tool-result-clamp riparte dal fondo solo a riga aperta
- **sidecar-smoke** · su Windows uno smoke passato usciva 143 in pulizia
- **native-auth** · il turno legge il Portachiavi senza fermare il loop
- **native-parity** · la radice git della memoria non si chiede più a ogni turno
- **test** · projectSidebarHeights rimette i globali come li ha trovati, non lascia il localStorage finto
- **native-parity** · una scadenza di git non è «non è un repo»
- **test** · una chiave DOM rimessa a undefined è una perdita; la guardia del preload la conta
- **chat** · striscia senza tetto, e la presa di un toggle non perde il pin
- **browser** · sul telefono la lista aperta non sta piu' sotto la pagina di una tab browser
- **claude-code** · un riattacco non ripiega mai due volte lo stesso byte
- **claude-code** · uno stream rimasto indietro si riallinea da solo in pochi secondi

### Sotto il cofano
- **openspec** · REPORT di T14, runBounded nei runner di git
- **openspec** · cloud-quality-pass, traccia T15 per le perdite d'ordine della suite
- **bun** · una versione sola, 1.4.2 in .bun-version, per CI, release e produzione
- **openspec** · cloud-quality-pass, traccia T16 per un turno nativo senza spawn sincroni
- **sidecar** · il server compilato parte davvero su macOS, Windows e Linux
- **openspec** · VERIFICA, come la sessione madre ha controllato ogni consegna cloud
- **e2e** · aggiorna durate shard dal nightly del 2026-10-08 [skip ci]
- **openspec** · _comuni.md, Setup installa anche WebKit (RECAPTURE-01 era la VM)
- **native-parity** · il memo della radice git si prova dalla risposta, anche su Bun 1.3.8
- **openspec** · REPORT T16, turno nativo senza spawn sincroni (barra dopo in corso)
- **openspec** · REPORT T16, barra dopo (gate 0, bundle 0, unit 1 rosso non della traccia)
- **openspec** · VERIFICA, Bun unica, sidecar in CI e T16
- **openspec** · REPORT T13, la chat ferma sopra il fondo in tool-result-clamp
- **openspec** · REPORT T13, il ramo claude/ della sessione
- **chat** · il commento del ResizeObserver non promette piu' un secondo passaggio
- **openspec** · VERIFICA, T13
- **openspec** · brief T17, il banner del bundle sotto l'iframe del browser sul telefono
- **openspec** · brief T18, una chat in corso non resta indietro
- **browser** · la spec della lista sul telefono riapre la lista sopra una pagina gia' davanti

## 2.2.456 — 2026-10-08

### Novità
- **processes** · il log di run_command segue il file su cui il comando redirige lo stdout
- **chat** · GET /api/topics/:id/live-work, ciò che lavora adesso per una chat
- **processes** · il log vuoto dice cosa aspetta e da quando
- **chat** · la striscia sotto la chat mostra ciò che lavora adesso
- **chat-live-work** · la riga di un comando sa se la sua fine sveglia la chat
- **chat** · un comando è una riga sola, nella striscia, con Ferma e la sveglia
- **chat** · le strisce sono la fine del trascritto, e la riga di un comando apre la sua card

### Correzioni
- **model-selector** · hint fuori dal bottone Automatico, banda 44px su phone
- **model-selector** · AC-21/AC-07 rivisti, la lista providers scorre nel pannello stretto
- **model-selector** · commento in inglese per il gate
- **terminal** · rifare i ponti rimasti fuori dalla sessione grafica
- **chat** · il riquadro «Drop files here» si spegne quando il trascinamento finisce altrove
- **processi** · l'avviso di fine comando senza i codici colore del terminale
- **media** · una cartella aperta nel pannello risponde 400, non con l'errore di Bun
- **chat** · la card di un comando finito senza i codici colore anche nelle righe gia' salvate
- **native** · la lingua scelta torna in fondo al contesto a ogni giro
- **chat-live-work** · i cancelli della lingua tornano verdi sui file della change
- **board** · fondere una card ne libera le tab come archiviarla
- **board** · «archivia» sui sottotask parcheggiati ne libera le tab
- **security** · la prova della home non si arrende con HOME=/root
- **test** · reload-gate-migration dice di aver bisogno di sqlite3
- **test** · tre test dicono quando l'ambiente non li permette (root, niente IPv6)
- **test** · i server spawnati dai test si legano a 127.0.0.1 dove manca IPv6
- **board** · il titolo della scheda resta `<MorphText text={task.text} />`
- **e2e** · il server di prova si lega a 127.0.0.1 dove manca IPv6
- **chat** · la prima pagina non antepone righe sopra la copia locale
- **gate** · il cancello di ricarica dice quando e' spento; due test non scambiano la VM per un difetto
- **server** · ogni processo esterno del percorso di una richiesta ha una scadenza vera
- **test** · ai-bridge-loop-freeze non vive del DATA_DIR di un altro file
- **test** · un figlio ucciso e non raccolto non e' vivo (shell-sweep)
- **spawn** · la scadenza manda SIGTERM al gruppo, poi SIGKILL dopo una grazia
- **spawn** · la scadenza limita la RISPOSTA, non il figlio diretto
- **spawn** · all'arresto il server chiude i gruppi che ha lanciato
- **server** · cp -r e push di publish hanno la scadenza lunga; un cp scaduto non lascia mezza copia
- **own-commits** · un git scaduto non e' "verificato fuori"
- **worktree-slim** · il Cancello 2 fallisce chiuso se git non risponde
- **task-diff-file** · un blob troncato dalla scadenza non finisce come risposta completa
- **chat** · un'immagine di un messaggio ha il suo riquadro prima di caricarsi
- **chat** · una riga che cresce in fondo, fuori dallo streaming, resta in fondo nello stesso layout
- **chat** · nomi e un commento del riquadro delle immagini in inglese
- **board** · nomi inglesi in settledRects (cancello identifier-language)
- **board** · Card.tsx torna sotto il tetto di check:bloat
- **chat** · i tipi delle dimensioni delle immagini stanno in shared/, una volta sola
- **board** · l'età della card avanza da sola, con un orologio al minuto per documento
- **board** · le righe larghe del feed prendono i nomi da chi scrive la SELECT
- **chat** · il log dal vivo nella card di un comando senza codici colore
- **chat** · il log dal vivo nella card segue l'ultima riga
- **chat** · il sipario non aspetta un'immagine che ha gia' il suo riquadro
- **chat** · la bolla di chi allega un'immagine ha il riquadro prima dei byte
- **board** · l'età della card segue l'ultimo `updatedAt` anche quando il testo non cambia
- **board** · la proiezione della lista rientra nel tetto di check:bloat
- **chat** · niente generici nelle righe del composer, check:ui-language torna verde
- **e2e** · board-card-choices tiene fermo il reconcile del dispatcher per tutta la scena
- **e2e** · chat-streaming-indicator manda gli stati del lavoro in background nell'ordine in cui li mette
- **gates** · via useEndedSubAgents, export morto dopo le strisce in fondo al trascritto
- **gates** · import statici di pty-bridge-platform.mjs annotati runtime-dep-ok
- **db** · il manifest delle migration porta l'SQL come stringhe, giusto anche su Bun 1.3.8
- **ws** · un ospite riceve message:new senza le dimensioni delle immagini
- **chat** · la fascia di atterraggio sulla riga, non come scroll-padding dello scroller
- **scripts** · lo smoke del sidecar aspetta il log e l'uscita del binario
- **db** · l'SQL del manifest in base64, fuori dagli scanner dei sorgenti
- **ws** · il filtro di D2 sta nel tetto di check:bloat di server/utils.ts
- **test** · niente nome utente nel commento di claude-session-tracker.test.ts
- **spawn** · runBounded dice perché un processo non è partito e tiene il 137 di un segnale
- **test** · il test dei contratti dei runner crea il repo con l'env isolato

### Prestazioni
- **board** · un frame che non sposta card non ridisegna App
- **board** · la board di progetto tiene le righe che non cambiano
- **board** · la scheda mostra il titolo della card al primo frame
- **board** · l'indice topic → task non ridisegna App a ogni frame
- **board** · le card non si ridisegnano tutte a ogni `task:updated`
- **chat** · il log della striscia si carica quando lo si apre
- **gates** · typecheck e lint eseguono i loro pezzi insieme
- **qa-gate** · tipi, lint e cancelli statici in tre corsie
- **chat** · una topic gia' visitata si apre dalla copia locale, senza aspettare il server
- **history** · messages e history con tetto scelgono la finestra su uno scheletro del filo
- **test-unit** · le shard di default sono una per core, da due a quattro
- **server** · web-push si carica alla prima consegna, non al boot
- **server** · @xterm/headless si carica alla prima lettura dello schermo
- **server** · il manifest delle migration embedded si carica solo nel sidecar
- **server** · l'SDK Anthropic si carica alla prima richiesta del provider claude
- **board** · l'anteprima della card si taglia senza un array per carattere
- **board** · durante il drag la card ridisegna solo il guscio ordinabile
- **board** · le righe della lista si leggono come array, non come oggetti larghi
- **board** · durante il drag la colonna ridisegna solo il guscio droppable
- **board** · la collisione del drag legge i rettangoli una volta per scroll
- **board** · la card è il contenitore della sua brina, anche senza freeze
- **board** · il vicino che il varco non sposta non riceve un transform
- **board** · il feed globale non porta i campi che nessun client legge
- **processes** · la vivezza dei pid senza ps sincrono, un giro solo per tutti
- **files** · /api/git/branches con un solo git, non uno per ramo
- **discord** · getconf una volta per processo, non a ogni tentativo

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-10-07 [skip ci]
- The native runtime gets Claude Code's memory: the MEMORY.md index and the per-prompt recall
- chat-live-work, la striscia della chat mostra cio' che lavora adesso
- **openspec** · change cloud-quality-pass, sette tracce per le sessioni cloud
- **e2e** · chat-live-work, i tre scenari filmati su WebKit
- **openspec** · linea di partenza del pilota T0 e tracce aggiornate
- **board** · banco dei render per frame `task:updated`
- bloat: chat.ts registrato a 4301 righe, con le cinque corsie che l'hanno fatto crescere
- **board** · il banco del drag misura anche il tempo di main thread
- **board** · il flusso Task in una sola ripresa, e il banco dei render a notte
- **board** · il banco dei render chiude la finestra a condizione
- **board** · nomi inglesi nella spec del flusso Task
- **board** · gli id disegnati si leggono da `idsKey`
- **T5** · REPORT della traccia server (percorso caldo)
- **openspec** · cloud-quality-pass, commenti in inglese come vuole il repo
- **cloud-quality-pass** · REPORT della traccia T1
- **qa-gate** · le corsie restano sicure, e un cancello misurato si riferisce sempre
- **openspec** · baseline senza il percorso home del runner CI
- **spec** · GIT-DEADLINE-01 con SIGTERM + grazia, risposta completa, arresto e copie
- Revert "perf(board): la board di progetto tiene le righe che non cambiano"
- **T5** · REPORT con le correzioni del revisore
- **files** · la ricerca ha un solo timer, quello di spawnBounded
- **topics** · la finestra dei messaggi riusa restoreToolCallsFromBlocks di utils
- **spawn-scan** · la scansione legge le opzioni della chiamata, non le parole intorno
- **T5** · REPORT con il secondo giro di revisione
- **openspec** · REPORT di T3 (avvio e bundle)
- **board** · la card coi tentativi finiti può essere già parcheggiata
- **cloud-quality-pass** · REPORT della traccia T2
- **openspec** · cloud-quality-pass, verifica V2 di T2 e regole comuni
- **openspec** · cloud-quality-pass, tracce T7-T10 sulla base integrata
- **server** · i git di bounded-spawn.test passano l'ambiente isolato
- **cloud-quality-pass** · REPORT T6, i 44 cancelli e i numeri della barra
- **board** · l'età di una card ferma resta indietro dopo T2 (rosso voluto)
- **board** · i campi propri della card seguono il loro frame, prima e dopo T2
- **board** · banco dei render per mossa durante il drag
- **board** · l'indice topic → task segue la vita del topic, prima e dopo T2
- **cloud-quality-pass** · REPORT della verifica V2 di T2
- **openspec** · cloud-quality-pass, traccia T2b per il difetto D1 di V2
- **openspec** · REPORT di T10, il feed della board
- **board** · l'età della card ferma deve avanzare col tempo, con e senza frame
- **openspec** · traccia T10b, il feed giusto anche su Bun 1.3.8
- **cloud-quality-pass** · gli hash del REPORT di T2 puntano ai commit del ramo
- **chat-strips-in-transcript** · le strisce in fondo al trascritto, la riga apre la sua card
- **openspec** · REPORT T7, immagini con il loro riquadro
- **server** · la fixture d'arresto mette l'handler di SIGTERM prima di stampare il pid
- **board** · il contratto del reflow trascina sopra un vicino che si sposta davvero
- **openspec** · REPORT T9, il loop del server senza spawn sincroni
- **openspec** · traccia T7b, il sipario non aspetta un'immagine che ha gia' il riquadro
- **openspec** · regole comuni, il codice server si prova anche su Bun 1.3.8
- **openspec** · REPORT T7, barra finale e il flaky preesistente
- **openspec** · CHAT-MEDIA-BOX-01, il sipario e la bolla di chi allega
- **cloud-quality-pass** · REPORT di T2b, l'età della card avanza da sola
- **cloud-quality-pass** · REPORT di T2b, costo vero del sottoagente Haiku
- **openspec** · REPORT T7b, bozza (barra finale in corso)
- **board** · due aggiornamenti nello stesso «ora», poi lo scatto: l'età conta dal secondo
- **openspec** · REPORT T8, drag della board
- **cloud-quality-pass** · REPORT di T2b con il difetto D2, il fix e i numeri nuovi
- **openspec** · REPORT T7b, barra finale e consegna
- **openspec** · REPORT di T10b, il feed giusto anche su Bun 1.3.8
- **openspec** · cloud-quality-pass, traccia T11 per i test instabili ricorrenti
- **gates** · commenti in inglese, nomi interi e @covers, i tre controlli di nuovo verdi
- **openspec** · REPORT di T11, i test instabili ricorrenti
- **v3** · due test rossi che provano i difetti dell'integrazione
- **openspec** · cloud-quality-pass, traccia T12 per i difetti D1 e D2 di V3
- **chat-strips** · la base si legge a vista ferma, e il lettore sta a meta' storia
- **chat-strips** · il lettore sale un colpo alla volta, finche' non e' sopra i 600 px
- **openspec** · REPORT di T12, i difetti D1 e D2 di V3 e il sospetto della chat
- **openspec** · REPORT di T12, dove sono le prove
- **openspec** · cloud-quality-pass, traccia T13 per la chat che in CI non si ferma in fondo
- **openspec** · cloud-quality-pass, traccia T14 per adottare runBounded nei wrapper di git
- **server** · fissa gli esiti dei runner di git prima che passino a runBounded
- **own-commits** · defaultRunGit lancia git con runBounded
- **task-automerge** · defaultRunGit e runRepoScript lanciano con runBounded
- **branch-inventory** · il runner di default lancia git con runBounded
- **branch-status** · gitExit, gitOut e commitIsAncestor lanciano con runBounded
- **routes/tasks** · runGitCap e il deploy confermato lanciano con runBounded

## 2.2.455 — 2026-10-06

### Novità
- **model-selector** · one vertical list instead of side-by-side columns

### Correzioni
- **model-selector** · one-line band and hidden hint on desktop compact

## 2.2.454 — 2026-10-06

### Sotto il cofano
- Applica il feedback mobile-chrome: reveal-on-scroll, foglio a due piani, Cerca nel design system, attesa viva, matita
- Aggiungi requisiti MOBILE-CHROME-07..12 e spec e2e del feedback mobile-chrome
- Registra la matita nel rail dei menu right-click
- Traduci commenti e nomi in inglese nel feedback mobile-chrome
- Ripara le 4 mobili rotte dal foglio a due piani e dall'header overlay (A1)

## 2.2.453 — 2026-10-06

### Sotto il cofano
- Accetta advisory sharp/librsvg CVE-2026-96889 in baseline
- newtab-arc: aggiungi classifica e modello sezioni puri con unit test
- newtab-arc: estrai la riga suggerimento condivisa con la tab sheet
- newtab-arc: campo con focus, suggerimenti e nota nella scheda nuova
- newtab-arc: requisiti NEWTAB-ARC-01..04 e spec e2e
- Sistema lingua: NEW_TAB_* inglesi, fixture example.it nella spec
- Inoltra Esc dalla new-tab alla sheet, exit ghost, guardia document
- Alza i monogrammi favicon al minimo di leggibilita 11px

## 2.2.452 — 2026-10-06

### Novità
- **providers** · Muse di primo livello in Topics (chat, task, settings, PTY)

### Correzioni
- **knip** · registra scripts/smoke-muse-provider.ts come entry
- **muse** · nomi inglesi per il gate + warn quando manca il login
- **e2e** · isola XDG_CONFIG_HOME/XDG_DATA_HOME nel banco di test
- **i18n** · commento XDG in inglese per il gate

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-10-06 [skip ci]
- **openspec** · archivia change muse-provider, promuove specs/muse

## 2.2.451 — 2026-10-06

### Sotto il cofano
- La board sul telefono: barra che non scorre, ricerca e controlli a 44 col dito, spazio misurato sotto l'ultima card, chip leggibili nel tema chiaro
- Commenti e nomi in inglese, la misura sotto l'ultima card scritta sulla riga senza ridisegnare la board
- Sostituisci sleep fissi con attese a condizione nella spec board-mobile

## 2.2.449 — 2026-10-06

### Correzioni
- **ci** · main verde dopo push 37bd4f42e
- **e2e** · usa testid tab-sheet dopo rename tab-menu
- **ci** · @covers PROMPT-02 (sblocca gates PR)

### Sotto il cofano
- Registra la crescita di claude-session-tracker.ts nella tornata di #234 e #236
- L'istantanea del server e il layout iniziale non riaprono le chat dei sotto-agenti
- Sotto-agenti piegati e muti finché la persona non li apre: accordion chiuso sotto la chat padre, niente notifiche dai figli alla fonte
- Un sotto-agente che ha finito il turno si archivia da solo, salvo che la persona l'abbia aperto
- Mostra come server della chat un dev server avviato con Bash in background, non come lavoro in corso
- Togli le porte vecchie del visto e i frame unread:* e notification:* (6.2)
- Archivia notifications-redesign: spunta 2.1, 6.1, 6.2, 6.3 e ripara claude-sessions
- Porta dal vivo in Cronologia anche le righe che nessuna transizione scrive
- **e2e** · aggiorna durate shard dal nightly del 2026-10-05 [skip ci]
- ignora output/ di build, aggiunge openspec/config.yaml
- **security** · accetta 7 advisory in baseline 2026-10-06
- Fai girare spawn_agent sul motore di Topics come chat figlia, la CLI solo su richiesta
- Traduci in inglese i commenti nuovi dei sotto-agenti nativi
- Togli il re-export inutilizzato di MAX_AGENT_DEPTH dal runtime dei sotto-agenti
- Il test dello spawn nativo aspetta il primo turno invece di correre contro la route asincrona
- Registra nella baseline di check:bloat la crescita dei tre file del motore nativo toccati dai sotto-agenti
- Gli e2e SUBSTRIP-01c ed 01e confermano il dialogo SUBAGENT-20 prima di chiudere un sotto-agente vivo
- I sotto-agenti nativi non perdono più risultati: migrazione, profondità 2 e riavvio
- Un sotto-agente messo davanti in una finestra sveglia conta come aperto, e resta scritto nella sua riga
- L'intestazione chiusa dei sotto-agenti mostra un punto ambra quando uno di loro aspetta la persona
- La proposta subagent-nativi non è più una bozza e porta la migrazione dentro lo scope
- Nomi in inglese per check:identifier-language, @covers sui due test nuovi e spec allineata alla review
- Riaprire una chat passa da reopenTopicFully: flag, segni in ui_state e fatto del ritiro insieme
- Un sotto-agente conta come aperto solo se la persona lo tiene davanti per la soglia del seen
- Un figlio nativo in mezzo all'albero si chiude, si ferma e si riprende senza esiti persi o falsi
- Nomi in inglese nel test dell'albero dei sotto-agenti (check:identifier-language)
- Un turno = un esito, un figlio fermato non si risveglia, niente lost falso al boot; lo Stop scende tutto l'albero
- «Invia subito» ferma solo il turno del padre: i sotto-agenti continuano
- Un sotto-agente conta come aperto solo se la persona l'ha messo davanti: niente più regola del primo frame
- argomenti di spawn condivisi in native-subagents, terminal.ts più magro, baseline riallineata
- Sotto-agenti nativi: ogni turno ha un nome, un esito per turno, lo Stop marca l'albero prima di attendere
- la scelta di un sotto-agente resta armata finché la persona non guarda altro
- Spec subagent-nativi: nome del turno, un esito dello Stop, ripresa a mano, limite macOS 13.3
- Sotto-agenti nativi: un solo turno aperto per chat, chiuso da qualunque fine
- Modifica e rigenera rifiutate nella chat di un sotto-agente
- Spec subagent-nativi: turno aperto unico, esito dalla causa, spegnimento non è un esito
- Sotto-agenti nativi: solo il padre o una persona muovono la chat del figlio, un turno sospeso ha un solo esito
- Spec subagent-nativi: agenti fuori dalla chat del figlio, turno sospeso con un esito, tetto di giri come due esiti
- Test review 6: import dinamici destrutturati, native-subagents non e' piu' opaco per knip
- Sotto-agenti nativi: un turno esiste solo se la chat l'ha aperto
- Spec subagent-nativi: turno solo se aperto, niente comandi slash nella chat del figlio, rifiuto della ripresa come failed, Stop su turno sospeso

## 2.2.448 — 2026-10-04

### Sotto il cofano
- Pannello chiuso prima della sua riga: la riga nasce chiusa, non sul pannello
- Annida i sotto-agenti nativi sotto la chat padre nella sidebar, mai come chat a sé né come scheda
- Traduci in inglese i commenti nuovi dei commit locali e traccia il goal che aspetta un sottoagente
- Isola lo stato di browser-close-keeps-session, ora che resolveStateDir rifiuta il repo sotto test
- Un sotto-agente non apre una scheda: né quando nasce né al ripristino del layout
- Cancella la card che git-rows-one-shape e chat-changed-files-task-range lasciano in review
- Mostra le regole globali dell'hub nell'ispettore anche senza progetto
- Rendi asincroni tutti gli hook Topics tranne SessionEnd, e rimettili in ordine sul server
- Chiedi conferma prima di fermare un sotto-agente al lavoro avviato da un'altra sessione
- Lascia partire il trascinamento delle tab: il fuoco portato dalla pressione si toglie a fine gesto
- Togli data-pane-id dalle schede della finestrella del browser
- Fai chiudere all'Esc solo il foglio della tab, non il cassetto che c'e' sotto
- Apri l'elenco dei download dal foglio senza sfrattare il foglio
- Copia l'indirizzo del documento, non quello del trasporto
- Porta al foglio della tab le spec rimaste sul menu a tendina
- Cancella la card in review che git-rows-one-shape lasciava sulla board
- Apri il diff della chat dentro la striscia, con il pannello unico della board
- Prova su WebKit la striscia che apre il diff della chat e porta alla card
- Porta CHAT-CHANGES-01 e CHGSET-01..04 nella spec della chat e spunta tasks.md con le prove
- Chiudi il tool quando il PostToolUse arriva dopo il suo PreToolUse ma timbrato prima
- Mostra «in corso» un topic che aspetta il suo lavoro in background, e tieni a parte solo il server acceso
- Rileggi il diff della striscia a ogni apertura e a ogni fine turno
- Misura la striscia aperta nella guardia di usabilita' e porta a soglia i suoi bersagli
- Riconosci il chevron del progetto anche quando axe lo nomina per classi
- Chiudi il turno di un terminale che va a riposo senza Stop
- Passa l'identità git inline nei repo di prova della striscia: in CI non c'è una config globale
- Chiudi al caricamento le schede dei sotto-agenti che il layout salvato riapriva

## 2.2.447 — 2026-10-04

### Sotto il cofano
- Apri il foglio della tab dal tasto destro, a due livelli
- Misura il foglio della tab nella guardia di usabilita'
- Un figlio nato sulla CLI, richiamato dopo lo stop, riparte sul motore di Topics col suo lavoro come contesto
- Domanda arrivata prima della sua riga: il form si apre lo stesso nella finestra mittente
- Correggi il foglio della tab: indirizzo senza chrome, testata con un livello aperto, pressione dentro il foglio, Chiudi le altre sul telefono
- Copia l'indirizzo intero dal foglio della tab: a schermo resta abbreviato
- Chiudi la scheda di un sotto-agente finito nel progetto, e togli i figli ritirati dalla lista dei parcheggiati
- Registra l'approvazione di changeset-chat-strip (ok alle quattro scelte consigliate)
- Registra la scelta del proprietario: il browser remoto delle pane resta su Chromium
- A project created by name is born next to the user's projects, not in the agent workspace
- Topics reads the shared rules and skills from the ~/.agents hub, and its global memory is retired
- Archive the contesto-dall-hub change: shipped
- A test process can no longer write the live state through any module, not only createAppContext
- Non spingere il goal mentre un sottoagente lavora per la chat
- TILE-15 misura cio' che aggiungono le sue card, non il totale del server

## 2.2.446 — 2026-10-04

### Sotto il cofano
- NH-01 controlla che la riga non faccia salire il numero, non che il server sia vuoto
- Domanda in coda dietro un'altra chiamata: il form resta nella finestra da cui si è scritto
- Registra global-setup.ts nella baseline di check:bloat: +21 righe per WebKit nel server isolato
- Fai funzionare l'indietro delle tab browser: frame che segue l'indirizzo e frecce native accese
- Fai tornare l'indietro della tab sulla pagina lasciata da un link nel frame, senza voci nella cronologia dell'app
- Registra il si' di Attilio alla change tab-menu-unico (04/10 19:05)
- Accendi indietro e avanti della pane in streaming solo se c'è una pagina dove andare
- Proponi i sotto-agenti sul motore di Topics (subagent-nativi, approvata)
- Registra runtime e chat del sotto-agente, profondita' massima 2
- Fai girare spawn_agent sul motore di Topics come chat figlia, la CLI solo su richiesta
- Manda le frecce della pane anche dalla pagina d'errore del server
- Porta a text-mini l'etichetta della coda: #225 ha ritirato text-micro mentre #228 la usava
- Porta in inglese il commento italiano di tool-live-tail-reopen
- NOTIF-ONE misura cio' che accendono le sue chat, non il totale del server

## 2.2.445 — 2026-10-04

### Sotto il cofano
- Metti la direttiva di lingua nel prompt di sistema del runtime nativo
- Porta la coda viva anche nella storia e non dire «nessun output finora»
- Togli i furti delle aree proiettate e porta i comandi della tab a 24
- Chiudi i tre buchi della guardia di usabilità
- Proponi tab-menu-unico: il tasto destro apre la tab espansa, a due livelli
- Escludi le tab dell'editor dal foglio e tieni il cancello di Chiudi

## 2.2.444 — 2026-10-04

### Sotto il cofano
- Proponi changeset-chat-strip: il pannello unico nella striscia della chat
- Aggiungi il test di CHGSET-01 a T4 e correggi i riferimenti revs nel design
- Fai seguire alla lingua auto la persona, non gli avvisi di Topics
- Apri come finestra vera i popup con dimensioni, così il login Google arriva alla pagina
- Mostra in chat i retry dell'API che fa la CLI
- Accetta il dialogo di fiducia della cartella prima di seminare un sottoagente
- Segui il transcript vero quando SessionStart dichiara un path che non esiste
- Fai sopravvivere ai riavvii le chat sul motore interno, invece di rinviare il riavvio
- Scatta la foto dell'anteprima con WebKit, non con Chromium (tornata 5)
- Carica il registro dei processi quando serve, non all'import del modulo
- Libera la pane di progetto quando un altro dispositivo riporta la pagina nella finestra
- Porta in inglese i commenti nuovi dei sei fix e dichiara la copertura della ripresa
- Parcheggia il piano dei nodi cloud: VPS come nodi di Topics per il lavoro pesante
- Isola DATA_DIR in topics.streaming.test.ts
- Libera la pane anche sul dispositivo che torna dopo il ritorno, e scrivi la finestra prima del progetto
- Rinumera i requisiti del piano cloud dopo KANBAN-95 della PR #219
- Porta lo stesso tool call su SSE e WS, tieni la coda viva nel catchup, non ritimbrare al replay
- Rendi la X del banner di aggiornamento un bersaglio vero
- Porta bersagli, testo e contrasto alla soglia nelle radici condivise
- Aggiungi la guardia di usabilità: bersagli, testo e contrasto misurati
- Allinea shutdown-wiring al contratto nuovo: una chat senza reattach sopravvive al riavvio
- Banco e2e: API Anthropic finta per il motore nativo, senza Keychain né proxy ereditato
- Motore nativo: mostra in coda la chiamata non partita, il comando mentre si scrive, rispetta il timeout della shell
- Non spingere il goal mentre un sottoagente lavora per la chat

## 2.2.442 — 2026-10-04

### Sotto il cofano
- Archivia browser-della-topic, senza lo scenario della toolbar dei download
- Archivia sidebar-menu-settings
- Ridefinisci B3 di mac-usabile-sotto-carico su soglie assolute misurate dal 27/09
- Spunta la barra del selettore del modello: le quattro e2e passano in CI
- Passa gli hook di Topics solo alle sessioni Claude che lancia Topics
- Fissa la finestra di riferimento di B3 e riapri la barra rossa
- Lascia stare gli hook dell'utente in una cartella claude-hooks/ e tieni i test fuori dalla home vera
- Archivia model-selector con le due change da cui dipende
- Destruttura l'import del db nel test dello spawn: knip lo vedeva opaco
- Togli il tool Agent nativo dalle chat e dalle card: la delega passa da spawn_agent
- Mostra la risposta data a una domanda anche a riga chiusa
- **e2e** · aggiorna durate shard dal nightly del 2026-10-04 [skip ci]
- Togli anche Workflow dalle chat e lascia invariato il prompt delle pane terminale
- Tieni Workflow nelle chat: parte solo su richiesta della persona
- Togli Workflow anche dalle chat: lo sceglie da solo
- Tieni la risposta in vista anche nel turno piegato e su un pannello stretto
- Dichiara chi copre AICTRL-03 e AICTRL-04, entrati con l'archivio
- Scrivi ASK-12 e dichiara chi lo copre

## 2.2.441 — 2026-10-04

### Sotto il cofano
- Tieni dentro la finestra i pannelli di Menu che non stanno da nessuna parte, e misura AC-08 sul pannello vero

## 2.2.440 — 2026-10-04

### Sotto il cofano
- Manda il frame di attenzione quando un compito cambia tipo o nome, così la riga dice Monitor appena la CLI lo riconosce
- Riscrivi la mappa dei compiti di una chat a ogni avvio e fine di un run_command, e nomina sulla riga anche i comandi che non svegliano nessuno
- Riscrivi seen-on-any-focus sul server vero: turni dalla rotta della chat e dagli hook, visto dal frame focus
- Adatta alle righe per stato acceso le spec che contavano sulle chat seminate con non-letti, e metti in scena il tier background della cartella
- Spunta 5.5 e scrivi in design.md gli scostamenti trovati dalla CI della PR
- Correggi i quattro difetti della verifica del selettore del modello
- Prendi ProviderStatus dai tipi condivisi invece di ridichiararlo nel modello dei provider

## 2.2.439 — 2026-10-04

### Sotto il cofano
- Fai seguire alla lingua auto la persona, non gli avvisi di Topics
- Apri come finestra vera i popup con dimensioni, così il login Google arriva alla pagina
- Leggi lo stato di attenzione dal server in ogni superficie del client e apri «Da guardare» (3.1-3.8, 4.1-4.4)
- Togli dal server le esportazioni rimaste senza lettore e il predicato del turno pulito ora a una voce sola
- Fai scrivere il Dock solo alla finestra principale e aggiungi ⇧⌘I per «Da guardare» (4.5, 4.6)
- Porta i cancelli statici a verde per la meta' client delle notifiche
- Spunta i task client di notifications-redesign e scrivi dove il codice si scosta
- Correggi due righe dello scostamento client in design.md
- Mostra in chat i retry dell'API che fa la CLI
- Accetta il dialogo di fiducia della cartella prima di seminare un sottoagente
- Segui il transcript vero quando SessionStart dichiara un path che non esiste
- Correggi quattro difetti visti dagli e2e delle notifiche: glifo grigio del terminale in attesa, fuoco della inbox, colonna dei tempi, «Attende: other»
- Scrivi gli e2e dello stato di attenzione sul server di test vero (5.1-5.4, 5.6)
- Riscrivi sul contratto nuovo gli e2e che iniettavano i segni delle notifiche (5.5, prima parte)
- Rivedi il design dei pannelli del modello: un asse solo, l'azienda, a ogni livello
- Fai sopravvivere ai riavvii le chat sul motore interno, invece di rinviare il riavvio
- Fai dire «sta per riprendere» al risveglio in coda, sulla riga del background e sul glifo
- Riscrivi sul contratto nuovo il resto degli e2e delle notifiche (5.5, seconda parte) e aggiungi le schermate alle spec nuove
- Spunta la sezione 5 di notifications-redesign, scrivi gli scostamenti degli e2e e aggiungi le prove visive
- Porta in inglese nomi e commenti nuovi delle spec di attenzione e fissa il debito sceso
- Annota i rossi del PC che esistono già sul merge-base
- Raggruppa il selettore del modello per azienda, senza «Altri»
- Chiudi le tornate 2, 3 e 5 di mac-usabile-sotto-carico coi dati del 04/10
- Fai mordere i test del browser nativo: generici annidati, B che risponde prima, adozione e chiusura in volo
- Spunta in openspec il lavoro gia' su main: finestra del browser della topic, arbitro del viewport, profili dei sottoagenti, quota delle opzioni consigliate
- Dai a KANBAN-90 i suoi tre scenari e chiudi il recinto che spezzava la spec della board
- Manda con keepalive il DELETE del terminale e misura il menu contestuale senza strizzarlo
- Riscrivi CMDUI-09 sulla forma che main manda davvero alla CLI e legalo ai suoi due test
- Archivia board-comments-answer-first
- Archivia chat-inline-command-run
- Archivia db-maintenance
- Archivia subagent-tool-standard
- Archivia commands-ui
- Rendi asincroni gli hook Topics di UserPromptSubmit, Stop e Notification
- Riconosci dopo un riavvio la domanda ancora aperta e chiudi le attese che non tornano
- Lascia al lavoro senza epoca ogni turno il cui avviso promette la ripresa
- Spegni lo step che bindTopic tira fuori da review o dal parcheggio
- Allega le clip del browser della topic e del segno di apertura, e spunta le due righe di prova
- Fai contare alla tab board e alla riga Board le card accese, non la colonna review
- Fai leggere il tier al progetto e al menu degli agenti per un terminale in background
- Sostituisci per intero lo store all'attention:init e ritira il visto che il server non ha preso
- Scrivi in design.md gli scostamenti delle correzioni del giro 1 di review
- Archivia chat-browser-open-marker
- Lega CHAT-BROWSER-03 e TOPIC-COLOR-01 ai test che li provano gia'
- Rendi browser_linux::raise un no-op e dichiara il buco webkitgtk con la misura
- Fai scadere il wake in coda quando un turno finisce senza aprirlo, e rileggi lo stato a quell'istante
- Tieni spento il topic di un agente di board anche nei turni che la board non ha mandato
- Apri «Provider e chiavi» dentro il selettore del modello, una scheda per provider
- Rileggi al riavvio il comando ancora dovuto e il piano da approvare, invece di chiuderli
- Conta nel Dock, nella tray e nella inbox solo i terminali che stanno nel roster
- Di' al server che la finestra è davanti alla persona solo quando ha davvero il fuoco
- Spegni nello stato di attenzione la chat del tentativo potato, e non scrivere il Dock prima di attention:init
- Scrivi in design.md e tasks.md gli scostamenti delle correzioni del giro 2 di review
- Accendi touch-action pan-y solo sulle righe con lo swipe, e porta in inglese nomi e commenti dei test nuovi
- Spunta il raise di WebKitGTK (PR #208) e la card della striscia delle modifiche
- Archivia la change single-changeset-diff-panel
- Tieni l'hook Topics nel matcher jolly e non toccare i matcher altrui
- Rigenera il manifest delle migration dopo l'unione di main, in ordine di versione
- Copri con le e2e i criteri della revisione del selettore e correggi ciò che hanno trovato
- Tieni fermo il selettore mentre si cerca e tornando da «Provider e chiavi»

## 2.2.438 — 2026-10-03

### Sotto il cofano
- Scrivi i test rossi del client per notifications-redesign (1.6, 1.10, 1.13)

## 2.2.437 — 2026-10-03

### Sotto il cofano
- Proponi uno stato di attenzione solo, sul server, per le notifiche (notifications-redesign)
- Chiudi i 18 buchi della proposta notifiche (notifications-redesign)
- Accorcia il Da decidere della proposta notifiche a una riga leggibile per scelta
- Riporta la richiesta delle notifiche con le parole esatte
- Registra il si' alla change notifications-redesign
- Non adottare alla cieca una vista lasciata durante un pop-out
- Scrivi i test rossi del server per notifications-redesign (1.1-1.5, 1.7-1.9, 1.11, 1.12)
- Non chiedere l'indirizzo a WebKitGTK quando una vista viva viene ripresa
- Aggiungi la tabella subject_attention con il suo test sul DB sintetico (2.1)
- Componi lo stato di attenzione sul server: compose, store, porta del visto, avvisi di sistema (2.2, 2.3, 2.6-2.9)
- Collega lo store di attenzione a chat, sessioni, card, terminali e avvio (2.4, 2.5, 2.10-2.12)
- Spunta i task server di notifications-redesign e scrivi dove il codice si scosta

## 2.2.436 — 2026-10-03

### Sotto il cofano
- Dichiara la strada del modello su chip e fascia, non sul turno (MSEL-06, AICTRL-01)
- Aggiungi la colonna della chiave d'invio sulla riga della persona, una sola riga per chiave e sessione
- Scrivi la chiave d'invio sulla riga della persona e rifiuta il doppione anche dopo un riavvio
- Riconosci la propria bolla e il messaggio in coda per chiave nella storia, non per le parole
- Rinomina una variabile del test della migration che il controllo dei nomi non riconosce
- Rendi costante la lista dei gestori nel test della chiave d'invio
- Non ricaricare una vista browser viva quando qualcuno la riapre
- Prova che il rinvio a turno ancora aperto riceve duplicate_message e non stream_in_flight

## 2.2.434 — 2026-10-03

### Sotto il cofano
- Tieni un messaggio forse già salvato sotto la sua chiave, da solo, e chiudi lo Stop per id
- Aspettati il gruppo del menu «/» nell'elenco delle skill
- Metti prima della propria bolla la riga scritta prima della propria, e dai un nome alla risposta di modifica e rigenera

## 2.2.433 — 2026-10-03

### Sotto il cofano
- Fai arrivare alla pane la riga scritta accanto al proprio turno
- Scarta solo l'eco del messaggio mandato da questa finestra, non ogni riga utente del suo stream
- Togli le bolle di un invio rifiutato per id e riconosci la propria eco solo dalla chiave
- Dai a «Cerca» sul telefono il box e l'incasso dei comandi della riga
- Conta gli appuntati dal topic, non dalle righe caricate, e carica quelli più vecchi quando si apre la lista
- Porta il fuoco dentro il cursore di /effort e l'ispettore di /context
- Offri /fork solo dove il server sa biforcare la chat
- Non chiedere due volte la stessa pagina di /resume su un doppio clic
- Riconosci la bolla del proprio messaggio dalla chiave, su ogni uscita dell'invio
- Alza le soglie del bundle alla misura della tornata 3b
- Guarda l'entrata del menu «/» sul suo pannello, non sulla lista che contiene

## 2.2.432 — 2026-10-03

### Sotto il cofano
- Nomina il motore che non compatta anche quando non è collegato qui
- Fai vincere la chiusura arrivata mentre browser_open era in volo
- Ricontrolla il registro delle viste nel momento in cui la pane la adotta
- Scrivi in inglese il commento della tabella delle etichette dei provider
- Scrivi sulla riga di una corsa che e' viva a ogni giro, anche quando non stampa
- Prova che chiudere una tab terminale manda la DELETE della sua sessione
- Manda la DELETE di un terminale chiuso col conto alla rovescia anche quando la pagina esce con un solo evento
- Fai giudicare a chip, fascia e server lo stesso bersaglio per una chat in Automatico con un modello fissato
- Abbona la card allo snapshot dei provider per «· via Topics»
- Togli la route di SUBSTRIP-01i aspettando gli handler in volo
- Togli le bolle di un invio rifiutato per id e riconosci la propria eco solo dalla chiave
- Ferma a fine file il ciclo di rilevazione che processes.stop-fresh-tree avvia
- Togli da questa PR l'eco riconosciuta per chiave (annulla 1c0deb26a e 819a02585)

## 2.2.431 — 2026-10-03

### Sotto il cofano
- Di' «nessuna cartella di progetto» a /rewind solo quando la rotta risponde no_project
- Togli l'intestazione morta di ChatPanel, con il CommandMenu e il trascinamento che serviva solo a lei
- Aggiungi a settings-homes i casi a 390 px di Strumenti e Calendario come fogli dal basso
- Togli canPopOut e useSpawnedBrowser rimasti senza uso, registra la crescita di api.ts e ChatInput.tsx e dichiara cosa copre il test del cron
- Apri il menu della tessera del calendario col menu contestuale nel caso a 390 px
- Allinea PALETTE-04 alla palette senza la pill Impostazioni
- Mostra il colore scelto per un topic come un punto sulla riga in sidebar e sulla sua tab
- Consegna il contesto accanto a un'invocazione di skill invece di metterlo davanti
- Fai precedere /compact da un turno nel test della catena di compattazione
- Scrivi in inglese il commento di PALETTE-04 sulla pill delle impostazioni
- Annota nella baseline del bundle che l'integrazione resta nel 2% senza alzare niente
- Prova il contesto di una skill dalla route alla sessione ripristinata
- Metti il punto colore nella casella che la riga riserva gia', senza spostare il nome
- Prova in ROWALIGN-03 che il punto colore non sposta il nome di una chat
- Mostra il colore scelto anche sulla tessera fissata e sul telefono, e rendi «nessun colore» uno stato
- Riconosci una skill dalla lista di comandi della CLI, non solo dal disco
- Riporta i nomi in inglese e chat.ts sotto il suo tetto di righe
- Apri pannello e menu da /mcp e /config solo a vuoto e solo su Claude Code
- Allinea ai nomi nuovi il tooltip della lingua della board, il provider mancante e il commento di SETHOME-01k
- Fai girare solo su macOS i casi del Portachiavi del rinnovo non salvato, come gli altri test del Portachiavi
- **e2e** · aggiorna durate shard dal nightly del 2026-10-03 [skip ci]
- Registra il si' alla change find-in-page
- Registra il si' alla change model-selector
- Registra il si' alla change commands-ui
- Manda i turni del motore all'indirizzo di Claude Code, letto da ANTHROPIC_BASE_URL e da settings.json
- Togli da PanelGrid il trascinamento fuori finestra rimasto senza chi lo accende
- Nel foglio dal basso i livelli del menu si aprono solo con un clic, mai al passaggio
- Rendi il finto CLI delle e2e installabile anche su Windows
- /usage e /cost aprono i provider, e un pannello aperto da un comando scritto rende il fuoco al campo
- Apri le impostazioni della chat dalla voce col nome che ha su main nella spec del colore
- Leggi «Esegui in Topics» da una funzione sola: acceso per le chat mai toccate, diretto e dichiarato dove il motore non arriva
- Cerca dentro una conversazione sul server, uscite degli strumenti comprese
- Fai di ⌘F la ricerca nella pane a fuoco, con una barra sola
- Cerca nella chat intera e apri la sezione dove sta il risultato
- Registra un cercatore nel browser, nel terminale, nei file e nella board
- Prova la ricerca nella pane da tastiera e aggiorna i contratti di ⌘F
- Prova la ricerca nel browser condiviso e scrivi gli scostamenti dal design
- Porta nello snapshot finestre e metadati dei modelli dal catalogo del provider, e l'azienda dal prefisso dell'id
- Sostituisci i selettori del modello con uno solo: tutte le aziende in una vista, ricerca, fascia «Esegui in Topics»
- Prova che ogni lettore della preferenza dia la stessa strada, e chiudi l'elenco dei file che la leggono
- Prova il selettore unico end-to-end e porta le spec dei picker sul pannello a una vista
- Scrivi in inglese i commenti e i nomi nuovi della ricerca nella pane
- Aggiorna i riflessi dei ref in un effetto, non durante il render
- Allinea commenti, nomi e titoli dei test ai cancelli statici, e registra la crescita del dizionario inglese
- Mostra sul grilletto l'etichetta del catalogo, carica il corpo del selettore con import relativi, e traccia il percorso della tastiera nella prova
- Non far riprendere il fuoco alla ricerca dopo che si è entrati nella lista
- Rendi il fuoco al grilletto dopo una scelta nel selettore
- Togli il fuoco invece di cliccare sotto la barra della pane negli e2e della ricerca
- Fotografa il foglio del telefono prima di scorrerlo
- Tieni fuori dall'entry il catalogo del selettore: il completamento di /model sta in un modulo piccolo
- Porta a 44 px sul tocco i grilletti del selettore nelle impostazioni
- Dai al progetto di prova della ricerca una cartella sua a ogni giro
- Tieni sotto i tetti di dimensione i file toccati dalla ricerca nella pane
- Aggiungi le schermate e il video del selettore unico, e aggiorna lo stato dei task
- Porta «Cerca» sul telefono e ⌘F sulla pane dell'ultimo clic
- Alza il tetto del bundle iniziale per la ricerca nella pane, col perché scritto
- Metti il cursore nella barra nello stesso giro che la mostra
- Fai arrivare alla pane la riga scritta accanto al proprio turno
- Chiedi conferma anche per i comandi lanciati da find -exec, su -c e watch
- Fai mordere i test sul punto di chiusura del terminale e sugli errori del pannello condivisione
- Fai arrivare al PC tutti i lotti della sincronizzazione di topwin, non solo il primo
- Chiudi un comando muto perso col server all'ultima ora in cui era vivo, non alla sua partenza
- Chiudi i turni lasciati aperti da chat.killed-turn prima di chiuderne il database
- Ridipingi il risultato corrente della chat nello stesso giro del contatore
- Aggiungi le schermate e i video della ricerca nella pane
- Installa il CLI finto di cinque spec col helper portabile invece di command -v bun
- Togli il trascinamento fra finestre rimasto senza mittente e correggi i commenti che lo davano vivo
- Costruisci i comandi per la chat aperta: menu «/» in tre gruppi, /resume, scheda della risposta, settimana del piano, appunti visibili
- Col motore nativo assente la card parte diretta anche nel test del catalogo in scoperta
- Prova la risposta di un comando col CLI finto e porta i cancelli statici a verde
- Conta i cataloghi della ricerca nella pane fra le traduzioni e riscrivi in inglese i due commenti sul pulsante del telefono
- Fai rispondere al CLI finto con l'ultima riga del messaggio e filtra il menu con un prefisso che nessuna skill ha
- Rileggi l'elenco dei comandi all'apertura del menu: il gruppo del motore arriva col primo turno
- Dai al segno dei comandi noti la lettura per il rendering statico
- A test process can no longer write the live state through any module, not only createAppContext
- Dichiara le righe di /resume una volta sola in shared e conta il nuovo frame della risposta di comando
- Appunta il messaggio giusto e riporta il cursore in fondo prima di filtrare /resume
- Sposta a tab il browser della topic senza ricaricarlo
- Filtra /resume con una parola che sta solo in un titolo
- Apri la chat di /resume nella finestra del suo progetto, seminata come la lascia la UI
- Lascia aperta la lista di /resume mentre chiede conferma per una sessione ancora attiva
- Tieni aperto il menu dei suggerimenti mentre un suo dialogo chiede, senza mangiarne il clic
- Scrivi l'esito del 1.12, le deviazioni dell'implementazione e spunta i compiti fatti
- Segna i nomi delle skill nel commento della spec del menu
- Esc nel selettore dentro le impostazioni della chat chiude solo il selettore e rende il fuoco al suo grilletto
- Disattiva anche il «via», i motori e «Apri impostazioni» quando il selettore è disattivato (MP-TASK-07)
- Aggiorna il commento di openPopoverCount: ora lo legge anche il dialogo modale
- Aggiungi gli screenshot dell'implementazione e il video di /resume che adotta una sessione
- Alza la baseline gz dell'entry al valore misurato dopo il merge con main, e correggi il progetto della barra e2e nei task
- Registra la crescita dell'entry comprata dai comandi della chat
- Prova i quattro difetti della ricerca nella pane trovati in revisione
- Ripara i quattro difetti della ricerca nella pane
- Dipingi i risultati uno per uno, bottoni da dito nella barra e ⇧⌘F nel suggerimento
- Fai dello spostamento a tab un passaggio di mano e non adottare mai una vista già chiusa
- Allinea il disegno: Ctrl+F sul Mac resta a chi ha il cursore, e il ⌘F dalla pagina nativa usa la tab a fuoco
- Calcola i testi piegati dentro la riga del turno e dai un suffisso alle varianti dei test di ricerca
- Scrivi in inglese il commento del test sulla chiusura che passa da nativeBrowserViews
- Leggi le opzioni di watch e su come getopt_long, e chiedi il tipo del comando che eseguono
- Scarta solo l'eco del messaggio mandato da questa finestra, non ogni riga utente del suo stream
- Non svegliare mai il padre con uno stop chiesto da lui, qualunque esito riporti il figlio
- Non cancellare dal PC i file che il repo ora ignora quando topwin ricava la lista dalla storia
- Copri entrambi i modi di fallire per entrambe le rimozioni del pannello condivisione
- Prendi le skill del menu solo dalla chat o dal suo progetto, mai da un altro
- Fai di /new e /reset un /clear su ogni motore con una sessione, OpenClaw a parte
- Registra i comandi di un agente ACP anche senza un turno in volo, e nomina il motore che non compatta
- Nascondi la vista nativa mentre aspetta di essere adottata da uno spostamento
- Fai vedere al cancello anche la browser_close con argomento di tipo
- Aspetta i roster ritardati prima del ricarico in SUBSTRIP-01i
- Chiudi a fine test i turni che chat.killed-turn lascia aperti

## 2.2.430 — 2026-10-03

### Sotto il cofano
- Topics reads the shared rules and skills from the ~/.agents hub, and its global memory is retired
- Archive the contesto-dall-hub change: shipped
- Fai passare la grazia del passaggio con l'orologio della pagina, non con un sonno
- Proponi commands-ui: /resume elenca le sessioni Claude del progetto, il menu «/» legge i comandi dal motore
- Manda su https l'host scritto senza schema con la porta 443 o 8443
- Mostra l'errore anche quando revocare un link o togliere un accesso fallisce
- Lega il turno vocale alla chiamata che l'ha registrato, non a una chiamata qualsiasi
- Proteggi e rimanda solo le impostazioni il cui PUT è fallito, e applica le altre dal server
- Fai aspettare i topic al primo sync anche a un layout senza chat
- Prova che chiudere la pagina manda una sola DELETE keepalive del terminale chiuso
- Togli dal PC i file che HEAD non ha piu' quando topwin sincronizza
- Dai al gruppo del terminale un tipo che esiste nel test del primo sync
- Rinomina in inglese TLS_PORTS e unackedKeys e traduci il commento spostato in ShareControl
- Alza gli asset totali del bundle al valore misurato dopo le due corsie e i sei fix
- Manda il thinking adaptive a ogni modello Claude non esplicitamente legacy
- Tieni in memoria il refresh token ruotato quando il salvataggio fallisce
- Mostra il motivo vero di un errore upstream invece di «sovraccarico»
- Fai arrivare lo Stop anche al figlio nato negli ultimi due secondi
- Annulla nell'agente ACP il prompt che supera il tetto di 30 minuti
- Emetti il piano ACP svuotato quando arriva entries vuoto
- Leggi anche il modello Codex scritto fra apici singoli
- Fai spazio alla nuova azione del sub-agente oltre le 200 righe
- Rispondi 502 quando il gateway dei cron fallisce
- Prendi il lock del demone in modo esclusivo
- Non lasciare che il primo movimento del puntatore chiuda un reflow delle pane
- Fai contare l'esito di un PUT delle impostazioni solo per le chiavi di cui porta ancora il valore
- Rilascia il microfono se la chiamata finisce mentre il permesso e' ancora aperto
- Ricava la lista dei file spediti senza rinomine e senza cartelle
- Rispondi nel composer ai comandi che la CLI non può eseguire e correggi le azioni senza destinazione
- Porta ogni modulo dove si usa e togli i livelli di impostazioni dal menu utente
- Registra la modifica del 03/10 nella change sidebar-menu-settings, con SETHOME-01 e le prove
- Riapri al primo sync le chat che lo snapshot del server ha nominato prima dei topic
- Alza il critical path del bundle al valore misurato dopo le due corsie e i fix
- Accetta l'avviso su http-cache-semantics del sito, che non ha ancora una versione corretta e non serve mai una cache condivisa
- Rispondi ai comandi rifiutati da Claude Code solo sui topic Claude Code
- Tieni il fuoco nei pannelli, appendili all'ancora giusta e mostra il piano Claude appena si apre il selettore
- Togli dai testi i rimandi a Impostazioni che non esistono più
- Correggi commands-ui: provider dal selettore, skill anche sul motore di Topics, /resume a pagine
- Apri da /mcp il pannello Strumenti del «+» e da /config e /settings il menu utente
- Prendi il lock anche senza hard link, perdi con LiveLockError e togli solo il lock giudicato stantio
- Non riscrivere le credenziali dopo un logout mentre una coppia rinnovata aspetta in memoria
- Annulla nell'agente ACP il prompt di complete al tetto dei 30 minuti e quello in corso al /clear
- Mostra nel pannello cron il motivo del 502 della lista invece di «Failed to load»
- Metti alla prova il cablaggio della rotta per il modello di ripiego di /status e il livello di /reasoning

## 2.2.429 — 2026-10-02

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-10-02 [skip ci]
- Proponi find-in-page: ⌘F cerca dentro la pane a fuoco, con una barra sola in chat, browser, terminale e file
- Correggi la proposta find-in-page sui fatti verificati
- Chiedi conferma anche per i comandi distruttivi dentro ssh, sh -c, eval, timeout e caffeinate
- Non far cadere la chat su un tipo di blocco che il bundle non conosce
- Tieni la coda di un'ultima riga oltre 256 KB e chiudi gli unknown all'ultima ora nota
- Muovi i passi del menu utente con destra e sinistra, e lascia su e giù alle righe
- Fai di «Mostra tutto» di un risultato lungo una piega come le altre, con le parole del catalogo
- Lascia il fuoco sull'intestazione di una piega aperta da tastiera
- Porta pannelli e marcatore del browser dove sta chi li chiede
- Apri la porta che serve la pagina quando un server ne ascolta più d'una
- Chiedi per ultime le icone disegnate da più tempo, così il server non le smette di guardare
- Tieni nello store l'orologio della riga «Server fermato»
- Allinea tre testi rimasti indietro
- Tipizza l'elenco dei sondaggi letto dallo store dei server
- Mostra il rifiuto di uno spawn_agent come stato della sua card
- Non svegliare il padre con lo stop che ha chiesto lui
- Sotto-agenti: roster a ogni send_to_agent, modello effettivo, lettura incrementale, slot liberati
- Rientra nei binari: ToolCards sotto le 800 righe, commenti e nomi in inglese, test dichiarato
- Avvisa il marcatore dalla prima scrittura locale del layout di progetto
- Rinomina loc in location nel test del marcatore
- Riporta in fondo la chat dopo aver aperto la riga del tool, un fotogramma alla volta
- Non prendere per pagina il 404 in HTML di un'API, e fra due pagine apri la porta del dev server
- Chiedi conferma anche quando il comando passato come testo apre con un'assegnazione
- Chiudi una corsa sconosciuta all'ultima uscita scritta sulla sua riga, che sopravvive al riavvio
- Chiama rifiuto solo la risposta 400 o 429 della route di spawn, non ogni spawn_agent fallito
- Applica nel test della migration di command_runs solo le migration precedenti
- Scrivi la riga dello stop chiesto dal padre solo a turno del padre finito, senza svegliarlo
- Sposta in lib/command-runs il passo di scrittura dell'ultima uscita e registra processes.ts a 2213 righe
- Chiedi conferma anche dopo un'assegnazione con valore tra virgolette e spazi
- Chiudi al boot un comando morto col server all'ora in cui e' finito, non all'avvio
- Proponi model-selector: un selettore solo, tutte le aziende in una vista, Esegui in Topics acceso dove si può
- Dichiara nello snapshot dei provider il piano Claude, solo come due etichette
- Correggi la proposta model-selector: prezzo vero di Esegui in Topics, card fuori dal default, riuso con lo 0 scritto, cancello di dispatch
- Insegna ai menu a ospitare un modulo
- Consiglia le colonne per azienda su desktop nel selettore, e stringi le cinque scelte a una riga
- Porta i cinque moduli nel menu utente e togli il pannello Impostazioni
- Leggi il comando come lo legge la shell prima di decidere se chiedere conferma
- Porta gli E2E dal pannello Impostazioni ai livelli del menu utente
- Non trattare un 5xx di /api/auth/session come dispositivo non appaiato
- Ritenta la lista delle sessioni parcheggiate se la prima lettura fallisce invece di trattarla come vuota
- Manda la DELETE in sospeso di un terminale chiuso quando la pagina si ricarica, invece di scartarla
- Fai chiedere un nuovo codice al riprova dopo un rifiuto del pairing
- Chiudi ogni comando trovato morto al boot prima di potare i recenti e pulire i file
- Prova la migration dell'ultima uscita di command_runs sul solo schema che la precede
- Tieni aperto «Dimentica questo sito» con un errore quando la cancellazione fallisce
- Togli statSync, rimasto senza uso in processes.ts
- Mostra un toast quando «Rendi incognito» fallisce invece di inghiottire l'errore
- Non mandare all'agente la mezza frase registrata prima di chiudere la chiamata vocale
- Ricontrolla la modalità voce dopo l'ascolto prima di agire sul task
- Togli la data dagli id di modello datati nell'etichetta leggibile
- Applica la regola https-first anche all'host scritto senza schema nella barra
- Leggi il corpo d'errore con readErrorBody anche nelle tre letture di testo grezzo
- Non memorizzare un fallimento della sonda d'installazione di sviluppo
- Ritira il segno di login già applicato anche se la tab si chiude prima del fallimento
- Di' accanto ai tetti di spesa quando il salvataggio fallisce
- Attendi il messaggio di sistema di /status perché un errore di rete arrivi alla riga d'errore
- Segui la prima riga del menu quando arriva tardi, e nomi e commenti in inglese
- Registra il sink rrweb dopo i ref del parcheggio, così il primo flusso arma il timer d'inattività
- Registra la modifica del 02/10 nella change sidebar-menu-settings
- Revoca la capacità remota appena creata se la richiesta delegata fallisce
- Accetta in toolsTail una flotta che non dice ancora mounting e mounted
- Mostra l'errore generico quando una condivisione fallisce senza un corpo JSON o senza rete
- Scarta la risposta di una ricerca messaggi superata nella palette
- Unisci un progetto creato prima dell'indice alla prima risposta invece di farne l'indice intero
- Non far tornare indietro un'impostazione il cui PUT è fallito: rimandalo al prossimo valore dal server
- Fai aspettare i topic al primo sync delle chat di progetto invece di aprirli tutti come tab all'arrivo
- Leggi pane e posizione della tab chiusa dalle ref al commit del conto alla rovescia
- Leggi lo stato del socket quando l'avviso della cache si aggancia al bus dopo il primo open
- Scorri il log di processo anche quando cambia solo la riga non terminata
- Scarta al recupero gli errori di navigazione più vecchi dell'ultima navigazione richiesta
- Ricostruisci la webview main anche quando manca, invece di lasciare la finestra vuota fino al riavvio
- Ricontrolla la modalità voce con una chiamata, che il restringimento di tipo non congela
- Leggi l'API della chiamata vocale da un effetto nel test, come chiede la regola sugli hook
- Lega i test nuovi a requisiti esistenti e abbassa la baseline dei nomi non inglesi
- Tieni api.ts e providers/types.ts sotto i tetti di check:bloat, e dichiara finti i token dei test
- Usa il Translate di shared invece di dichiararne un secondo
- Rifai la chiusura di una tab passando dalla ref, non dal handleClosePane del primo render
- Aggiungi il video WebKit di user-menu-forms: un modulo dentro il menu che tiene ogni tasto
- Chiedi conferma anche per i comandi dietro +=, function, heredoc, ${...}, i wrapper mancanti, ssh, le pipe verso una shell e zsh, in tempo lineare
- Verifica che il boot chiuda tutte e undici le righe prima di qualunque richiesta
- Nomina il piano Claude anche col runtime predefinito topics
- Tieni aperto un livello aperto al passaggio appena lo si usa

## 2.2.428 — 2026-10-02

### Sotto il cofano
- Allinea il test del piano z al velo del cassetto, che ora entra in dissolvenza
- Tieni aperto il menu sotto un selettore dei suoi livelli
- Carica a parte i corpi dei livelli e le righe del menu del telefono
- Prova il menu utente con le preferenze, e porta gli E2E alle porte nuove
- Spunta i compiti di sidebar-menu-settings e allega schermate e video
- Rimanda l'apertura del profilo finché il bus non risponde e riparti dalla baseline in SETTINGS-03
- Dai un nome inglese al campo dell'indirizzo in USERMENU-09
- Dichiara bilingue l'etichetta della lingua automatica e togli dalla baseline le pagine eliminate
- Allinea command-palette ai nomi italiani delle pill Impostazioni e Tema
- Rimetti nel livello Dispositivi quando e da dove, e di' quando l'elenco non si legge
- Dai un id proprio al nuovo test dei dispositivi e dichiara cosa copre il test della riga di controllo
- Fai aprire l'elenco delle pagine e l'output di un comando come ogni piega della chat
- Registra App.tsx a 2781 righe dopo la tornata a cinque corsie
- Alza l'entry eager del bundle al valore misurato dopo le cinque corsie
- Non cliccare le righe dei sotto-agenti nella spec delle card: sono già aperte
- Chiudi i tre minori dell'integrazione: piega sotto la conferma, esito dei sotto-agenti, frecce nel menu della board
- Leggi i radio scelti del tetto della board senza dipendere dall'ordine degli attributi
- Scrivi nel log perché un sotto-agente finito non viene ritirato
- Un sotto-agente finito si ritira anche se il tracker non ha visto la fine del turno

## 2.2.427 — 2026-10-02

### Sotto il cofano
- Registra MessageList a 2379 righe e il critical path con gli accordion fermi
- Aggiungi i controlli del menu: segmento, passo e interruttore sui token del movimento
- Sposta Aspetto, Notifiche, Vista e Dispositivi nel menu utente
- Dai al cassetto di progetto del telefono l'entrata e l'uscita condivise
- A project created by name is born next to the user's projects, not in the agent workspace

## 2.2.426 — 2026-10-01

### Sotto il cofano
- Esegui dalla chat: route command-runs sul registro dei comandi
- Esegui e Apri nel terminale sui blocchi shell delle risposte finite
- Aggiungi l'e2e di Esegui dalla chat e allinea la change
- Chiudi l'attesa in primo piano di spawn_agent quando il turno viene fermato
- Fai aspettare alla card il risultato del sotto-agente invece di spronarla
- Rientra nelle rotaie: route, controlli e lettore dell'esecuzione in moduli propri
- Mostra nella card l'esito che uno spawn_agent in primo piano ha restituito
- Carica il lettore dell'esecuzione con import destrutturato
- Non chiudere il turno di un sotto-agente su una promessa di riferire
- Stringi la lettura della busta nella card per restare nel budget del bundle
- Proponi db-maintenance: auto_vacuum incrementale, conversione una tantum a server fermo
- Fai nascere i database nuovi con auto_vacuum incrementale
- Converti il database ad auto_vacuum incrementale all'avvio del supervisore, a server fermo
- Restituisci al disco le pagine libere del database a piccoli passi, solo a server fermo sui turni
- Togli i byte di controllo da ciò che Apri nel terminale incolla
- Leggi il rischio anche dopo then/do/! e sulle righe continuate
- Confronta il testo, non il markup, nel test del blocco di anteprima
- Allinea spec e design: byte di controllo all'incolla, parole riservate nel rischio
- Rinomina il filtro dei byte di controllo e riscrivi il suo commento per le rotaie di lingua
- Rinomina gli identificatori che il controllo della lingua non riconosce
- Segna chiusi i task di db-maintenance con l'esito delle verifiche
- velo e sfocatura sulla barra in alto, banda Utilizzo Claude piu' piena (#184)
- Misura gli accordion dove la spec non arrivava: comando, obiettivo, fondo vero, lista aperta mentre l'agente scrive
- Le pieghe restanti non spostano piu' la chat: comando, obiettivo, strisce, riapertura veloce, spazio in fondo
- Riconosci il comando troncato dentro un fence lasciato aperto
- Rifiuta con 409 il comando che una risposta chiusa ha lasciato a metà del fence
- Non offrire Esegui sul blocco troncato da Stop, riavvio o errore
- Allinea spec e design: il comando troncato in una risposta finita non si esegue
- Il messaggio di file illeggibile del /comando passa dai cataloghi, e la spec non dorme

## 2.2.425 — 2026-10-01

### Sotto il cofano
- Gira l'e2e del segno di browser aperto anche su WebKit
- Lancia, riporta, ritira e riprendi i sotto-agenti dalla rotta
- Dai a spawn_agent modello, profilo, effort e primo piano
- Segna fatti i compiti di verifica della change del segno di browser aperto
- Disegna spawn_agent e i suoi esiti come card del sotto-agente
- Allinea spec, design, task e kickoff della board al codice
- Sposta la vita dei sotto-agenti in lib/subagent-runtime
- Misura lo scatto degli accordion della chat: header, riga sopra e corpo, frame per frame
- Togli gli export di tipo che nessuno usa
- Fissa nel contratto WS i campi nuovi del dettaglio sub_agent e togli un any
- Rinomina buf in bytes nel lettore di read_agent
- Prova a schermo la card del sotto-agente e i suoi esiti
- Togli un import di tipo rimasto senza uso in terminal.ts
- Non disegnare il segno quando la navigazione della chat di un task è fallita
- Ricava dal risultato il dettaglio di browser_open eseguito dalla route
- Un accordion aperto a mano non sposta la chat: l'header resta fermo, il corpo si srotola sotto
- Chiudi come fermato il turno che una Ricarica taglia a un sotto-agente
- Aggiungi la tabella command_runs per le esecuzioni dalla chat
- Aggiungi le funzioni pure del comando eseguibile: estrazione, rischio, resa ANSI

## 2.2.424 — 2026-10-01

### Sotto il cofano
- Nella finestra che non carica le img dal server, una versione nuova arriva come blob prima di essere mostrata
- Metti la spec delle icone dentro il confine ermetico
- Leggi le porte in ascolto con ss dove lsof non c'è
- Un'apertura del browser dice su quale contesto è avvenuta
- Rimetti listenersOf in listening-ports, persa riscrivendo la coda del file
- Le aperture del browser riuscite hanno un dettaglio tipizzato browser
- Risolvi modello, profilo ed effort di un sotto-agente in un modulo puro
- Classifica ogni turno di un sotto-agente dal suo transcript
- Aggiungi la tabella subagents
- liste, chat e schermate sotto i tasti, cinque tasti uguali (#181)
- Leggi e scrivi la tabella subagents da un modulo solo
- Sveglia la chat padre con l'esito del sotto-agente
- Porta a una pagina del browser ovunque viva, finestrella della topic compresa
- Il browser aperto dall'agente lascia un segno nel turno, e il segno non si piega
- Aggiungi l'e2e del segno di browser aperto nella chat
- Accorpa il controllo del contextId nel test dei due esiti di open_browser_pane
- Il contratto WS conta anche la variante browser del dettaglio dei tool

## 2.2.423 — 2026-10-01

### Sotto il cofano
- A failed write to terminal_sessions is reported through warnThrottled with what failed and on which session; the routes answer as before.
- The daemon-state tests check the lock file's 0600 mode and see a temp left behind under its current name.
- A kill between the temp write and the rename is tested to leave the old scripts.json, and the corrupt-file path of readJsonStateFile is tested to log once and keep the bytes aside.
- **e2e** · aggiorna durate shard dal nightly del 2026-10-01 [skip ci]
- Everyday preferences are proposed as inline controls in the user menu, and Settings keeps only the forms
- A pane is seen when it is the window's focused pane for the dwell, whatever input focused it, and that one event clears its marks on every surface
- A group card goes quiet on a claude-code terminal parked on a phase once it has been seen, like its tab and row
- The terminal pane no longer has a hook of its own for the finished mark, and the seen dwell's flag has an English name
- The phone's bottom sheets rise on the motion tokens and slide back down with their scrim when they close.
- The context inspector fades out as a popover and slides down as a phone sheet when it closes.
- Every dialog fades its veil in and leaves through the shared exit copy.
- The remaining menus and popovers enter and leave through the shared surface.
- The app tooltip settles in and fades out instead of popping.
- A toast closed by hand fades out like one that times out.
- Folds open with a short fade: native details and the task drawer's sections.
- Every floating surface has an enter and exit test, and a rail refuses a new one built outside the shared pieces.
- Every setting that lives only in the removed Settings entries gets a named home, and the phone gets the user menu's identity block
- The floating-surface motion tests share one recorder and split the project, board and phone surfaces into a sibling spec.
- The changelog and task drawer motion tests read surfaces that exist on both trees, so they fail on the motion and not on a missing test id.
- Server walks, searches and watches no longer enter other apps' data under ~/Library
- Baselines lose their date line and bloat entries are sorted by path; replayed, 19 of the last 29 bloat-baseline conflicts remain
- Four product modules that only tests reached are gone, and their requirements are proven on the code that ships
- bun run lint now lints server/, shared/ and server.ts, and they are clean
- The baseline merge tests and comment state what the v2 layout does not merge: an entry added or removed next to a changed one, and two new files in the same gap
- Quick open's flat file list no longer walks into other apps' data under ~/Library or media libraries
- Every /api request of the client goes through apiFetch, which turns an identity refusal met by any call into the pairing screen
- Tool-call detail is derived by one module, shared/tool-detail.ts, which the server runs at the boundary and the client only as a fallback
- A terminal's banner row is born seen when the terminal is the pane in front, and the seen event of a focused terminal clears its unseen rows even with no finished mark
- The /api routers are walked from one ordered table, and a gate reports two routers that claim the same route
- The human board routes live in server/routes/tasks-board.ts, and createTasksRouter is 1,056 lines shorter
- The no-seats test anchors the member-add call on apiFetch, the door every client /api request now goes through
- The board-settings passthrough guard reads the PATCH call in server/routes/tasks-board.ts, where the route now lives
- A fresh history read queued behind one in flight is read again with the options it asked for, so a keepLit read keeps the Stop button lit
- Closing the board lightbox on a video fades out the frame it showed, without fetching or playing the clip again.
- The pane drawn in front is seen with no focus set and in the board's coordinator drawer, a permission wait stays amber on every surface, and the unread of the chat in front is read when the window comes back
- Le quattro proposte in attesa sono approvate con le scelte consigliate
- A menu opened by a right-click flips away from the window edge, takes the focus, gives it back to the element on close, and Shift+F10 opens it from the keyboard.
- The sidebar topic menu is the shared cursor menu, so it flips at the edges, follows its sub-views' height and gives the focus back to the row.
- The sidebar group header opens the shared cursor menu, with a menu role and the focus back on the header.
- The tab menu is the shared cursor menu anchored under the tab, so it takes the focus, walks with the arrows and no longer lets the system menu open on top of it.
- The file tree menu is the shared cursor menu, measured instead of guessed, and Shift+F10 on the tree opens the current row's menu.
- A file tab in the full file explorer opens its own menu on right-click or long press: close, keep open, copy path.
- A rail fails when a file takes the right-click away from the system without opening the shared cursor menu.
- An e2e right-clicks every surface of the lane and checks the whole right-click contract on each.
- A terminal tab's re-read of the parked list asks the server again, also within 2 s of boot
- The drag spec runs its real re-selection stroke on Chromium too, inside a line instead of on the boundary between two
- The first-send spec judges the greeting's fade on the time between frames, so a long frame under load is not read as a jump
- A sub-agent stopped while the app is closed keeps its project tab and its ended row at the next launch, now pinned by SUBSTRIP-01i
- Selected text inside an app panel, like the task's diff or the browser console, keeps the system menu with Copy, while the panel's commands still turn it down.
- La baseline dei nomi toglie cancelled da signals.ts, che non lo usa più
- A run_command that listens on a port without waking its chat is a server of the chat, not background work it waits for
- Il sito prende devalue 5.9.4, che chiude i sei avvisi nuovi di oggi
- The chat shows a server it started as one row with its address, Open, Logs and Stop, live until it ends
- Lo stato della sessione vive in sessionState.ts, così net.ts e session.ts non si importano a vicenda
- Traduci in inglese i commenti spostati in sessionState
- A server that is stopped or whose process is gone keeps its address until its row closes, so the chat says how it ended instead of waiting on it again
- The command-service integration test waits for every server it stops to exit, and its port to go quiet, before it ends
- Metti check:route-shadowing nella catena static-rails della board
- Fai il glob nativo senza shell e controlla le radici di ricerca sul percorso reale
- Ferma il raddoppio del watcher a 5 s finché un comando senza porta ha meno di 2 minuti
- The server watches the icons clients draw and pushes project:icon when one changes
- Project icons update live on every window: pushed versions, versioned URLs, one revalidation
- Svuota le richieste di abbinamento pendenti nel reset ermetico dei test
- Risolvi i collegamenti delle radici di ricerca senza aprirle
- Confronta i nomi protetti come li confronta APFS e segui i .. dei link come il kernel
- Icon watch follows folders a manifest names, and project:icon reaches only sockets that see the project

## 2.2.422 — 2026-10-01

### Sotto il cofano
- A chat whose long reply ran while it was hidden is at its bottom on the first frame of the return, and moves by less than a pixel after it
- A reader who scrolled up stays where they are when a new row lands in the same frame
- The short-chat reload test counts its history request on WebKit too
- useHiddenTurnReturn chiama frameId il frame in coda, non raf

## 2.2.421 — 2026-10-01

### Sotto il cofano
- A reader who scrolled up finds the row they were reading, at its old offset and still, on the first frame after a merge made while the chat was hidden
- La scrittura di chiusura di un turno non comprime più la timeline intera quando la divide
- Il server di test nomina lo stub di claude, così la CLI vera sul PATH non vince
- La baseline di check:bloat registra shared/types.ts a 1594 righe
- Il test di contrasto trova il blocco :root dal selettore, non dalla prima volta che il file nomina :root
- Una chat rimontata dalla cache della lista non si rompe più: initialItemCount si passa solo quando serve
- La palette non rifà la ricerca dei messaggi a ogni aggiornamento di una chat
- PALETTE-19 nomina chi scrive la posizione della lista quando fallisce
- PALETTE-19 riporta anche le mutazioni della lista accanto agli eventi di scroll
- Inside a project, the tab of a sub-agent its parent stopped stays open while its chat shows it ended
- Le righe della palette restano dove sono finché la query non cambia
- A chat whose turn ran while it was hidden behind another tab is at its bottom on the first frame of the return, and nothing moves after it

## 2.2.420 — 2026-10-01

### Sotto il cofano
- The board feed reads its 120 most recent done cards from a partial index in completion order instead of sorting every done card.
- Opening a chat that has to mount from the palette closes the palette in the input frame and sends its history request in the Enter task, while a chat already mounted still opens in that task.
- The command palette keeps one fixed size while typing and scrolls its results inside, and the selected row stays in view after every keystroke.
- The pane tab context menu and the composer's slash menu fade out through the shared exit copy when they close.
- Every Tailwind transition duration in the client reads a motion token (duration-instant / -fast / -base / -slow), and a test refuses a numeric duration class.
- The palette's decision on how to open a chat lives in its own module, and the palette's open and sizing tests in their own spec file.
- The done-recency migration test builds its own database even when an earlier test file in the same run set DATA_DIR or left the singleton open.
- A closed row's tool output lives in message_tool_outputs, so a history page decompresses only what it ships and the output is read only when a tool row is expanded.
- A stream frame for a chat nobody is looking at re-renders only the panes and rows that show that session, not the app.
- The first message of a new chat is on screen on the first frame after Enter, and the promotion to a topic renames the pane in place instead of rebuilding it.
- The palette scrolls the selected row back into view when the selection, the query or a filter changes, and no longer when a chat is updated in the background.
- The first-send contract counts a frame as after the key only when its rendering began after the key.
- A running Monitor is named as a Monitor with its running time from the moment it is armed, and each wake names the event that caused it
- A woken turn shows its Monitor banner live, without a reload
- Board drafts flushed on page exit count keepalive bytes over the requests in flight, so a draft past the budget goes out as a plain PUT instead of being refused
- The first page of /api/history reads the stored bodies of all its rows in one statement and still decodes only the rows the byte budget reaches
- A late word about an older Stop keeps the newer Stop in the queue hold, so a queue the person sent after stopping is not held again
- A chat shown again after its history was merged while hidden paints its last message on the first frame
- A terminal evicted by the residency cap shows its last screen or a skeleton until xterm draws the replay, aligned row for row
- A chat rebuilt by a group switch or an eviction mounts from the sizes it measured, and shows 6-8 skeleton frames instead of 14
- A model menu that loads on a retry takes the reload prompt down and raises no new one, and a crash screen shows a short reason with a copyable detail
- On the phone, a tap after a drag leaves the board carousel where it is, and the snap comes back when a finger moves on the row
- The sub-agent strip is covered for a tab closed inside a project and for Cmd+W
- Closing a pane in a project window lands its rows and its focus in the close's own batch, so the layout no longer re-renders a second time for the same gesture
- The board draft unload budget uses English names the identifier gate knows
- The project-close and Cmd+W sub-agent strip cases are requirements of their own, SUBSTRIP-01e and SUBSTRIP-01f
- The wake answering a Monitor's end names that Monitor, how it ended and its last event, and the chat spec proves the background:changed push
- A command started with run_command is named on the chat's background line while it runs, and the answer to its wake names it, its exit code and its last line
- On the phone, a finger dragging a board card keeps the carousel snap held until the card leaves the hand
- The command fake names its job description with an English identifier, so the identifier-language rail passes
- A countdown close in a project window reconciles rows and focus against the current groups, so a split made during the countdown stays where it is and keeps the focus
- A chat's background line is proven to list only that chat's commands, and a backtick in a command's description no longer breaks its wake text
- The client takes the patched dompurify 3.4.16
- A sender whose reply was cut short shows the lines the turn says while its reload is in flight
- The reconnect test reads the reloaded chat once it is on screen, and checks that coming back reads nothing more

## 2.2.418 — 2026-09-30

### Sotto il cofano
- GET /api/files stats each folder's entries concurrently and tests gitignore rules as merged runs, returning the same tree about 7x faster.
- An unread bump, a seen reset and an archive write only the unread rows they change, not the whole table.
- init leaves out the zeroed unread rows of archived topics, shrinking the frame from 111 KB to 1.8 KB with the same badges.
- ui-state:init no longer carries the dev probes' result keys, which only the single-key GET reads.
- Every tmp + rename state-file write goes through one helper, writeFileAtomic, that keeps each caller's format and mode.
- The scripts registry is saved by tmp + rename, and an unreadable scripts.json is logged and kept aside as scripts.json.corrupt-<ts>.
- GET /api/files walks one entry at a time again, so the event loop turns between syscalls, and keeps the compiled ignore rules that were most of its time
- FileNode is declared once in shared/file-tree.ts and re-exported by the server walk and the client types
- Revert CS-05: opening a chat from the palette renders it in the input frame again, as the tab-switch contract requires

## 2.2.417 — 2026-09-30

### Sotto il cofano
- An error echoing a request's rid rejects that request, and only a spawned that answered a waiter closes the spawn window
- The composer motion contract, measured at paint: an empty chat's composer never glides up, a new chat's is placed from its first frame, attachments open and close over frames, a new line on the phone moves the last message in the same frame
- The composer only slides down, starts its descent on the key and carries it across the draft's promotion, and the list's bottom gutter follows its height in the same frame
- Composer attachments open and close the card over MOTION.fast, chips fade in and keep their node when a sibling goes (core:F13)
- useComposerDock names in English: COMPOSER_HEIGHT_PROPERTY, frame
- The spawn window closes only on the ack of the spawn in flight now, so an earlier spawn overtaken by a kill and a respawn cannot let its child's exit through
- A Stop learned from a history answer holds the message queued before it, across a restart
- An answer still owed at a restart is loaded again whatever the question's age, the row's state or the topic's archive flag
- A message row that carries a machine mark is stored as plain text at any size, so LIKE readers never miss it.
- MACHINE_ROW_SQL only runs its LIKEs on text blocks, so sidebar previews stop scanning compressed blobs.
- The server keeps planner statistics on tasks (ANALYZE tasks a minute after boot, then daily), so card children and counts use their selective index.
- The personal-address scan types its matches as strings, so an incremental tsc no longer infers never for them
- An owed answer is keyed by chat and tool call, so a question answered in a chat and in its fork keeps both answers, and an unreadable row cannot stop the boot
- server/utils.ts records 2877 lines in the bloat baseline: the turn ledger (queue) and the turn-end signal with the owed answers (questions) land together
- The question bench's restart forgets the turn ledger too, as a new process does, so the chat route no longer refuses the next message with a 409
- The skeleton gutter test reads the Footer as it is now: the composer's height property plus CHAT_BOTTOM_GUTTER_PX, and every write of that property goes with inputAreaHeight from the same h
- A history page decompresses only the rows it ships: the first page stops at the row that breaks the byte budget, and the completion no longer reads the tail
- The per-turn topic directory loads only the live topics instead of the whole store
- The composer's descent starts on the first frame painted after Enter, never at the key, in the draft or in the pane that takes over from it
- Skeleton gutter test: its new comment and name in English, as the language rails ask
- A failed answer post waits before the next one, doubling up to a minute, and a disposed relay stops for good, so a failure that ends a turn no longer re-posts in a loop
- Board drafts queued in the 800 ms debounce are sent at once, with keepalive, when the page hides.
- The shared scripts poll publishes only a list that changed and stays at 15 s while any consumer holds the WS channel.
- File tree rows are memoized and an unchanged /api/files listing keeps the tree on screen, so a refresh or a parent render re-renders no row.
- The sidebar row FLIP measures every unit first and starts the animations after, so one pass costs one layout.
- Opening a chat from the palette sends its history request in the Enter task, closes the palette in the input frame, and renders the pane after the paint.
- The question bench closes every turn its tests opened, a disposed relay ignores a late first event, and the wiring test follows the reattach legs into reattachSurvivors
- Dragging the floating browser window no longer selects the chat text under it
- A card whose worktree the manager refuses parks as blocked with the refusal as its reason, instead of being retried as a flaky setup.
- The release reuses the WebRTC bridge sidecar from a cache keyed on its sources, the build script, the OS and the rustc version.
- The measuring CI job starts with the run instead of waiting for the unit suite, and a small check job holds the unit and gates verdicts.
- CHIPS-03 reads the card's ink alone only after the machine's numbers are drawn again, as it already did in the populated state.
- The pane-attach specs show the project's browser until its pane socket opens before backgrounding it, instead of relying on the restore order to have shown it.
- The drag selection guard now holds through Escape and a lost window focus for as long as the bar's drag goes on
- The drag spec re-selects the chat where the page says nothing covers the line, start and end, instead of at a fixed offset
- The drag spec checks the guard's release the same way on every engine, and keeps the real re-selection stroke on WebKit

## 2.2.416 — 2026-09-30

### Sotto il cofano
- A card held over In Progress at the row's edge must land there: the edge test now tells the snap hold apart
- An answer given first reaches the model first: the chat route takes owed answers, and the relay moves on the turn end
- The board and pane-loading lane comes back: the BOARD-18 red it was reverted for was the reduced-motion scroll override, fixed on main in d52d7a7aa
- A Stop heard before a server restart no longer holds, in the new boot, a message queued after it
- An ai-bridge reply answers the request whose rid it echoes, so a late attach ack or a write's error no longer settles another request
- The transcript motion contract, measured at paint: streamed lines, tool bodies, a clicked row, a cold open, a phone return
- A cold open shows one chat skeleton, anchored where the messages land
- A streamed reply keeps its bottom on every painted frame
- A tool body opens and closes over its animation, and a pinned chat follows it
- An answer the person gave first reaches the model first after a restart too, and stays owed until the turn that carries it has really started

## 2.2.415 — 2026-09-30

### Sotto il cofano
- A Stop holds the queue in every window whenever it hears it, is lifted once for all, and ends a claude-code turn at once
- One ai-bridge ack answers one request, so a resync after a kill no longer reads an earlier attach's "alive"

## 2.2.414 — 2026-09-30

### Sotto il cofano
- A chat's sub-agent stays in its strip: the row opens its pane, and an ended one is marked instead of vanishing
- The first-send spec judges the pane swap by mutation batch, not by the clock
- chat-inline-command-run proposed — a shell block in a reply can be run where it stands, with its output readable in place
- A question's answer reaches a surviving child after a restart, once, and only a person supersedes it
- The first-send spec reads a moved pane as a move, on every engine
- A queued message leaves only after the server says the turn is over, and nothing is written into a running turn
- A tab switch is final on its first frame, and a group switch never shows an empty pane
- Background work stays named in its chat while a new turn is open
- A Stop and a plan approval travel with the close of the turn, and a Stop reaches the CLI turn a message is parked behind
- A sub-agent's report is written at once again, and the outcome test passes the language gates
- Closing a sub-agent's tab takes its row away, and a dismissal holds in every window
- The sidebar and the phone drawer move instead of jumping, and boot stops claiming nothing is open
- Menus, popovers and dialogs settle in and fade out, reduced motion stops everything, and the first ⌘K opens in 21ms
- The phone drawer uncovers a tapped chat faster than the old slide, and CROSS-07 measures the drawer that exists now
- Non-chat panes load as themselves and arrive without jumps (panes F6-F16)
- Reduced motion no longer delays every style change, menus are placed on their real size, and a cold ⌘K keeps its query
- **e2e** · aggiorna durate shard dal nightly del 2026-09-30 [skip ci]
- The drop notice covers no column header and leaves by itself; board.test follows the drawer's task
- The sub-agent transcript reader types its records instead of reading them as any
- Revert "Merge branch 'ui/uipanes-0930' into integra/tornata2l-0930"
- The client and the landing take the patched brace-expansion and fast-uri published on 29/09
- A closing phone scrim stops catching taps at once, and the Add -> Chat test judges the first frame the drawer is gone
- The sub-agent lifecycle test imports claude-bin by name, so the dead-code check still sees its exports
- An answer is bound to its own question from the click to the model, and one whose asker is gone is queued until it gets there
- A card in hand holds the carousel snap, so the edge auto-scroll no longer drops it two columns away
- The bundle baseline records tornata 2l, with what each piece of the lane put in the entry
- Reduced motion keeps the board carousel's smooth scroll, so a card dropped on In Progress no longer lands in Done
- The critical path baseline takes the CI number, the worse of the two, and the note names every module that entered the entry

## 2.2.413 — 2026-09-29

### Sotto il cofano
- The bundle keeps the chunks of the generations windows still run, for three days and forty builds
- A chunk that fails to load is never silent, and the model chip opens again once it is back
- The divider-drag budget measures the drag alone, and the matrix reads a preview by frames instead of racing React's commit
- A chunk that threw is not an old build, and the reload prompt no longer sits on the composer
- The build's generation record is never served, and LAND-11 keeps the generations a live window still runs
- The first send in a new topic no longer blinks, jumps or hides the message
- A question asked by a topic waits for its person, like it does in Claude Code
- propose subagent-tool-standard, spawn_agent at the level of Claude Code's Agent tool
- chat-browser-open-marker proposed — the browser the agent opens leaves a mark in the turn that jumps to the page
- every child end reaches the chat with a status, in the project, prompt typed once

## 2.2.412 — 2026-09-29

### Sotto il cofano
- Reorganising the splits rebuilds no pane: bodies are mounted once per surface and moved between slots, rows keep their key, a split-down keeps its cell
- The browser tab's kind in words lives in its own module, so the tab chrome exports components only
- The divider-drag budget counts the commits of the layout, and the row swap waits for its hover to land
- The split-reorg budget speaks English in its comments and names

## 2.2.411 — 2026-09-29

### Sotto il cofano
- Four more landed changes go to the archive, and their requirements into the living specs
- An archived project stays forgotten while its window is still mounted, so the reopen has no background preview
- Console errors win a browser tab's corner, and take back control gets a target of its own
- Archived tasks cite their videos relative to the session scratchpad, not by an absolute path that carries the username
- Evidence mode keeps the video out of the trace, so a clip over 64 KB no longer hangs the teardown
- The banner of the chat in front is recorded already seen, so the Dock does not move at its turn end with the default settings
- The shared pane's red dot counts this page, lists its rows, and yields the corner to a lost link
- The phone subscribes to push with one tap, and every push leaves a line in the log
- A chat seen in one window drops its 'done' mark in every window, and every pinned tile kind takes the detour to its group
- The background work line is the last row of the transcript, so its coming and going no longer moves the composer
- The evidence trace keeps a spec's attachments except on Node 26, the only Node where their merge stalls
- The tap on "Enable on this device" asks for permission itself, so iOS shows "Allow" even after the no-gesture ask at startup
- The agent browser tools read a local fixture page, so a changed example.com cannot turn them red
- Browser persistence restores the local fixture page, so the test no longer needs example.com to be up
- The living chat spec carries BGVIS-04 as the line at the end of the transcript

## 2.2.410 — 2026-09-29

### Sotto il cofano
- An answer that produced a media file forks the CLI session: the MEDIA lines Topics appends are not the transcript being ahead
- Six changes that landed on 28-29/09 go to the archive, and their requirements into the living specs
- A browser tab's kind rides on the favicon's corner and a 99+ count fits the 20px slot
- The mark all clears only what the panel listed, and a finished chat counts one like a finished terminal
- ⌘J into another group takes the window there first, as the row's click does; the phone's «In attesa» door says its count; Ctrl+J stays with the terminal
- A background preview tab survives the project window's remount at the phone breakpoint
- A 99+ count fits the tab slot in the Linux CI's font too
- notification-history reads every seeded chat before the wipe, and NH-05 posts only once the socket is up
- Living specs carry the lanes' last edits, and a fork point compares both sides without their trailing MEDIA lines
- Archiving a project also forgets its session-only panes, so un-archiving starts from a clean layout
- The tray menu lists the chats its number counts, finished chats included
- A chat that finishes in front of you raises no 'done' mark, so the Dock number no longer flickers at each turn end
- ⌘J to a pinned chat whose tab lives in another group takes the window there, and so does its tile
- The chat-in-view registry lives in its own module, and the turn end reads it through chatFinishedEdge

## 2.2.409 — 2026-09-29

### Sotto il cofano
- Seeing a notification anywhere clears it everywhere, and the dock counts chats instead of messages
- The bell shows the dock's number and the panel lists what it counts; opening a chat sees its late notification
- The notifications-one-truth delta says which two requirements it rewrites: the panel's seen also reads a chat, and the bell shows the dock's number
- MUTE-01 reads the badge baseline before the completions, since the loud chat's banner record already counts it

## 2.2.408 — 2026-09-29

### Sotto il cofano
- Clicking the row of a finished chat held by another window switches its 'done' mark off, as a terminal row does
- The finished-mark e2e proves what did not happen with a sentinel chat's end instead of three fixed waits

## 2.2.407 — 2026-09-29

### Sotto il cofano
- one tab, three zones; state in one right slot that becomes Stop, then Close
- **e2e** · aggiorna durate shard dal nightly del 2026-09-29 [skip ci]
- A tab keeps its label: one slot on the right carries its state and becomes Stop, then Close
- Tab e2e measure three fixed zones, and the specs that pinned trailing signals follow them to the slot and the icon corner
- The ring stays a circle around the number, and the tab's command ends at ROW_PX like the row's, on the signal it replaces
- The org-sharing corner mark stands for the project marker, and three comments stop naming what the tab no longer uses
- A chat that finishes banners like a terminal that finishes, whatever its runtime
- The kill-race test of the ai-bridge daemon accepts the old child's own exit before the new spawn, and still refuses one after it
- A frozen tab says «pausa» in its accessible name, since its one slot only has room for the snowflake
- A chat that finished stays marked 'done' on its row and tab, like a finished terminal

## 2.2.406 — 2026-09-29

### Sotto il cofano
- codex.ts grows by the Codex fork turn and the /clear reset: the bloat baseline records 1303 lines
- A stream event on a process built without spawn metadata is not a fork start

## 2.2.405 — 2026-09-29

### Sotto il cofano
- Pull request CI runs the unit suite as two parallel serial jobs split by suite root, and the check step the board reads is their verdict
- The unit jobs fetch main as a ref, and the integration tests run after the server tests in the same slice
- A run_command wake's copy after an outage goes only while its cut is still the chat's last word
- A run_command wake waits behind the person's promised resend only while the sweep would really make it
- The outage notice on a card in progress says it resumes by itself again, and the sweep still leaves it to the dispatcher
- The run_command registry resolves and creates its folder once per state-dir target, not at every log write
- The test of a command's bounded log waits for the cut it asserts, not for the first tail tick
- An outage notice on a fan-out attempt's chat asks the person again, since the dispatcher never resumes that turn
- Spegni la memoria automatica nei completamenti a un colpo solo
- A fork's copied rows carry no cost or tokens, so every spend figure counts each model call once
- A Claude Code branch spends its fork at the first start's system/init, so a branch moved to another project resumes its own session
- A Claude Code parent moved to another project forks from its transcript wherever the CLI filed it
- The «Forked from» divider under a folded tool run and the projection of a removed original are pinned by tests
- A filter click leaves the history selection on the first row in Chromium too, and the phone row counts its fifth door
- The phone row test's comments speak English
- A /clear on a Codex chat forgets its thread, so the next turn starts fresh instead of resuming the old conversation
- A new chat's first message is sent by the server through the chat route when the chat is created
- A branch waiting for its first turn keeps its minted session across a restart, so its fork still runs

## 2.2.404 — 2026-09-28

### Novità
- **models** · Sonnet 5.5 diventa il default di Topics

### Sotto il cofano
- The full history panel gets type and day filters, waiting for a yes before any code
- A long queued line keeps its remove X beside the bubble, inside its row
- Two tests that could not see their own defect: a TZ restore that froze the zone, and a two-field search on one field
- History filters proposal: restore the test zone by reassignment, not delete, and scenarios that can fail
- A board agent's system prompt offers no wait that ends its turn, on macOS or Windows
- Every attempt of a fan-out spawns as a board agent, not only attempt 1
- A wait_for_process left open by a turn that is over no longer swallows its command's wake
- A native turn stopped inside wait_for_process closes the request and ends at once
- A command wake's turn counts as over once its session has been free for 20 s, even if its stream never closes
- A board agent leaves a dev server for the tab running and declares an external wait with wait_for_condition
- The x on a pasted image sits on the image's top-right corner
- A queued line stays inside the chat column on a pane wider than the column
- A command whose outcome a later wait_for_process of the same turn read no longer wakes the session after it
- A /compact that finished is not resent after a reload
- A board card's run_command gets the core quota its Bash gets
- A testTmpDir root is removed once the test file that made it is over
- A command whose end the turn read through a matching until or read_process_output no longer wakes the session after it
- The long queued line test measures a bubble that is still in the page
- Attilio approved the history panel filters with every recommended choice
- The / menu lists skills that are links to a folder
- Propose next-waiting-chat: Cmd+J and a phone door go to the next chat waiting for you
- The board-doctor zone restore explains itself in English
- The full history panel filters by type and day and searches its whole list
- The resume sweep counts each message's resends in the database, so a service row under a resent answer no longer resets the cap
- next-waiting-chat: the proposal promised a plan and an order it could not deliver
- The board-doctor zone restore explains itself in English, as the comment rail asks
- Every e2e spec that fakes the Tauri shell keeps its network on the test server
- The Windows UI driver sends the shell's proxy home before it declares Tauri
- The history panel spec fails if the highlight marks only whole phrases or an empty history reads as filtered
- A resend chain in flight before the count table goes on from the number main read, with its free probes spent
- The user menu's devices level lists the computer you are on, stays as wide as the menu and reads the devices again when it opens
- Propose fork-into-new-chat: a message menu item and /fork open a new chat that continues from the last reply with tools, leaving the original untouched
- On a phone a tap on a history filter leaves the focus where it was
- The history panel spec fails if «Mostra tutto» keeps a filter, if ⌘K loses its cap of 40 or if the project finder shows the filter bar
- The identifier-language rail knows desktop, so the fake-shell guard test can name DESKTOP_SERVER_HOST
- The ai-bridge tests give their state folder back, and a registry life pins its own
- fork-into-new-chat: the fork could happen twice, and its two points could disagree
- A service row under a resend's copy no longer ends its chain: only a turn the route closed by itself does
- A chain in flight before the count table reads its resends with main's walk, past a reattached answer that lost its banner
- The run_command card test takes its card off the board, so no later dispatcher resumes it on a turn nobody closes
- The bundle baseline records tornata 2c, with what each piece of the batch put in the entry
- The user menu names the device you are on only in the devices level, and the count on that row is the list it opens
- The pane-attach spec writes its seeded layout from /manifest.json, a page Playwright does not abort under a route
- The run_command e2e brings the chat's tab back before opening the wake's service line
- The run_command registry keeps its state in the folder DATA_DIR names when it writes, not the one it named at first import
- A run_command wake waits while the topic's provider is held and goes out when the hold lifts
- A user row the machine wrote is not the person's message for the outage rule, and a resend of one keeps its marks
- Attilio delegated the fork proposal and it is approved with every recommended choice
- Attilio approved Cmd+J to the next chat waiting for him, with every recommended choice
- The Topics routing switch accepts Fable 5.1, Opus 4.8, Sonnet 5.5 and Haiku 4.5 by its short name
- With Topics routing ON the engine runs the Automatic classifier, and a native completion is tested to send the catalog id
- A run_command wake that an outage cut goes again once the outage is over, after the person's promised resend
- Cmd+J and the phone's «In attesa» door take you to the next chat waiting for you
- Forking a chat creates a new topic with the copied history, and its CLI session forks the parent's once
- The last answer offers «Fork into a new chat», and /fork [text] opens the branch with the text as its first message
- The fork-into-new-chat tasks are all done, with the wire probe on CLI 2.1.284
- The run_command registry finds its folder through the state-dir door on every call
- Pull request CI runs the unit suite in four shards and the e2e tier in eight, with the touched specs in a job of their own
- Pull request CI runs the unit suite in three shards, and two timing-window tests run in the serial tail
- The fork route and its tests pass the language rails CI runs
- The «Forked from» divider sits under a fork point folded into a run of tool rows
- A chat opened as permanent is pinned in the standalone tab group, so a fork survives the next single click
- `/fork <text>` shows the copied history and the divider while the branch's first turn runs

## 2.2.403 — 2026-09-28

### Sotto il cofano
- A reattach leg that closes its rows tells the windows open on the chat
- Automatic with Topics routing ON pins a real target, so a card switched OFF later runs direct instead of native
- The redone-answer banner is drawn on the resent turn, not on the row it was resent from
- A resend the chat route refused tells the windows open on the chat
- An assistant row records how it was closed, and the chat tools read that instead of a missing latency
- **e2e** · aggiorna durate shard dal nightly del 2026-09-27 [skip ci]
- A turn cut by an API blackout or by the ai-bridge daemon dying resumes by itself
- The usage recheck no longer lifts an API outage hold because the usage endpoint answered
- Automatic with Topics routing ON runs on the engine when no Claude Code target is ready, and waits while one is in discovery
- The engine-down test names the engine's own reason, and an engine still in discovery is covered
- Fix the 8 defects RT-11 review found in native image handling
- A reattach merges into the row it adopted, and the outside closes run through one tested helper
- A task topic's changed-files strip reads the task's own diff range, so a pruned worktree and shell writes show up
- Translate remaining Italian comments in the new image-normalize files to English
- A restart notice whose resend the route refused keeps its Retry
- A thread-changed announcement is read even by a window that read the chat a moment ago
- The end of a boot reattach leg, and a refused resend, send the frame that passes the dedup
- The refused-resend e2e starts from a notice already on screen and checks its Retry
- A child that vanishes under the same ai-bridge daemon is pinned to process-died, not broker-died
- A woken turn cut by an outage is not resent as the person's last message
- A turn a restart cut during a tool carries one notice, the restart's, not a second verdict on its row
- A resend that meets the API still down spends no attempt, and each outage hold it outlives doubles
- A stream:end whose stopCause the page does not know still ends the turn
- The broker probe that ends a reattach leg runs inside the tested helper, and every writer of a whole row's reason is held by a test
- A delivery that reached main inside another card's merge is measured on its own commits, not on that merge
- The changed-files strip never drops a file the chat wrote when the range is narrower, and a worktree topic with no task reads its worktree's own range
- A row of a task topic's changed-files strip opens the task's drawer on that file, where its counts came from
- A thread-changed frame on the socket reaches useChat as a fresh read, and a test starts from the frame
- The boot reattach leg is settled with the server's own context, and server.ts is checked to call it
- The notice the resume sweep resends at once offers Retry until the resend has a bubble below it
- The refused-resend e2e times each window's read from the write, and says what the DOM cannot tell
- A delivery that reached main through a realigned branch is measured from the merge on main's own line
- A chat's write in the shared checkout or in another folder keeps its own row next to the worktree's range
- Sidebar user menu: remove duplicates, submenu devices, bound Version width
- A file a Codex patch touches reaches the changed-files strip as its own tool call
- Untracked files in a diff range are counted without a git process each, and a chat that ran no tool asks git nothing
- The identifier-language baseline no longer lists a name task-diff-range.ts dropped
- A wake cut by an outage says it will not resume, and a wake cut by the watchdog is resent again
- A late answer the CLI ends by giving up on the API leaves the notice the sweep resumes
- An API outage or a daemon death sends no failure push: the chat resumes by itself
- A message gets at most eight free probes into an API still down, then they count
- A lifted hold nudging the resume sweep, and an outage hold kept off the banner, are tested
- Where a row of the changed-files strip opens is one pure rule, pinned without a browser
- A child gone under the same ai-bridge daemon is process-died even after a spawn that found it alive
- The API outage integration test widens its watchdog window with the load
- A card whose turn the send watchdog cut spends an attempt and resumes at once, as the card asked
- A session cron armed by a closed turn keeps its CLI for up to two hours, not fifteen minutes
- The probe-ceiling and wake tests fit the file-size and comment-language rails
- Tests pin one relearned frame per held card per boot, and a tick note that replaces only an ended resume wait
- A todo card held by the machine is written once, and re-sent only when its block changes or lifts
- A person's answer to a question stays on the row after the turn that asked writes again
- Fix e2e specs for the removed profile/devices test ids
- A change owed by a turn that arms a session cron is said in the chat, as for a background task
- A session cron's fire disarms its one-shot even while a turn of ours is open
- A goal waiting on an armed session cron checks in as it does on a task, and ScheduleWakeup is named as out of reach
- A held resume a person writes to every five minutes stays at one write an hour on a steady floor
- Fix the queued-message remove button drifting outside the row
- An open drawer re-reads a held card when its queue reason changes, not only its updated_at
- A second answer to a question already answered leaves its returned tool as it returned
- An answer given before a restart stays on the row after the reattached turn replays its tool
- A native browser pane counts as attached for open_browser_pane once it has registered, not when its socket opens
- A native pane's executor socket never starts the headless screencast, whatever its register frame's timing
- A closed turn's late answer reaches the screen once per frame, like the live one
- Drop the stale "Account" heading assertion in org-presence spec
- A reattach that folds a cron fire twice disarms one one-shot, not two
- A session cron closed at its two-hour bound is said in the chat, under its own reason
- A Claude Code Bash row is labelled by its description, and the command stays on hover and in the open card
- An e2e case pins the Bash description label on a row stored before the field existed
- Reverting the attach predicate or its server.ts wiring turns a unit test red
- The nightly restart test checks that the navigation reached the pane, not only that it answered visible
- four backlog features wait for a yes before any code
- A card the engine runs with no pinned runtime stays behind Claude's wall on retry and on reuse
- The Codex-with-switch-ON picker test asserts the routing reason, not only the error class
- A one-shot session cron that already fired stays disarmed when a reattach replays its arming
- A session cron closed at its bound reaches the chat under a reason every shipped client can draw
- A reattach takes back the turn's row even when it was closed from outside before the reattach reached it
- A reattach that opened a row of its own and got nothing from the replay leaves no row behind
- The boot's orphan-tool cleanup runs from a module the tests call, not from inside server.ts
- A turn a restart cut during a tool, before any prose, carries one notice too: the restart's
- Putting server.ts back on inline row SQL turns a test red
- A Claude hold defers only Claude chats, and the boot resends a Codex chat cut by the reload
- A wake cut by an API outage or a daemon death sends its failure push again
- A card held by an API outage says it restarts when the API answers, not after a window reset
- Tests pin the 429 gate, the watchdog's stall branches, an adopted turn's daemon and the late lane's cause
- On an Automatic task the Topics routing switch judges the board default the card will run with
- A dependent with Topics routing ON reuses a blocker session the engine runs, when it names a Claude target with the same model
- The boot's orphan-tool module and the new tests pass the dash, name and comment-language rails
- A restart after a session cron's fire finds the chat idle, not inside a phantom turn
- A peer's message queued into a session does not disarm its one-shot cron
- A durable cron keeps no CLI in RAM and is never announced as closed
- A closed-work reason without its sentence no longer compiles in the chat row
- A reattach does not take back a row closed from outside when a turn that stopped or failed came after it
- The resume sweep leaves a card in progress whose turn ended in error to the dispatcher
- A card cut during an API outage resumes once the API answers, not at the outage's horizon
- A native round the API answers lifts the API outage hold
- The resume sweep's periodic and nudge clocks live in their own module
- A Claude hold defers only the Claude chats in the periodic and nudged resume sweeps too
- The Topics routing switch reads a target the engine itself runs as routable while the engine is ready and serves the model
- A dependent naming Claude Code with its blocker's model continues a session the engine runs, whatever its own switch
- In the all-boards view the task drawer judges a card with its own board's defaults, and the composer with none
- Automatic with Topics routing ON also offers the engine models no Claude Code target covers, and Haiku classifies again
- A thread-changed frame always carries the session key the open pane reconciles by
- The app's pane lifecycle is tested from a thread-changed frame to a fresh read
- The redone-answer banner is tested where MessageContent draws it
- The refused-resend e2e films both windows and names every difference on base
- the four backlog proposals are approved with every recommended choice
- A Codex patch cut off by an interrupted turn no longer lists its files as changed
- The fresh retry of a failed Codex resume names its tool calls apart from the resume's
- The changed-files strip reads a diff range only on a task's topic, and folds into it only what the chat wrote in that task's own worktree
- An untracked file that .gitattributes marks -diff or binary is counted as binary, as git counts it
- Clicking a task-range row of the changed-files strip is proven to open the task's drawer on that file, without a browser
- A tool that returns successfully carries no error, even after a second answer's 404
- An open drawer on a deferred card no longer re-reads itself every minute for its countdown
- A test pins that the floor re-read after a start leaves a queued chip unwritten
- The native bash sends the tail of its output while it runs
- A running shell row shows its last eight lines, also in the window that sent the message
- A background row of /api/topics/streaming names its tasks and dates the last news
- A chat waiting on its own background work shows a grey ring, a line above the composer and a row among the active agents
- The active-agents-feedback tasks are ticked
- A dependent naming Claude Code with the switch OFF parks instead of continuing a session the engine runs directly
- In the all-boards view the settings fetched for a card of another board are tagged with that board, and a test proves it
- The row-mark boot test waits for the whole store before the server goes away
- A CLI starting a cron's fire reads as a wake on its way until its turn's init
- The live tail of a native bash stays within 16 KB of bytes and never empties on a line longer than the buffer
- The streaming bench reads its progress marker from the last line of the tool partial
- The running row's hand-off of its partial and the late-partial guard each have a test
- The live-tail change no longer promises the tail to codex and ACP rows
- A dependent naming a provider continues its blocker's session only on the route its own switch asks for, and parks naming the route otherwise
- In the all-boards view one hook fetches a foreign card's board settings, files them under that board and reads them, and a mounted test drives it
- The working digit in the system row's tail counts the badge's rows, and the Discord presence counts open turns only again
- The grey arc takes the fill's ink on an attention fill, and an archived chat no longer lights its folder
- The background e2e starts from a shut folder and proves the resume line, the stale line and the badge going with the Stop
- The switch test for a board default the engine cannot run fails when the menu stops judging the board default
- In the all-boards view the composer judges the new card with the board it creates on, and with no board only on Auto
- turno-troncato.ts matches main again: its settleReattachLeg moved into endReattachLeg
- A board diff names the two SHAs it compares and serves a changed picture's bytes at either of them
- The diff panel shows a changed picture as Before and After, renders a .md or .svg, and reads a text file whole
- The changes panel E2E covers the picture pair, the rendered README, the byte route and the pair after the land
- The card's tooltip and the tail's working glyph say the badge's number, in the badge's words
- The background line wraps before it squeezes the task names, so a phone still shows them next to the stale readout
- The turn-open test in background-probes.test.ts says it predates the task list
- A background shell of the current CLI is read by the id the agent sees, with the file its output goes to
- An agent can run any command as a Topics process that outlives its CLI and wakes its topic when it ends
- The Processes panel shows run_command rows with their live log and outcome, and the chat shows a command's end as a service line
- Agents are told to run long ad hoc waits with run_command instead of a background Bash
- A row taken back by a reattach keeps the woken mark and resend banner it opens with
- A turn an outage ended is saved with end_reason 'error', whichever leg closed it
- A daemon change is concluded only from two known ai-bridge pids
- The per-file diff routes read a renamed file together with its old path
- Full file follows a rename, is re-read with the bundle, and shows a note or change past the row cap
- The changes panel E2E clicks Full file on a renamed file and re-reads a bundle the land made stale
- The chat card of a background Bash finds its shell by the id the current CLI announces
- The branch passes the identifier-language and comment-language rails
- A worktree with a run_command running inside is not slimmed, committed or removed under it
- A wake or a resend has its opening mark on the row from the moment the route opens it
- A command found dead at boot no longer drops the live processes listed after it
- A wake still owed to a topic survives any number of other endings before a reload
- A wait_for_process whose caller went away no longer swallows the command's wake
- run_command runs on Linux with /bin/sh and is not offered on Windows
- A reload reads only the last 500 KB of a command's log, not the whole file
- Command wakes start at boot even when a later boot sweep throws
- The run_command e2e observes the CLI restart instead of assuming it
- The round's new identifiers pass the identifier-language rail
- A dependent continues its blocker's session only with the switch that session runs with, and parks naming the switch otherwise
- A note written off the changed blocks reopens its file on Full file, and a live .md preview is re-read with the bundle
- A delivered .md renders in the diff panel without active elements, and its relative links stay text
- A partial row of opening marks alone is an empty placeholder to the history's cleanup
- The swap-freeze signals test leaves no spinning tree behind when its runner dies
- A picture or .svg read from a live worktree shows the new bytes once the re-read bundle carries a new block
- The diff panel's own tests fail if a 409 on a picture or a rendered README stops re-reading the bundle
- A delivered .md rendered in the diff panel draws nothing outside its own box
- The half of card af8ba9b4 this change defers is an open task of the change
- A command's wake waits only on a busy session and fails on any other refusal
- A card's drawer draws a command's wake as the machine's service line
- A command's log file is cut to its last 500 KB past 1 MB, like a script's
- The history cleanup keeps a partial row of opening marks as a body again
- A turn's opening marks reach its row with its first tool or tenth chunk again
- A cut turn after the answer to the person's last message is never resent
- A delivery recorded as a realign merge is measured on the card's own commits, not on what main brought into the branch
- A task whose land merged its worktree reads the land merge until the GC prunes that worktree
- A file the chat wrote by a relative path, with a non-ASCII name or on Windows is one row of the task's range, not two
- The board's hand-off of a strip row's file to the task drawer is pinned, so a board keeping a focus of its own fails a unit test
- A run_command process runs in the agent's cleaned environment, not the server's
- The agent's system prompt names run_command only where the bridge offers it
- A command's wake fences its output with more backticks than any line it printed
- A goal waits for a run_command's wake instead of nudging over the running command
- A file a Codex sub-agent patches reaches the changed-files strip, read back from its rollout
- The run_command e2e opens a bound card and finds the wake as a service line
- A wake after any ended answer is not resent, and no notice promises its resume
- A live worktree reads its task's land merge only while it is exactly what that land merged
- A path with non-ASCII letters heads its own chunk of a task's patch, so the drawer finds its lines
- Promoting a deep link to the drawer's selection keeps the file its gesture named, and a unit test drives it
- **e2e** · aggiorna durate shard dal nightly del 2026-09-28 [skip ci]
- The person's answer that auto-compacted on its way is resent again when an outage or a restart cuts it
- A landed task with no delivery recorded lists each file once: its topic's attempt names the pruned worktree
- A task range holding more files than the review measured in its delivery is not the strip's: the chat's tool calls answer
- CHAT-CHANGES-01 says where a task topic's strip reads its files and where its rows open
- The peer-message test fails when a queued command disarms the one-shot
- A recurring cron's fires do not keep a silent Monitor's CLI alive
- A stuck turn in a session with an armed cron is judged and recycled as on main
- Record server/routes/topics.ts at 3103 lines, the sum of three backlog branches landing together
- A report or a system message under the person's live answer no longer keeps a restart's cut from its resend
- A board card whose agent ends its turn on a running run_command waits for the wake instead of spending an attempt
- A wake the chat route refused for good no longer holds a goal or a card until the next boot
- BGVIS-04 says a session cron armed within the cap is one of the background tasks
- A stale second answer does not reopen a tool that has already returned
- A report under the person's answer no longer keeps an outage's cut from the resend its notice promises
- A run_command wake reaches a board card's topic, which is born archived, while its card is in progress
- The tokens of a command wake's turn go on the card's cost
- Revert the five rounds that read the resend decision off the thread's shape
- read_file outside the workspace reads only raster images, and only as images
- Images are never enlarged or sent as SVG, and resizing them no longer stops the server
- A pruned or rehydrated image keeps its path when the path has spaces
- A 413 that ends a run of retries still triggers the image recovery
- The global coordinator guard test opens its own database whatever DATA_DIR a previous file left
- A fan-out attempt is told to keep its one turn open until its background commands end
- A card waiting for a command's wake keeps its cap, its reattach and its hold across a server restart
- The event-loop test of the image resize measures the longest stall, not whether a tick got through
- An outage's cut is resent only as the direct answer to the person's message
- A command's wake stays owed until the turn it opened is over
- A card's worktree is not slimmed while a Topics process runs inside it
- A board agent waits for its long commands inside its turn instead of ending it on a wake
- The drawer's user row is a component of its own, and a test renders a command's wake in it

## 2.2.402 — 2026-09-27

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-09-26 [skip ci]
- A Review with work is never narrower than an empty one, and KANBAN-94 names the list's reading cap
- The port-guard test no longer kills other shards' daemons, and the e2e grace outlasts a restart
- Automatic with Topics routing ON picks only what the Topics engine routes, so the card no longer parks on Codex
- cosa significano ON e OFF, detto una volta sola
- The non-routable provider scenario says what ON does, not only what OFF does
- A wake opened while the previous wake's buffer drains is marked where its first line starts
- Native provider sends real image content to the API
- Translate new test file headers to English
- Allow sips in the installed-app runtime-deps allowlist
- The dispatcher's Automatic hooks come from one module that the tests drive, not closures in server.ts
- An Automatic card with Topics routing ON waits out a Claude hold, and parks with the switch's reason when the engine is down

## 2.2.401 — 2026-09-25

### Sotto il cofano
- A turn streamed over HTTP-SSE writes its body and tools on its own row, not on the last one
- The abrupt-end test waits for the stream to end, not for the response to close

## 2.2.400 — 2026-09-25

### Sotto il cofano
- The teardown's new import sits where main's does not: no conflict when the stack lands
- A turn that ended while the server was away is replayed whole at the next boot, not handed over as its result alone
- The reattach replays a closed turn only if it began after the row's message, and from the end of the result before it, an empty one included
- The reattach replays a row's own turn, from the mark its send left in the store
- No handler but the adopted row's sees a closed turn's replay
- chat.ts back under its ceiling after the rebase on main
- The resume notices written by the server reach the windows open on the chat
- A wake's row is marked too, so a reattach replays the wake's own turn

## 2.2.399 — 2026-09-25

### Sotto il cofano
- A project chat's turn, driven from outside, read in the DOM of the engine that ships
- A chat joined mid-turn, sampled every 250 ms: every sample must be a prefix
- A project chat holds its topic on the wire for as long as its pane is mounted
- A reader of a live turn's row gets the whole body, and a chat joining mid-turn gets a catch-up
- A failed turn takes its writer down, and a flush writes only what changed
- A history answer older than the live bubble of the same turn does not replace it
- A failed turn writes the work it still owed before its writer stops, on every failure path
- The live bubble kept over an older history answer keeps the row's banners
- A failure stops the writer of its own row before endStream, writes only work, and a read pays one write
- The verifiers' client cases as specs: a doubled chunk, and a history answer that reopens a closed turn
- A turn streaming into the window is not reconciled mid-turn, and an answer older than its end does not reopen it
- stopTurnBodyOf skips a writer whose row does not exist yet instead of throwing
- A hold sends the subscribe frame alone, not the presence announce with it
- A row the server deleted at a turn end does not come back from a history read
- The fast-turns test gets its own chat, so the ones after it read a short thread
- closeTurnWithFailure ends the stream after stopping the writer, keeping chat.ts under its ceiling
- A history read with no turn in flight forgets the live row's name, so a turn stopped while the socket was down leaves no bubble
- The spaces tests add their other window to every roster the server sends, instead of one timed roster
- A recalled prompt's caret is placed before the next key, not a frame later
- The delivery verifier never asks git on the loop, and a late note never lands under a newer delivery
- The watchdog takes our stalls off the bridge's silence instead of restarting it
- A late delivery note reaches the open board, and one lost to a restart is written at the next boot
- A test run that leaves an ai-bridge daemon alive ends red and names it
- A client that hangs up with frames still queued no longer keeps an orphan daemon alive
- Every test that starts an ai-bridge daemon stops it, and a test daemon gives up 15s after its parent
- The run marker is part of the bank server's environment, and knip knows the script fixtures
- A server that recycles its socket and comes back after the grace keeps its sessions
- A test stops a daemon only if the kernel still names it as the parent

## 2.2.397 — 2026-09-25

### Sotto il cofano
- A stalled server loop no longer costs its ai-bridge socket and CLIs: the watchdog measures its own lateness, and the daemon adopts the server that came back
- The e2e cleanups kill a saved PID only while it is still a test server
- A [LAG] line says where the stall went: the CPU spent in it and the time spent in the scheduler's queue

## 2.2.396 — 2026-09-25

### Sotto il cofano
- The reread after a cut reply goes past the history dedup, so a turn started meanwhile from another window gets its Stop
- The e2e setup refuses the live server's port and kills only test servers, at every place that kills by port
- A busy check-in doubles the interval without moving the pause, and a goal set anew starts its own check-ins
- The jcode census parses a session file once per rewrite, not every 20 s
- The Claude census keeps one parse per transcript, and drops only what it no longer sees
- The delivery verifier asks git log -S off the server's loop

## 2.2.395 — 2026-09-25

### Sotto il cofano
- Record what the CLI prints about background work, and fold it into one answer
- A background agent's lines open no turn, and no clock kills the work a closed turn left running
- The goal loop waits for background work instead of nudging every 25 seconds
- The reaper test fails on the kill, not on the missing probe
- background work opens no turn, holds the stall judge, and defers the goal loop
- A goal deferred on background work checks in like Claude Code, and an empty last wake still gets judged
- Killing needs a stronger presumption than waiting; the boot hears the last wake and dates its replay
- the goal checks in on background work, and killing waits two hours without news
- English words in the check-in names, as the identifier gate asks
- One bound per question, the boot keeps what the probe kept, and a Stop drops the waiting goal turn
- A permission change does not wait for background work
- One bound for every clock that kills, and a Monitor's event is news
- The goal check-in counts from when the goal started waiting, a person's message re-enables it, and a queued wake is waited for
- A config change waits for the background work and says so in the chat; a clock that closes silent work says what it closed
- The Stop of a chat whose turn is closed stops its background work, and the goal stops waiting for it
- After a restart the goals that waited on background work wait again, with their check-in
- The ai-bridge daemon names its protocol, and a server on an older daemon says what it loses
- One broker probe per key at a time, and the stall watch logs a rearm once per reason
- An empty wake with the work still listed keeps the goal's check-in clock
- The Stop of background work reaches the provider that has it, and a test pins the goal wiring
- The stall judge and the watchdogs say in the chat what background work they closed
- Review follow-ups: honest deferral text, machine stops signed as such, the boot reap names what it closes
- Verifier follow-ups: a /compact starts a fresh wait, a notice follows the turn it would hang from, a stall stop leaves live work alone
- A background notice carries its sentence, so an older client prints it instead of breaking the pane
- A window that took a live turn for over lights it again: on stream:alive, on a live chunk or tool, and when its reply closes without [DONE] while the server still runs the turn
- a turn silent in a tool keeps its Stop, in a viewer and in a sender whose reply was cut short
- alive joins the locked set of outbound frames: 99 -> 100
- Second review: the background notice is a service row, a stall pauses the goal, a change the background work makes wait is said, and each close names its reason
- A wake is news of a listed Monitor only, and the routes hand their background code to its modules
- A machine's stop and the background work it closed are one row, and the routes stay under their ceiling
- Third review: the notice waits for the turn's real end, the goal pays one judge per interval, and every reader looks past service lines
- Retry, auto-TTS, a plan's buttons and a pending question look past a service line, and its sentence wraps on a phone
- A reply cut short relights only a turn still running: not one that ended, or was stopped, while its history was in flight
- The codex probe is asked, guests get stream:alive, the bench threshold resets with the test DB
- A busy check-in is spent, so the interval doubles and the check-ins pause after three

## 2.2.394 — 2026-09-25

### Sotto il cofano
- chat.ts and topics.ts back under their bloat ceilings, with C6+C9 merged in
- The row a restart cut carries no verdict; the tools read the cut from the missing latency
- The notice-deletion test counts the resend before it looks at the row
- A word the identifier gate knows in the notice-deletion test
- No conflict of ours with C6+C9's new head: an import, a field and the ping filter move
- read_chat_messages finds the cut row itself; a lost POST or a non-busy 409 warns too
- A live turn silent in a tool for three minutes: the registry, the 409 gate and the sweep's broadcast, on the real code
- Silence no longer ends a turn in the registry: only the sweep, which asks the child, does, and it says so when it keeps one

## 2.2.393 — 2026-09-25

### Sotto il cofano
- an empty turn the machine stopped must not offer Riprova after a reload
- An empty turn the machine stopped leaves one service row, so Riprova is never offered for it
- The machine-stop block carries its sentence, so an older client prints it instead of breaking the pane
- The stop line stays a card's, is never adopted by a reattach, and reads right on every surface
- The stop line is written by the lib, which keeps topics.ts under its size ceiling
- The stop line is decided by the envelope the turn answered, not by the card binding
- A verbatim resend of the dispatcher's envelope keeps its mark
- **e2e** · aggiorna durate shard dal nightly del 2026-09-25 [skip ci]
- MachineStopCause is declared once, in shared, and both sides re-export it
- the chat's SSE survives a silent tool, and a cut stream is not a reply
- Bun counts no server write as activity, so the idle timeout must be off
- The chat's SSE stays open through a silent tool: Bun's idle timeout off, a ping for the proxies
- send_chat_message never hands back half a reply as the reply
- Name the SSE ping with words the identifier gate knows
- The reviewers' send_chat_message tests, as they wrote them
- The ping alone holds the chat's SSE open; the stall watch no longer takes it for life
- send_chat_message waits on its own row, and says when a turn was stopped or failed
- The reviewers' stale-gap test types its expectation
- the send_chat_message tests in a file of their own, each test naming what it covers
- The sse-ping import moves off the line C6+C9 also adds an import to
- send_chat_message waits on its row read by id, with no clock to lose to
- An empty turn's end frame says error
- A turn whose setup throws gets its answer: the writes no longer wait for a reader
- The concurrency bench reads the reply for its 20, not the raw bytes
- The headless end grace is counted on data, so a ping no longer starves it
- English comment in the empty-turn route test
- Undo the headless end grace change: a ping rightly holds the grace off
- send_chat_message POSTs once, rides out a reload, and does not invite a resend
- The row the boot sweep closes carries the restart verdict; a real error names its cause
- The boot sweep's verdict goes on assistant rows only; others are only closed
- English comment in the boot-sweep send test
- No second bubble for an empty cut row, and a warning against resending on every failure

## 2.2.392 — 2026-09-25

### Sotto il cofano
- The hand-over records the chat as spawner when nothing else did
- The dropped-lines count of client-trace names the minute it is about
- The restart test reads the pane's registration in the new server's log

## 2.2.391 — 2026-09-25

### Sotto il cofano
- Trace every decision between open_browser_pane and an attached pane socket
- Test rosso: un turno chiuso scrive sulla riga del cartello dopo di lui
- Test rossi: la ripresa rimanda un invio ancora in coda e un messaggio fermato
- Un turno chiuso non scrive piu' sulla riga di un altro
- La ripresa chiede al provider e ricorda lo Stop prima di rimandare
- Il test della guardia dichiara la storia che copre
- I test nuovi della ripresa caricano anche sul codice di prima
- Il file nuovo della ripresa non porta nomi italiani nuovi
- Ogni writer con rowId scrive la riga nominata: provato uno per uno
- Il test del turno vivo vede anche gli scrittori dei tool
- Una compattazione arrivata a un turno chiuso si registra lo stesso
- Una domanda in una risposta tardiva arriva lo stesso alla persona
- Nel test del turno vivo nomi che il cancello della lingua conosce
- Lo Stop sopravvive al riavvio e il cartello nomina chi ha tagliato
- La riga che porta la domanda, non solo se c'e'
- La risposta a una domanda si scrive sulla riga della domanda
- La riga che porta un tool, qualunque tool
- Test rossi: risposta tardiva letta come taglio, ACP muto sulla coda, cartelli che esagerano
- Una risposta dopo il taglio e' una risposta, e i cartelli dicono solo il vero
- La risposta tardiva di un turno chiuso si salva sulla sua riga, sotto il taglio
- Un permesso tardivo si dipinge sulla riga del suo turno, o si nega
- Lo Stop scrive sulla riga del turno fermato, non sull'ultima
- Ogni risposta a un pannello si scrive sulla riga del suo tool
- Il cancello outbound cerca la riga del tool, non l'ultima
- Lo scarto del turno vuoto non si porta via le righe nate dopo
- Un /compact finito bene non è più un messaggio senza risposta
- La riga «ancora in coda» si ridice su una nuova riga tagliata
- Due turni della stessa chat si fanno scrivere entrambi prima di una lettura
- La risposta tardiva riparte dalla riga, passa dal throttle e si salva comunque finisca
- La finestra che ha mandato il turno dopo vede la risposta tardiva di quello prima
- Le frasi della ripresa in un modulo loro: ripresa-boot.ts torna sotto le 800 righe
- La fine del turno stesso non e' una risposta tardiva
- Uno stop della macchina non firma mai come la persona
- La revoca di una delega ferma l'agente come macchina, non come persona
- I test sulla causa degli stop della board in un file loro
- Una fermata voluta dalla macchina finisce come su main, e non e' della persona
- Il permesso e la risposta a un pannello cercano il tool solo sul ramo attivo
- La risposta tardiva apre il suo paragrafo anche nella bolla, non solo nella riga
- types.ts torna a 800 righe: il commento sulle cause della macchina in una riga
- force-open hands the browser to its project window instead of only focusing it
- L'eco di una fermata voluta non scrive cartelli, e i tool che la fermata chiude si spengono anche a schermo
- The restart guard runs nightly and keeps CI's Chromium
- The spec waits on conditions, and calls the route only through a registered pane
- Una fermata della macchina torna al percorso di main, e resta muta anche dopo il riavvio
- Il sweep lascia stare solo le card atterrate o archiviate, le altre tornano come su main
- Il client tiene lateStart finche' arriva testo, e lateStartContent torna fuori dal JSDoc altrui
- force-open hands the pane over on an event only project windows hear
- The delegation's deadline writes no notice; the silence cap, through onError, still promises the resume
- English comments and names for the machine-stop path
- The route records a machine stop for every provider: a tool reporting late cannot make the boot resume it
- English comment in the reboot test
- The [pane-attach] trace reaches the server log
- A sidebar click on a project's browser shows the page, not only the project
- The trace sink test types its fetch stub the way tsconfig.test wants
- Two findings of the independent review, both minor and both real
- A stop the machine wanted sends no cause to the client, so no banner live or from the cache; the log names the stall judge
- The client half of the machine stop runs on the real hook and the real route events; Codex's echo of a stop is not an error
- English comment in the hook test
- A browser opened from a terminal keeps the terminal as its spawner
- /api/client-trace has caps, and keeps what is not ASCII readable
- A browser pane that exists in no group is placed, not skipped

## 2.2.390 — 2026-09-25

### Sotto il cofano
- Il commento dice cosa conta davvero per spostare la nota in fondo

## 2.2.389 — 2026-09-25

### Sotto il cofano
- A Stop before the fresh child is ready writes nothing and lets the queue move
- Record the size claude-code.ts grew to for the second round of lifetime fixes
- Le tre riserve del verifier sulle note d'attesa: traccia del tick, episodio nuovo in fondo, un frame dopo il riavvio
- Un nome che il cancello dei nomi conosce: buried
- The send watchdog's window is a field, so a test can shrink it
- a dead child's cleanup must not end the next message, and the person's wait is not silence for the watchdog or the reaper
- A dead child in the map no longer takes, and loses, the next message's handler
- The send watchdog and the idle reaper read the same two rules as the lifetime cap
- Record the size claude-code.ts grew to for the third round of lifetime fixes
- Say the watchdog notice in English in the test comment that quotes it

## 2.2.388 — 2026-09-25

### Sotto il cofano
- Il campo che si restringe allargando il pannello si prova col toggle, non con un resize a 375
- the lifetime cap must not kill a child in the middle of a turn
- The lifetime cap waits for the turn to end instead of killing it
- a killed child must release its send, and a send stopped in the queue must not run
- A killed child settles its send, and a send stopped in the queue never runs
- Record the size claude-code.ts grew to for the two lifetime and queue fixes
- The lifetime cap still ends a woken turn that wedged, and waits for one not adopted yet
- A kill or a Stop during a re-adoption no longer takes the server down
- The turn watchdog kills only a child that is still in the map
- A turn killed by /clear ends as a cancel, and a send stopped in the queue undoes its marks
- Tests pin the re-arm interval, the kill notice and the spy, instead of timing
- the holes the second review found in the lifetime cap and the kill paths
- The lifetime cap counts neither the person's wait nor a buffered turn as silence
- A machine kill ends the turn as a watchdog stop, and tells a turn with no send
- /clear and stop() drop the sends queued behind the turn they end

## 2.2.387 — 2026-09-24

### Correzioni
- **swap-freeze** · comando su una riga nel log, skip ripetuti detti una volta

### Sotto il cofano
- carico CPU/Memoria in %, non più in core
- Capacità: CPU e memoria del Mac intero in % sul filo (machineCpuPct, machineMemPct)
- Test rossi: un numero solo, «il Mac è occupato al X%», e niente parole tecniche fuori da Dettagli
- Il Mac occupato al X%: un numero solo su ogni superficie del carico
- La riga del Mac occupato usa i colori AA del popover: i -300 su tema chiaro scendevano a circa 2:1
- Nomi e commenti in inglese, articoli italiani marcati come dato: i cancelli della lingua tornano verdi
- Baseline dei nomi: NightModeCard perde «soglia», il debito scende di uno
- Escape rimette il fuoco sul ⚙ anche in WebKit: Safari non dà il fuoco a un bottone cliccato, e il bersaglio salvato era <body>
- Test rossi: le note di una card trattenuta si impilano a ogni boot e il chip in coda resta su una card in review
- Le note di una card trattenuta sono uno stato: una riga per card, non una per boot
- Il test del resume che rinuncia legge lo slot: una riga d'attesa, quella nuova
- Il server muore di SIGTERM dopo un Chromium: Playwright gli smonta il gestore
- **swap-freeze** · il log del freezer ripete comandi multi-riga e skip a ogni beat
- Il taglio del comando nel log non spezza un'emoji a metà
- I test di oneLine in un file loro: il test del freezer restava sotto le 800 righe
- RGATE-07: il SIGTERM arriva sempre a gracefulShutdown
- Il test del SIGTERM non tocca la cartella dati vera e ripulisce la sua
- Il registro del freezer non resta non tracciato nella radice di prod
- Il perché giusto per ignorare swap-freeze.json
- L'attesa non promette più «parte da solo sotto X%»: il gate non la mantiene
- Il client non riesporta più ADMIT_RESUME_FRACTION

## 2.2.386 — 2026-09-24

### Sotto il cofano
- La chat non scatta più scendendo: il margine della bolla stava fuori dalla riga
- La spec dello scatto rispetta le barre: attese contate in pagina, nomi e commento in inglese

## 2.2.385 — 2026-09-24

### Sotto il cofano
- Say in words what a frozen command is, why, and that it resumes

## 2.2.384 — 2026-09-24

### Sotto il cofano
- A fan-out attempt's agent gets its Monitor back too
- wait for the reply box to settle after the 768px remount

## 2.2.383 — 2026-09-24

### Sotto il cofano
- Skip a leftover notification's empty result instead of ending the turn with it
- Never write the next turn into a child that is dying after a stop
- Keep the next turn's handler off a stopped child
- A second Stop reaches the send that waits for the dying child
- Drop a replaced child's exit while its successor is still being spawned
- a running task's agent gets its Monitor back, a declined wake leaks nowhere
- Disarm the notification skip at every send
- The resume sweep leaves a chat alone while a turn is live on it
- Each fake-CLI integration test owns its ai-bridge daemon

## 2.2.382 — 2026-09-24

### Correzioni
- **chat** · unsent messages live in their own chat, not in a toast over a random pane

### Sotto il cofano
- Close the phone drawer only for the unsent band, and quote the report

## 2.2.381 — 2026-09-24

### Sotto il cofano
- Goal bar: start closed even when the agent wrote the goal

## 2.2.380 — 2026-09-24

### Sotto il cofano
- board-conversation-details green on WebKit, and in the WebKit CI project
- Turn fold: a compaction recap is a boundary, not work
- Manual /compact: the next turn fills the post-compaction size

## 2.2.379 — 2026-09-24

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-09-24 [skip ci]
- A finished turn shows its answer; the work before it folds into one row
- Turn fold: a turn watched live stays open when it ends
- Task drawer: no turn fold inside «Session details»

## 2.2.378 — 2026-09-24

### Sotto il cofano
- Goal loop: a turn that ran and finished tools is not idle
- Goal loop rows read as machinery everywhere, not as the person
- ↑/↓ recall your prompts; each prompt shows its number
- Sub-agents named Agent lost their description
- Chat strip: an 'unknown' tool detail is not a verdict, derive the write by name
- Changed-files list: «and N more» opens the rest, and a long list gets a filter
- Tool rows in a coalesced run lost their output
- Shell command block had no height cap
- /goal sends the goal; the goal bar opens whole; tok/s in the turn's row
- Goal steps rendered as anonymous JSON
- Task diff route: ?file=<path> returns one file's patch on the bundle's range
- Card chip and diff panel: real counts, clickable rows, lazy per-file patch
- MultiEdit card: every edit on screen, as hunks of one diff
- Failures inside a closed tool group were unreachable
- Shell row header showed the cd, not the command
- Heavy tab pause: shares of the Mac, and keep it running once or always
- Tool-UX comments in English and tests traced to their requirement
- Clear four red gates inherited from the base commits
- English comments and names, lint (refs in render, fast refresh)
- e2e (WebKit): the card chip walked end to end, and the cut note stops sending you away
- the failure badge opens the group on the failed row
- E2E badge test: English identifier (check:identifier-language)
- Comments in English and an identifier the language gate knows
- Composer history: clear the four QA-gate reds it landed with
- Delivery chip stays open on an empty read; bundle baseline for the 23/09 batch

## 2.2.377 — 2026-09-23

### Sotto il cofano
- Fix mergeHistoryPage dropping an optimistic bubble before the pivot
- Add e2e regression for the pre-pivot ghost bubble surviving a server stall
- claude-import: snap the import cursor to EOF when a Topics turn ends
- one-off cleanup of duplicated imported Claude messages
- la lista ha un tetto di larghezza, Review si allarga quando c'è lavoro dentro
- Rewrite the ghost e2e in English and stop counting virtualized DOM rows
- la crescita di Review in review rispetta il tetto senza-scroll dell'anteprima
- swap-freeze: name a skipped or unrecognised pid once, not on every beat
- a 404 on the context probe is an answer, not a warning
- dispatch-capacity: read memory from the async sample, not a vm_stat per call
- git-status: concurrent callers on one folder share a single round of git
- trace the turn-release test, allow 'reparent', count only this call's waits
- git-status, swap-freeze: close the two holes the verifier found
- the chat at rest and during a stream, in WebKit (streaming case RED)
- the live turn indicator sits on the meta row, so the end of a turn moves nothing
- ai-bridge: a child being killed is never handed to the next spawn
- a response body cut off mid-read is a lost leg, not an empty answer
- the window you sent from also receives the question panel
- a terminal turn made of tools reaches the open chat too
- the sidebar previews catch up too
- one window bounce per burst of screen changes, and a log you can read
- keep the tracker test file under its size ceiling (1146 -> 1131 lines)
- ai-bridge: a dying child talks to nobody, and its store ages out
- the window that sent the message sees the question, in WebKit
- English name in the sender-question spec (CI identifier-language gate)

## 2.2.375 — 2026-09-23

### Sotto il cofano
- Ctrl+, raggiunge la chat dal permalink, non dall'albero della sidebar

## 2.2.374 — 2026-09-23

### Sotto il cofano
- una view riusata su una porta locale morta non resta bianca davanti
- D15 finds the target cell by geometry
- D15 waits one paint for the overlay after a fast sweep

## 2.2.373 — 2026-09-23

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-09-21 [skip ci]
- lo `ps` della flotta non puo' piu' restare appeso e portarsi via il server
- un rifiuto del modello si vede, invece di restare in fondo alla bolla
- Show honest generation speed without hot-path renders
- Keep token-rate tests inside language rails
- Make generation-speed behavior traceable
- Keep inherited fixes inside the repository rails
- vista lista verticale alternativa al kanban
- due nomi non inglesi bloccavano static-rails sul branch
- e2e docblock e commenti del toggle vista lista in inglese
- commenti di turnError.test.ts in inglese
- commenti di i18n-it.ts in inglese
- commenti di cancelled-notice in inglese
- commenti di fleet-usage.test.ts in inglese
- continua traduzione commenti fleet-usage.test.ts
- commenti di fleet-usage.ts in inglese
- commenti di agent-loop-refusal.test.ts in inglese
- commenti di agent-loop.ts in inglese
- commenti di stop-reason.ts in inglese
- commenti di chat.ts e ws-outbound.ts in inglese
- @covers mancante su agent-loop-refusal.test.ts
- tolto il waitForTimeout facoltativo dal toggle vista lista
- **e2e** · aggiorna durate shard dal nightly del 2026-09-22 [skip ci]
- una card visibile non consegna al buio, e le attese si contano
- l'instradamento leggero non e' un fornitore di modelli
- la modalità libera eredita l'ultima scelta come modello ed effort
- uno split verticale non riazzera le altezze dei fratelli
- un verdetto e' una frase, e il payload sta dietro una piega
- lo stesso gesto da' lo stesso layout, da dove che venga la tab
- un gesto che sara' rifiutato non si offre piu'
- il ripiano si pulisce anche sul drop, non solo sul dragend
- uno split parcheggiato scade, invece di risorgere dopo ore
- il commento nuovo va in inglese, come vuole il cancello
- la matrice del drag-and-drop vale anche al secondo livello
- 2101/126 e' la scansione larga, il banner ne vede 1996/123
- l'anteprima laterale su una colonna impilata disegna la colonna intera
- il centro del proprio gruppo non si accende piu'
- la banda fra due righe non promette piu' un albero identico
- le fasce di split non restano piu' sotto le strisce
- un solo indicatore, e il centro indica la pane giusta
- ai-control: lo switch di instradamento smette di essere un no-op silenzioso
- ai-control: il resolver della chat smette di essere un no-op silenzioso
- ai-control: il vero call-site del resolver in chat.ts smette di inghiottire l'errore tipizzato
- ai-control: un catalogo Topics in scoperta aspetta, non blocca la card
- l'anello si accende solo dove la griglia non dipinge
- la matrice copre il secondo livello, il ripristino e i bersagli spenti
- l'anteprima chiede al cap quello che il drop fara' rispettare
- i tetti di sicurezza li legge anche l'anteprima
- ai-control: il pannello di un altro provider non si prende il modello scelto
- ui-state: il beacon di pagehide atterra, non prende 404
- DNDSPLIT-07, il corpo di una pane non si prende il gesto di una scheda
- nomi della matrice in inglese
- la matrice gira su WebKit, dove il gesto ha trovato quattro guasti
- readTree puo' tornare null, e i camminatori dell'albero lo dicono
- **e2e** · aggiorna durate shard dal nightly del 2026-09-23 [skip ci]
- un turno aperto dalla CLI non diventa un messaggio dell'utente
- un input grande non torna indietro nella risposta, Workflow riparte
- i commenti dei fix di stamattina passano in inglese
- i commenti arrivati il 21-22/09 passano in inglese
- main torna verde su lint, emdash e bloat
- i tool del provider nativo hanno la loro card, non un blocco JSON
- lo user-agent segue la CLI installata, opus-5-5 non risponde piu' 400
- CustomEvent finto non sopravvive al file che lo mette
- NATIVE-UA-01, la versione che il runtime nativo dichiara
- il muro di sei giorni partiva dal 17/09 ed e' scaduto davvero oggi
- il menu del modello della card non ha piu' una riga Topics, per scelta
- la compattazione del contesto lascia il suo segno in chat
- un turno senza modello non eredita un default che l'account non ha
- la sessione continua coi permessi che aveva
- anche composer e impostazioni del progetto non hanno la riga Topics
- the default model was missing from the runtime's own catalogue
- D15, the tab gesture is proven the long way round
- D15 films at file level, Playwright refuses video inside a describe

## 2.2.372 — 2026-09-21

### Sotto il cofano
- La corsa seriale dei test non diceva ai figli quanto e' lenta la macchina
- Il presidio della parita' guardava package.json, dove le radici non stanno piu'

## 2.2.371 — 2026-09-20

### Sotto il cofano
- Un cricchetto che non si stringe lascia due posti liberi
- Incasso tre sonni fissi spariti, sennò il tetto resta quello di due settimane fa
- Il cancello di pulizia segnalava il carico del push che lo stava eseguendo
- L'hook installato era una fotocopia, e girava il codice di ieri
- GATE-15: i due difetti del pre-push diventano un requisito

## 2.2.370 — 2026-09-20

### Sotto il cofano
- Le worktree fantasma sono la meta' gratis del problema

## 2.2.369 — 2026-09-20

### Sotto il cofano
- Un browser morto aspettava 60 secondi come uno lento

## 2.2.368 — 2026-09-20

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-09-20 [skip ci]
- L'attesa che avevo appena scritto era ancora troppo stretta
- 38 secondi con ZERO estensioni: non erano le estensioni, e' la macchina
- Il log del sidecar citava 10 secondi, e non erano piu' veri

## 2.2.367 — 2026-09-20

### Sotto il cofano
- Il sidecar pilotava Dia, cioe' il browser personale dell'utente
- **e2e** · aggiorna durate shard dal nightly del 2026-09-20 [skip ci]

## 2.2.366 — 2026-09-20

### Sotto il cofano
- L'hook che avevo scritto non lo eseguiva nessuno
- Il motivo diceva il falso: adesso un test lo verifica
- Gli hook non arrivavano a chi clona: nessuno lanciava l'installatore
- **e2e** · aggiorna durate shard dal nightly del 2026-09-19 [skip ci]
- Il sidecar non poteva partire: 42 estensioni contro un'attesa di 10 secondi
- Un test rosso solo nell'ultima ora del giorno

## 2.2.365 — 2026-09-19

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-09-19 [skip ci]
- «Pulisci tutto» ha dovuto essere ripetuto tre volte in una sessione
- Il cancello doveva passare dai cancelli: commenti in inglese e motivo scritto
- Nomi in inglese: un file nuovo nasce a baseline zero anche sui NOMI
- RUNTIME-22: il requisito che questo cancello prova

## 2.2.364 — 2026-09-19

### Sotto il cofano
- La board diceva verde su otto cancelli che la CI boccia, e il pannello mostrava un tetto piu' basso di quello vero
- Lo script lo lancia solo un workflow, e knip non legge lo YAML
- Il fondo lo definisce la lista, non il banco: 96px erano gia' "in fondo"

## 2.2.363 — 2026-09-19

### Sotto il cofano
- Il banco chiedeva la bolla viva stando in cima a duemila righe
- La nightly diceva «apri il run e guarda», diciotto volte, e nessuno guardava

## 2.2.362 — 2026-09-19

### Sotto il cofano
- Il server non aveva rete sotto gli errori di I/O, e un EPIPE lo uccideva
- **browser** · raccogli le sei chiamate CDP nude in un confine solo
- Tre change finite restavano aperte per uno scontro di id, e lo scontro era vero
- La citazione italiana e una citazione, e il cancello vuole saperlo
- Il profilo condiviso non e' proprieta': la pulizia uccideva il browser di un'altra istanza

## 2.2.361 — 2026-09-19

### Sotto il cofano
- Il raise su GTK non alza niente, e in piu' butta via il focus

## 2.2.360 — 2026-09-19

### Sotto il cofano
- Il terzo backend di wkzprobe e il workflow che lo misura dove GTK vive
- Lo screencast su WebKit non ha il CDP, e misurato non serve
- I tre cfg della sonda non conoscevano il backend GTK appena aggiunto
- La sonda GTK leggeva le allocazioni prima che il layout esistesse
- Sotto GTK quattro verdetti su sei sono false per costruzione, non per guasto

## 2.2.359 — 2026-09-19

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-09-19 [skip ci]
- Le due patch Obscura sono proposte upstream: il manifest lo dice
- Sotto pressione di memoria una sessione ferma si parcheggia prima

## 2.2.358 — 2026-09-18

### Sotto il cofano
- Il sidecar pilotava il browser di un'altra app, e lo dichiarava come proprio motore

## 2.2.357 — 2026-09-18

### Sotto il cofano
- Il rallentatore non e' neutro: default a false, con il rosso che lo ha insegnato
- Il profilo finto dei test e' un dato, e il cancello dei path in /tmp vuole saperlo

## 2.2.356 — 2026-09-18

### Sotto il cofano
- Il sidecar ci mette 288 s ad avviarsi e la produzione lo aspetta per dieci

## 2.2.355 — 2026-09-18

### Sotto il cofano
- Un workflow che produce la clip di consegna dove la macchina non e' in swap

## 2.2.354 — 2026-09-18

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-09-18 [skip ci]
- Un EPIPE sul socket dell'AI Bridge uccideva il server, e sembrava una suite rossa
- devalue 5.9.0 -> 5.9.2 nella landing: un avviso nuovo teneva rosso il cancello di TUTTI
- Una riga del registro non era una migration, e la scopa cercava il numero sbagliato

## 2.2.353 — 2026-09-17

### Sotto il cofano
- La guardia rifiutava una SCRITTURA dell'indirizzo dei metadati, non l'indirizzo
- Lo stesso punto cieco stava anche nella guardia che protegge la pane browser

## 2.2.352 — 2026-09-17

### Sotto il cofano
- Il terzo difetto della stessa spec: /api/topics/:id risponde con una busta
- Quarto difetto: la finestra la porta /api/providers/snapshot, non /api/providers

## 2.2.351 — 2026-09-17

### Sotto il cofano
- La spec canonica smette di dire che il pavimento e' 6 GB e una costante
- Il ponte fra la card e la pane non lo attraversava nessun test
- Riempire la Verification che era rimasta "Filled at delivery"

## 2.2.350 — 2026-09-17

### Sotto il cofano
- L'ultima riga aperta della tornata di stanotte si chiude, e quasi ogni sua premessa era sbagliata

## 2.2.349 — 2026-09-17

### Sotto il cofano
- Il pavimento dei check era il pavimento di un'altra cosa: ora e' un'impostazione, e parte da 3
- Un nome italiano copiato in un file NUOVO non e' piu' coperto dalla baseline
- DROP-07 dava per scontato che un ricarico riportasse la stessa board, e non la riporta

## 2.2.348 — 2026-09-17

### Sotto il cofano
- Sei tornate atterrate: 24 voci su 25, resta una decisione tua

## 2.2.346 — 2026-09-17

### Sotto il cofano
- Sette voci erano quattro: un numero falso dentro il contratto del bundle
- Lo split ha spostato i commenti, e il cancello li ha contati come nuovi: 180 righe riscritte in inglese

## 2.2.345 — 2026-09-17

### Sotto il cofano
- Il ramo contro i verdi bugiardi ne consegnava uno suo, e KANBAN-86 era chiuso a meta'
- Il codice di uscita di una riga contraddetta dalla sua run non era guardato
- Il tetto del bundle non misurava il ramo: misurava quanto poco avesse lasciato quello prima
- Il file dei test del land aveva sfondato il cancello: sette argomenti, sette file

## 2.2.344 — 2026-09-17

### Sotto il cofano
- Il rerun rifaceva un rosso vero, e una card diceva verde su una CI rossa
- Il rail typecheck:e2e era rosso su main: la meta' vuota non aveva un tipo
- Un numero che avevo messo nel contratto era falso: 241 volte, non zero
- Con due orologi l'ordine fra spaziatura e pavimento decide il budget
- Il rail typecheck:e2e non era rosso su main: le due righe non riparavano niente

## 2.2.343 — 2026-09-17

### Sotto il cofano
- Say the exit code when the process quit by itself
- La finestra dichiarata arriva anche all'assembler
- **e2e** · aggiorna durate shard dal nightly del 2026-09-17 [skip ci]
- Alzare il tetto del bundle dei 363 byte che la feature costa
- Keep the veil up when the process reported its own exit
- un endpoint configurato che serve davvero una chat
- rec non e' una parola: recorder
- La spec nuova non era ermetica
- Ask the server whether the context is in use, not two equal strings
- Rename the two identifiers the language gate flagged, instead of widening its baseline
- Il flag che salvava la bozza la chiudeva lo stesso: bastava cancellarle il ramo
- Un episodio di thrash regalava l'esenzione dal pavimento per tutto il giro

## 2.2.342 — 2026-09-17

### Sotto il cofano
- Il pavimento torna in vigore, a cambiare e' la valvola
- Il cuore di T4.3 non aveva test, e la spia onesta lasciava la card ferma
- Il reset dei giri saltava proprio la riga che i giri li brucia
- Tre cose consegnate senza uno SHALL dietro: ora la spec le copre
- I rail statici: un nome italiano nuovo e i commenti del test in inglese
- Il giudice di fuori parcheggiava una card che su main parte
- La guardia su `commentIds` copriva un chiamante su tre
- Il ramo lo decideva il censimento, la cifra il listino: 7-9,9 GB fermi per niente
- Il segno valeva in un verso solo: finestra scritta non vuol dire serie viva
- La chiave di dedup non era guardata da nessun test: rimessa a mano, 469 verdi
- La card diceva verde su una CI rossa: due consegne su tre, stanotte
- Due nomi in italiano fermavano il rail: lo standard e' l'inglese anche nei test
- Cinque nomi in italiano fermavano il rail: lo standard e' l'inglese anche nei test

## 2.2.341 — 2026-09-17

### Sotto il cofano
- Un agente che aspetta la CI vale zero: la deroga si ri-armava a ogni tick
- Un non tracciato riscritto ogni 10 s nella radice, un giorno dopo l'incidente
- A 600 s a tagliare e' KEEP_MS: il confine dei 30 s non era provato da nessuno
- Un replace cieco per i cancelli della lingua e' entrato in una frase che l'utente legge
- Il giudice di fuori parcheggiava un'attesa che l'agente aveva chiesto per otto ore
- Il filo fra reconcile e sweep non era coperto: si poteva tagliare a barra verde
- Una bocciatura di tre commenti ne registrava uno solo
- La mia regola sul freno dei check era un no-op: la verifica l'ha eseguita
- Renumber the dormant cause requirement to TERM-12, main took 11
- La nota del muro provider ripartiva a ogni boot: ~300 paragrafi identici al giorno
- Una card consegna su PIU' rami: la spazzata ne puliva uno, e chiudeva la bozza sbagliata
- Il rerun era speso una volta per chiamata, e il server riparte 44 volte al giorno

## 2.2.340 — 2026-09-17

### Sotto il cofano
- Una bocciatura umana ripartiva con «il tuo turno e' stato interrotto»
- La finestra di memoria moriva a ogni salvataggio: 28 volte in 25,7 ore
- Il pavimento della memoria non aveva uscita: held2m sopra 6 GB zero volte su 1455
- Il freno dei check spara sempre la valvola: e' un timer, non un freno
- Riscaldamento e pavimento condividevano la chiave: 80 commenti su 80 con la frase sbagliata
- I nomi e i commenti nuovi passano i due cancelli della lingua
- 80 secondi di lavoro, 30 minuti di attesa: il numero del freno dei check
- Un file di troppo nel checkout chiudeva la porta a OGNI land, per sempre
- Il pavimento dei check vive dentro il verdetto sullo swap, non accanto
- T5.1: la misura sta nei task, con la correzione alla premessa
- La catena ha girato intera: tre buchi osservati invece che dedotti
- Una run morta non da' mai un verdetto: riconsegnare lo stesso commit rilegge la stessa run
- Quindici minuti di attesa muta: la PR e la run esistono in pochi secondi e arrivavano solo col verdetto
- Il chip della card dice ambra e il drawer dice rosso: due verdetti opposti sulla stessa card
- Il land riallinea DOPO il verdetto: la card diceva verde di un commit che non atterra
- La spia 'running' che solo un boot spegneva teneva isChecksHold vero per sempre
- Il giro di consegna ripartiva da zero a ogni riavvio senza che nessuno lo contasse
- Nessuno chiudeva la bozza ne' cancellava il ramo: 39 rami su 41 gia' dentro main
- Un hold di sei giorni si leggeva come uno di sei ore: l'etichetta era solo l'ora

## 2.2.339 — 2026-09-17

### Correzioni
- **chat** · don't pin to bottom on height growth inside a user gesture window

### Sotto il cofano
- Una conferma per CARD, e la traccia di un invio rifiutato non e' una risposta
- La descrizione del cancello parlava ancora solo di altre sessioni
- Il filone engine alternativi si chiude: WKProcessPool e' inerte e Obscura non ha una finestra
- Due richieste di invio potevano essere in volo sulla stessa card
- Playwright WebKit e' PIU' PESANTE di Chromium headless: 140 MB contro 82 per pane
- Il banco misurava il rumore della macchina: serve il filtro sul comando, non solo il pid
- Fuori dalla board la domanda generica uccideva ancora la conferma
- Il pavimento di memoria non aspetta una persona: aspetta per sempre
- L'inattivita' di un task la misurava il chip che il dispatcher riscrive ogni 60 s
- Il tetto sulla durata di un'attesa lo leggeva solo chi ridichiarava l'attesa
- In chat il si' arrivava alla sessione, non alla domanda che l'aveva chiesto

## 2.2.338 — 2026-09-16

### Sotto il cofano
- Una domanda vecchia nel registro rendeva muta ogni conferma dopo
- La riga su cui si dipinge la domanda si scrive con 15 s di ritardo
- Chi conferma vincola i BYTE, e sulla porta di Google non legge base64
- Il delta diceva una proprieta' che il codice non aveva
- Un base64 che non e' un messaggio non e' una domanda vuota
- L'envelope non diceva ne' i byte congelati ne' la porta chiusa
- La traccia di una scrittura Google che porta un messaggio ora ha il suo test
- Il cancello della lingua legge la traccia citata come prosa italiana
- Il congelamento non vincolava i byte, e la porta di Google aveva quattro slot liberi
- Il cancello del codice morto non conosceva mkfifo, che il test della FIFO usa per esistere
- Le fixture di ps non portano piu' la home di chi lavora in un repo pubblico
- Il si' era legato al task, e la finestra dopo il si' non era microsecondi

## 2.2.336 — 2026-09-16

### Sotto il cofano
- La parola nuda la tiene l'app installata, poi il bundle, poi il binario: e l'ordine delle righe non decide piu'
- Un ciclo di import che oggi funziona e' una proprieta' del codice, non del disegno
- bloat-baseline: la versione di main, rigenerata con le righe di questo ramo
- Il docstring della porta elencava tre casi su quattro
- Con i magazzini pieni lo swap si dice sostenuto anche solo dalle pagine rilette dal disco
- La seconda porta dello swap chiede anche che il debito non stia calando
- Chi non tiene la parola dice DOVE gira, non «comando»: con tre famiglie sullo stesso nome un suffisso solo non bastava
- La regola della consigliata sta anche nell'envelope di ripresa, con il cancello che la pretende
- Un link simbolico esce dalla cartella con un percorso impeccabile
- Il runtime nativo registra i tool col nome NUDO, e il cancello cercava il prefisso
- Una risposta del server non e' un socket caduto, e ri-mandarla e' un secondo messaggio
- Il difetto ereditato non era riparato: il cancello lo aggirava solo per se'
- Le regole che i quattro difetti hanno scoperto, scritte nel delta

## 2.2.335 — 2026-09-16

### Sotto il cofano
- La regola della consigliata arriva anche a chi mantiene l'envelope
- senza la pulizia del layout salvato il giro phone non trova la voce Board
- La coda del terminale scade AL limite, e l'avviso dice quale delle tre perdite
- Una pane browser in una cella accanto e' gia' quella pagina, e la porta non ne fa una seconda
- Un debito che non puo' piu' crescere non e' un debito che non cresce: lo swap al soffitto e' la seconda porta
- Il layout salvato del progetto si azzera prima di ogni giro, e la voce Board torna nel menu
- La consigliata non tocca piu' le etichette che la board esegue, e il cancello di parita' la vede
- Input trattenuto adesso batte una perdita vecchia: la fascia non manda piu' a riscrivere una riga che si ricuce
- La configurazione si rilegge a ogni avvio del server, non solo alla partenza dello script
- usePaneOrdering nel `_comment` del cancello: nuovo offender a 809, non +9
- Un invio non parte perche' l'agente lo ha deciso: parte perche' una persona ha detto si' a QUEL messaggio
- Una quota tarata su un denominatore mai letto non e' una misura, e un freno senza uscita non e' un freno
- Senza USER la CLI non chiede la Keychain: aspetta, e un'attesa non si distingue da una rete lenta
- La variabile del client OAuth e' un FILE, e la variabile della CLI che prende un file vuole un altro file
- Chi conferma deve poter LEGGERE il messaggio, e `watch` non e' una lettura
- Il nome nudo va all'app installata, non a qualunque cosa viva dentro un bundle
- Il cancello di parita' ancora anche la meta' della 5-bis che l'agente legge davvero
- La porta di una chat-pane si apre solo su una finestra che c'e' gia'

## 2.2.334 — 2026-09-16

### Sotto il cofano
- Un `ps` che non risponde non e' un `ps` che risponde vuoto
- **e2e** · aggiorna durate shard dal nightly del 2026-09-16 [skip ci]
- Un comando in primo piano non si confonde con un altro, e un sondaggio muto non e' una misura
- Il tipo di `stdout` vive nella funzione che lo apre: annotare lo spawn lo riallargava
- `capturing` non e' una parola del dizionario del cancello: il nome dice la pipe

## 2.2.333 — 2026-09-16

### Sotto il cofano
- Una consegna che aspetta i nostri check non trattiene il riavvio, e torna da sola dopo il boot
- Sotto swap sostenuto il comando piu' pesante che un agente ha lanciato in background si ferma, e la sessione si copre di brina
- La ripresa al boot riguarda solo una card ancora in lavorazione, e ricorda il commit del giro
- Il commento di `roundCommit` sta sulla mappa, non davanti a `rememberDelivery`
- La brina non monta e smonta la sua tela: un canvas a 0x0 che dipinge solo quando serve
- La riga «consegna ripresa» la stampa la ripresa, non il giro che la prepara
- Il frame del congelamento entra nel registro WS, e i quattro contratti che descrivevano il server di ieri lo sanno
- La spec della brina apre la board dal menu "+" e semina la chat del progetto, invece di aspettare tab che nessuno ha aperto

## 2.2.332 — 2026-09-15

### Sotto il cofano
- Prova del rosso, secondo giro: la topic nuova si seleziona dalla sua tab, come in topic-browser-window.spec
- Il freno sullo swap legge davvero lo swap: sysctl e lsof per percorso assoluto sotto launchd
- La fotografia forense dopo un SIGKILL legge chi tiene la 3333: lsof per percorso assoluto anche nel wrapper
- L'inspector di una pane su Windows e' aperto finche' la sua finestra DevTools esiste, e la finestra del topic torna a passare il fuoco alla pagina

## 2.2.331 — 2026-09-15

### Sotto il cofano
- Un check interrotto dal freno o dallo spegnimento muore con tutto il suo gruppo, anche il figlio forkato dopo la foto dei discendenti
- Due giri in attesa dei check si alternano: un giro di tre comandi non si riprende piu' il rilascio a ogni uscita
- Una pane in pausa dietro un'altra tab riprende nascosta, e la pausa rispetta agente, inspector e schermo intero anche dove prima non li vedeva
- Board options put the agent's pick first, marked (consigliata)
- Il test del giro da tre comandi chiama sleep senza argomenti, come lo dichiara l'orologio finto
- **e2e** · reset persisted project panes before task-model-labels runs
- Prova del rosso: i test dell'inspector su Windows e della finestra del topic, contro la regola del primo piano e senza due props del montaggio

## 2.2.330 — 2026-09-15

### Sotto il cofano
- Gli e2e degli agenti non girano piu' sul Mac: la consegna li legge dalla CI della PR
- Il pavimento che oscilla a 6,0 GB non riscrive piu' la card a ogni passaggio
- La consegna non entra piu' in review su un verdetto e2e che non ha misurato quella testa
- La card trattenuta riscritta da un altro torna in coda al retry dopo, e un test lo tiene
- Una chiamata a git o gh si ferma davvero a 60 s, e Playwright sul Mac rifiuta prima di lanciare Chromium
- Un push finito con un figlio ancora vivo non diventa un timeout, e il test che legge la config di Playwright passa sul Mac
- La suite unit di una consegna si legge dalla CI della PR, con la stessa spinta e la stessa attesa dell'e2e
- Il pavimento di memoria legge il minimo di 2 minuti invece di un istante, e la prenotazione di un turno si conta una volta sola
- Un pannello browser che consuma molto va in pausa senza il fuoco e torna vivo senza ricaricare
- Il cancello del bloat torna verde su main: task-dispatcher.ts registrato a 5444
- Sotto swap sostenuto Topics interrompe da solo il giro di check piu' giovane, mai rosso, e l'attesa dei check non rilascia piu' su una lettura sola ne' in branco
- I test del guscio su macOS compilano con la firma nuova, e la guardia dell'occlusione legge l'effetto giusto
- I test del freno sotto swap dichiarano il tipo delle righe di log lette dallo spy
- La spec del pannello pesante apre il foglio della tab come fa la spec della tab: prima l'hover
- Il cancello del bloat torna verde su main dopo le tre PR fuse insieme
- Il pannello pesante apre il foglio dopo averlo chiuso, e la CPU di un processo Windows si confronta col suo stesso tempo di CPU

## 2.2.329 — 2026-09-15

### Sotto il cofano
- Togliere il test che dipendeva dall'ordine di arrivo
- Input queue: a partial loss is worse than none, so a loss takes the whole queue
- Take the wheel back on both shells, and stop trusting one testid
- La rubrica letta ogni minuto non ricalcola piu' le statistiche di tutti
- Le statistiche restano di serie, e sono i poll a rinunciarci con ?stats=0
- Change mac-usabile-sotto-carico: le misure del 15/09 e le quattro scelte approvate
- Un resume trattenuto non riscrive piu' la card a ogni lettura di memoria

## 2.2.328 — 2026-09-15

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-09-15 [skip ci]

## 2.2.327 — 2026-09-15

### Sotto il cofano
- La board di progetto ha il suo test sulla finestra, e i testi dicono della prima scrittura immediata

## 2.2.326 — 2026-09-15

### Sotto il cofano
- Il tetto sui done della board di progetto si ritira: KANBAN-29 vuole il totale e la coda sfogliabile
- CHROME-10 e i doc del guscio dicono cio' che il codice fa: il verdetto degradato si pubblica solo senza demone vivo e si ritira
- Il giornale di localStorage smette di crescere di 11 MB al minuto

## 2.2.325 — 2026-09-15

### Sotto il cofano
- Il riavvio non taglia piu' le card che il server sta proteggendo
- Il mio finto fetch restava addosso a chi correva dopo
- Scale the last two fixed test waits with the runner's time slack
- Il cancello a budget ferma la corsa: prezzo per card, prenotazione per tutto il turno, una rampa sola
- Il pannello del carico dice quello che il cancello decide, con i suoi numeri
- Pannello del carico: tre frasi che il cancello smentiva, e un test che non mordeva
- Il picker di chat vuole una chat aperta
- I check della board sotto carico: semaforo acceso con CI, niente check nuovi sotto il pavimento di memoria, alberi uccisi allo spegnimento senza mandare in review
- La frase del pavimento dice solo il vero, e la rampa ha il suo test sulla corsa fra due board
- Scale syncServer's wait budget and its per-test ceiling with the slack too
- La frase del pavimento non stampa una prenotazione più grande della lettura, e l'import di CODE_GATES_RULE torna in testa
- Uno spegnimento durante i check risponde come una gamba in volo, non con un 503 che l'agente deve gestire
- La change dice il vero sul raise: bracci cablati, misura ancora aperta
- Un resume trattenuto dice il blocco della sua attesa, non quello pubblicato dal tick
- Misura il raise del browser su WebView2, non solo su WKWebView
- Il buco del raise su WebView2 si chiude: e' misurato, non piu' dedotto
- I quattro rami del motore del carico insieme: test al prezzo misurato di una card, frasi del budget in un modulo loro
- Name the clock string in English in the dormant cause spec
- Record the e2e route file crossing 800 lines for the orphan endpoint
- La board di un progetto porta le 120 chiuse più recenti, come il feed

## 2.2.324 — 2026-09-15

### Sotto il cofano
- il giro completo di un endpoint, e il confine che non si vede
- Rename the warm-up handle to a word the identifier gate knows
- Say why a pane went dormant instead of just that it did
- Baseline bloat riallineata dopo il merge di main
- Registra la crescita di topic-browser-window fra i due scenari nuovi
- Registra dispatch-capacity.test.ts, cresciuto su main e mai iscritto
- Un cancello aspetta se stesso invece di partirgli accanto, e l'attesa non consuma la sua scadenza
- I due test del sync aspettano la scrittura, non l'orologio
- un default nello snapshot, e via il test che non poteva fallire
- Scrivere i due requisiti che i test gia' provavano
- Le due prove a orologio dello shard 0 aspettano l'effetto, non il tempo
- Record the bloat the dispatch-budget merge brought in
- Togliere da types.ts il tipo che lo portava oltre la riga
- I test del freno della flotta in un file loro: CI di main rossa su check:bloat
- Commenti del test del freno della flotta in inglese: CI di main rossa su comment-language
- Spuntare i passi fatti nella change

## 2.2.323 — 2026-09-14

### Sotto il cofano
- Il verdetto del pannello è quello del cancello, e zero core a disposizione è un tetto
- Il commento del test non nomina Bun.serve: 'serve' e' una parola italiana per il banco
- Endpoint configurabili: CRUD REST e finestra per modello nello snapshot
- Il marker degraded si ritira, e ora la barra se ne accorge
- L'agente guida e la pagina resta visibile: lo stato passa nell'icona della scheda
- Terminal input is queued until the reattach is proven
- A loopback URL opened from the chat navigates instead of dying on the new tab
- Il foglio dell'indirizzo non riapre da solo quando cambia il layout
- L'asse memoria adesso c'e', e conta anche quello che ha appena ammesso
- La finestra la dichiara il provider, non la indovina una tabella
- Il wire porta l'asse che blocca: le fixture del client lo dichiarano
- Il git del test dei checkpoint porta l'ambiente isolato del preload
- Point provider-picker and composer-model-memory E2E specs at the always-ready claude-code engine
- Le guardie che mancavano, e i due documenti che dicevano il contrario
- aggiungere, provare e togliere un endpoint
- The loopback seed fires even when the pane already shows its target url
- I cancelli: inglese nei commenti nuovi, tre parole dichiarate, un export morto in meno

## 2.2.322 — 2026-09-14

### Sotto il cofano
- Gli e2e delle aperture: il link va nella finestra, l'agente non muove il layout
- Solo il comando del composer va nella finestra: l'evento ha due produttori
- Il ripiego riprende il suo split: e' il ramo che la card chiama invariato
- Il budget dei due scenari 04 segue il lavoro vero che fanno
- TABLINK-09: il ripiego del permalink morto si guarda dove ora cade
- Gli scenari 04 misurano quello che dicono di misurare
- La stessa porta anche dentro una finestra di progetto
- 04d chiede il budget dei suoi fratelli: e' il piu' lento dei quattro
- La quota è sul libero: chi non è nostro ha la precedenza
- Il raise del browser smette di essere macOS-only: WebView2 e WebKitGTK hanno un braccio
- Il tetto sul libero non salta piu' a ogni respiro della macchina
- Commenti della quota sul libero in inglese: il rail comment-language su main era rosso
- Pannello del carico: una riga viva, il resto in «Come funziona» (card 01346d11)
- Il lucchetto prima di ogni effetto: un avvio che perde la corsa non tocca niente
- **e2e** · stabilize task-model-labels add-menu click under load
- Endpoint OpenAI-compatibili configurabili: nucleo server

## 2.2.321 — 2026-09-14

### Sotto il cofano
- Riallinea con T6 e corregge i numeri misurati nella nota
- **e2e** · aggiorna durate shard dal nightly del 2026-09-14 [skip ci]
- Gradino tipografico dichiarato sul chip e pulizia della scrittura lasciata dal test
- Finestra non incastrata in aree strette; la X parcheggia
- Comando di riapertura nella topic e soglia che tiene la barra raggiungibile
- Il composer resta scoperto e cliccabile accanto alla finestra agganciata
- Etichetta citata marcata allow-italian e baseline dello spec aggiornata
- La finestra minimizzata tiene la sua banda sopra il composer
- Il lettore del pavimento rilegge il riferimento invece di catturarlo
- La banda del composer, non un pavimento: la finestra sceglie il lato libero
- La barra e non il contenitore: la finestra scansa i comandi del composer
- Via i file di servizio finiti nel commit precedente
- Scenario 01r falsificato: il commento e la baseline dello spec
- La porta la registra la chat, non la finestra montata

## 2.2.320 — 2026-09-14

### Sotto il cofano
- Lo scenario del progetto ripulisce lo stato del server
- Registra la misura del ramo unito senza alzare il tetto

## 2.2.319 — 2026-09-14

### Correzioni
- **ui-state** · compare a read with what landed during ITS flight
- **ui-state** · a counter that went backwards, and a deletion that counts as applied

### Sotto il cofano
- la grassezza del fixture e' un dato, non un tempo
- Scala z, una sola larghezza ceduta, ritorno dal web
- un file non e' un altro solo perche' si chiama uguale
- **ui-state** · name the task id helper in English
- La finestra della topic: quattro scenari, e le tre cose che li tenevano rossi
- la chiave del registro e' il contesto, non il contesto piu' la query
- Rimisura il bundle dopo il riallineamento e corregge la nota
- Dichiara il requisito coperto dai test nuovi
- un posto si presta, non si regala

## 2.2.318 — 2026-09-14

### Correzioni
- **ui-state** · a read may not undo a frame that landed while it travelled

### Sotto il cofano
- The roster test waits for the answer it asserts, not for a message on the way there
- la decisione sul viewport la prende il wiring, e il Mac che riparte ritrova il suo posto
- La finestra della topic esiste anche dentro un progetto
- Il calo dei nodi del browser scritto con la misura: 3 sono di T4, 26 delle card prima
- i due test nuovi rimettono a posto il processo che hanno sporcato
- Il piano dello scrim del menu esce da una costante
- Registra la crescita di i18n-it nel bloat baseline
- il caso del ponte con un client attaccato non corre piu' contro se stesso

## 2.2.317 — 2026-09-14

### Correzioni
- **ui-state** · hold a write's protection until the server answers
- **ui-state** · arbitrate an in-flight write against inbound frames by server_seq
- **ui-state** · re-read a key the resync had to skip, and cap the flight safely

### Sotto il cofano
- la pane non disegna più niente di permanente sopra la pagina
- il tipo della scheda è un'icona nella tab, i commutatori stanno nel foglio
- Topic browser window: the surface, and the way out of a promoted id
- i quattro test del browser guardano dove i comandi sono adesso
- a pid is not a liveness test, and a probe that cannot find anything is a second of someone's morning
- la negazione di TOPIC-BROWSER-03 è geometria, non tre testid contati a zero
- Move the daemon's two files into a module of their own
- l'icona di condivisione solo dove la sessione è una scelta
- commenti in inglese, e la citazione del requisito marcata allow-italian sulla sua riga
- arbitro del viewport: chi comanda e' il dispositivo, non il socket
- il primo tocco parte prima della rivendicazione del viewport
- la copertura dell'arbitro entra nel gate delle PR
- il nome del filtro nel test della porta sola e' inglese anche per il cancello
- il contratto del protocollo conta anche il messaggio che chiede la misura
- il pavimento «la pane è montata» scende a 10, perché il browser disegna 29 nodi in meno
- a probe must not occupy the port, and a restarting server is not an absent one
- Tornata 4 spuntata, con le tre cose che la misura ha cambiato
- il commutatore di resa nel foglio solo su una pagina vera, come la pillola che sostituisce
- La finestra browser della topic: componente, spazio ceduto, E2E
- Commento in inglese nella E2E: il gate del linguaggio non passa una riga italiana
- A wait that gives up quietly blames the wrong test
- il Mac in loopback ha un'identita' stabile nell'arbitro del viewport
- ogni pane dice il proprio nome, e l'arbitro finalmente la riconosce
- The waiting loop becomes testable, and its patience becomes a duration
- il `.last()` sulla pagina era un lancio di moneta sull'UUID del topic
- **ui-state** · pin the guards nothing was holding, and pay the entry budget
- l'icona di condivisione torna dove la condivisione c'e' davvero
- Finestra della topic: l'invariante una-pagina-un-posto, e la via di ritorno
- A test that counts rounds cannot see a clock being reset

## 2.2.316 — 2026-09-14

### Sotto il cofano
- il foglio ascolta Esc e clic fuori prima che arrivi il suo corpo
- Port probe: one English name for the API the rest of the tree now imports
- la variante del foglio pigro prende il suffisso 02b
- Residuo non committato, messo al sicuro dalla potatura
- browser condiviso: la misura della pagina la legge una funzione sola
- il riconcilio parte anche se il primo aggancio al ponte fallisce
- E2E dell'arbitro del viewport: chi guarda non rimpicciolisce chi usa
- the address is part of the answer, and a live daemon forbids a sidecar
- Il mirror deve essere la superficie in cima, non solo un elemento con un box
- la misura del viewport si chiede alla pagina, non si da' per scontata

## 2.2.315 — 2026-09-14

### Sotto il cofano
- Topic browser window: one sheet, one place
- Names the gate can read: expandedWidth, nextActive, reload…
- browser della topic: l'ordine z e' l'ordine di creazione, e il trascinamento va da fermo
- dichiara i due motori non sondati invece di dirli portati
- le finestre d'attesa passano dal fattore di carico
- la tab è l'unica chrome, e apre un foglio
- **e2e** · il foglio al posto delle quattro superfici, e una negazione che può fallire
- server-watch-supervisor: anche qui le attese passano dal fattore di carico
- A window that survives its own round trip, and a row that dies with its topic
- il foglio in un portal, la spia cliccabile, e tre rossi spiegati
- la spia è due volte, perché le due corsie si danno il cambio
- projectLayoutSync durability: un solo fattore per i tetti e per le attese
- Tornata 3 chiusa, e due requisiti che descrivevano il rimedio invece del male
- Wait for the condition, not for the clock
- Revert "projectLayoutSync durability: un solo fattore per i tetti e per le attese"
- The same clock, one file over
- bind first, then ask who holds the port
- Three more clocks, same cure
- Residuo non committato, messo al sicuro dalla potatura
- il contratto dei 15 s si misura sui ritardi chiesti, non sull'orologio
- riordina sul posto e non toglie la tastiera alla pagina
- browser della topic: i numeri del trascinamento letti per quello che dicono, e l'ordine z chiuso solo su WKWebView
- il battito lo risponde il runtime, senza svegliare l'oggetto ibernato
- relay client: la prova di vita e' per filo, e qualunque frame lo e'
- relay finto: al battito della macchina risponde pong, come il Durable Object
- Durabilita' del canale progetto: si aspetta la fine della catena, non la chiave
- Durabilita' dei tombstone: il test RETAINED torna a vedere il PUT fallito
- Finestra della topic: al resync una riga sparita e' una cancellazione
- Ponte WS: forget solo su archived=true, e lo store della finestra fuori dall'entry
- BROWSER-CHAT-02 intero nel delta, e il download chiesto ad Attilio
- il foglio si chiude da ogni fuoco e da ogni clic, e non pesa sull'ingresso
- **e2e** · «nessuna riga» misurata come geometria ovunque, e i passi che mancavano
- il battito torna a risponderlo l'oggetto, non il runtime
- il corpo pigro del foglio dichiara il suo tipo, e il build torna a compilare
- topic browser: l'import pigro dello store elenca cio' che usa, e knip torna a vederlo

## 2.2.314 — 2026-09-13

### Sotto il cofano
- browser-della-topic approvata, tab-is-the-chrome in archivio senza farla

## 2.2.313 — 2026-09-13

### Sotto il cofano
- il sì si chiede con un blocco di dieci righe, e tre change finite vanno in archivio

## 2.2.312 — 2026-09-13

### Sotto il cofano
- bozza browser-della-topic (finestra a tre stati, tab come chrome, viewport arbitrato)

## 2.2.311 — 2026-09-13

### Novità
- **ai** · choose execution before compatible models

### Correzioni
- supervise production server watcher
- keep watcher lease owner-only
- **relay** · isolate replacement connection generations
- **chat** · la finestra di contesto torna su ogni riga del picker
- **e2e** · i tre flaky del 13/09 erano una corsa col mount e un layout ereditato

### Prestazioni
- **bundle** · vista ospite e menu del picker escono dal chunk d'ingresso
- **bundle** · la vista ospite resta calda per chi torna da ospite

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-09-12 [skip ci]
- Serialize updater manifest release upload
- Preserve durable task preview evidence
- Cover bundle-less durable preview regression
- keep project focus regression behavioral
- L'avvio delegato ora richiede due consensi confinati
- La revoca delegata resta verificabile fino all'arresto
- La revoca owner resta autenticata sul tunnel
- Le revoche pendenti ripartono senza la UI
- I metadati delegati rispettano i gate della board
- La capability ha un solo contratto condiviso
- L'attore della run resta visibile anche per dispositivo
- I chip delegati restano leggibili nei due temi
- Il test locale usa il catalogo coding effettivo
- Residuo non committato, messo al sicuro dalla potatura
- Resolve canonical project grants and preserve live revocation
- Select an available model through the authorization form
- Use set cardinality for readable project grants
- Align the project catalog parameter with repository naming
- mark in-memory project paths
- Declare the release manifest command as an entry point
- **e2e** · aggiorna durate shard dal nightly del 2026-09-13 [skip ci]
- Una voce vuota nel Keychain non oscura più quella viva
- Sotto Bun senza USER l'utente di login non è «unknown»
- Port squatting: match Topics by shape and real port
- invalidate stale marker on foreign port squatter
- Fix port-squatter typecheck findings
- Il relay confronta readyState con 1, non con WebSocket.OPEN
- GUEST-09: /run di un ospite ora lo rifiuta la capability, non il cancello
- Il watcher del server leggeva gli mtime solo in dialetto BSD, e su Linux perdeva il reload
- picker-keyboard-nav: segue il selettore a due livelli della card 05807e8e
- tool-call-ui: i locator stanno dentro la pane del topic, non su tutta la pagina
- Il cricchetto degli skip scende a 25

## 2.2.310 — 2026-09-12

### Sotto il cofano
- Il commento quieto non se lo ricordava, e spegneva i bottoni della domanda sopra

## 2.2.309 — 2026-09-12

### Sotto il cofano
- Lo split dentro un progetto spariva al ricarico: la compagna era una bozza
- Il sonno del test era stato allargato, il suo tetto no
- Su Windows il pannello elencava tasti che non esistono
- Il runner di CI non e' CARICO, e' lento: il fattore da solo non bastava
- Il drenaggio dei terminali aveva la fretta di questo Mac, non il tempo di un runner

## 2.2.308 — 2026-09-12

### Sotto il cofano
- La scala tipografica atterra davvero: 1778 misure ad-hoc diventano 12 gradini
- Le due classi di Tailwind portavano anche un'interlinea, e l'avevo lasciata cadere
- Rimettere `undefined` non e' rimettere: la chiave resta, e il file dopo ci crede
- La decisione sul tetto di spesa esisteva, e viveva solo in un ramo di agosto
- Lo scatto automatico cancellava l'evidenza che l'agente aveva scelto
- Il gradino `body` della scala era anche un token COLORE, e vinceva il colore

## 2.2.307 — 2026-09-12

### Sotto il cofano
- Un cancello per i mock di modulo che nessuno ritira
- Il cancello nuovo era in CI e non nella barra: la barra avrebbe detto verde dove CI va rossa
- La riga per cui la checklist mostra i chip era proprio quella che nascondeva
- I cancelli di lingua non guardano i file che git non traccia
- Il banco e2e era l'unico dei tre a non misurare il carico che ha sotto
- I rail li avevo lanciati prima di finire di scrivere i file
- 67fc5f893 conteneva anche il guardiano dei terminali, non solo i rail

## 2.2.306 — 2026-09-12

### Sotto il cofano
- Il menu utente riordinato, e i cinque posti che ancora camminavano per la strada vecchia

## 2.2.305 — 2026-09-12

### Sotto il cofano
- La pane browser che cambia gruppo non ricarica piu' la pagina
- Un errore sollevato dentro un timer uccideva il file di test successivo
- RESIDENCY-03 chiedeva al DOM chi fosse la chat attiva, e da ieri il DOM non lo sa piu'
- Il mio test toglieva `window` in un modo che in CI non lo toglieva
- `mock.restore()` non ritira un `mock.module`, e quattro file ci contavano
- I miei commenti di stanotte in italiano, e uno spread che rendeva tre moduli ciechi

## 2.2.304 — 2026-09-12

### Sotto il cofano
- La pane ingrandita prendeva meta' della superficie, e l'altra meta' restava una banda vuota
- La board era un rettangolo nero per chiunque non avesse la finestra a fuoco
- Il change dell'onboarding non si archiviava perche' meta' di un requisito non la provava nessuno
- Il confine ermetico si fidava di aver ucciso le sessioni di terminale, e non chiedeva mai conferma
- Il menu utente ripeteva le impostazioni e nascondeva la cronologia dietro un tasto secco

## 2.2.303 — 2026-09-11

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-09-11 [skip ci]
- pane-zoom: l'innesto sulle due griglie, il gesto, la cornice e la suite e2e
- pane-zoom: i cancelli finali, e una parola che era del prodotto prima che del codice
- Riporta main nel ramo, e togli un debito che il cancello ha reso finto
- Il mock che restaurava il modulo intero lo rendeva invisibile al cancello sul codice morto
- Il commento che spiegava il cancello era scritto nella lingua che il cancello vieta

## 2.2.302 — 2026-09-11

### Correzioni
- **bundle** · una funzione da dieci righe non deve trascinarsi dietro il drag-and-drop

## 2.2.301 — 2026-09-11

### Correzioni
- **site** · `auth` incollato a un identificatore non è la rivendicazione

### Sotto il cofano
- fix comment-language baseline: fleet-usage.ts count was still 169 after the split, real value 75
- **board** · cover the dispatch-model option builder that keeps the stored value visible
- Add e2e spec: org project list follows the selected group
- Rename Italian identifiers in the new e2e spec to English
- **landing** · don't scan the auto-generated changelog for the auth claim
- **landing** · drop the changelog exemption, keep main's narrower regex fix

## 2.2.300 — 2026-09-11

### Correzioni
- **kill-agent-tree** · drop the quoted Italian UI label from an English comment
- **test** · il budget dell'attesa si DERIVA dalla grazia, non si indovina
- parse Codex usage-limit dates in UTC, not locale time
- **preview** · un vettore non ha densità, e il pavimento la misurava lo stesso
- **test** · due casi argv portavano un budget da timeout, e sotto carico scattava
- **preview** · anche il secondo chiamante del cancello inoltra il flag
- **test** · la NASCITA di un processo segue il carico, come tutto il resto del file
- **e2e** · trenta bande grigie pesano come una tinta piatta, e il cancello aveva ragione
- **e2e** · un trigger nel DOM non è un trigger cliccabile, e questa copia era rimasta indietro
- **checks** · la terza volta che la coda del referto è tutta rumore, e stavolta senza una stringa da nominare
- **board** · keep the stored dispatch model visible when its provider is down

### Sotto il cofano
- Remove the Settings Privacy page, an exact duplicate of the Profile pane dropdown
- fix identifier-language baseline: fleet-summary.ts was untracked at the previous update-baseline run
- comment-language: record fleet-summary.ts and lock in only-decreasing debt elsewhere
- propose collaborator-activity (task ef40fa34)
- **rails** · `rss` è vocabolario di questo progetto, non un nome da rinominare
- Scope the org project list to the selected group, wire sharing on it
- collaborator-activity: resolve guest comment authors to person+device, add person/computer board filters
- **projectLayoutSync** · widen fixed-delay margins, unrelated flake blocking delivery
- settings-mobile e2e: drop Privacy from the walked nav list
- Rename the org-project row type off Project (mirrors server already)

## 2.2.299 — 2026-09-11

### Correzioni
- **layout** · a project tab reads as a project even selected and icon-less
- **preview** · reject blank/empty-shell previews on the manual and live-capture gates
- **test** · «e' morto» non e' «era gia' morto in quell'istante»

### Sotto il cofano
- Stopping a card now kills the agent's whole process tree, not just the turn
- Extend provider-hold to Codex usage limits (AGPT-01)
- split fleet-usage.ts: pure summarization moves to fleet-summary.ts

## 2.2.298 — 2026-09-11

### Correzioni
- **spec-coverage** · R1 sees an id claimed by an OPEN change's delta as in flight, not dangling
- **terminal-e2e** · teardown flush of project panes now CAS-guarded

### Sotto il cofano
- lo stato del memo provider non e' roba da repo

## 2.2.297 — 2026-09-11

### Correzioni
- **share** · la scala dell'ospite esce dal file di componente, e i tre rail che il merge ha scoperto
- **projects** · un proprietario sconosciuto non e' una regola assente
- **dispatch** · il freno della memoria smetteva di contare cio' che il Mac non poteva dare
- **test** · tre file di test dell'auth nativo non azzeravano TOPICS_CREDENTIALS_KEYCHAIN
- **lint** · translate new test comments to English per check:comment-language
- **dispatch** · il tetto del compressore era tarato sulla riga sbagliata di vm_stat, e esce
- **dispatch** · il pavimento nativo prezzava la sessione, non i check che lancia
- **checks** · il tail di un check rosso non e' piu' fatto solo di avvisi colore

### Sotto il cofano
- Un contenitore apre la porta, non consegna la penna
- **dispatch** · il pavimento passa dai due campioni veri, non da un ragionamento
- **dispatch** · dove cade il pavimento, e quale freno NON manca
- **dispatch** · dove si rompe la memoria, e in che ordine
- pane-zoom onda 1: i moduli puri, il chiavistello nativo, il registro delle chord
- **dispatch** · il tetto del compressore ha un numero contro, non solo un argomento
- **dispatch** · il buco non campionato e' largo 1,4 GB, non sette

## 2.2.296 — 2026-09-10

### Novità
- **board** · focus task detail on the conversation
- **board** · compact supplementary delivery notes inline
- **board** · make task conversations clear and actionable
- **board** · align task preview with the floating chat composer
- **providers** · make GPT setup and coding selection reliable
- **tasks** · choose automatic models across coding providers
- **grants** · granular guest levels for collaboration and remote runs
- **projects** · PATCH accepts orgId, owner-only
- **board** · il coordinatore si apre dentro la Kanban, con il suo glifo
- **codex** · resume threads instead of resending truncated history
- **shell** · la finestra nascosta si aggiorna da sola, e ricaricare non perde piu' memoria
- **chrome** · il menu utente e' largo quanto la colonna, e smette di dire tre volte le stesse due cose
- **perf** · il pannello prestazioni si legge, e le sue righe dicono come stanno rispetto al totale
- **perf** · il consumo si legge per sessione e per progetto

### Correzioni
- enforce project paths and device revocation across transports
- reject destructive client build destinations
- keep failed migrations unrecorded and retryable
- release coalesced requests when response bodies fail
- pause system polling while the page is hidden
- restore profile focus when closing its menu
- update vulnerable dependencies and deduplicate CodeMirror
- keep security audit output and regression checks reliable
- make task session details expandable without hiding replies or media
- share bounded process probes and run one detection loop
- isolate E2E runs, cleanup and report ownership
- preserve serial test semantics in the parallel runner
- **chrome** · la scheda selezionata si distingue, misurata
- **gates** · il fixture del cancello relay porta anche client/package.json
- **board** · show landing only for applicable deliveries
- **board** · keep the wait visible when the drawer opens
- **board** · show each delivery attachment once
- **relay** · give the lint-gate fixture the module kind its config needs
- **layout** · repositioning a tab no longer reloads the pane
- **ui** · make provider limits readable and actionable
- **dispatcher** · scope plan holds to Claude task providers
- **board** · keep acknowledged task comments visible
- **board** · explain fresh-session queue events clearly
- **providers** · preserve Codex routing during snapshot refresh
- **board** · clarify general auto and preserve model labels
- **tasks** · read saved feedback before fresh execution
- **codex** · keep MCP turns live
- **codex** · preserve nullable MCP results
- **test** · align review gate contracts
- **codex** · block Claude child spawning
- **terminal** · guard Codex child spawn route
- **landing** · patch audited dependencies
- **dispatch** · retain automatic reasoning effort
- **tasks** · clarify comment authors and check results
- **e2e** · rename gotoSidebar to navigateToSidebar for identifier-language gate
- **settings** · dire lo stato del provider nella lingua di chi legge
- **auth** · declare guest-share level refusal codes in shared/auth-codes
- **i18n** · add missing auth.err phrases for manage_level_required/unknown_level
- **board** · open Details tab when adding a subtask or opening its drawer
- **board** · un commit di consegna vuoto non vale piu' come «atterrato»
- **task-chat** · fold settled failed actions into session details
- **worktrees** · un repo senza main non e' un repo rotto
- **board** · il gemello dell'anteprima non poteva rendere, e due spec lo cercavano
- **codex** · retry fresh once when a resume dies mid-turn
- **board** · la ricevuta non puo' smentire cio' che la card deve ancora
- **e2e** · RECAPTURE-01 aspettava un testid che nessuno rende
- **board** · un commit vuoto non assolve piu' nemmeno il RAMO
- **e2e** · BOARD-LAND-01 cercava «Landa su main» nella conversazione
- **board** · una bozza di revisione non resta nascosta dietro una linguetta
- **gates** · clear identifier-language debt surfaced by the pre-review realign merge
- **native** · un rifiuto dell'API non è una risposta mancata
- **gates** · english identifier names in history-rehydrate.test.ts
- **sidebar** · i messaggi di stato (offline/reconnecting/cached data) diventano pill come l'avviso di consumo Claude
- **lang** · rinomina i nuovi nomi italiani che bloccavano il gate identifier-language
- **chat** · a turn closed from outside its own row is not a turn that ended
- **rails** · due nomi italiani nel test del ricarico bundle
- **native** · la storia ricostruita porta di nuovo i tool call, con un tetto
- **terminal** · la finestra di avvio non ha diritto a un 404
- **client** · un dato vecchio lo dice, e un guasto al boot non resta muto
- **board** · due regressioni nate dalla risoluzione del merge, non dai rami
- **usage** · il contratto sta in shared/, e nessun path di casa nei test
- **quiescence** · chiedere il riavvio due volte non apre due attese
- **spec** · i tre test di ieri sera dichiarano cosa provano, e le spec lo hanno
- **usage** · due export che nessuno importava, e un contratto applicato invece che descritto
- **bloat** · registro le 52 righe che ho aggiunto io, non la crescita di tutti
- **deadcode** · il caricatore della colonna progetto smette di accecare knip

### Prestazioni
- avoid redundant board work and duplicate context analysis
- reduce WebSocket fanout work and compress remote snapshots
- cache type and lint checks with verified invalidation
- **orchestrator** · al coordinatore la stessa fetta che legge la board
- **boot** · il cancello del primo frame aspetta solo cio' che la finestra disegna
- **boot** · la sezione Git chiusa non monta piu' il pannello, e il secondo salto arriva caldo
- **boot** · le tre sonde dev leggono il frame che il server manda gia', invece di chiederlo
- **bundle** · la colonna di progetto esce dal chunk d'ingresso

### Sotto il cofano
- make clean checkout setup reproducible
- tighten quality baselines after cleanup
- record senior quality review and validation evidence
- record conversation and performance validation
- **chrome** · nomi e commenti in inglese nel cancello CHROME-13
- **layout** · English names in the reposition spec
- **relay** · the lint gate fixture can actually run eslint
- **settings** · keep provider setup inline and separate tools
- remove private project name from performance review
- **tasks** · align model selection identifiers
- **chat** · exercise declared woken provider
- **codex** · keep spawn regression scoped and traceable
- **dispatch** · consolidate automatic model coverage
- record live runtime and effort verification
- **db** · refresh embedded migration manifest
- **relay** · avoid nested lint runner in gate probe
- **relay** · remove duplicate lint probe
- stabilize client build fixture under shards
- **e2e** · follow task detail tabs
- **e2e** · aggiorna durate shard dal nightly del 2026-09-09 [skip ci]
- **board** · reach the unblock choice where it now lives
- **automatic-gpt-task-model** · record live acceptance on the two real tasks
- Pinned calendar tile: hover/focus preview instead of click-expand ICS band
- retrigger pre-review checks after clearing stale /tmp e2e sandboxes
- add CODEX-02 for exec resume thread persistence
- unblock static-rails baseline drift inherited from main
- **board** · un cancello sulle opzioni dei sensori, che era il buco vero
- **branch-status** · rename vuoto to empty, an identifier-language gate miss
- **unit-shards** · serialize codex-complete.test.ts, a real OS-timing racer
- **e2e** · apri la linguetta prima di cercarci dentro
- **e2e** · il guardiano dell'azione fallita guarda il drawer, non la chat
- **e2e** · il cassetto del coordinatore si guarda, non solo si asserisce
- **e2e** · aggiorna durate shard dal nightly del 2026-09-10 [skip ci]
- **board** · one shared task-model catalog and menu across composer, drawer, board settings
- **e2e** · la riga Git chiusa mostra il ramo, non lo cambia
- Il pannello sa dire quanto costa una sessione, non solo quanto pesa la flotta
- Rinomina i due nomi che il cancello della lingua non conosceva
- Scrivi accanto alla query quanto costa davvero
- La scala di un ospite si ferma a edit, e la rotta delle condivisioni si richiude
- **e2e** · il livello di un ospite, attraversando la catena vera

## 2.2.295 — 2026-09-08

### Sotto il cofano
- Nel menu utente nessuna voce si apre piu' dentro la colonna
- Un livello che cresce dopo essere stato piazzato finisce fuori dallo schermo

## 2.2.294 — 2026-09-08

### Sotto il cofano
- La coda della riga agenti porta due numeri, non tre su cinque
- Il verdetto sulla pane browser e' l'indirizzo, non i pixel
- Rapporto Windows 2.2.292: il banco esce zero e la pane prende un indirizzo digitato

## 2.2.292 — 2026-09-08

### Sotto il cofano
- the pane takes a typed address again, and the gate is red elsewhere
- Il banco Windows leggeva la geometria di ieri e un pannello che c'era
- Chiedere la barra indirizzi chiede anche la tastiera
- Aggiunge al rapporto Windows la passata con le letture corrette
- **e2e** · aggiorna durate shard dal nightly del 2026-09-08 [skip ci]
- Rimette verde la nightly: due spec che descrivevano un contratto cambiato
- Il banco dello streaming chiede il trascritto intero, invece di misurare la coda

## 2.2.291 — 2026-09-08

### Correzioni
- **editor** · l'anteprima di un file punta al data server, non all'origine del guscio

### Sotto il cofano
- the chat surface stops ignoring the language selector
- Chiudere una pane lasciava la tastiera a nessuno, e Ctrl+K moriva li'
- **e2e** · the paste probe targets the composer by testid, not by its English label
- the composer's screen-reader hint follows the language too
- server error payloads in English, publish failures keyed on the client
- **pty-bridge** · the wait for the dead child is a ceiling, not a stopwatch
- Il test dello shutdown del ponte allarga le attese con il carico
- L'audit mobile misurava cinque schede su dieci, e il Calendario nessuno
- the card chips and queue phrases come from the catalogues
- the project label follows the language too
- **editor** · la lettura del sorgente HTML resta una fetch relativa
- Fix the four reds the pre-review shards found
- Un file locale nel pannello arrivava a un'origine senza server
- Re-run the pre-review shards on a fresh commit
- Il round-trip nativo asserisce anche l'indirizzo che la view dichiara
- La rotta non riesegue i browser tool che il runtime esegue gia'
- Il tetto dei test con git vero segue il carico della macchina
- Su Windows la barra scritta a mano metteva fuori dal progetto cio' che ci sta dentro
- Un turno finito non deve piu' una scrittura differita
- Un turno finalizzato scrive subito, non a timer
- Il freno "per risorse" diventa un budget in % del PC, e congela l'eccesso
- Il verdetto di un hook si chiude sui tubi, non sull'uscita del processo
- separate the three window commands, and make them measurable
- floating mode drops the DWM backdrop, so a gap is a gap
- Non riesportare al client un default che nessuno legge
- the top row stops being a step and the bottom row stops floating
- Il banco del semaforo misurava due corse dello STESSO cancello
- La rotta della chat esegue solo i control tool che ha registrato lei
- The contrast gate follows a token declared as another token
- Rimette verde la CI: uno snap che rubava il drop, e cinque attese scritte per l'interfaccia di ieri

## 2.2.290 — 2026-09-07

### Sotto il cofano
- The forget-site clip looked for the address on a tab that writes the title
- the WS frame IS the update, so the feed stops being re-read for it

## 2.2.289 — 2026-09-07

### Sotto il cofano
- measure the stall from inside the loop, not from the request queue
- a browser-pane probe that answers with something other than pixels
- end the reattach loop that filled 22% of the server log with 404s
- rephrase a comment line the language gate read as Italian
- rename the FFI struct buffers to English (identifier gate)
- the review-checks timing cases stretch with the machine, not against it
- La pane su Windows non era vuota: le arrivava la tastiera di nessuno
- the reading that says the Windows pane was never the problem
- the report pointed at files the next run overwrites
- Serve the bundle precompressed on :3333

## 2.2.288 — 2026-09-07

### Sotto il cofano
- the 2.2.287 desktop run on Windows, the browser pane still does not load

## 2.2.287 — 2026-09-07

### Sotto il cofano
- wv2probe, la misura del deadlock su Windows vero

## 2.2.286 — 2026-09-07

### Correzioni
- **tauri** · browser_open non puo' nascere dentro la callback IPC di WebView2

## 2.2.285 — 2026-09-07

### Sotto il cofano
- Wait for the killed child to disappear, instead of asking once

## 2.2.284 — 2026-09-07

### Sotto il cofano
- Fix the PTY bridge dying on Windows before it ever listens
- l'agenda sotto la tessera fissata, e la sincronizzazione configurabile
- Path containment: compare with the platform separator, not a hardcoded slash
- Say why the bridge's sibling import is not a runtime dependency
- Nomi che il cancello dell'inglese conosce, e il formato che si chiama come il suo file

## 2.2.283 — 2026-09-07

### Sotto il cofano
- Run the shipped Windows build on a real desktop, and measure it
- The Windows report and its captures land in the repo
- Il separatore di un percorso e' due caratteri: su Windows l'id di board era la strada intera, non la cartella
- Nomi inglesi per l'anello: CIRCUMFERENCE e DispatchLoadSummary
- Il banco della migration parla inglese anche nei nomi: POSIX non e' una parola che il cancello conosce
- La CLI installata si puo' dichiarare: elenco degli agenti e percorso a mano nelle Impostazioni
- Una sola porta alle impostazioni: il gesto e' dichiarato una volta, il ⚙ e il popover ci si appoggiano
- Un ack del ponte che arriva dopo il 502 non deve uccidere il server

## 2.2.282 — 2026-09-07

### Sotto il cofano
- Il presidio del teardown cerca listenerPids invece di un lsof scritto a mano: quello che difende resta l'ordine fra domanda al lock e kill sulla porta
- Il carico del dispatcher si legge anche quando va tutto bene

## 2.2.281 — 2026-09-07

### Sotto il cofano
- Le spec non scrivono piu' in un /tmp letterale (su Windows e' C:\tmp, fuori dall'isolamento) e le pulizie sopravvivono a un handle ancora aperto
- Una pulizia che il sistema rifiuta non e' un rosso: removeTmpDir al posto di 137 rmSync copiati
- Il picker pesa dove gira la macinata, non che esista
- Anche la pulizia del progetto di file passa da removeTmpDir: era l'ultima rmSync che faceva cadere il file di spec sulla cartella occupata
- La ricetta Windows entra nel repo: docs/ e' ignorata per default e una procedura che vive su un portatile solo va ricomprata dal prossimo

## 2.2.279 — 2026-09-07

### Sotto il cofano
- La webview grigia dopo il ripristino ha finalmente un cancello che sa fallire
- Il banco e2e sa dove sta girando: lsof, ps e kill hanno un gemello Windows, e il server di test un lanciatore che non passa da bash
- Su Windows si ammazza con /F: il kill garbato non lo riceve nessuno (console senza message loop) e il teardown aspettava i suoi dieci secondi per niente
- topwin ricostruisce il bundle a ogni sync: tar timbra i sorgenti con l'ora della copia, quindi public/ nasce gia' vecchio e il global-setup aspetta un watcher che li' non c'e'
- La ricetta e2e su Windows, e il giro senza tetto ai fallimenti: con il tetto a otto la prima passata ha lasciato 315 spec non eseguite
- La regola dei Chromium da raccogliere sta in un posto solo: era copiata a mano nei due file con un commento che chiedeva di tenerle identiche
- L'aggiornamento del guscio torna a farsi vedere: il controllo gira anche in dev e l'avviso nomina il numero che e' davvero indietro

## 2.2.278 — 2026-09-07

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-09-07 [skip ci]
- Il guscio dichiara l'uso della fotocamera (una tab che la chiede uccideva l'app) e centra il pallino dei semafori, non la sua cornice

## 2.2.277 — 2026-09-07

### Sotto il cofano
- La simmetria si misura dove la scorciatoia è disegnata
- Il divisore si misura dopo che il pannello dei processi e' montato

## 2.2.276 — 2026-09-07

### Sotto il cofano
- La sonda dell'inventario apre un terminale vero invece di seminarne uno morto
- Le spec che fanno del percorso un'identità non lo scrivono più a mano

## 2.2.275 — 2026-09-07

### Sotto il cofano
- Un'installazione di Topics non cerca piu' un runtime sulla macchina
- Le pastiglie del Mac stanno al passo di sistema: 20px fra le origini, non 18
- La geometria delle pastiglie ha una sorgente sola, un riquadro misurabile e il contenuto le rispetta a ogni fotogramma
- WINCTL-02: la geometria delle pastiglie e' un requisito con una spec che campiona ogni fotogramma
- Menu utente: i livelli si aprono di lato, gli agenti si contano dal pulsante
- Stop before close: the loader goes back to being a signal
- I nomi della spec parlano inglese: WORDMARK e sel non stanno nel vocabolario
- submenu fra le parole del progetto, nomi e commenti in inglese nella spec
- Le fixture di project-scripts stanno dove il server le riconosce
- Il test del watchdog aspetta la condizione, non 400ms di orologio
- The spec's headline is English, like every other comment in the repo
- Chiudi i fix banali dell'audit: memo delle card che tiene, icone al posto dei glifi, rete attorno a onError
- I test del file watcher hanno il tetto di tempo che il loro lavoro chiede
- La build non emette più i 40 font KaTeX legacy, e la policy dei backup dice come copiare
- L'attesa del watchdog non interroga il database in ciclo
- Il codec dei messaggi era montato solo in lettura, ora scrive
- Lo sweep di boot non legge piu' i topic archiviati: 5,1 s di event loop bloccato diventano 67 ms
- La cronologia non spedisce gli args di una tool call che ha gia' un detail tipizzato
- Nomi inglesi anche nella sonda: il cancello identifier-language li guarda tutti
- Il catch-up di un turno in volo non ripete le tool call e alleggerisce solo quelle finite
- Aggancia il recupero post-riconnessione alla socket invece che allo stato mostrato
- Il test di isolamento della home conosce le case che le CLI e il runtime si fanno da soli (.bun su Linux, .gemini dove è installata)
- Il Chromium condiviso scende in background quando lo usano solo gli agenti
- Le due righe che il cancello leggeva come italiane, riscritte
- Il commento del catch-up si legge in inglese anche per il cancello della lingua
- Il controllo negativo di turn-write-cost misurava la sua imbottitura
- Una card che mostra i suoi step non scarica piu' il thread del padre
- Il gate del cap dei watcher legge il registro invece di aspettare un evento
- Le spec seguono la coda nuova della tab: il cerchio copre l'ultimo segnale (il loader), lo stop è quello del compositore, l'arco è l'SVG di lucide
- la caduta di una socket e il recupero sulla socket nuova
- I commenti nuovi della spec della geometria parlano inglese
- Il cerchio di chiusura si chiama ring: il nome nuovo arrivato con main non era inglese e teneva rosso il cancello
- Il banco dei watcher aspetta POKANDO, non sperando
- Anche l'ultima occorrenza del nome vecchio diventa ring
- L'identificatore del cerchio di chiusura si chiama ring: il cancello della lingua dei nomi lo fermava sul ramo
- L'attesa del watcher usa il budget del test, non la meta': il rosso misurava il carico
- Nome inglese nella spec della geometria e cricchetti della lingua abbassati alla misura
- Il budget della prima pagina di /api/history si misura in byte, non in messaggi
- Il cambio proprietario riscrive anche devices.role: badge e cancelli tornano a dire la stessa cosa
- La radice dati non nasce piu' come .openclaw: una regola, legacy rispettato
- re-arm the pane-store push on the WS 'open' after a drop
- Le ancore target="_blank" della UI aprono una pane invece di non fare nulla
- La clip prova la meta' che il server non puo' provare da solo
- Le spec delle anteprime scrivono nella cartella media del server (TOPICS_HOME), non in HOME/.topics
- Gli hint da tastiera cedono prima del wordmark, a soglia misurata
- Cambiare scheda non manda piu' 69 KB di stato identico al server
- Le anteprime al boot sono quelle dei topic aperti, non di tutta la storia
- Il test del re-arm di syncServer conta solo i PUT del pane store e importa in una forma che knip vede
- Il contatore di spawn del test git-status conta solo git: in un processo condiviso spawnano anche gli altri
- Il chunk di un file aperto non porta piu' un parser HTML che nessuno ha chiesto
- Sonda e2e: otto click alternati fra due schede, zero PUT del pane store
- I 3 e2e di progetto cercavano una cartella con il nome che il server non usa piu'
- La spec degli hint da tastiera forza la piattaforma Mac: su Linux gli hint non esistono per costruzione
- Tre spec asserivano la scrittura del path con cui avevano chiamato, non quella con cui il progetto esiste
- L'attenzione di un progetto legge i suoi figli, non tutto l'archivio
- Ordina gli import del changelog e togli la IIFE dal link GitHub del profilo
- one load-driven factor for the time windows the tests wait in
- La radice del banco e' canonica: /tmp e /private/tmp non sono due progetti
- La soglia degli hint copre il font più largo (Linux) e tab-sync aspetta lo stato sul server, non una PUT che il focus non manda più
- TAB-SYNC-02b svuota lo store prima di aprire: riaprire una scheda già aperta è un focus e non spedisce nulla
- Scrive nella mappa delle prestazioni la misura del rollup di attenzione
- Togli il doppione di changelog dalla lista delle parole del progetto
- Il generatore del test ha un nome che l'inglese conosce
- I quattro lazy destrutturano l'import: knip torna a vedere gli export di quei moduli
- Le fixture di progetto azzeravano una chiave che nessuno legge
- Drawer subtask tree: fetch children alone, not the node's whole thread
- rename the per-step child count to a word the identifier gate knows

## 2.2.274 — 2026-09-06

### Sotto il cofano
- Il sito framabile non ha un titolo da leggere: la tab scrive l'indirizzo, e il test smette di chiedere un nome che nessuno puo' dare
- La consegna e' un filmato: la tab tiene il nome mentre l'indirizzo si apre e si richiude sotto
- Il dropdown dell'indirizzo non mangia il click che lo chiude, e la tab vuota si chiama nella lingua della app
- La tab vuota si legge in entrambe le lingue nella spec, e il commento non cita l'italiano
- Il secondo assert della tab vuota legge entrambe le lingue; il tetto DOM del banco di crescita sale sopra il suo rumore misurato
- Il test del giudice di crescita finge una perdita sopra il tetto nuovo, non uguale

## 2.2.273 — 2026-09-06

### Sotto il cofano
- La corsia del nodo remoto esce dal dispatcher e la baseline del bloat torna quella di prima
- Il modulo nuovo parla inglese come chiede il repo
- La tab browser scrive il titolo e apre l'indirizzo in un dropdown sotto di se'

## 2.2.272 — 2026-09-06

### Sotto il cofano
- La corsia remota pesa 529 righe sul dispatcher, e la baseline lo dice
- La colonna del nodo entra nel cancello che pretende ogni campo pieno
- Il test del watcher aspetta l'evento fino a 30 s: a nice 15 sotto carico, 6 s erano un rosso senza colpa
- Il budget del watcher si allunga col carico, come gia' fa il timeout esterno
- Il watcher non da' per caricato cio' che e' piu' nuovo del boot: il merge arrivato dopo il riavvio chiede il suo

## 2.2.271 — 2026-09-06

### Sotto il cofano
- Il file temporaneo del messaggio di commit non e' parte della consegna

## 2.2.270 — 2026-09-06

### Sotto il cofano
- Anche la CLI di una card si fa da parte: demotata allo spawn, i suoi Chromium ereditano
- L'inventario della barra: il loop di retry ha un budget, e la label ha inchiostro

## 2.2.269 — 2026-09-06

### Sotto il cofano
- Il piano si corregge prima di approvarlo, e approvare manda la correzione
- Le variabili del runner si chiamano con parole che l'inglese conosce
- Il piano dice quanto resta della finestra, e la coda lo ascolta
- La corsia remota: una card scelta per un nodo gira la', e il tetto qui non la paga
- Il nome della promessa dice cosa contiene, non da che file viene
- stderr, stdout e utils entrano nel dizionario degli identificatori
- La priorità bassa usa path assoluti, e un binario che manca si salta
- Name the two macOS priority binaries in English, and quote the spawn failure in English
- Two board specs seed the project under the path the server actually serves
- The two red gates on HEAD go green: the quote is marked, the binaries are named
- renice e taskpolicy sono nomi di binari, la frase italiana e una citazione
- The node a card runs on is visible where it is chosen and where the board is read
- A silent node says so on the card, and an end-to-end test can reach that state
- The remote-lane test speaks English, comments and names included
- Il commento sul PATH cita l'errore di Bun, non la frase italiana
- Il cancello e2e sceglie un node che vite regge, non il primo del PATH
- Il cancello e2e dei file toccati dice «non misurato» con il codice che il runner capisce
- Il test della correzione al piano parla inglese come il resto del repo
- I due bottoni Unix della priorità entrano nel dizionario dei nomi
- The e2e gate picks a Node that Vite accepts instead of inheriting one
- Six more board specs name the temp directory by its real path
- Il cancello e2e dei file toccati sceglie il suo Node e non eredita NODE_OPTIONS
- renice e taskpolicy entrano nel dizionario degli identificatori
- Il cancello e2e e il dizionario tornano alla versione di main, non alla copia rifatta nel ramo
- Il cancello e2e costruisce il bundle con bun, non con il node che trova nel PATH
- Uno spec che indirizza una board semina sul /tmp canonico, e un cancello lo tiene
- Il dizionario resta quello di main: renice e taskpolicy ci sono gia'
- Il runner dei check accende un solo interruttore del colore: con due, Node riempiva la coda di avvisi

## 2.2.268 — 2026-09-06

### Sotto il cofano
- La rigenerazione del grafo del codice gira a priorità bassa
- Il buco 4 del confronto coi concorrenti si chiude, e dice a che prezzo
- Una regola dell'utente puo' entrare fra l'agente e il repository

## 2.2.267 — 2026-09-06

### Sotto il cofano
- Le spec dicono che un sotto-agente puo' nascere in un worktree suo
- La nascita del worktree di una card diventa un modulo che sa servire anche un figlio
- Una card puo' dichiarare SU QUALE macchina gira, e la macchina sa dove risponde
- Uno spawn puo' chiedere una cartella sua, e il padre si sente dire quale ramo
- Ciò che Topics lancia per un agente gira a priorità bassa: la macchina non rallenta per colpa sua
- Il rapporto d'uscita dice dove sta il lavoro quando non e' piu' nella cartella del padre
- Un permalink a un terminale parcheggiato riceve un verdetto, non un ciclo di 500 ms
- Il ponte MCP sa chiedere l'isolamento e riportare il ramo
- La scopa chiede per prima cosa se c'e' qualcuno dentro la cartella
- Due figli scrivono lo stesso file e non si sovrascrivono: la prova su un repo vero
- Il nodo si accoppia come un dispositivo, e sa ricevere una card nata altrove

## 2.2.266 — 2026-09-06

### Correzioni
- route clipboard actions through copyText
- files under a symlinked path were shown as outside the repository

### Sotto il cofano
- WIP salvato dal master alle 03:56 del 2026-09-04: lavoro del tentativo precedente, non ancora consegnato
- Marca le buste del dispatcher e fa portare loro i commenti che consegnano
- Test paid in commits and in history walks, not in flakes
- Sblocca check:bloat: una scansione di template literal, non due
- Un link a un soggetto eliminato non conia piu' una tab fantasma
- Ancora un commento di sessione al messaggio in cui e' stato detto
- Il coordinatore Kanban globale e' una riga di registro, non un titolo: tabella, marcatore di trasporto, contesto volatile della board e spec
- Il coordinatore entra dal Kanban, gira solo su Codex e ogni superficie generica gli chiude la porta: rotte, provider, contesto e strumenti globali sui task
- I test del coordinatore: registro, rotta d'ingresso, solo Codex, isolamento delle superfici, snapshot volatile, consegna che si completa da sola e nessun hint sui goal
- Il client toglie al coordinatore i comandi che non gli spettano: apertura dal Kanban, niente archivio, allegati, provider o slash; badge e blocco delle impostazioni in i18n
- I cancelli statici registrano cio' che il coordinatore ha comprato: dizionario con coordinator/denied, bloat aggiornato nello stesso giro, e un motivo su due eslint-disable orfani
- Un solo osservatore per i turni headless: la copia in runHeadlessReattach riportava il gate bloat sopra il tetto
- Il drawer segue il turno dal filo, non da un poll ogni 3 secondi
- L'hold del provider si scioglie da solo: ricontrollo periodico dell'utilizzo con la credenziale corrente, cosi' un cambio account non congela la flotta fino al reset del vecchio piano
- I mock del barrel dei provider delegano al modulo vero: in bun sono globali al processo e uno stub che lancia rendeva rosso topics-abort-turnend nella suite intera
- Zero modifiche git: nessuna sezione, non una che dice «0»
- Il giornale di localStorage cresce con le RISCRITTURE, non con cio' che tieni: topics-cache passa da una scrittura per cambiamento a una per raffica
- nomi inglesi nel test della sezione git vuota
- Le tre sonde dev condividono il loro protocollo invece di copiarselo
- commenti in inglese nel test della sezione git vuota
- Live dictation with Scribe v2 Realtime, batch as the safety net
- La porta unica dei deep-link e' un modulo suo: niente cicli di import
- `wav` is a word this repo knows, next to `pcm`
- I commenti del modulo nuovo in inglese
- I test rimettono a posto i globali che stubbano
- Il riavvio trattenuto lo dice subito, e chiama una persona al minuto
- Nomi e commenti inglesi nel test del cancello, come chiede il repo
- Il test del cancello rimette a posto TOPICS_HOME quando ha finito
- Un link cliccato apre una TAB del browser di Topics, non una finestra fuori
- il link della chat apre la tab, il Cmd-click esce; spec LINK-TAB-01
- Il sesto poll e la sua operazione sono dichiarati, e la spec copre dove atterra la tab
- La card ha UNA conversazione, non due liste da correlare a mano
- Il rimando alla spec punta al requisito, non alla cartella della change
- Un'azione della chat che fallisce lo dice
- Un rifiuto che nessuno stampa e' un clic che non ha fatto niente
- Search and notifications: stop passing silence off as an answer
- I commenti della spec nuova sono in inglese, come il resto del repo
- Sei spec che pretendono di leggere il motivo, una per superficie
- migra gli ultimi 4 call-site raw a copyText
- Il «+» della colonna e' quello che c'e' sempre, aperta o no una pane
- **e2e** · aggiorna durate shard dal nightly del 2026-09-05 [skip ci]
- Correzioni minori UI: ordine palette, tooltip nomi, toggle disabilitati
- Lo stato per-topic sale nel chrome, sopra la barra delle tab
- Commenti in inglese in due file che avevano fatto rosso il cancello lingua
- Lo stato della consegna e' un chip, non due note; e una domanda si risponde in ogni colonna
- I quattro riesporti rimasti senza lettori: il modulo delle azioni legge shared/board
- L'attesa dell'orfano misurava il carico della suite, non il monitor
- un controllo chiesto ha una risposta, e «scarica» scarica
- Text tokens: 4.5:1 on the desktop too, computed on the real surfaces
- Allowlist dei progetti: chiuse le tre scritture dal client, gli header di /preview/ e l'evasione di context-upload
- Il test dell'adapter mocka l'IPC, non la finestra: un'altra suite lo aveva gia' sostituito
- Le tessere fissate dei test puntano alla cartella che il server usa davvero
- I due cancelli di lingua tornano verdi: erano rossi prima di questa card
- Il banco della sicurezza non muore piu' quando la macchina e' carica
- Prompt di dominio ai provider Whisper: misurato, resta fuori
- Banco STT: nomi inglesi, e ffmpeg entra fra le parole del progetto
- read-screen diceva «gateway» mentre a rifiutare era la chiave della vision
- Le emoji nella UI diventano icone lucide
- unit da 18 minuti a due: shard bilanciati, e i globali DOM finti non escono più dal loro file
- La chat vede l'attesa dei check, e la coda seriale dello sharder si riprova una volta
- I glifi testuali usati come icone diventano icone lucide
- Two icon-only buttons get an accessible name
- Due bottoni di sola icona ritrovano il nome che il glifo gli dava
- Il tetto dei giri di tool e il taglio dello sweeper si riprendono da soli
- La ripresa riconosce il tetto dei giri di tool scritto prima della causa; la copia del banco di sicurezza esce dall'hook
- Two guards left red by today's main: a stale resume invariant and two unnamed icon buttons
- Il sommario degli shard nomina i test rossi, in coda, dove il commento della card li tiene
- Il conto delle righe torna dopo il rientro di main
- Il land distingue «misto per discendenza» da «misto per contenuto» prima di cherry-pickare
- Due bottoni di sola icona ottengono un nome: chiudi lightbox, togli immagine
- Il cartello del watchdog promette la ripresa: il test si allinea a chi riprende
- Main torna verde sul cancello unit: la promessa di ripresa vale per tutte le cause nostre, e due bottoni di sola icona hanno un nome
- Due bottoni di sola icona dicono il proprio nome, e il lightbox parla la lingua scelta
- Il cancello unit guarda il carico prima di partire: meno shard e più tempo per test quando la macchina è satura
- La porta del dispatch segue chi trattiene il riavvio: aperta finché trattiene una chat, chiusa quando restano solo card
- Il tetto dei check del board conta da quando il comando parte, non dalla coda per lo slot
- Il bottone di chiusura del lightbox ha un solo nome accessibile
- La proroga dell'orfano del pty-bridge dura soglia più un tick, non il doppio della soglia
- Il semaforo dei cancelli ri-esporta solo cio' che qualcuno importa
- gate-slot: re-export only the writing side of the slot line
- Il ponte dello slot ri-esporta solo la riga che scrive
- gate-slot re-exports only the name someone reaches through it
- Un turno fallito su una card spostata a mano non si azzera piu' in silenzio
- La coda di un check rosso non e' piu' un muro di test saltati
- Una card senza commit di consegna e col ramo potato si accetta, non rimbalza in review
- Pane di progetto servite col percorso canonico: la finestra ritrova le chat
- identifier-language: nomi inglesi per il risultato canonico e il locatore della spec
- il symlink lo costruisce il test, e l'attesa e' la scrittura non l'orologio
- le costanti del modulo canonico non nominano /tmp (gate GATE-09)
- L'hold del piano sopravvive al riavvio: specchiato su disco e riadottato al boot
- I due cancelli statici del coordinatore: cinque `any` tipizzati e il barrel dei provider che torna visibile a knip
- Le quattro porte socchiuse del coordinatore, piu' i commenti di tasks.ts che il merge ha reso visibili
- La migration del registro rientra nell'ordine e ha un test che la esegue davvero
- Il topicId illegale e' un 400, non un 404: il caso «topic che non esiste» prende un id ben formato
- Il ripristino di un checkpoint tocca solo i file del turno
- `skipped` entra fra le parole del progetto, `FOLDERLESS` sparisce
- Il banco della memoria crea i topic che indirizza: un URL non conia un file
- I tile dei project window non mostrano lo spinner al ricarico: i chunk si chiedono al boot dal record locale, e il ripiego del pane-store legge una chiave sola
- La barretta dei file scende sopra il composer, senza terminale e col branch solo nei worktree
- Un chunk già caldo renderizza senza fallback: lazyWarm al posto di React.lazy per i corpi dei pane
- Il primo render aspetta i chunk caldi, con un tetto di 300 ms: niente spinner nei tile al ricarico
- Lo scatto di fine turno si registra sempre, e senza si rifiuta invece di indovinare
- L'inventario del primo frame registra il gate dei chunk caldi e il sipario della chat ancora aperto
- Togli gli archiviati dalla lista di boot dei topic: 1.535 righe su 1.554 escono dal primo frame e dalla cache locale
- La storia via wire porta di un tool call solo ciò che la riga chiusa disegna: args e detail lunghi si caricano quando la riga si apre
- I due cancelli di lingua tornano verdi dopo il land degli archiviati: upsert entra nel dizionario, l'etichetta italiana e' dichiarata
- Ogni lettura di boot parte una volta: coalescer condiviso, PUT non ripetute, icone che non si ri-sondano
- I cancelli di lingua tornano verdi dopo il land del coalescer: reusable nel dizionario, un commento riscritto
- A test file no longer inherits the database of the one before it
- Il test dei sei commit ha il budget degli shard, non un tetto piu' basso
- Il test del coalescer non gira piu' a vuoto: gli handler della rifiuta si attaccano con then, non con expect().rejects su una promessa pendente
- La barra della kanban smette di essere sgranata: un'altezza sola, dichiarata una volta
- Una sola lista dei file cambiati: quattro copie, quattro tagli del path, un componente
- coverage of Topics against Claude Code, Codex, Cursor and Conductor
- Il topic della prova si apre dalla sua tab: sotto un progetto il treeitem non esiste
- La striscia si raggiunge seminando la pane store: sotto un progetto non c'e' ne' treeitem ne' tab
- La sidebar ha una porta sola: le persone connesse sono chip, tutto il resto sta sotto la card utente
- Il nome della mappa delle letture torna inglese: `readings`, non `misure` (cancello identifier-language)
- La chat si apre dal permalink, e le due rotte rispondono prima del browser
- Il progetto della prova vive sul percorso reale: /tmp e' un link e git risponde con l'altro
- Un numero solo sul sistema operativo, e il permesso delle notifiche si concede da dentro l'app
- Le due superfici si aprono nella finestra del progetto, dove il topic vive davvero
- La chat di un task si legge per decidere: il lavoro macchina sta dietro una riga
- Il topic entra nella sidebar prima di cercarlo, e il fallimento riporta cosa c'era scritto
- identifier-language: il nome della pane di prova e' una parola inglese
- Il progetto si apre dal suo chevron: il nome porta via dalla lista dei topic
- La storia si chiede anche «prima di» un messaggio: cursore before su /api/history, base per la chat che si apre dalla coda
- Il chevron si tocca solo se il progetto e' chiuso
- I commenti della spec E2E nascono in inglese, e due nomi con loro
- Il test aspetta il server, non l'orologio della macchina: 60 s di attesa sotto carico
- Il fallimento elenca cosa c'e' davvero nella sidebar
- Il controllo che l'e2e non vede mai: il bottone delle missioni indossa il token, e il numero resta scritto una volta
- La dashboard non si guarda piu' bootare: copia locale dei numeri, e la griglia c'e' anche quando non ci sono
- Il ritorno di ogni pane ha un cancello che sa dire di no: dashboard e git misurate, e tre casi risorti
- Il blocco screenshot esce dal caso: la foto e' gia' stata scattata, e un'attesa a orologio dentro un cancello resta li' per sempre
- La chat si raggiunge dal permalink: e' l'unico indirizzo che apre QUELLA chat
- La consegna sta su un ramo suo: su main la gamma e' vuota e il menu dice il vero niente
- La prova porta a casa i due fotogrammi: due liste che si somigliano si guardano
- a hermetic file closes the database handle it inherited
- Anche il ritaglio delle sole righe: a 268px una schermata intera non si legge
- Il test dell'inviluppo dispatchato chiude il suo database
- Chi apre un DB di test se lo chiude anche all'INIZIO: setupTestDataDir non eredita piu' la maniglia del file precedente
- Un file di test e' ermetico anche quando quello prima non lo era: il DB si chiude anche in entrata
- I test aprono il menu da UNA porta sola, scelta dalla viewport: la card sul desktop, il titolo sul telefono
- Tre spec riscritti sul nuovo contratto della fascia: chip che scorrono, una card che non sborda, lo stato dietro la card
- Il merge aveva due volte la stessa chiusura del DB: resta quella di main
- I due cancelli di lingua tornano verdi: il marcatore ha il nome per esteso, le etichette sostituite sono dichiarate
- Il commento della guida di ridimensionamento nomina la fascia di oggi: le chip, non il chip delle organizzazioni
- Gli stub della fascia diventano un helper: identity-chips torna sotto la soglia
- Il tetto agenti sa anche misurare la macchina, e i settings stanno in un dropdown
- Il contratto «per risorse» esce da board.ts, e ddl entra nel dizionario
- Il motivo «per risorse» ha le sue parole, e il patch del tetto smette di esistere due volte
- Una sola chiusura del DB nel setup dei test: main ci era arrivato da solo
- La chat si apre sulla coda: 40 messaggi dalla cache, sipario sulla prima pagina, il resto arriva solo quando nessuno guarda
- scroller entra nel dizionario degli identificatori
- L'inventario del primo frame chiude la riga della chat: 175 ms sullo stato reale con la coda-prima
- **e2e** · aggiorna durate shard dal nightly del 2026-09-06 [skip ci]
- Il tetto pre-review segue il rallentamento dichiarato dal runner
- La CI torna a vedere i cataloghi i18n, il Keychain si prova solo su macOS, e un SIGKILL lascia una traccia
- Anche un worktree sotto .claude/worktrees riceve la sua porta e2e
- Apri il menu della sidebar dalla card utente, non dal titolo che non e' piu' un bottone
- Il cancello e2e dei file toccati costruisce il bundle da sé in un worktree
- Mostra il worktree di un topic nella sidebar: chip e sotto-sezioni per worktree
- ownBundleDir accetta process.env così com'è
- Mostra la sezione git anche a zero file quando ha qualcosa da dire, e i test della cronologia stanno su un repo AVANTI al remote
- Il feed della board rilegge il server quando un evento glielo dice, e la riga di un file si chiama col nome del file
- Le spec dei link esterni ascoltano la porta nuova: una tab del browser, non window.open
- Board col dito: il menu del long-press rilascia il drag armato sullo stesso tocco, e le due scene del chip di coda dichiarano il loro presupposto
- Tre spec e2e sul contratto vero: coda-prima, dialog in italiano, pane terminale montata prima del roster vuoto
- Tre rossi e2e con tre cause vere: il nome del tool letto da una colonna ormai vuota, la baseline del prompt mai aggiornata, un tap su un video non ancora interattivo
- Ascolta l'errore che readline ri-emette dal socket del bridge
- Un chunk rotto finisce nel boundary della pane, e il telefono senza rete lo dice entro otto secondi
- Raddrizza tre import eager nell'entry e alza la baseline del bundle al valore misurato
- La cronologia ad albero pulito: il test dice davvero cosa prova, e PROJECT-12 dice dove sta
- I tre chunk nuovi si importano destrutturati, e il test del watcher nomina il requisito
- Tre spec del board nominano la cartella temporanea col suo path vero

## 2.2.265 — 2026-09-04

### Sotto il cofano
- La tab del browser si espande quando ci sei dentro, e a riposo dice il titolo
- Il profilo perde le tab: una pagina sola, follower e privacy in tendina
- L'aiuto della spec parlava ancora delle pagine del profilo, che non ci sono piu'
- Via la seconda barra: un contatore apre la sua lista, e le persone non sono un profilo
- La spec guarda la lista del contatore, non piu' la finestra con le tab
- La baseline dei nomi scende con la tornata: ProfilePane porta via due identificatori italiani
- **e2e** · aggiorna durate shard dal nightly del 2026-09-01 [skip ci]
- Le spec del profilo puntavano a una pagina che non esiste piu': il pannello amici ha preso il posto della tab
- Una card ferma su una domanda lo dice, e continua a dirlo dopo un riavvio
- Una domanda appartiene al suo turno: se ne e' ripartito un altro sopra, non trattiene piu'
- la tab diventa l'unica chrome della pane browser
- La scheda dice cosa e' stato fatto, e uno scatto duplicato non e' una prova
- Due avvisi nuovi si risolvono aggiornando, non accettandoli
- Anche gli scatti duplicati GIA' adottati vengono ritirati, e sopravvive il piu' vecchio
- Il runtime nativo non era una sessione Claude Code: era un altro agente
- Il modello si rilegge a ogni turno: in Impostazioni si cambia adesso, non al prossimo riavvio
- **e2e** · aggiorna durate shard dal nightly del 2026-09-02 [skip ci]
- Due strade per la stessa cartella erano due progetti
- Il nativo non sapeva dire a che punto è, né leggere una pagina
- Il pannello di una cartella sparita tornava dal client
- La tab doppia stava nel gruppo, non nel pannello
- Un'archiviazione che non archivia e non protesta
- Il pallino dei progetti senza icona non allineava piu' niente
- Il commento del pallino passa all'inglese: la baseline scende soltanto
- Il cancello sull'identita' proteggeva una cosa gia' pubblica
- **e2e** · aggiorna durate shard dal nightly del 2026-09-03 [skip ci]
- Un livello di annidamento costa un passo di rientro, non due
- Un task nato con l'UUID finiva su una board che nessuno legge
- Una consegna si dichiara, non si indovina
- Un comando uscito deve rispondere, e un tool 'running' da ore non e' lavoro
- Il glifo del caricamento smette di essere un misuratore
- La regola della cartella chiusa adesso ha un testimone
- Cinque avvisi nuovi si aggiustano, non si accettano
- Un server MCP protetto da OAuth si monta: la flotta nativa sa fare l'accesso
- Il cancello sulla lingua dei commenti torna verde, e la baseline scende
- La tab Piano aveva la cura e nessuno che la tenesse ferma
- I tre cancelli che i land di oggi hanno lasciato rossi
- TOPICUI-04b chiamava la porta sbagliata per chiudere una topic
- Zero commit non e' zero lavoro
- Il numero del non committato va nel chip, non in un commento
- I cinque nomi italiani arrivati con la scheda del non committato
- Un 529 dell'API non e' la fine del turno: il runtime nativo riprova
- Un goal si puo' assegnare all'agente ma lui non poteva chiuderlo
- Il watcher del server guarda il contenuto, non l'orologio; e riprova per dieci minuti
- I 44 nomi italiani che tenevano rosso check:identifier-language
- Baseline dei nomi riallineata: 6003 -> 5971, solo in discesa
- Il token vive nel Keychain, e il runtime nativo ora lo legge da li'
- Il Keychain e' acceso di serie su macOS, spento sotto bun test
- Un nome ancora fuori dal dizionario nel test del Keychain
- I 29 KB dell'entry avevano un nome ciascuno, e uno era un import da raddrizzare
- Tre parole inglesi entrate nel dizionario fanno scendere la baseline dei nomi: 5971 -> 5952
- Tre cancelli che il lavoro di oggi aveva lasciato rossi
- Il nome parte subito dopo l'accordion, e una tessera stretta mostra solo l'icona
- Un'immagine allegata si apre grande con un click, dovunque la si alleghi
- La board mostra la card che il composer flottante sta per creare
- Una chat condivisa apriva anche CLAUDE.md, ambiente e checkpoint del progetto
- Un terminale aperto senza cwd metteva HOME nell'allowlist dei file
- Al risveglio una socket sola, e quella aperta sulla carta si interroga
- Otto test coprivano feature che le spec non vedevano
- I quattro cancelli statici che i sei slot della board non avevano
- La coda parte a ogni fine turno che il server dichiara, e l'errore resta nella sua chat
- Il cartello «Risposta tagliata» era irraggiungibile: max_tokens esce da onDone, non da aborted
- L'attesa di un turno (retry, slow) vive sulla voce del registro, cosi' il catchup la riporta
- Lo spazzino chiudeva la riga e lasciava vivo il turno
- Un secondo sendChat sulla stessa sessione nativa correva col primo
- Un turno morto non avvisava nessuno: ora manda la push di errore
- Il runtime nativo chiedeva meta' output della CLI e mandava un budget che la famiglia 5 rifiuta
- La storia nativa ricostruita dal DB era solo prosa: ogni coppia tool_use/tool_result spariva
- Il cancello di reload dice quante righe di registro ha letto quando rifiuta
- Il conteggio spettatori si spinge sul socket invece di chiederlo ogni 2 secondi
- Il log HTTP scrive l'esito di una richiesta, non la sua partenza
- Lo scatto delle sessioni in streaming non idrata piu' tutte le topic
- Lo stato git costa cinque spawn, da un posto solo, e il push riempie la cache
- La ripresa al boot contava i tentativi sulla riga, e ogni riga ripartiva da zero
- La prova misurata della card 058ea722, e il nome che non passa sotto l'accordion
- Il chip vivo sa quando il turno e' morto, e cosa sta facendo adesso
- La parola dell'agente viaggia anche in corso, e su una consegna muta diventa la delivery
- La card dice l'attesa, il tool in corso, il motivo del parcheggio e la parola in corso
- La cartella che git non registra piu' ha uno stato suo, e si raccoglie
- La cartella prima della riga, e le righe pending entrano nella passata
- Le cuciture fra i dodici rami: viewers nelle liste congelate, lightbox nel piano modale, GitStatus in shared
- Nove parole inglesi nel dizionario dei nomi, e le due baseline di lingua scendono
- Ogni test dei rami atterrati nomina il requisito che prova
- Card.tsx e PinnedTile.tsx tornano sotto il tetto
- I cinque rossi del qa-gate dopo la tornata
- La card dice quanto e' costata, in dollari
- Il watcher dice dove e' fermo un server che non risponde, e quale mount di rete tace
- La spec dell'anteprima card hashava /tmp, il server registra /private/tmp
- La pane nativa si contava come spettatore condiviso fra open e register
- La sonda icona ha una scadenza: dopo 4s decide il fetch
- publish-status risponde da cache per 30s, la publish la svuota
- L'allowlist delle icone si ricalcola a un miss, non a ogni richiesta
- La colonna dell'accordion esiste dove qualcosa si apre
- LABELGUTTER-02 semina sul path reale di tmpdir
- I cancelli di lingua sui commit della colonna: inglese nei commenti nuovi, xIconSlot, iconAllowedDirs
- Atterra la card 78c3c527 (tab Piano) come un commit solo
- L'indirizzo del drawer segue il fuoco della bacheca: il ricarico torna sulla tab su cui si era
- La pane browser di una finestra di progetto conosce il suo indirizzo: la barra non torna sotto la tab
- Sottoscrivi url e titolo della tab browser invece di campionarli nel memo
- Modifica l'indirizzo dentro la tab: la riga sotto non compare piu' al focus
- Tipizza replaceState nel finto history del test di riflessione
- Il sipario della chat aspetta la storia del server, il primo item dipinto e le immagini in vista
- Il primo frame dopo il ricarico legge dal dispositivo: sessione, goal, unread, conteggi board, presenza
- Persisti il «senza icona» verificato: la tessera non ri-sonda a ogni boot e il nome sta fermo
- Il banner «nessuna risposta» tace finché il registro del server non ha risposto
- Togli le due righe di diagnostica rimaste nella pane browser condivisa
- Il reaper di inattivita' non uccide un figlio che sta streammando, e «vivo» vuol dire «il turno e' vivo»
- Inglese nei commenti nuovi del reaper
- Una chiave STT presente non e' una chiave: si verifica, un rifiuto toglie il provider, e il risultato dice chi e' caduto
- La striscia della dettatura dice il tempo, il segnale e il motore vero; la lingua dell'interfaccia va al modello
- Il test della coda ferma segue CHAT-QUEUE-04: «invia subito» resta e fa partire la coda
- Nome inglese per il frame di animazione in DictationStrip
- La tab riaperta torna nel suo posto, non in fondo alla barra
- Due test rossi che non parlavano del prodotto: la guardia del Piano e lo slug
- Il banco torna verde: uno stub di fetch che non si toglieva, e una guardia rimasta a un indirizzo vecchio
- La barra del browser mostra il file anche dentro il guscio desktop, non la rotta che lo serve
- deadcode torna verde: via getBrowserPaneTitle, una sola useServerHydrated
- I tooltip contano come overlay: sopra una pane browser nativa si vedono
- Un permalink /tab/... è una pagina, mai un file da scaricare
- Il giudice del silenzio non ricicla un agente che aspetta i NOSTRI check, e il poll non finge un riavvio
- Niente parole italiane nel commento di displayUrl: il cancello della lingua le contava
- L'envelope dice anche QUANDO non si bumpa la versione: mai da una card
- Il test del checker di sicurezza ha un paracadute contro il blocco, non un cronometro
- Il contesto pieno non uccide più la chat: il runtime nativo compatta davvero e si riprende dal 400
- Lo schema condiviso non conosceva le domande all'utente, e l'idratazione le cancellava
- I commenti del test del contesto pieno passano il cancello della lingua
- Il test dell'idratazione smette di provare una copia della funzione e prova quella vera
- Il freeze del contratto WS sapeva 19 varianti: additive, restano compatibili
- Un rifiuto su una card senza sessione la rimette in coda, non la lascia in lavorazione senza nessuno
- Il caso verde di check:security non pretende piu' che il registro risponda
- Il cancello della sicurezza smette di far decidere al registro quanto dura
- security non resta appeso al registro, e il suo banco di prova non chiede la rete
- Commento in inglese nel test del rifiuto senza sessione: il cancello della lingua lo contava
- Commento in inglese sulla regola del bump: il cancello della lingua lo contava
- Un obiettivo aperto a fine turno si persegue da solo
- Il cablaggio del ciclo esce dalla route, che era gia' il file piu' lungo
- I commenti dei due test nuovi in inglese, come vuole il cancello
- Due nomi che il cancello degli identificatori non conosce: rinominati
- La domanda si rendeva sotto due nomi su tre: il terzo e' quello che Topics usa davvero
- La gestione della finestra esce dal ciclo del turno e sta in un file suo
- L'agente si dà l'obiettivo: set_goal e update_goal_steps
- Evidenza della barra a larghezza stretta: leggibile anche a 268px
- Il ciclo di continuazione non guarda chi ha scritto l'obiettivo
- Il ratchet anti-bloat registra i due tool MCP nuovi
- La chat sapeva gia' quali file aveva scritto, ma non lo diceva a nessuno
- L'E2E del chip apriva la chat dal pane store, e il pane store apre il progetto
- Un turno interrotto dice perche', e offre una via d'uscita
- Anche il reaper dice perche': il cammino vero del referto
- Il download si annuncia, e le superfici smettono di mostrare il trasporto
- check:ui-language reads the strings it was walking past
- Il banner compare ANCHE dal vivo, che e' la scena del referto
- La x di un allegato toglie l'allegato, non spedisce il messaggio
- Share-project panel obeys the modal contract
- the permission panel and the queue chip stop being Italian by construction
- crash screen, destructive dialogs, language selector, guest view
- i quattro rifiuti che nessuno vedeva ora si leggono
- Una consegna non si rifiuta da sola: il feedback a turno finito resta nel thread
- code blocks, terminal, browser pane
- WIP salvato dal master alle 09:00: terzo scenario E2E (immagine incollata) non ancora finito
- Terzo scenario: la x di un'immagine INCOLLATA, e il fix che il salvataggio aveva revertito
- the chat surface, and the gate goes green on a lowered baseline
- Un avviso di errore non si tronca a meta' frase
- split the scanner out, and record what the catalogues bought
- Una tab terminale sparita non e' morta finche' non lo si e' richiesto
- Il gate pre-review vale su tutte e due le porte, e il land manda la ricevuta
- Il drawer del task dice quando non ha letto, e offre Riprova
- The envelope names the identifier-language gate: thirty-five Italian names landed green through six gates
- A planned restart drains the fleet, and a restart keeps every bound session
- A single launch's attempt row is history, not a fan-out round to close at boot
- A parent in the queue is not a stall: its sub-cards wait for the agent it is about to get
- **e2e** · aggiorna durate shard dal nightly del 2026-09-04 [skip ci]
- The delivery verifier asks the card's repository, not this server's checkout
- The quiescence wait names the cards it is waiting for
- The queue note is one slot per card, not a pile
- the two quoted-Italian comments follow the scanner into its new file
- the board drag gets its onTouchStart back, and the queued bubble its X
- One layout predicate for the shell, and the transport alarm reaches the phone
- A land in flight holds the restart, the post-land rebuild is for this server's app only, and the verifier knows a reaped worktree's repository
- targets under threshold get a finger-sized area
- Spec e2e of the four proofs, and the requirement they answer to
- The human protocol names the seventh gate
- the carousel gets a swipe, the lightbox its arrows, the player a name
- the board dragged with a real finger, plus a shared hit-area probe
- The new comments in English, as the ratchet asks
- Five holes the refuters found in today's restart work, closed
- The new spec's comments in English, as the ratchet requires
- A turn cut by a server restart does not consume a dispatch attempt
- Record the dispatcher growth that landed on main without its baseline
- A card whose model is codex runs on the Codex provider
- The watcher re-reads the source fingerprint at every server boot
- Bloat baseline: the dispatcher test file grew by the six restart tests
- Names in English again, so the identifier gate can be run at all
- Il turno smette di riscrivere se stesso a ogni evento di tool
- Il link «pubblico» sotto il guscio non usciva dal computer, e i consigli erano di qualcun altro
- Say "resuming" while the boot is resending, instead of offering Retry
- Le nove attese a tempo diventano le condizioni che stavano aspettando
- Le card dicono perché la coda è ferma, e una card chiusa non finge di essersi rotta
- Un riavvio non aspetta una domanda che nessuno puo' piu' vedere
- Every pane draws its first frame from the local copy, not from a fetch
- Chi scrive la timeline lo DICHIARA, invece di farlo indovinare alla riga
- I test nuovi passano anche i due cancelli di lingua, non solo il verde
- Four blocking SQLite reads stop paying for what nobody reads
- I tre numeri del cruscotto che descrivevano una popolazione inesistente
- Take main's bloat baseline: this branch was judged against the day before
- Every interrupted chat resumes: 24-hour window, four attempts, and a sweep every five minutes
- Three test files that prove something the specs never heard of
- The transport band's crash headline is an i18n key, like its neighbours
- Registra nel baseline del bloat due crescite che sono gia' su main
- Il cancello anti-bloat torna verde, e le mie righe se ne vanno da due file rossi
- Record the size the dispatcher already had, so the gate can be read again
- Lo spazzino non chiude una consegna in attesa dei NOSTRI check: quel tool non è piantato, aspetta noi
- Tre requisiti che i test dichiaravano e le spec non avevano: I18N-04, PUBLIC-PROFILE-URL-01, ORG-PROJECTS-NO-HARDCODE-01
- Tre nomi di git nel vocabolario del cancello: numstat, pathspec, stat sono le sue flag, non traduzioni mancate
- Il land risolve da sé un conflitto che sta SOLO in una baseline generata: i tetti di main, poi lo script che la scrive
- Name the two E2E identifiers in English (marker, WIDE)
- An English name for the resumed answer's opening line, like its neighbours
- Baseline identificatori: fissato il debito sceso in OrgProjectsSection (tre nomi in meno)
- L'envelope non fa più lanciare all'agente la suite unit intera: la fa la board alla consegna, nel suo worktree
- La ripresa non legge più «l'ultima parola è dell'utente» come «ha ripreso lui»: un messaggio senza risposta si riprende, dopo il cartello
- The pane you are looking at is not a lazy chunk
- The two gates that were red: one any of mine, two sizes not mine
- I check pre-review misurano l'albero che atterra: main entra nel ramo prima dei comandi, una volta per consegna
- Write the resume banner into the chat spec, as CHAT-INT-02
- Una consegna il cui client smette di richiamare si completa da sola: il server riemette a se stesso il PATCH ricordato quando i check finiscono
- Il cancello della taglia registra le quattro righe cresciute, e solo quelle
- Il file della chat resta sotto il tetto di check-bloat
- la conversazione unica della card (proposal, design, delta kanban/chat/thread, tasks)
- Follow main's rename of the two spec helpers into the new scenarios
- Regenerate the migrations manifest, which two migrations landed without
- Il manifesto delle migration torna in ordine dopo la fusione di main
- Il riallineamento rigenera il manifest delle migration quando il merge le ha toccate: una card non deve più farlo a mano
- Regenerate the migration manifest, which main left out of order
- Manifest delle migration rigenerato: le due migration di stamattina erano in ordine di arrivo, non di versione
- Rigenera il manifesto delle migration: due versioni erano fuori ordine
- Due corsie per i check pre-review su una macchina a dodici core
- Il banner dei messaggi non inviati dice quale chat, e ci porta
- Record the before/after numbers next to the inventory that explains them
- Il limite del piano e' un'interruzione nostra, con un'ora: hold condiviso, cartello riconosciuto, nessun retry cieco
- Il protocollo della board dice che il tetto vero e' il piano: hold sulle finestre esaurite e test dell'API vera opt-in
- L'hold si scioglie quando le finestre lo dicono, non al primo turno passato: al bordo di una finestra le richieste piccole passano e le grandi no
- Gli screenshot della spec restano negli artefatti, non nella home di chi esegue
- I tre cancelli statici tornano a zero senza alzare le baseline
- L'hold del provider si spegne da se' allo scadere, senza leggere l'orologio in render
- Via il varco di prova dell'hold: non lo usa nessun test
- Il cartello del limite di piano scade da se': la scadenza e' un evento, non una lettura durante il rendering
- Il frame nuovo entra nel registro e il tipo dell'hold smette di essere in doppia copia
- Main torna verde su tutti i cancelli: registro outbound, tipo condiviso dell'hold, watchdog che annuncia il tool aperto, tracce di spec sui test landati
- Main verde anche sui cancelli statici dopo il land del banner: errori della board via i18n, etichette di layout con chiave, tracce di spec sul banner
- Un tool riparato alla chiusura del turno viene anche ANNUNCIATO, non solo riscritto
- Il riallineamento prima dei check vale per ogni CONSEGNA, non per ogni chiave nota al gate
- Il tipo del traduttore in taskActionError resta locale, come negli altri moduli del client: il test degli specchi conta gli export
- Il nome della bandiera del banner passa al dizionario del gate: resuming non e' una parola che conosce
- Un lancio singolo chiude il tentativo rimasto «running» dalla sessione che sostituisce
- Il land non sottrae i rami dei tentativi precedenti della stessa card
- The observation ends when the page is quiet, not when six seconds are up
- Il drain headless finisce quando la fine del turno e' depositata, non quando il body si chiude
- Versione 2.2.265

## 2.2.264 — 2026-09-01

### Sotto il cofano
- Una foto che il server si e' scattato da solo adesso DICE di esserlo

## 2.2.263 — 2026-09-01

### Sotto il cofano
- In review «non è su main» non è una notizia: è la definizione della colonna

## 2.2.262 — 2026-09-01

### Sotto il cofano
- I due flaky della suite erano la stessa corsa, e il freno esisteva gia'

## 2.2.261 — 2026-08-31

### Sotto il cofano
- La scheda di una card in review diceva «0 file toccati» su una consegna da 4 file

## 2.2.260 — 2026-08-31

### Sotto il cofano
- Il primo chip della fascia diventa Account, il terzo diventa Amici
- Il pannello si rimisura quando cresce, e le due prove portano via una foto
- Rimetto «pannello» nei titoli delle prove: la rinomina degli identificatori aveva toccato anche le frasi italiane
- Le guardie che non potevano fallire adesso falliscono, e il manifesto si apre

## 2.2.259 — 2026-08-31

### Sotto il cofano
- Le stats diventano righe, e la striscia densa sparisce da tutte e due gli schermi
- Il cancello di lingua non vedeva il file nuovo: era ancora non tracciato

## 2.2.258 — 2026-08-31

### Sotto il cofano
- Lo stato torna in fondo al dropdown di «Topics», e stavolta il popover ci sopravvive
- I pannelli dello stato si aprono COME dropdown, e la colonna respira di nuovo in fondo
- Il fondo della colonna respira quanto i lati: erano due padding impilati

## 2.2.257 — 2026-08-31

### Sotto il cofano
- Lo stato va nel menu «Topics», l'identita' resta in colonna, e fuori resta una spia
- Una spia sola nel trigger, che non lo fa piu' rimpicciolire al click; le stats in fondo al menu
- Riporta indietro lo spostamento della barra di stato: il popover della versione non sopravvive dentro un menu

## 2.2.256 — 2026-08-31

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-08-31 [skip ci]
- Un'immagine si disegna dove e' dichiarata, e il marcatore non si legge piu'
- Togli la home in chiaro dal test dei media, e i due file nuovi passano all'inglese

## 2.2.255 — 2026-08-31

### Sotto il cofano
- Le persone diventano amici, e l'amicizia si puo' finalmente rispondere
- Il chip «io» dipingeva sopra le organizzazioni quando la colonna si stringeva
- I nomi della consegna «Amicizie» erano italiani: 42 rinominati, il requisito scritto
- Il test dice CHI copre la campanella, invece di un booleano
- La campanella non riceveva i suoi click: il pulsante Cerca le finiva sopra
- Due rossi della E2E: il bersaglio del dito si misurava sulla scatola, e una card si smontava sotto il dito

## 2.2.254 — 2026-08-31

### Sotto il cofano
- Il riavvio trattenuto restava muto: oltre il tetto ora chiama una persona invece di tacere
- Incolla e drag&drop di immagini nel composer del task Kanban
- Un identificatore italiano faceva rossa la CI: il cancello dei nomi non l'avevo rilanciato

## 2.2.253 — 2026-08-30

### Sotto il cofano
- Il permalink coniato sull'altra porta dell'app apriva una seconda copia di Topics
- Lo spazzino scambiava la PROPRIA proroga per attivita' del turno, e non vedeva mai un tool in corso

## 2.2.252 — 2026-08-30

### Sotto il cofano
- Una cwd con un symlink faceva dichiarare morta una sessione claude viva

## 2.2.251 — 2026-08-30

### Sotto il cofano
- La tab claude-code che sparisce e' PARCHEGGIATA, e la potatura decideva prima di sapere

## 2.2.250 — 2026-08-30

### Sotto il cofano
- La sidebar era l'unica superficie a restare senza velo: perdeva contro un !important

## 2.2.249 — 2026-08-30

### Sotto il cofano
- Il velo scende sulle schede invece di sparire: la cura di prima su macOS non faceva niente

## 2.2.248 — 2026-08-30

### Sotto il cofano
- I pannelli fluttuanti toglievano lo sfondo alla finestra, non solo ai vuoti

## 2.2.247 — 2026-08-30

### Sotto il cofano
- Il proxy sceglieva la porta prima che qualcuno la decidesse, e ci restava per sempre

## 2.2.246 — 2026-08-30

### Sotto il cofano
- Il debounce dell'auto-share era piu' corto del campionamento: non filtrava, rimandava
- La guardia sull'auto-share sta sul sorgente, perche' nient'altro puo' vederla
- Un re-export che non serviva a nessuno faceva rosso il cancello del codice morto

## 2.2.245 — 2026-08-30

### Sotto il cofano
- Il decimo rimedio torna acceso: l'avevo spento su una misura che non misurava

## 2.2.244 — 2026-08-30

### Sotto il cofano
- L'etichetta della tab e' mezzo pixel bassa, e togliere quel mezzo pixel costa la baseline

## 2.2.243 — 2026-08-30

### Sotto il cofano
- Le tab si caricano al 93%: all'80 un quinto del trascritto passava ancora
- La premessa del contrasto misurava dietro l'etichetta, dove ora non passa piu' niente

## 2.2.242 — 2026-08-30

### Sotto il cofano
- Anche il trigger del progetto prende il materiale della barra

## 2.2.241 — 2026-08-30

### Sotto il cofano
- Le tab prendono il fondo del design system, e l'ombra sul testo se ne va

## 2.2.240 — 2026-08-30

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-08-30 [skip ci]
- I tre comandi entrano nel trigger, e sono piu' piccoli: via una riga di chrome

## 2.2.239 — 2026-08-29

### Sotto il cofano
- Le tab della barra prendono corpo: erano ferme ai valori gia' giudicati troppo deboli

## 2.2.238 — 2026-08-29

### Sotto il cofano
- Chiudere la bacheca e ricaricare la riportava indietro: mancava la lapide

## 2.2.237 — 2026-08-29

### Sotto il cofano
- Un campo solo per filtrare la board, e il catalogo si apre al volo
- Il «+N» del catalogo si apre: era una troncatura che si annunciava e non si apriva

## 2.2.236 — 2026-08-29

### Sotto il cofano
- Il bordo sul fuoco usciva dal campo: era l'outline globale su una X da 12px

## 2.2.235 — 2026-08-29

### Sotto il cofano
- L'anteprima del task entra nella famiglia edge-lit, e lo spigolo si vede

## 2.2.234 — 2026-08-29

### Sotto il cofano
- Il vetro e' la scheda, non la barra

## 2.2.233 — 2026-08-29

### Sotto il cofano
- Le notifiche di task e terminale ora si spengono da sole
- Tre correzioni chieste a voce: barra senza vetro, chip solo dev, label a filo

## 2.2.232 — 2026-08-29

### Sotto il cofano
- La campanella contava 400, il resto della app contava 10, e nessuno spegneva gli eventi
- Il cancello di lingua non vedeva il test: l'avevo lanciato prima di git add

## 2.2.231 — 2026-08-29

### Sotto il cofano
- `useSortable` nella sidebar era morto, e teneva 12 KB sul critical path di ogni avvio

## 2.2.230 — 2026-08-29

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-08-29 [skip ci]
- Il chip di versione dice anche quale guscio aggiorna l'updater
- `@covers` non sapeva leggere il suffisso che questo stesso cancello raccomanda
- Il numero che leggi dice anche quale guscio aggiorna l'updater
- Lo sweep spazza per età, e usa la stessa raggiungibilità del cancello

## 2.2.229 — 2026-08-29

### Sotto il cofano
- Inventario delle superfici sotto la barra, e lo strumento di contrasto diventa un helper

## 2.2.228 — 2026-08-29

### Sotto il cofano
- Split-dnd matrix: the ten missing rows, and the strip that ate the tab bar
- Un orfano si giudica dall'ETÀ: total_assets torna a essere misurato
- Nomi in inglese, e `affordance` è una parola di questo progetto
- La matrice split-dnd è completa (12/12), e la striscia non si mangia più la barra
- Inventario delle superfici sotto la barra di chrome, con la misura accanto

## 2.2.226 — 2026-08-29

### Sotto il cofano
- Il caso "five daemons racing" smette di misurare il cronometro
- Un file di test non può chiedere una ricostruzione: nel bundle non entra
- Il caso «five daemons racing» smetteva di misurare la gara e misurava il cronometro

## 2.2.225 — 2026-08-29

### Sotto il cofano
- I requisiti che questa consegna prova non esistevano, e ne rivendicava uno di un altro
- La deriva del bundle si vede dove si legge la versione (STATUSLINE-03)
- Il build del client non lascia più public/ svuotata
- bundle — skip test files when measuring source freshness

## 2.2.224 — 2026-08-29

### Sotto il cofano
- LABELGUTTER-02 torna a girare: lo spec si semina la profondità invece di sperarla
- La deriva del bundle si vede dove si legge la versione (STATUSLINE-03)
- Il build del client non lascia piu' public/ svuotata
- Chiude anche la terza strada: perche' nemmeno una ricostruzione pianificata
- Il rovescio di STATUSLINE-03 è un requisito suo, non una variante senza nome

## 2.2.223 — 2026-08-29

### Sotto il cofano
- La card del gruppo restava blu su una chat gia letta
- Nomi in inglese e requisito scritto: i due cancelli che la board non esegue
- La card del gruppo restava blu su una chat già letta

## 2.2.221 — 2026-08-29

### Sotto il cofano
- Tolta la sonnellina: quello che doveva provare non lo provava
- La fine del turno buttava via l'unico evento che spegne i pannelli
- La pane browser nativa non riconnetteva: morto il socket, l'agente non la guida più

## 2.2.220 — 2026-08-29

### Sotto il cofano
- `ttl` è una parola di questo progetto, e il cancello la pagava in 25 file
- Il budget del bundle confrontava con un numero che nessuno aveva mai misurato
- La fine del turno buttava via l'unico evento che spegne i pannelli

## 2.2.219 — 2026-08-29

### Sotto il cofano
- La colonna dei token diceva 14 su un prompt da 234.000
- Un turno annullato non e' un turno gratis
- Il tipo di un messaggio non e' `any`
- Una chat ferma su una domanda ora trattiene il riavvio
- La ripresa aveva UNA sola occasione e la spendeva prima di lavorare
- Due test asserivano il difetto: un secondo interruttore e un totale che non lo era
- Sotto il vetro non passava una parola: il trascritto era tagliato prima di arrivarci
- Una domanda accende l'ambra, e la spegne quando la leggi
- La pane browser tornava vuota dopo un trascinamento perso: il contatore ora ha la stessa cintura del resto del repo
- Sotto la banda scura l'etichetta spariva, e il cancello la dava per buona
- Un trascinamento perso non lascia più la pane browser vuota
- Un TTL per banner, e una colonna che non mangia la finestra

## 2.2.218 — 2026-08-29

### Sotto il cofano
- Cliccato «Consenti», i bottoni restavano grigi: l'esito non arrivava a chi aveva deciso
- Le domande restavano «in invio»: l'annuncio che le spegneva cadeva nel vuoto
- La rotella della tab browser girava su una pagina ferma da ore: il socket era morto
- Un titolo che ripete la propria scheda non e' informazione, e' larghezza tolta ai filtri
- La ripresa al boot aspettava una route che non tornava, e con lei si fermava il boot

## 2.2.217 — 2026-08-28

### Sotto il cofano
- In dev l'app non chiede piu' di installare una versione che hai gia' nei sorgenti

## 2.2.216 — 2026-08-28

### Sotto il cofano
- Il conteggio aveva due porte, e il runtime nativo ne apriva una sola
- Il tetto di App.tsx era risalito a 2465 arrivando da un ramo vecchio
- L'updater guardava una volta sola, e su Windows quattro release sono passate inosservate
- Un test che salta sempre non e' un test: LABELGUTTER-02 non e' mai stato eseguito

## 2.2.215 — 2026-08-28

### Sotto il cofano
- Il contrasto delle tab si misura sui pixel, non sui colori dichiarati
- «Turno ripreso» era una parola, non un fatto

## 2.2.214 — 2026-08-28

### Sotto il cofano
- Lo split dentro un progetto prometteva un gesto che poi ingoiava
- Il nome di una riga della sidebar partiva 60px dal bordo, e 46 erano dentro la scheda
- Il consumo di token non compariva: il ciclo li contava e li buttava

## 2.2.213 — 2026-08-28

### Sotto il cofano
- I comandi finestra toccavano il bottone Topics, e su Windows la finestra aveva due barre
- Un 503 su una risposta valida: la domanda si cercava solo nell'ultima riga
- La ripresa automatica non poteva vedere il cartello che la doveva accendere
- propose amici-e-account (friends, account section, two-device proof)
- App.tsx sforava il tetto: la spiegazione torna accanto ai numeri

## 2.2.212 — 2026-08-28

### Sotto il cofano
- Una domanda dell'agente che nessuno poteva rispondere

## 2.2.211 — 2026-08-28

### Sotto il cofano
- La label nasceva su mezzo pixel: line box dispari dentro una riga pari

## 2.2.210 — 2026-08-28

### Sotto il cofano
- Un giro che moriva a meta' tornava come una fine naturale
- Il timer soft si sospendeva quando il tool veniva annunciato, non quando parte
- I nomi del test nuovo erano italiani, e il cancello non li aveva visti

## 2.2.209 — 2026-08-28

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-08-28 [skip ci]
- Un figlio montato a runtime era irraggiungibile: la flotta lo elencava una volta sola
- Il cancello aspettava venticinque minuti e poi tagliava lo stesso

## 2.2.208 — 2026-08-28

### Sotto il cofano
- Un turno tagliato veniva riportato come riuscito, e uno piantato prorogato per sempre
- I commenti dei due file nuovi in inglese: il cancello non li vedeva finche' erano fuori da git

## 2.2.207 — 2026-08-28

### Sotto il cofano
- Lo spazzino chiedeva a claude-code se fosse vivo un figlio non suo

## 2.2.205 — 2026-08-28

### Sotto il cofano
- Spesa agenti in centesimi: la colonna sulla card e il libro timbrato
- Il contatore in dollari e il freno che nasce spento
- Il freno di spesa: fail open sul non prezzabile, quota visibile senza allarmi
- Take the spend brake out of the two files that were over their ceiling
- Names in English, and usd is a word this project owns
- The spend surface speaks the app's language
- The cap box reads the store instead of mirroring it through an effect
- Il «~42s» erano fra due e piu' di cinque minuti, e la frase aspettava la fine
- I secondi muti sono 141 e 142, non «piu' di cinque minuti»

## 2.2.204 — 2026-08-28

### Sotto il cofano
- La via d'uscita dall'attesa adesso si percorre, non si legge soltanto
- La domanda arrivava 145 secondi prima della risposta

## 2.2.203 — 2026-08-28

### Sotto il cofano
- La croce sull'avviso di versione durava quattro secondi

## 2.2.201 — 2026-08-28

### Sotto il cofano
- Lo stato offline della SPA nomina la causa e il file, non solo il rosso
- Il decimo rimedio non stuzzica la webview: la butta e la rifa'
- CHROME-10: l'attesa muta diventa un requisito

## 2.2.200 — 2026-08-28

### Sotto il cofano
- Il guscio dice perche' non parte un server, invece di tacere
- La pagina di attesa e la decisione di boot escono da lib.rs

## 2.2.198 — 2026-08-28

### Sotto il cofano
- La misura e' del 28, non del 18
- KANBAN-66: il test provava una regola che le spec non avevano

## 2.2.197 — 2026-08-28

### Novità
- **windows** · Acrylic DWM backdrop on Windows

### Correzioni
- **worktrees** · provision Tauri sidecars into fresh worktrees
- **board** · a landed parent stays in review when its last step closes

### Sotto il cofano
- `ipc` non e' gergo: e' un buco del dizionario del 1934
- La guardia sondava la vita del gateway, non l'endpoint che serve

## 2.2.195 — 2026-08-27

### Sotto il cofano
- child_reaper esce da lib.rs, e un nome italiano dallo slug dei link
- Tre test asserivano la FORMA del link, non il suo contratto
- Rilettura dei 14 requisiti promossi: 11 reggono, 3 riscritti, 0 persi
- I miei tre commenti erano in italiano, e i file hanno una baseline esatta
- build:watch stays off, and public/ is a manual build

## 2.2.194 — 2026-08-27

### Sotto il cofano
- `destructure` entra in PROJECT_WORDS: e' un buco del dizionario, non italiano
- Il link di un task porta davanti il titolo, e la lettura lo butta

## 2.2.193 — 2026-08-27

### Sotto il cofano
- Ctrl+, era muto nel composer: la guardia cedeva a ogni campo di testo, non solo a chi possiede il tasto
- Il bump smette di inseguire lo SHA approvato e segue la punta di main
- Il debito dei nomi scende di due: il test del release-gate e' nato in inglese
- Chiudi il buco nel gate state-dir-single-door: bracket access e destructuring
- release-gate.ts e' un cieco per knip, e va dichiarato invece di aggirato
- E anche i commenti italiani scendono: 45 righe in meno
- Terzo ratchet della tornata: 9 righe italiane in meno in useKeyboardShortcuts
- L'asserzione negativa aspettava l'orologio: adesso aspetta un fatto
- Rinomina in inglese 706 identificatori italiani locali, baseline 6868 -> 6162
- Parita' sui tre motori: ogni operazione del browser risponde, o dichiara perche' no
- CMD-COMMA-01 e -02: i requisiti che la spec di Ctrl+virgola gia' provava

## 2.2.192 — 2026-08-27

### Sotto il cofano
- Incassato il calo dei commenti italiani in lib.rs: 1352 -> 1351

## 2.2.191 — 2026-08-27

### Sotto il cofano
- Nove rimedi provati e nessuno funziona: escono dal codice ed entrano nel file come tabella
- Quattro nomi italiani arrivati con la tornata, e il debito scende di uno
- Due cancelli della tornata: un path /tmp fisso, e il nome del proprietario in un file nuovo
- Il commento della deroga era in italiano, in un file a baseline zero

## 2.2.190 — 2026-08-27

### Sotto il cofano
- L'ultima leva mai provata: nascondere e rimostrare la finestra

## 2.2.189 — 2026-08-27

### Sotto il cofano
- La finestra e' TRASPARENTE, e su Windows quella trasparenza non serve a niente

## 2.2.188 — 2026-08-27

### Sotto il cofano
- Il JS gira: il renderer e' VIVO e non dipinge, quindi si forza il re-raster

## 2.2.187 — 2026-08-27

### Sotto il cofano
- **e2e** · aggiorna durate shard dal nightly del 2026-08-27 [skip ci]
- Ogni leva LATO HOST e' stata misurata e non morde: si prova quella lato pagina

## 2.2.186 — 2026-08-27

### Sotto il cofano
- Rimbalzavo i bounds del controller sugli STESSI valori: un setter cosi' e' libero di non fare niente

## 2.2.185 — 2026-08-27

### Sotto il cofano
- Su Windows gli acceleratori del menu non li traduceva nessuno: ora li ascolta la webview
- Lo schema dello split su ogni riga della sidebar, da un solo componente
- Il ciclo di visibilita' non basta: si ri-genitora. E il rimbalzo faceva CRESCERE la finestra
- recompose_main_window esce da lib.rs: non e' setup del guscio, e' una riparazione

## 2.2.184 — 2026-08-27

### Sotto il cofano
- Su Windows le scorciatoie dell'app morivano dentro la pane, come sul Mac prima del monitor
- L'aggancio stava dentro un blocco macOS: su Windows non esisteva proprio

## 2.2.183 — 2026-08-27

### Sotto il cofano
- Mappa delle 34 scorciatoie su Windows: dove e' gestita ognuna e quale causa la uccide
- La prima cura non ha morso: non e' la finestra, e' la composizione di WebView2

## 2.2.182 — 2026-08-27

### Sotto il cofano
- Il cancello dei nomi non aveva mai letto un nome in CI: adesso legge
- La finestra grigia e' curata sull'artefatto vero: 503 -> 200, verificato installando
- Il cancello dei nomi giudicava il sistema operativo, non il codice
- Su Windows la finestra tornava dal minimize e la webview smetteva di dipingere
- WINCTL-01: il requisito che il test provava gia', e il modulo che knip non vedeva
- La finta copriva una porta su due, e quale porta contasse lo decideva la macchina
- Il test passava DA SOLO e falliva nella suite: fingeva l'ospite, non il modulo
- Una sola porta per la cartella di stato: DATA_DIR e TOPICS_DATA_DIR unificate

## 2.2.181 — 2026-08-27

### Sotto il cofano
- I comandi finestra di Windows escono dal bottone Topics, dove escono quelli del Mac

## 2.2.180 — 2026-08-27

### Sotto il cofano
- Il verdetto citato e' italiano: la riga lo dichiara
- La nightly e' VERDE: l'ultimo rosso era un divieto, non un test
- Le 12 verifiche UI su Windows diventano un comando solo, da zero
- Il driver delle 12 verifiche poteva restare appeso per sempre
- UPDATER-02 provato su un aggiornamento VERO: pty-bridge non resta piu' indietro
- **e2e** · aggiorna durate shard dal nightly del 2026-08-27 [skip ci]
- Il bottone «ricontrolla» dell'MCP era 26.5px sotto un dito, ne servono 44
- La spec del dito non verificava di avere un dito
- Lo script misura la versione INSTALLATA, senza un tag da aggiornare a mano
- Post-approve: proponi il deploy su board senza automerge (deployCommand)
- Il cancello ink sa dire "non ho misurato", e la spec dice chi blocca
- Quattro cancelli rossi in `check`, e uno era un mio numero rubato
- Tre cause di fine turno non passavano il filo: la chat restava viva per sempre
- I due cancelli ink si provano ESEGUENDOLI, non leggendone il sorgente
- Il semaforo dei cancelli scende sotto gli script, e il referto junit e' per corsa
- La riga che chiude una card atterrata era in italiano, e la legge l'utente
- I test che non hanno girato non spariscono in una riga gialla
- Le e2e fuori dal tier PR hanno un cancello sulle PR che le toccano
- La deroga di check:e2e-touched e' sopravvissuta al motivo che la scusava
- Le attese a vuoto diventano attese sulla condizione, e il cricchetto distingue le due specie
- I sonni dichiarati si separano dal debito, e il README dice come rimisurarsi
- L'audit dei task chiusi ha prodotto un buco vero: la parita' fra i due motori
- La deroga per check:e2e-touched non serve piu': ora e' cablata in CI
- Un cancello col numero nel nome si leggeva a meta': `check:e2e-touched` → `check:e`
- Leak audit: a before/after counter for each of the five remaining suspects
- Leak audit: spec del registro per-contesto e tag @covers sui banchi
- Due test provavano requisiti che nessuna spec aveva scritto
- Auto-bump dipingeva di rosso una rinuncia che era la scelta giusta
- Il banco della parita' falliva APERTO: cio' che non sapeva leggere leggeva come parita'
- Six more payload fields ride only when they have a value
- Cleared and never-set are one state for outputUrl
- La colonna dei nomi della sidebar diventa una: lo slot del glifo lo riserva ogni riga
- Il finto `matchMedia` restava in ombra dietro la lista memoizzata
- La rete di sicurezza si tende da sola, e uscirne non stacca la testa
- Il memo di matchMedia rispondeva per una finestra che non esisteva piu'
- WIP voice loop: intent classifier, voice queue/wakeword helpers, voiceMode setting (partial, not wired to review event yet)
- I pulsanti finestra rubavano 138px da SPENTI, e la campanella tornava sotto
- I commenti dell'e2e parlavano italiano, e il cancello e' un dente d'arresto
- UI per MCP, hook e permessi ereditati: l'ambiente di una sessione si legge
- La banda grigia della sidebar aveva zero test: ora si esegue, non si guarda
- Il test della banda grigia era in italiano, e un file nuovo non ha baseline
- Due righe sopra il tetto, e la fetta da staccare era il contratto
- `VoiceIntent` era dichiarato due volte, e il commento diceva che andava bene
- Due sessioni hanno numerato LAYOUT-27, e una teneva un frame che non esegue
- Il cancello sul merge ha trovato due file diventati il punto d'incontro di tutti
- Il giro vocale viaggiava nel bundle di chi non parla, e i suoi test erano invisibili
- Cinque test leggevano il catalogo come TESTO, e l'ho spostato sotto i loro piedi
- Tre code della tornata: una stringa cablata, un test non ermetico, e il bundle
- Sei rossi e2e della tornata: uno slot che collassa, uno spec senza soggetto, un ordine implicito

## 2.2.179 — 2026-08-27

### Correzioni
- **client** · remove updatefound listener on unmount in useServiceWorkerUpdate

### Sotto il cofano
- Add Kimi Code as a terminal agent option in the +/New menu
- Le verifiche su Windows diventano un comando, non la mia parola
- Board filters: priority+assignee become one autocomplete token field
- Le verifiche Windows in inglese, e senza l'indirizzo di una persona
- I commenti della suite Windows vanno in inglese: erano 28 righe fuori standard
- Quattro test provavano cose vere senza dirlo: ora le dichiarano
- Due migrazioni nate in parallelo, l'elenco incorporato fuori ordine
- La guardia sulla CLI assente diventa UNA, invece del quarto fratello scoperto
- Pinned tiles declare their alignment, not just their shape
- Le 12 verifiche UI ora si misurano DAVVERO su Windows: 12 su 12
- Il chip degli amici disegnava 2px oltre se stesso: ora taglia il proprio inchiostro
- Lo slot del chevron era alto ZERO: riservava una colonna che non occupava
- Il quarto agente non entrava nella lista che il commento diceva derivata
- Un ramo su tre apriva la pane senza mai navigarla: ora la sequenza e' una sola
- La tab di task gia' aperta seguiva il record, non l'URL: ora naviga
- Due cancelli misuravano il font del runner, non il prodotto
- Un ref scaduto costava un giro: ora la fotografia se la fa il server
- Su main ogni commit cancellava il verdetto del precedente
- Anche la cattura di observe finisce su disco: torna un percorso, non i pixel
- I commenti che ho aggiunto erano in italiano: lo standard e' l'inglese
- Una richiesta del ponte MCP poteva restare aperta per sempre
- Lo stub serviva DUE padroni opposti: ora li distingue da `--print`
- Runtime nativo: client MCP per i server globali, con la stessa regola della CLI
- Stato della flotta MCP su rotta, e nessun test monta la flotta vera della macchina
- Residuo non committato, messo al sicuro dalla potatura
- I commenti nuovi in inglese, e due tipi riesportati che nessuno importava
- Un cancello di consegna che gira le e2e di cio' che il ramo ha toccato
- Il cricchetto sotto 88a80f1aa: la scatola riservata dichiara un'altezza
- Lo sweep si aspetta, non si legge al primo colpo
- Registra le due crescite di questo lavoro, non quelle degli altri
- La finestra grigia su Windows: il server non aveva la pagina, e nessuno gliel'aveva detta

## 2.2.178 — 2026-08-27

### Sotto il cofano
- L'ultimo rosso della nightly misurava l'ambiente, non il prodotto
- La riga sotto la top bar della kanban era una barra di scorrimento
- Il commit di consegna non muore piu' col suo ramo
- I comandi slash del composer parlano la lingua dell'app
- Il banco dichiarava un gateway che non ascolta, e il provider AI finiva li'
- reserve the accordion box on every row, so the column has one alignment
- Lo stub muto teneva appesa ogni chat del banco: ora chiude il turno
- replace the wall-clock turn kill with an idle stall detector + judge
- La rimisura del cancello di consegna diventa uno script, non una paste
- I tre soggetti dell'identita' stanno su una riga sola, come mini-card
- open-pane: warn when a localhost port is served by another project
- Una CLI che esce presto uccideva il server: EPIPE senza rete
- surface the port/project warning in open_browser_pane's tool text
- Il token del gateway autentica il banco: toglierlo dava 401 al terminale
- Il centro di una card bloccata apre la card, non preme «sblocca»
- Il test che ho landato non diceva cosa prova
- l'installer non puo' piu' saltare un sidecar in silenzio
- Commenti in inglese nel test EPIPE, per riaprire il cancello della lingua
- Il test cercava una voce di menu che ora e' tradotta, non un turno morto
- I chip dell'identita' reggono la misura: una riga sola, ink che sopravvive al velo
- Lo stato vuoto delle org e' un soggetto misurato, e il file cresciuto e' a bilancio
- A bilancio solo il file che questa card ha fatto crescere
- Le facce dei gruppi cedono alla stessa larghezza dei segnali di lavoro
- Pin the preserveWork guard: the requeue path that deleted the branch

## 2.2.177 — 2026-08-27

### Sotto il cofano
- Diagnosi temporanea: cosa puo' fare davvero il GITHUB_TOKEN sulle release
- Via la diagnosi: il 403 sulle release non c'e' piu'
- La nightly rossa usciva verde, e una cartella senza git faceva 500 a raffica
- BOARD-01 cadeva quando un altro file apriva il SUO progetto
- Il commento di BOARD-01 va in inglese, come vuole il cancello
- La nightly eseguiva WebKit senza averlo installato: 5 rossi su 13

## 2.2.176 — 2026-08-26

### Sotto il cofano
- Tre dei cinque bivi del primo avvio si chiudono da soli contro il codice

## 2.2.175 — 2026-08-26

### Sotto il cofano
- OVERLAY-3 leggeva il varco una volta sola, e ogni tanto lo coglieva a zero

## 2.2.174 — 2026-08-26

### Novità
- **specflow** · gli esiti dei test unitari arrivano nella living-doc
- **specflow** · esiti per file anche dai test e2e, non solo dal JUnit
- **specflow** · --by-file collega le sessioni dei file dichiaranti, e la mappa passa prima dell'indice
- **evidenza** · E2E_SHOT=1 cattura un fotogramma per test, per le anteprime delle card

### Correzioni
- **tracciabilita** · un'annotazione che non nomina niente ora lo dice
- **uat-index** · il manifest delle sessioni usa il percorso dalla radice, o i claim non combaciano mai

### Sotto il cofano
- Un handshake senza READY non prova che l'app non sia tua
- Su macOS il socket di Discord non sta dove dice $TMPDIR
- Lo stesso id diceva due cose, e nessuno dei due era controllato
- Un test che passa contro il database di produzione passa lo stesso
- Il cancello puro rifiutava, e nessuno controllava che la rotta glielo chiedesse
- Il grafico dei token del cruscotto non ha mai funzionato
- Il filtro sulla trasparenza scartava il rosso puro
- Un rifiuto che scrive lo stesso, e un rinomino che non si rilegge
- I test c'erano gia': 46 requisiti scoperti diventano 27
- Il README della suite dichiarava 68 file quando sono 262
- Gli id che significavano due cose adesso sono zero
- Le notifiche push: lo stato era provato, il rilevamento no
- Un id che nomina cinque test non nomina niente
- Ogni requisito a debito ora dice perche', e quattro sono fantasmi
- I quattro buchi veri sono chiusi, e gli otto restanti dicono di non esistere
- Quattro requisiti kanban erano costruiti e non stavano scritti da nessuna parte
- La lista del debito di tracciabilita' e' vuota, e ci e' arrivata
- Due voci del menu comandi non andavano da nessuna parte
- Dove ricominciare, se /pause si vuole davvero: la meta' server esiste gia'
- Le superfici che Topics eredita da Claude Code adesso stanno scritte
- Due buchi che gli agenti avevano onestamente lasciati aperti, ora chiusi
- /help era fermo a dieci comandi, e /rewind non diceva niente
- Una quarta formulazione dell'autonomia che nessuno leggeva
- Sei test dicevano una cosa gia' detta, e trentacinque attese aspettavano l'orologio invece della condizione
- /status diceva quattro cose, e tre erano gia' sullo schermo
- Il JSON di token-live aveva perso l'involucro, e nessuno se n'era accorto
- La parita' fra badge e sidebar torna a casa: era un file per un test solo
- Il cancello sugli hook git si autodenunciava, ed era rosso da giorni
- Due byte sopra il tetto, e la cura non era ne' alzarlo ne' togliere le chiavi
- Una e2e da 210 righe era rimasta su un ramo, e adesso e' nella suite
- L'ottava voce della card e' arrivata: sulla pane ripristinata la barra se ne va
- Il ponte del terminale diceva «nessun log» anche quando non era mai nato
- Il budget del bundle misurava la build di ieri, e la sonda Discord non aveva porta
- Il rastrello della lingua: 857 righe di commento e 444 nomi tornano in inglese
- Quattro controlli meccanici su un rapporto di consegna, e il banco sono le carte riaperte
- I tre criteri della topbar hanno un test, e il banco dei rapporti dice il vero
- `Agent` si rendeva come un blocco di JSON, e `Task` — lo stesso tool — no
- La status line aveva otto file di test e zero requisiti
- Il debito di parita' e' zero: i sette tool che erano JSON grezzo adesso hanno una riga
- I quattro controlli sono cablati: annotano la consegna, non la fermano
- Nove test di tool-detail non potevano fallire, e uno di loro copriva WebSearch
- Lo stesso difetto cercato su tutte le 958 suite: ne restava uno
- Il banco sui leak esisteva, funzionava, e nessun requisito lo nominava
- la direzione che mancava — dai test verso le spec
- Tornare indietro di un turno ti lasciava il repo in detached HEAD
- Una run E2E respinta dal lock uccideva il server della run che il lock proteggeva
- Due difetti nelle spec che solo la tracciabilita' poteva far uscire
- R6 sui doppioni di id nelle spec, e ha morso me entro un minuto
- Cinque dichiarazioni puntavano al requisito sbagliato, e la colpa e' mia
- 391 file di test adesso dicono cosa provano, e hanno fatto uscire tre requisiti fantasma
- Un progetto condiviso lo dice sulla sua tab
- L'audit delle consegne accusava il proprio cronometro
- Il chip «in coda» si spegneva, il suo motivo no
- L'atterraggio esisteva solo nei test: adesso è scritto
- La spazzata dei worktree adesso è descritta, non solo eseguita
- Il ritiro: cosa resta di un task quando la tab si chiude
- Il filo di una card: quattro specie, uno slot, due rivendicazioni
- Il fan-out: N strade sullo stesso task, e nessuna privilegiata
- I quattro cancelli che nessuna spec nominava
- Discord, le buste del relay, e i consensi sugli strumenti
- Etichette, archivio, stallo sui sottotask, e la persona nel repo
- Le domande, e come nasce un task
- Anteprima, modello, percorsi, impostazioni, consumo
- Turno di notte e profilo: due capability che i test avevano gia'
- Le note di servizio: THREAD-05, e la riga che non si piega mai
- Le e2e delle nove famiglie dichiarano, e tre erano dichiarate male
- Relay, tab dei task, cancelli sul codice distribuito: gli ultimi cinque
- Una chat che non stai guardando non alzava il badge del dock
- Il pianificatore degli shard esisteva, e nessuno lo chiamava
- I video degli E2E c'erano gia': mancava l'elenco che spec-flow legge
- Due difetti dell'estrattore, e la misura era nella posa sbagliata
- Le sessioni che vivono fuori da Topics, e la coda del turno
- Il turno che si ferma: interruzioni, attesa umana, ripresa al riavvio
- Git dentro l'IDE, e i terminali che restano accesi a vuoto
- I test che misuravano il carico, e gli interruttori dell'evidenza
- Chi puo' vedere e toccare cosa: quattro confini, quattro modi di sbagliarli
- Account, gruppi, licenza e le cose che tengono su il server
- Permessi, piani, trascritti e il ponte: nove file, sette requisiti
- Spazzate, orfani, lingue: otto file e la regola dei tre censimenti
- Filo, dita e dettatura: tre capability nuove e tredici file dichiarati
- Il motore, il protocollo e la riga di comando: 55 file dichiarati
- Board, chat e chrome: 89 spec e2e dichiarate, 46 requisiti nuovi
- Rotte, componenti e stato del client: 90 file dichiarati, 45 requisiti
- I cancelli meta: 62 file di tests/unit dichiarati, capability `releasing`
- Integrazione e servizi: 53 file dichiarati, e il peso di un carico diventa un budget
- Il centro di una card e' un bottone, e sette e2e rosse lo dicevano
- I banchi, i copioni e il codice condiviso dicono cosa provano: 27 file, 26 requisiti
- Il server dice cosa prova: 49 file, 47 requisiti, e tre incidenti veri messi per iscritto
- Il debito di tracciabilita' e' ZERO: gli ultimi 42 file, 44 requisiti
- La suite e2e scriveva nella cartella VIVA, e la sua pulizia uccideva gli altri shard
- La barra dell'indirizzo tornava perche' «non lo so ancora» rispondeva «non e' reale»
- Il banco che mancava a bbf68c9c: due superfici non possono divergere per costruzione
- Un riavvio rifiutato non e' un'attesa: era silenzio, e somigliava a un blocco
- Le 742 specifiche arrivano su specflow.armonia.io, con chi le prova
- Il riavvio di un terminale era in TRE copie, e ne avevo curata una
- Il banco delle rotte misura il SUO server, e sa provare di mordere
- Il riepilogo degli shard leggeva una corsa di cinque giorni prima
- L'evidenza pubblicata e' il TRACE, e solo quella che un requisito puo' aprire
- Il trace pubblicato pesa 152 KB invece di 9 MB, e dice le stesse cose
- La catena si costruisce il bundle, e non pubblica il nulla
- RESTART-SAY-01: il gesto ha UNA implementazione, e la spec lo dice
- il giro che aggiorna la pagina, senza rilanciare tutto
- Ogni shard ha la SUA cartella di artefatti
- La spec del riavvio dichiara il suo confine ermetico
- Durate degli shard ri-registrate dalla corsa col solo trace
- Con SKIP_E2E=1 NON si rifondono i report degli shard
- **e2e** · durate aggiornate dalla corsa del 26/08 (le usa e2e-plan-shards per bilanciare)
- **e2e** · durate dalla corsa intera del 26/08 (264 file misurati, 2424s)
- **e2e** · durate dalla corsa del 26/08 con le sessioni per file
- ignora il manifest delle sessioni per file, rigenerato a ogni corsa
- **specflow** · la catena cattura i poster per default (E2E_SHOT=0 per spegnerli)
- ignora i poster delle card e aggiorna le durate dalla corsa del 26/08
- L'elenco dei comandi esce dal file del composer
- Il rastrello della lingua: 222 righe e 22 nomi tornano in inglese
- La barra diceva VERDE su un cancello che la CI blocca
- Su Windows la finestra di Topics si apriva vuota, e compilava benissimo
- Durate degli shard dalla corsa del 26/08 (1113 spec, 1356s)
- La barra torna verde: 35 righe del fix Windows e due mie
- Su Windows i terminali di Topics non esistevano: il bridge PTY ora parla named pipe
- Il porting Windows del bridge parla inglese, come chiede il cancello
- La cache della flotta faceva la valanga: venti chiamanti, quaranta `ps`
- Un passaggio di consegne fra sessioni era finito in un repo PUBBLICO
- Registra il bridge PTY cresciuto per Windows, e togli due righe morte
- Dentro un terminale di Topics su Windows, `ping` non esisteva
- Il PATH dei figli ha un requisito, e tre change chiuse vanno in archivio
- Il conto del debito segue il file che ho spostato
- Durate dalla corsa del 26/08, seconda passata (1101 verdi, 1307s)
- Su Windows il terminale riceveva 16 byte e si fermava per sempre
- via la barra doppia, e gli agenti mancanti ora lo dicono
- Rimetti verde main: il predicato Windows esce dai componenti, il terminale cresciuto si registra
- Quattro nomi tornano in inglese, e `spawnable` entra fra le parole del progetto
- Il numero di versione nella sidebar diceva v0.0.0 su ogni build installata
- I tooltip erano un rettangolo NERO: testo quasi nero su fondo quasi nero
- La banda grigia riaprendo la sidebar: il layer si stringeva PRIMA di scorrere
- Accessibilita': tre difetti critici e sei testi sotto la soglia di contrasto
- Topics e jcode sparicono dall'elenco degli AI provider: sono RUNTIME
- Il long-press aspetta il MENU, non l'orologio
- Il contrasto ha un requisito: si calcola, e un token vale in tutti e due i temi
- Il segno era invertito: la banda grigia si copre con delta NEGATIVO
- Due banchi leggevano l'albero per POSIZIONE, e un ruolo nuovo li ha rotti
- Durate dalla corsa delle 18:08 (1100 verdi, 2 rossi da carico)
- Il banco del meta viewport fissava una direttiva tolta per accessibilita'
- Su Windows le scorciatoie dicevano di premere un tasto che non esiste
- Due test verdi su ogni Mac e rossi in CI: dipendevano dalla macchina
- Il cancello delle latenze non e' MAI stato armabile sul runner, e nessuno poteva accorgersene
- Le scorciatoie hanno un requisito, e `ENTER` non e' codice morto
- Il sorvegliante uccideva il server mentre nasceva, e non poteva piu' smettere
- Il banco del timeout dava un rosso a sorteggio: ora la posa se la impone
- La cartella degli artefatti degli shard ha un requisito, e un banco che lo prova
- Il banco delle latenze teneva rossa la notturna per una macchina senza CLI
- La nota sulla soglia degli skip va in inglese: il cancello la contava come debito nuovo
- Il badge di non-letto ricresceva sulle topic archiviate: 475 fantasmi
- Il cancello del pacchetto certificava build vecchie senza dirlo
- Il cancello della lingua era rosso su main da 96f9659e
- La barra dell'indirizzo restava sulla pane ripristinata: quattro cause, non una
- I pulsanti finestra su Windows compaiono col menu Topics, come i semafori
- Gli stessi fatti in 19 righe di commento in meno
- La baseline del runner veniva scritta a ogni giro e buttata via a ogni giro
- Proposta di primo avvio, con i cinque bivi lasciati aperti
- La baseline del runner esiste: il cancello smette di misurare un Mac
- Due e2e pretendevano una barra che ora si nasconde
- Quattro selettori e due tasti cercavano il Mac su una macchina Linux
- Su Windows e Linux la campanella non si poteva cliccare: mancavano 37px
- La maniglia della sidebar copriva un bottone: non era cliccabile su nessun sistema
- Lo skip nuovo spariva dove nessuno guarda: il bersaglio si sceglie, non si salta
- Il test della simmetria misurava una scorciatoia che ora non c'e' sempre
- Un test cercava "OK" e lo trovava nel nome della cartella temporanea
- Il file nuovo non chiamava hermetic(): il cancello aveva ragione

## 2.2.173 — 2026-08-24

### Sotto il cofano
- L'astensione del banco delle latenze non deve piu' sembrare un verde
- Il banco delle latenze non esercita l'anteprima delle descrizioni, e ora lo dice
- Il banco non vedeva l'anteprima delle descrizioni: ora la vede, e ritarato
- Il telefono non entrava piu' da casa, e diceva che il computer era spento
- Il telefono si appaiava, e restava fuori lo stesso: la sessione cadeva in un vicolo
- La radice senza biscotto era un 404 muto, e la schermata lampeggiava
- Le barre del browser mangiavano il fondo della schermata, e sotto non si arrivava
- Le cinque scelte che tengono in piedi la schermata ora hanno un guardiano
- Un filo gia' morto spegneva l'applicazione intera, e la suite non lo sapeva
- «Collegato» voleva dire che il filo era aperto, non che qualcuno rispondesse
- Meta' dello sfratto non era coperta da niente, e l'avevo dichiarata verificata
- «Autorizza questo dispositivo» non diceva a CHI lo stavi autorizzando
- Chi approva leggeva un indirizzo IP, e doveva dedurre da solo se fidarsi
- Il cancello dei commenti era rosso per un file appena nato
- Una `fetch` sostituita e mai rimessa faceva cadere otto test di un altro pacchetto
- «Nessuna macchina agganciata» non e' un invio fallito, e leggerlo cosi' spegneva tutto
- Registra relay/ponte.test.ts a 801 righe, una sopra la soglia
- Il push pubblica la storia, e non c'era niente che lo guardasse
- Un 403 che non dice QUALE host e' un rifiuto da indovinare
- Il guscio scambiato a mano diceva di essere una versione che non era
- Il 403 colpiva il nome di rete della propria macchina
- Il punto finale di un FQDN non e' un altro computer
- La schermata di pairing leggeva la prosa invece del codice
- L'anteprima di una card e' uno stato, non una pila di commenti
- Una card in review si sentiva ancora dire «riprendo il task»
- Una corsa morta e una consegna avevano lo stesso chip verde
- I nomi che ho introdotto stasera erano in italiano
- Un cancello che chiede se il nome e' INGLESE, invece di indovinare se e' italiano
- Il cancello dei nomi ha bocciato per primo se stesso
- Lo standard dell'accordion non c'era: era un copia-incolla in cinque copie
- Lo slot non riconosceva le parole con cui l'avevo scritto io ieri
- Porta la sessione dell'agente fuori dalle fette: era illeggibile dentro al thread
- Lo slot dell'anteprima era diventato una lista, il suo test controllava ancora una parola
- Quindici card verdi in review non avevano niente da mostrare
- Un file locale finiva su un host che non esiste: si chiamava «api»
- Una foto riuscita puo' essere una pagina bianca, e nessuno la guardava
- Il vocabolario del cancello non conosceva 'byte'
- Nel test avevo scritto la home vera, su un repo pubblico
- Uno script per puntare la presence a un'altra app Discord
- Le sessioni aperte fuori da Topics entrano nel conteggio, senza falsare quello che c'era
- L'etichetta dice cio' che il numero conta: chat, non sessioni
- Lo script provato anche quando RIESCE, ed e' li' che si rompeva
- Il ritiro dell'anteprima non era collegato, e non sopravviveva al riavvio
- Dire quante sessioni esterne LAVORANO, non solo quante sono
- La fascia in fondo alla sidebar era storta da entrambi i lati
- «Nessun agente al lavoro» mentre uno lavora fuori da Topics
- Il censimento diventa multi-provider: jcode entra, e il prossimo e' una riga
- Nella fila dei chip progetto c'erano due larghezze e due rientri
- La card cambiava forma passando di colonna
- Codex nel censimento: il registro dei provider passa il suo primo esame
- La presence diceva "0 al lavoro" avendone quattro sotto il naso
- Sidebar identity band: one inline flow, work numbers in the profile chip
- Record the one new bloat offender so the gate answers again
- Un test teneva una copia a mano della frase, e la copia era vecchia
- Il test riusa lo SNAPSHOT che gia' alimenta il servizio
- Two red lint lines that came in with main, answered
- A tracked file named the person who runs the machine
- Le sessioni jcode non sapevano a quale progetto appartenevano
- Due commenti dicevano la causa sbagliata: corretti dove stanno
- La prova della fascia era vera e non si vedeva: mancava cosa fotografare
- Il passo manuale sul portale non serviva: era una diagnosi mai verificata
- L'anteprima diceva "Topics" mentre la card vera dice "Jarvis"
- I test ereditavano gli hook git della macchina, e uno di quelli chiama la 3333
- Gli altri undici file che pagavano l'hook a ogni commit
- L'isolamento git copre tutta la corsa, non solo il primo file
- L'identita' git non va nel preload: mascherava un test che prova un guasto vero
- Tre cancelli che avevo sfondato io, e nessuno me l'aveva detto
- La card della board ha la stessa forma in ogni colonna, e le misure stanno nel piede
- La barra della board: una porta sola alle impostazioni, e i progetti col loro selettore
- Il test dei chip leggeva il file sbagliato: segue la regola, non l'indirizzo
- Una riga morta nel relay teneva rosso il lint di chiunque
- I 2 byte sopra il tetto sono 443 byte di grasso, e ora c'e' scritto quali
- Il test guardava fra due eventi e li trattava come uno
- Avevo scritto "risolto" e non lo era: il rosso e' di un test diverso
- Due daemon "Listening" sullo stesso socket: la finestra fra listen e il pid
- Il commento diceva 'non attribuito': ora lo e'
- Una guardia per il diciottesimo file, e il diciottesimo c'era gia'
- Gli amici diventano follower, il profilo diventa una tab, e la fascia identita' resta dov'e'
- La tab del browser diventa il chrome, e l'ancora della pane sta su tutti e tre i rami
- Il manifest incorporato va rigenerato DOPO il merge, non prima
- I commenti che ho scritto io vanno in inglese, come tutto il resto
- Il chevron non era storto: il test lo misurava a meta' rotazione
- Due asserzioni di presence puntavano ancora alla stanza vecchia
- Una riga del commento precedente era rimasta in italiano
- Il download si annunciava a una toolbar che stava nascendo in quel momento
- Il riallineamento aveva lasciato PRESENCE-09 in doppia copia
- 2.2.173

## 2.2.172 — 2026-08-21

### Sotto il cofano
- Il gate della storia guardava i contenuti e non i messaggi
- Il feed della board portava dodici colonne nuove, sei senza nessun lettore
- Allinea la baseline di bloat al file vero: 5465 era calcolata su una copia piu' corta

## 2.2.171 — 2026-08-21

### Sotto il cofano
- Il guscio si puo' iterare in 20 secondi invece che in 149
- Gli shard E2E in locale, con il numero giusto invece di quello di CI

## 2.2.170 — 2026-08-21

### Sotto il cofano
- Un comando per il bundle E2E, e una sha che sopravvive fuori dal checkout

## 2.2.169 — 2026-08-21

### Sotto il cofano
- Una CLI morta rinominava la tua card col proprio messaggio d'errore

## 2.2.168 — 2026-08-21

### Sotto il cofano
- Le tre strade per rientrare nella app finivano tutte in un ramo muto

## 2.2.167 — 2026-08-21

### Sotto il cofano
- Topics si chiudeva da sola mentre la guardavi
- Adesso che l'aggiornamento non arriva da solo, qualcuno deve dirlo

## 2.2.166 — 2026-08-21

### Sotto il cofano
- L'audit degli atterraggi non guardava le consegne fatte di solo ramo

## 2.2.164 — 2026-08-21

### Sotto il cofano
- Il falso «Nessuna risposta» sopra la risposta che era arrivata
- La bolla riusata non diventa un gemello a schermo
- Il controllo sui commit fantasma scambiava un id di card per uno sha

## 2.2.163 — 2026-08-21

### Sotto il cofano
- Il chip dell'organizzazione perde il nome e tiene le facce; gli amici non dicono piu' «nessuno online»
- Dodici file portano i commenti in inglese e la baseline del gate scende da 94790 a 94601
- Anche il blocco identita' e la sua spec parlano inglese nei commenti
- Il ratchet dei commenti registra i tre file gia' migliorati
- Il deep link del profilo non si perde piu' fra i due montaggi della pane
- Un cancello rosso non nasconde piu' le quindici misure che vengono dopo
- Il tetto del turno conta il silenzio, non l'orologio: un agente che lavora non si taglia piu'
- La ripresa riconosce anche i cartelli vecchi, e un test lo tiene vero
- Una consegna che cita un commit inesistente non passa piu' in silenzio
- Le tre cause nostre hanno una sorgente sola, e il test la usa
- Una frase scritta su una card in review non fonde piu' il ramo
- Un confronto vero per sbaglio poteva portarsi via l'app intera
- La scheda Dispositivi non e' raggiungibile dal pannello, e il test lo diceva male

## 2.2.162 — 2026-08-21

### Sotto il cofano
- Tredici any spariti restano spariti: il tetto scende da 360 a 347

## 2.2.161 — 2026-08-21

### Sotto il cofano
- «1,8 GB» diceva quanto, non cosa: l'inventario del peso per funzionalita'
- Il totale della barra perdeva 1,4 GB: i CLI degli agenti erano responsabili di se'
- L'anteprima c'e' sempre: la scheda di consegna disegnata dal server
- «12 voci, 40 elementi» e' vero e non dice niente: dodici COSA?
- I conteggi dell'inventario devono essere ESATTI, ed erano l'unica parte non provata
- I «5 rossi preesistenti» non erano preesistenti: era il PATH senza `node`
- Anche il secondo file lanciava `node` a scatola chiusa: la ricerca in shared/
- `shared/` finisce nel browser: un helper di test Node non ci appartiene
- «Questa scheda non ha un processo proprio» risponde a una domanda che nessuno ha fatto
- I cricchetti contano anche l'attesa, e i due 'any' in piu' non servivano
- Il ramo potato non e' una prova che il lavoro manchi: la terza domanda al land
- Il land diceva di fare la stessa domanda del dispatch, e ne faceva una su tre
- Riallinea i gate dopo il rientro di main nel ramo
- Il tooltip di sistema non compare piu': uno solo, quello dell'app, ovunque
- Fascia identita' immersa: niente separatori, chip che vanno a capo, un pannello per soggetto
- Una cosa sola a schermo, e /compact che finisce davvero
- Le due prove che al commit di prima mancavano
- L'anteprima diventa un carosello: piu' evidenze, rotella e lightbox
- La rotella del carosello: il listener nativo, e l'indice che non diverge
- «Invia subito» ora e' provato, e i commenti non mandano piu' a cercare un badge che non c'e'
- Il carosello: due `any` tolti su richiesta del cricchetto, e il test ristretto
- La scheda di consegna esce dalla card: ripeteva quello che c'era gia' scritto
- L'avviso del contesto sta accanto al suo anello, non sopra la chat
- La risposta del Monitor arrivava e la buttavamo via
- La regola del risveglio esce dal provider, che era gia' al soffitto
- «check in corso» non diceva a che punto: adesso e' «check 2/4», con la barra
- Il turno che moriva zitto: adesso il riavvio del server lo dice
- I file modificati diventano un elenco che si apre, in fondo alla card
- La spia dell'attesa era cablata a un interruttore staccato
- La barra del progress non e' un chip, e il suo testid non deve dirlo
- Niente default inventati: la causa viaggia nel segnale, e si decide una volta
- La sveglia del risveglio passa sulla classe, non sull'istanza
- La prova che mancava: il provider nativo VERO, spento come lo spegne il server
- `check-emdash` torna verde: due frasi al posto del trattino in `cmd.ran`
- Lo stesso guasto viveva anche su claude-code, su un ramo che qui non gira
- La prova dal vivo del risveglio, e adesso e' ripetibile
- Due pezzi erano provati solo come funzioni pure: ora si guarda chi le chiama
- Il pannello di diagnostica, da chiuso, scaricava lo stesso
- check-bloat era rosso su main: recuperate 21 righe dal mio commento
- I due skip sull'elenco dei file diventano due test veri
- Il mio test si rompeva da solo: un selettore univoco a meta'
- Due «verified» che non lo erano: un tooltip stantio e un prompt scoperto
- Il cancello che non poteva scadere: tre volte lo stesso task, a 27 minuti esatti
- Una card tagliata non viene «ripresa»: riparte da capo, e il log ora lo dice
- Il confine server→client non lo attraversava nessuno
- Il risveglio adottava il turno CHIESTO, e si portava dietro la riga di prima
- Il difetto dominante non era il mio: si uccideva il server mentre nasceva
- Questo script e' il supervisore di tutto: modificarlo vivo e' un rischio
- La «prova sul campo» non provava il ramo che avevo corretto
- La sessione era «occupata da se' stessa», e il risveglio si perdeva di nuovo
- Da review si vede l'ultimo scambio, e la contabilita' non si spaccia per consegna
- La risposta del risveglio arrivava senza dire da dove veniva
- La prova viva pretende anche il cartello, e non lo legge troppo presto
- La card in review, guardata a schermo e non solo nel modulo
- Il mio messaggio non arrivava nemmeno al client: la finestra ne portava tre
- Il pieghevole apriva sul vuoto: il server ne mandava 200, il client 620
- Il test dell'allineamento guardava la costante sbagliata
- Il turno moriva zitto anche dopo la cura: nessuno ascoltava dentro il tool
- Mille turni morti senza una parola: la spiegazione arrivava solo ai muti
- Il verdetto in coda ai blocchi si vede a schermo, non solo in database
- Il cartello ripeteva se stesso: al suo posto la frase che dice il perche'
- Il codice nuovo non bastava: le note gia' scritte restavano invisibili
- Una migration modificata dopo essere girata non rigira: serve la seconda meta'
- Il mirror rispecchiava il cartello al posto del lavoro dell'agente
- Il turno ucciso dal riavvio ora riprende da solo, invece di chiedere aiuto
- Il titolo della card se lo ricava la board, senza chiederlo a nessuno
- La scheda diceva cosa NON c'era: ora dice cosa e' stato fatto
- Una rotta per rigenerare il titolo delle card che ce l'hanno gia' mozzato
- Le due card che avevano fatto nascere la segnalazione ora hanno un titolo
- Il titolo lo cablavo su UNA rotta sola: i creatori di card sono due
- «Anche la descrizione non ha senso»: l'anteprima era meta' preambolo
- Il cartello del riavvio c'era, ma nasceva fuori dal filo: nessuno lo leggeva
- La ripresa automatica rimandava anche i guasti che si ricomprano identici
- Lo skip che ferma il cancello e' onesto: gira in locale, manca solo alla CI
- «Riprendo da solo» non l'ha mai letto nessuno, e vale per UNA causa su tre
- Il commit che salva il residuo non e' una consegna, e smette di contare
- Tre pezzi verdi e la catena rotta in mezzo: ora il passaggio è provato
- Nove test smettono di avvelenare il DATA_DIR di chi gira dopo di loro
- «Armata, mi sveglia quando finisce»: era uno shell che non sveglia nessuno
- Correggo me stesso: quello shell in background sveglia davvero
- Due porte allo stesso merge, a mezzo centimetro l'una dall'altra
- Il lint del client torna verde: tre pattern deliberati si dichiarano alla regola
- L'attesa era stata uccisa, e il pannello la dava per «conclusa»
- I sei cancelli della review tornano verdi tutti insieme
- CI installava un motore solo, e ne servono due
- Il sonno fisso del carosello diventa il ritmo del poll
- Gli ultimi otto test restituiscono il DATA_DIR che prendono in prestito
- LANDING-00 inseguiva un testid rinominato, non un difetto
- Il tooltip di consumo ha due aperture, la spec ne conosceva una sola
- Il test sulla forma dei cartelli salta anche col DB vuoto, non solo assente
- Il titolo spariva sotto il mouse: due test cercavano un attributo che l'app toglie
- Le righe di git si cercano per il loro path, non per un titolo che il mouse toglie
- Lo standard di lingua arriva ai commenti: un cricchetto che nasce verde su 94.795 righe
- Il recap in barra si legge dove il tooltip lo mette davvero
- Una porta di sviluppo morta non torna: il browser smette di rinavigarci sopra
- Il watchdog del ponte non uccide piu' i terminali per un pong in ritardo
- La fixture del limite dichiarava un campo che la CLI non emette
- Lo standard di lingua sta anche dove lo cerca una persona
- Il messaggio del bundle non consiglia piu' per primo di riscrivere la cartella di un altro
- Il cancello locale conosce lo stesso elenco di quello di CI
- Dire nel cancello cosa succede quando un file cambia nome
- Il debito sceso resta sceso
- Lo store e il suo test chiedevano la stessa cartella a due calcoli diversi
- Il caso «senza sqlite3» non toglieva sqlite3: verde qui, rosso su Linux, e non provava niente
- Il commento nuovo rispetta lo standard che ho appena messo

## 2.2.160 — 2026-08-20

### Sotto il cofano
- I layer del compositore si contano sulla finestra vera, non su una di prova
- La mappa perf conosceva tre cancelli in piu' e una diagnosi diversa da quella attesa
- Una finestra nuova NON perde: +2 MB in cinque minuti, e la sonda che diceva il contrario mentiva
- La guardia di UPDATE_PANE difesa da tutte e due le parti, non solo da quella che ho scritto
- Ritiro il gate anti-riscrittura: rompeva la chiusura delle schede, e non serviva
- La mappa dice anche la meta' del rimedio che e' stata RITIRATA
- Sotto il primo ciclo ce n'era un secondo: il cancello lo nomina invece di tacerlo
- Un tempo senza il carico a cui e' stato preso non e' una misura
- I 464 ms erano veri, e non sono un cricchetto: la tabella ora lo dice
- Il dedupe del canale di progetto non aveva test: ora ne ha tre, e restringono la caccia
- Il «secondo ciclo» non esisteva: era la coda del boot, e la mia finestra la includeva
- Quattro giri a macchina scarica: 402-473 ms. Il miglioramento era vero, l'artefatto erano gli 8 secondi
- «Nessuna risposta» su un agente che stava rispondendo: mancava il testimone che sopravvive al reload
- Il caso del referto ora ha un E2E: turno vivo sul server, banner muto
- Il mio E2E dormiva due secondi: adesso aspetta il fatto, non il tempo
- «5 verdi» non voleva dire quello che avevo scritto: quei test non vedono la correzione
- La finzione dell'E2E ora e' legata al contratto vero, e i bordi della decisione sono coperti
- Il ciclo di scritture NON e' chiuso: quel che credevo la causa non lo era, e ora e' scritto dove si trova
- La causa del ciclo e' trovata, il rimedio funziona, e resta fuori: rompeva la sincronizzazione
- Il cancello dichiara di essere rosso e perche', invece di far credere a una svista
- La tabella diceva «0 scritture a riposo»: era vero un'ora fa, adesso no
- La guardia dice di chiudere UNA causa, non il fenomeno
- La mia diagnosi «sono i pari» era sbagliata: la previsione che ne segue e' falsa
- Erano i pari: la smentita veniva da una sonda che non vedeva il socket
- Il ciclo ha bisogno di DUE finestre, ed e' per questo che si nascondeva
- Il motore leggero c'e', ma non regge la superficie che l'umano guarda
- Il numero da battere non era 166 MB: sull'app viva una pane ne costa 219
- Non era un leak: 826 MB di pagine swappate che nessuno restituiva
- 50 MB a sessione non e' un sogno: e' 37, e lo fa gia' il motore che usiamo
- Il picco non era l'esercizio: era una riga di boot che si caricava 706 MB
- Servo vede davvero, ma costa piu' di Chromium e le SPA gli crashano
- Il cancello che sa dire di no: 353 MB verde, 801 MB rosso
- Obscura non e' cieca: sbaglia due primitive canvas e ignora le filter
- Il gc non sarebbe MAI partito: il predicato del riavvio non e' quello giusto
- Il gc rendeva 720 MB e il log diceva zero: la lettura arrivava troppo presto
- Il modello scelto su una chat nuova tornava al default da solo
- Le due primitive canvas mancanti erano JavaScript vuoto: scritte, e ora il grafico c'e'
- Due cancelli rossi che non erano miei, e uno che lo e' diventato
- Il server NON perde closedStack: provato con un PUT diretto, la perdita e' nel client
- Il client ha lo STESSO difetto del server: 24 MB residenti su 726 di footprint
- Possiamo usarlo: Apache-2.0, nessun CLA, e mergiano le PR esterne in cinque ore
- La leva client non esiste (chiesto a WebKit), e il premio e' 690 MB non 1,8 GB
- Puntare a upstream e appoggiarci sopra le patch: la meccanica, non l'intenzione
- «1,8 GB» erano 517 MB: il pannello ora lo dice, invece di lasciarlo intendere
- Il DB e' 888 MB perche' 769 non sono mai passati dal compressore
- innerText restituiva il sorgente degli script: ora cammina l'albero come un browser
- Il mio cancello non era un cancello: il repo me l'ha detto, e aveva ragione
- 1,6 GB in meno con tre pane aperte, e zero a riposo: il guadagno misurato
- I 592 MB di WebKit non erano tutti nostri: 287 erano di un'altra app
- Migrare la UI su Obscura: 36 MB invece di 353, ma 68% di CPU per 12 fps
- Chiudere una chat cancellava il suo undo: la purge dell'archiviazione
- Il 36 MB contro 353 era truccato, e Obscura non ha nemmeno una finestra
- Il ciclo di scritture e' chiuso: 27 -> 0, e serviva chiudere prima un altro difetto
- Servo come renderer dell'app vale 15 MB su 316: il 5%, e la domanda si chiude
- La finestra costa 100 MB, e i 2507 righe di tauri-runtime-verso sono solo colla
- Sei fixture non conoscevano localSeq: il typecheck dei test lo ha detto
- L'E2E del pannello ora sa fallire: simulato il guscio, non il componente
- A 1000 sessioni il renderer conta MENO, non di piu': e' l'unico che non cresce
- Gli altri due rami del verdetto, sul percorso vero: pressione e misura parziale
- Il pannello della memoria entra fra i cancelli, e la riga sul client non e' piu' un rammarico
- «0 scritture» era vero una volta su undici: c'e' un SECONDO canale
- Il testo tornava dopo il refresh e l'allegato no, e tre cancelli erano rossi da ieri
- Le tre affermazioni ricontrollate: due reggono, una era incompleta
- Il secondo ciclo: la pista e' il valore oscillante, e la prova sta nei numeri
- «It will send when reconnected» era una promessa che l'app non manteneva
- La colonna che avevi stretto tornava larga in ogni finestra nuova
- Sei rossi mobili avevano sei cause, e nessuna era «serve piu' tempo»
- Cinque ipotesi escluse sul secondo ciclo, e la sesta misura spiega perche'
- Con l'app in inglese si leggeva ancora «naviga · apri · chiudi»
- La latenza delle rotte e' leggibile solo a macchina ferma, e allora dice UNA rotta
- Il DB di produzione e' compresso davvero: 849 -> 213 MB
- Il mio stesso fix aveva una perdita silenziosa al bordo del tetto
- L'app pesa 179 MB e 93 sono architetture che non gireranno mai
- Il mio test aspettava il chip, non la scrittura: era una corsa, e sotto due shard la perdeva
- L'entry ha assorbito 34 KB gz, non 13: il risparmio dell'EN pigro li nascondeva
- Il rimedio parcheggiato non aveva chiamanti: ora ce l'ha, ed e' un test
- Il numero di accettazione: 1768 MB dichiarati, 352 residenti, 5 GB di ollama accanto
- Un commento e' un'affermazione con una data: quel rimedio era superato da 3 ore
- I 93 MB sono aritmetica su binari veri, non un risultato end-to-end
- Un sidecar single-arch serve richieste: 200 su /api/topics, il buco e' chiuso
- Le tre superfici piu' viste parlano una lingua sola: 339 -> 292
- Dopo una notte di uso vero i numeri reggono, ed e' la prova che ieri mancava
- Il cancello delle rotte non puo' dare un verdetto qui, e QUELLA e' la scoperta
- Una baseline per ambiente: il cancello delle rotte smette di misurare l'hardware
- La scelta della baseline esce dal file che aveva gia' sfondato il tetto
- Un altro server sulla nostra porta: nove ore di app lenta senza una riga di log
- Un trattino lungo in una riga che l'utente legge: il cancello mi ha preso
- La baseline locale non si registra: dieci misure in sette minuti, mai sotto 10
- Aspettare la fine di un processo invece di sondarla, e vederlo da fuori
- Il runner registra la propria baseline delle rotte, invece di uscire 2 per sempre
- Il numero che si legge per primo e' quello in barra, e non diceva cosa contiene
- Lingua, secondo giro: 292 -> 223, cinque superfici curate per intero
- La chat spostata in un progetto ci restava solo finche' non finiva la risposta
- Lingua, terzo giro: 223 -> 162, sette superfici curate e una tenuta a 1 apposta
- Lingua, quarto giro: 162 -> 116, nove superfici curate
- Tre righe in fondo alla sidebar: io, le organizzazioni, gli amici, ognuna con la sua porta
- La card che cambia colonna ci arriva viaggiando, e il titolo riscritto si riscrive
- La lingua nel client e' finita: 116 -> 1, e quell'1 non e' debito
- I token scorrono mentre il turno gira, e il primo tratto dice che sta inquadrando
- La lingua rendeva ogni componente non testabile senza una finta finestra
- Il peso della lingua: +8,7 KB gz, ed e' il prezzo della traducibilita'
- Il conto delle righe della lingua: +646 nei dizionari, +195 nei componenti
- Il pannello del diff ha smesso di parlare italiano, e la spec lo diceva
- Versione 2.2.160

## 2.2.159 — 2026-08-19

### Novità
- **e2e** · CI e nightly usano il piano di sharding per durata
- aggiungi logo SVG Armonia (file mancante)

### Correzioni
- **git** · il commit dal pannello Git non muore dove manca ~/.gitconfig
- subprocess proof, landing-queue usa makeSerialQueue, svg anteprima
- diffstat e checks cadono col rifiuto (DELIVERY_SNAPSHOT_COLUMNS)
- timeout test muto 10s→20s (il retry × 3 prendeva ~2.3s, margine troppo stretto)
- estrai processLine+consumeGateway in gateway-sse-consumer.ts — edit.ts recupera tool_calls/tool_result
- freno del dispatch conta anche le corse dei check pre-review
- delivery_commit NULL e verdetto «unlanded» su lavoro gia' su main
- cancello review_needs_commit non si salta dopo il release del dispatcher
- board_land riporta l'esito reale del land (landed/unlanded) invece di «accodato»
- **preview** · PATCH rifiuta preview_image se il file non esiste sul disco
- output_url dead-link — sonda server-side + badge client + 3 stati
- fileExistsSync iniettabile nel contesto — 3 test pre-esistenti ora verdi
- **test** · acceptPreview usa fileExistsSync da ctx, stub nei test
- escludi /.topics/ dal selettore progetti (NON_PROJECT_DOTDIR)
- persistenza modello nuova chat + split in progetto + drag overlay
- ordine migration embedded e aggiornamento baseline bloat

### Prestazioni
- **chat** · cache-first paint istantaneo — floor sipario 0ms se cache presente

### Sotto il cofano
- 64 turni nativi insieme in 4,1s, e il costo per sessione non sale
- Il README non diceva che gli agenti non sono piu' processi
- Il README prometteva uno script riproducibile che aveva la porta cablata
- Togli due nomi di clienti da un commento pubblico
- Il comando che avevo messo nel README dava zero risposte su 104
- Le istruzioni che ho scritto puntavano al file che quasi nessuno ha
- Da solo, la presence contava te stesso
- La mia tabella accostava 432 MB a N=3 con 0,9 MB a N=64
- Profile e Devices: un test che le tiene separate
- «L'80% e' compressa» era uno scatto solo: in regime e' il 22%
- «Piatto da 8 a 64» era falso: il costo per sessione CALA
- La chat vuota taceva sul modello che avrebbe usato
- Il thread vuoto: un test che lo legge, invece di sapere che esiste
- Avevo gia' corretto questa riga una volta, e non bastava
- Tre volte lo stesso errore: pretendevo un valore da una banda
- Anche il «67-68 fermo» del server valeva solo a processo anziano
- La review non diceva cosa si stava approvando
- Il verde dei check si dice, non si deduce dal silenzio
- I tre cancelli che le colonne nuove hanno fatto scattare
- Le tre colonne nuove stavano in mezzo, la produzione le ha in fondo
- **nightly** · la nightly rossa apre una issue invece di tacere
- Nemmeno l'uptime spiegava il server: oscilla e basta
- La riga AI_PROVIDER era un tema di 700 caratteri dentro una cella
- misurare che il pannello non sia RITAGLIATO, non solo che esista
- 200 sessioni che rispondono, in 162 MB: lanciate, non estrapolate
- In automatico non si chiede di aggiornare a mano
- Leggere una chat spegne anche la sua campanella
- Il numero in prima riga, e via la cronaca interna
- Il chevron di una tessera fissata non sposta piu' il nome di sei pixel
- La card in review dice da quanto aspetta
- La root smette di fare cinque domande senza risposta
- Il microfono c'e' anche nel thread di un task
- Il microfono spariva per sempre a chi non era ancora appaiato
- Il mio test della chat vuota misurava la macchina, non il prodotto
- Tre test della nightly misuravano la macchina, non il prodotto
- Il titolo della card torna al bordo quando va a capo
- Il flake di add-menu: un Escape alla cieca, non un test rotto
- Il secondo progetto: +889 MB su Cursor, +0,07 su Topics
- Il bench AI non pianta piu' un rosso quando manca il modello
- Una banda misurata e' un limite inferiore, non un confine
- Le colonne nuove hanno rotto tre stub, e i tre cancelli le hanno prese
- Mancava la riga piu' semplice: quanto pesa da vuota
- Un progetto si puo' condividere, e i suoi task lo ereditano
- Il progetto si condivide dal menu contestuale, e si vede
- Il README parlava come un comunicato
- Le destinazioni sono due, e adesso stanno scritte
- «Nessuna telemetria» smette di essere vero il giorno che accendi il relay
- Due cancelli hanno preso il pannello di condivisione del progetto
- Lo strumento per togliere i nomi dei clienti dalla storia, pronto da lanciare
- Il README aveva una tabella senza intestazione e nessuno screenshot
- Un database nuovo deve nascere, e adesso qualcuno lo verifica
- 188x veniva dagli arrotondamenti, e 91 MB non e' l'albero intero
- Screenshot veri, da un'installazione che non e' la tua
- Gli screenshot sembravano ritagli: ora hanno una cornice
- Lo sfondo non si vedeva, e le funzioni erano cinque righe di elenco
- L'avviso di versione usciva da una SECONDA superficie, e la riga di stato dimagrisce
- L'immagine pubblicata non era quella che avevo verificato
- Nei filtri usciva un UUID accorciato spacciato per nome di progetto
- Un tooltip vero al posto di quello del sistema operativo, e la location nei filtri
- Uno scatto nuovo non e' lo stesso scatto piu' bello
- Tre «no telemetry» sopravvissuti, e stavano nei file scritti per le AI
- Uno slot vuoto pesava dove il contenuto e' centrato: 10px fuori asse
- TILE-32 leggeva la position del glifo, ma a uscire dal flusso e' lo slot
- Il nome di un progetto senza favicon partiva 22px prima degli altri
- Le impostazioni parlavano inglese, e le organizzazioni si chiamavano Persone
- Il banner per GitHub si copia gia' scritto, invece di 'salvalo e mettilo nel README'
- Il wrapper del tooltip aveva reso i chip larghi zero, e la barra li lasciava sporgere
- Il Tooltip avverte chi misura i figli: display:contents li fa larghi zero
- Una card in review non diceva se ci fosse qualcosa da rivedere
- una card senza misura deve dire perche' non ce l'ha
- Il guardiano dei chip aveva un buco: la mappa scritta a mano non copriva i nuovi
- Il server mandava i commenti a 22 card su 22, la card li buttava tutti
- La nota del sistema non e' la parola della consegna, e ora si vede che e' del sistema
- il promemoria dell'anteprima non deve coprire il riassunto
- Il chip era fuori asse di 1,125px, e due sonde misuravano l'elemento sbagliato
- Baseline del bloat: cosa hanno comprato le righe di oggi
- Il riassunto arrivava mozzato a 200 caratteri, e il testo intero andava alla nota di sistema
- Il riassunto si ripiega se e' troppo, e un'anteprima troppo alta non entra piu'
- il pieghevole del riassunto, aperto e chiuso nel browser vero
- deadcode era rosso per un banco di prova che si lancia, non si importa
- Il mio nome utente e i nomi dei clienti erano in tre file tracciati
- Un any di troppo, mio: riuso il tipo delle righe invece di dichiararne uno
- history-clean era definito e lanciato da nessuno
- Le tessere fissate SENZA icona erano fuori centro di 4px, e il test non le guardava
- TILE-CENTRO semina un progetto SENZA favicon: il caso che contiene il difetto
- Il cricchetto degli any contava parole inglesi, ed era nato ROSSO
- Due casi che provano l'ipotesi rimasta aperta: l'allineamento non dipende dal font
- Il ramo della nightly che CHIUDE la segnalazione non e' mai stato eseguito
- ui-language era rosso per tre stringhe italiane mie, e non l'avevo eseguito
- Il lint aveva ragione sul mio Tooltip: setState sincrono dentro un effetto
- Il ricontrollo aveva ragione: 18 rossi, e le mie traduzioni ne erano la causa
- Profilo come pane autonoma (tab, non modale): statistiche e identita'
- Le tessere fissate avevano TRE colonne per la stessa lista
- Il bottone del banner copiava un link che funziona solo sul mio computer
- I test del terminale avevano un tetto troppo stretto, non un difetto
- Il mio nome in un test nuovo, e due file di misura finiti in un commit per sbaglio
- La documentazione di firma diceva [azienda]: riscritta perche' si legga
- La finestra da 1M sul runtime nativo: era un nome, doveva essere un header
- Le NOTIFICHE del sistema rubavano il posto al riassunto: 3984 righe
- Due card in review dicevano la riga sbagliata, e una sembrava darmi un ordine
- Una domanda non e' codice: il recinto ```question dava scroll orizzontale
- Una conversazione rotta non guarisce da sola: tre ore di turni morti sullo stesso punto
- «Rimanda» accanto al campo era un doppione: stessa chiamata del bottone sopra
- Capire una card senza aprirla: «Nota» via, e il vuoto smette di chiamarsi lavoro
- Tre cancelli rossi su main, e nessuno dei tre parlava del codice che accusava
- Un documento ignorato aveva smesso di far uscire il prodotto: 105 commit senza installer
- Una git fallita non uccide piu' il server: serial-queue swallows the map tail
- L'agente spuntava il primo passo della propria checklist e si tagliava il turno da solo
- ignore svg diagram artifact
- Lock inter-processo sul refresh OAuth: O_EXCL + double-check
- Due porte, un contratto: reapAfterLand usa taskWorktreeDirtProbe
- L'interruttore «pausa dispatch» del pannello non faceva niente, e altri tre con lui
- La card diceva «non c'e' un diff da guardare» su un lavoro finito e committato
- Un'anteprima che non parte lasciava vivo il dev server: il pool si consumava da solo
- Il budget dei tentativi non ripartiva: la card moriva al primo turno dicendo di averne fatti quattro
- Salvare un file di server/ tagliava i turni degli agenti: il watcher ora chiede, non taglia
- Una risposta 500 poteva far sparire le pane terminale dal layout
- Il pannello «Modifiche» mostrava il diff che tornava per secondo, non l'ultimo chiesto
- Il «perche'» dentro il test appena landato era falso, e un perche' falso si eredita
- Il GC azzerava commit/diffstat/landing_state sulle card non su main
- Un tipo che mentiva teneva in vita il ramo che disegna la risposta due volte
- Una migration .sql rotta manda l'app in crash-loop: cancello SQL + backoff
- Un test da 11,4s le cui uniche asserzioni proprie non venivano mai eseguite
- Via la migration rotta che avevo lasciato io falsificando il cancello
- Cancello migration: percorso default corretto + test F senza DATA_DIR
- Il piano degli shard passava i nomi come REGEX: cinque file giravano due volte
- Un modello scritto male su una card fermava la card invece di costare un turno
- Via la riga vuota che il land ha lasciato in fondo a .gitignore
- La variabile che reindirizzava il refresh token accettava qualunque host
- La barra dichiarava 70s e ne costa 322: un numero comodo che si impara a saltare
- La suite E2E era rossa da prima che iniziassi: «Nota» era via dalla card e la spec no
- Le durate degli shard coprivano il 43% ed erano ferme al 2 agosto: adesso sono 247 su 247
- La memoria aveva un numero vecchio e nessun confronto: adesso ha tutti e due
- aggiorna bloat-baseline al main corrente (acp.ts + delta miei)
- Timer lenti: env-injectable per i test, da 152s a ~40s sulle sei suite
- La barra di review era rossa per OGNI agente, e il rosso non era mai suo
- Il banco della latenza AI di stanotte, e i numeri sono scesi tutti
- Un'esenzione sopravvissuta alla sua ragione non protegge: nasconde
- Il numero della barra e' sceso lo stesso giorno in cui l'ho scritto: 322s -> 261s
- L'identita' della board era scritta in 49 posti, e tre soli erano sorvegliati
- Un re-dispatch non porta piu' via il worktree in silenzio, ne' lascia sottotask che mentono
- Il banco della latenza rigirato con la seconda passata E2E
- bench-ai-latency: output in test-results/, bench/results/ solo con E2E_BENCH=1
- La card mostrava «Non è su main» al posto del riassunto: la parola dell'agente non arrivava proprio
- «⚠️ Land NON riuscito» su lavoro atterrato: la card veniva RIAPERTA a ogni chiusura
- Il thread parlava alla macchina: 4,3 righe di contabilita' per ogni riga di chi ha fatto il lavoro
- Nove «Ciao! Come posso aiutarti?» al posto della risposta: il riattacco mandava un messaggio vuoto
- «La riga resta viva» era solo un non-fare: il flag lo aveva gia' spento qualcun altro
- «Riavvio quando i turni finiscono» finiva i turni: il cancello contava solo le card, e lo script sparava a 15s
- Il muro c'era gia' scritto: 871 note di macchina ripiegate anche nello storico
- Il runtime leggero ricominciava da zero a ogni riavvio, e non lo diceva a nessuno
- La card diceva «non consegnato» sopra «9 file +759 −21», e 294 card non avevano un numero
- Rigenera non ha le mani, e nessuno gliel'aveva detto: recitava i comandi e ne inventava gli esiti
- Il messaggio scritto durante un riavvio spariva: il client non poteva sapere se era arrivato, ora lo dice il server
- Il 40% delle bocciature era falso: uno SCADUTO non e' un rosso, e la card lo diceva rosso
- Il separatore dello snapshot era un byte grezzo: quel file era invisibile a grep
- Pagina pubblica del profilo: /public/profile + URL relay in ProfileStatsSection
- Pagina pubblica token-gated: Pubblica/Revoca, URL con token opaco
- Ignora la cartella preview/ locale
- Aggiorna bloat-baseline: acp.ts a 802 righe dopo il cherry-pick del modello-task
- Sposta PREVIEW_RULE nell'envelope: rimuove paragrafo dal thread, aggiunge test e diagramma SVG
- Il cancello di dimensione chiedeva una scelta, e la risposta non era alzare la soglia
- Manifest delle migration fuori ordine: due rami landati hanno portato date anteriori alle mie
- Il diagramma di consegna finiva nella radice del repo, e da li' BLOCCA il land
- Test board_land honesty: sporco → unlanded, pulito → landed (+ SVG diagramma)
- Coda messaggi: bolle in attesa nel trascritto + pulsante Invia subito
- «Riprovo tra 60s» e ne passavano 10: era il POLL, e ogni giro pagava un 409
- Strip tool detail text sul filo: -52% payload apertura topic
- Il runtime nativo misurava i token e li buttava via: 43 card con turni e costo zero
- Il build del client era rotto su main, e l'ho rotto io landando senza la sua barra
- Nel pannello «Profilo» c'era una casella da 12px: al dito non si prende
- **dictation** · opzione 3 — hermetic sempre + real-mic solo nightly
- killProcessTree in lib/: un punto solo per uccidere un albero, tutti i siti aggiornati
- GC ghost reap: killTree su script prima del remove, sweep nel detection cycle, skip slim se script vivi, test unit+integration
- Un ramo senza un solo commit si leggeva «0 file +0 −0», con la forma di una misura buona
- Lint ROSSO su 95 worktree su 103, e non era il codice: eslint non partiva proprio
- Le dipendenze del client arrivano col worktree: costano 7 MB, non 409
- Anche le dipendenze di RADICE: senza `bun-types` il typecheck accusa il ramo sbagliato
- un solo calcolatore, appartenenza per responsible process
- wiring registerFleetScriptSource in processes.ts (terzo asse scripts)
- Codec blocks/tool_calls: decodeCol in ogni lettore, finalizeOrphanedRunningTools senza LIKE, test di integrazione
- Escludi message-blob.ts dal tsconfig client: usa Bun/Buffer, non compatibile col target browser
- fix memLabel ref + unit tests per topicsFootprint
- Estrarre hasFreshAgentComment e annotare le porte di sistema
- rimuovi html temporaneo dal repo
- mem-report: referto memoria/disco + policy backup pre-migration
- I due rossi della suite misuravano l'ambiente, non il prodotto
- org Armonia: logo SVG, migration bootstrap, logo in sidebar e Settings, proposte progetti
- Un rosso condiviso e' costato CINQUE volte lo stesso lavoro
- Il valore di riposo di un cancello e' la cosa vera, non un si'
- Una colonna nuova faceva SPARIRE l'organizzazione, e i test dicevano il sintomo
- Il tentativo muore, la checklist no: i done si archiviano, gli aperti cambiano padrone
- L'ultima parola del thread e' quella a cui si risponde
- «Nessun file toccato» mentre il lavoro era sul disco
- documenta DISCORD_CLIENT_ID in .env.example
- decideCachePrune esce da useChat: il suo posto e' un modulo suo
- Ripristina tasks.test.ts e acp-jcode test alla versione di main (file modificati per errore da agente precedente)
- Il cancello di sicurezza c'era gia', in inglese: ho landato un doppione
- Un debito che nessuno intende pagare non e' un debito
- L'import mancante dopo il merge: la ghost-reap di main chiama la primitiva spostata
- Velo semitrasparente sulla pane-chrome-bar: tinta = base, non chrome
- La card chiedeva PIU' trasparenza e ha consegnato un velo
- L'indirizzo di un estraneo, in un repo pubblico, scritto in ogni database nuovo
- Il nome del proprietario fuori da un file nuovo: l'ha preso il suo cancello
- Ogni card della board girava su Sonnet 4.6 mentre l'app scriveva Opus 5
- Uno step fermo perche' il padre aspetta una persona ora lo dice sulla sua riga
- Una matchMedia in un effetto senza dipendenze: +741 MediaQueryList a schermo fermo
- Un riavvio uccideva la chat viva: SIGKILL a 15s, e la chat non lo diceva
- Profilo, Organizzazione e Amici: tre pagine invece di sei riquadri in fila
- Il ping senza nessuno che aspetti la risposta, e due passate che scrivono di nascosto
- Il varco in cima alla chat ora ha un test che lo prova risalendo davvero
- Il server smetteva di rispondere restando vivo: 256 descrittori sotto launchd
- Le storie dei morti: il runtime nativo non liberava mai una sessione
- Un turno tagliato da un riavvio diventa un fatto scritto, non una deduzione
- La card in review si legge da sola: messaggio umano intero, chip file in fondo, icone sulle azioni
- La prova dello sfratto e' il codice, non un RSS letto per 40 secondi
- L'ultima riga di ogni card in review era un avviso che non era una scoperta
- Il caso nuovo usava una dep che non esiste: l'url si imposta con currentOutputUrl
- Un sito pubblico non viaggia in chiaro: HTTPS-First che risparmia i server locali
- Il quadrato vuoto a sinistra dell'indirizzo, e la barra che saltava quando l'icona arrivava
- Il contratto unico di cosa si vede mentre trascino, e il bersaglio che si dichiara
- Il documento breve accanto al contratto: chi trascina cosa, e perche' non si fotografa un nodo fuori schermo
- La copia che nessuno guarda si toglie anche in scrittura, non solo sul filo
- Le superfici che trascinano mostrano la scheda intera, e il bersaglio si dichiara
- Sonda permanente sui descrittori persi: la perdita non si riproduce piu', e ora si rimisura in un comando
- In anteprima una cifra sola per la memoria e una per la percentuale
- La console a tendina era un elenco senza ora, senza filtro e con cinquecento copie della stessa riga
- Board, esplora file e la prova del contratto: l'adozione e' completa
- Lo scheletro della chat stava sotto la barra e dietro al composer
- La fila del telefono arriva al bordo del vetro: quattro tasti larghi uguale, e nessuno finge di essere premuto
- Le due leggi nuove hanno una prova a schermo: primo e ultimo a filo, quattro larghezze uguali
- Apri con Topics: un path dall'OS diventa una tab, dall'istanza gia' viva
- Due cancelli si accusavano da soli, e tenevano rosso chiunque passasse
- La stessa asserzione nei due motori: cosa ho in mano, e dove sta per cadere
- Sonda temporanea: cosa disegna davvero la timeline della sidebar
- DPREV-02 cercava la riga in un ramo che la scena non disegna
- WebKit non conosce i permessi della clipboard: si azzerano nel suo progetto
- Tentativo parallelo sul drawer del task: messo al sicuro in un commit invece che lasciato nell'albero
- La sessione del task non e' piu' una tab: sta sempre sotto gli occhi, l'output le sta sopra
- Con l'output aperto il brief cede il tetto: tre zone non stanno in mezza colonna
- Il cricchetto delle ragioni di coda puniva chi spiegava la regola
- Le tre colonne nuove entrano nella fixture: una che resta NULL non e' coperta
- La chiave perf.cpuTotal esisteva solo in italiano
- Il chip «in coda» si spegne uscendo da Todo: fine del giro muto in Backlog
- La spec piu' lenta dell'E2E costava 191s di ATTESA, e adesso il piano lo sa
- deadcode verde: axe-core e' iniettato per path, knip non puo' vederlo
- Il chip «in coda» restava acceso su una card uscita da Todo
- Il click su una notifica di chat apre la sua tab
- La domanda compariva due volte perche' la sua bolla non aveva il nome vero
- Il riepilogo della presence Discord si legge anche nella barra di stato
- Sottotask fermi: la terza uscita e' promuoverli a task, e la board la suggerisce
- Il worktree si aspetta finche' l'install finisce, non due minuti
- Un riordino dentro Todo non e' un mandato nuovo: il badge «in coda» resta
- L'icona dell'org era un disegno inventato, non il marchio di Armonia
- Il caso che misurava il giro muto ora misura che non puo' tornare
- Sei rossi della E2E completa: erano quattro test rimasti indietro al codice
- Il fondo della cella browser lo decide il tipo di pane, non la forma del DOM
- La spec del drag sa diventare rossa: tre mutazioni, due motori, referto in docs
- La finestra d'attesa del riavvio si deriva, non si riscrive in due posti
- La prova dell'anteprima di trascinamento si consegna come clip, non come racconto
- Durate E2E rimisurate sul giro verde: 249 file su 249, nessuna stimata
- la mappa dei buchi (Pippo vs Topics vs i browser veri)
- board-doctor trova le card che arrivano in review MUTE
- Una nota di servizio non e' l'ultima parola dell'agente
- Il rosso condiviso di due card era una scadenza, non un guasto
- La scheda vuota del browser non e' piu' un cartello: e' una pagina Nuovo Tab
- Confronto browser Topics vs Arc/Chrome/Safari/Dia sulle aspettative utente
- Mappa del browser, e due rossi che misuravano il carico invece del codice
- Inventario del browser di Topics: pane, toolbar, nativo, tool dell'agente
- Una mappa sola: la serie sul browser ne aveva prodotte due che si contraddicevano
- Il cancello che non deve tagliare i turni stava sotto la durata di un turno
- La riparazione della storia guardava se il tool_result esiste, non DOVE sta
- Una interruzione, un sollecito: la chat del task smette di ripetersi
- Due attese, perche' un turno di card e una chat non sono lo stesso danno
- Le tre colonne del sollecito entrano nel cancello «niente resta a NULL»
- Durate E2E dal giro verde finale (1039 passati, 0 falliti)
- Le durate E2E si misurano a macchina scarica, non durante un altro giro
- Il cancello nominava cio' che vieta: la ragione sociale fuori dal suo stesso commento
- Cinque sonde per capire perche' la board tardava, invece di ridurle a un ricordo
- La cartella era l'unica copia: adesso il residuo va sul ramo, e 137 worktree smettono di essere intoccabili
- Una finestra ferma scriveva 75 KB al secondo, per sempre
- Due potature insieme si contendevano index.lock: adesso chi arriva secondo aspetta la prima
- Due misure che decidono, al posto di due numeri che oscillavano
- La casa dei test era isolata, i loro worktree no: 55 cartelle e2e nella casa vera
- Il residuo costa 26 righe sopra la soglia: baseline aggiornata nello stesso commit che l'ha fatta crescere
- Tre sonde di un'altra sessione, raccolte da un add troppo largo: qui, con il loro nome
- Versione 2.2.159

## 2.2.158 — 2026-08-16

### Correzioni
- **knip** · dichiara mem-report.ts, la CI su main era rossa

### Sotto il cofano
- I 450 MB della barra: ora si puo' chiedere di cosa sono fatti
- la pulizia degli artifact sta dove si consumano
- Mille megabyte attribuiti a Topics erano i server MCP di Jarvis
- sonda temporanea per la quota artifact
- via la sonda della quota, ha risposto
- Contavo i sidecar di server gia' morti, e il totale non tornava con la barra
- I 2,2 GB di WebContent erano di Mail: Topics ne ha uno, e adesso si puo' chiedere
- scrivi dove sta davvero la quota — nei repo privati
- questa purga e' igiene, il rimedio alla quota sta altrove
- Dire che pubblicare spedisce, prima del clic
- Il tetto prenotava 3 GB per sessioni che ne costano 2,3 di megabyte

## 2.2.157 — 2026-08-16

### Sotto il cofano
- Una coda ferma senza motivo e' indistinguibile da un dispatcher rotto
- Il freno era tarato su agenti che non esistono piu'
- «Profile» era la sezione `devices`: due domande diverse, una voce sola
- Sulla macchina di oggi la differenza non e' quanto ci mette: e' se parte
- Fermare una board sola: prima l'unica leva era spegnere tutto
- Quattro task, due partono: il tetto descrive ancora le CLI
- Un task vuoto diceva «Nessun commento»: adesso dice a chi tocca la mossa
- La notarizzazione mancante smette di essere silenziosa
- La «T» al posto dell'icona non e' questo URL, ed e' scritto dove qualcuno la cerchera'
- «Con chi sto lavorando» non aveva risposta: la presence dell'organizzazione
- i report playwright durano tre giorni, non sette

## 2.2.156 — 2026-08-16

### Sotto il cofano
- Il runtime che costa meno diventa quello di chi non sceglie
- Il modello scelto per il task non arrivava all'agente ACP
- La CI decide cosa arriva all'auto-updater, e non piu' la sola compilazione
- Il freno guardava il disco, ma quello che finisce e' la RAM
- I test dell'inglese leggevano il fallback italiano, non l'inglese
- L'unica rotta di test che la produzione esponeva davvero
- «Non e' roba mia» non e' «l'ho guardato ed e' morto»
- Le radici usa-e-getta dei test e la lavagna fra agenti restano fuori da git
- Il guard che impedisce di cancellare lavoro falliva APERTO
- La CLI parlava in chiaro a un server che accende TLS da solo
- Cinque change finite che stavano ancora in changes/
- Un blip dell'API undici secondi dopo l'ultimo upload buttava via una release intera
- Il changelog lo rigenera la release, non la buona volonta'
- Due documenti di porting vendevano un cantiere che non esiste
- La copia canonica del protocollo diceva il falso su se stessa
- acp.ts sotto la soglia: tre pezzi fuori, e la release riparte
- Un agente che lavora senza nessuna CLI in mezzo
- Il GC non vedeva 12 GB dei 27, e non erano dipendenze
- Archiviare una change ne cambia il percorso, e tre voci di debito puntavano al vecchio
- Il ratchet sugli any guardava sei file su 282, e gli altri 370 non li vedeva nessuno
- Topics smette di aver bisogno di un programma altrui per pensare
- Un agente che esegue da solo deve sapere cosa non gli e' permesso
- Uno zero che nessuno aveva scelto: l'auto-dispatch lascia board_settings
- Un turno lungo non muore piu' contro la finestra
- Il trattino lungo nella descrizione di un tool, e il cricchetto che scende a 369
- diciannove colonne, zero righe, e nessun modo di sapere perche' una card rimbalza
- L'agente nativo impara i mestieri che Topics aveva gia'
- Il test del dedupe contava l'anteprima nella sidebar e la chiamava «duplicato»
- CROSS-04 e CROSS-06: due rossi cronici della nightly, nessuno dei due del prodotto
- Il risparmio che uccideva il turno al quinto giro
- L'attesa dentro CROSS-04 e' un evento, non un ritardo: check:sleeps aveva ragione
- Il crash della raffica ha finalmente un cancello: misura la causa, non l'effetto
- Un test della CLI nato fuori da ogni cancello, e vm_stat che nessuno aveva dichiarato
- Il tempo di un turno era di qualcun altro, e adesso meta' e' nostro
- La risposta a «sono piu' veloci?»: 2,8x al primo turno, 1,6x a regime
- Due tipi diversi con lo stesso nome: il messaggio del protocollo diventa AgentMessage
- La sentinella su --bare: un numero vuoto oggi, un avviso il giorno che serve
- Il 2,8x era il caso piu' facile: su un task vero e' 1,2x
- Una chat vuota diceva solo il suo nome: adesso dice come rispondera'
- Il benchmark confrontava Opus contro Sonnet e lo chiamava «differenza di strada»
- Il test del runtime di default misurava il DB della macchina, non la regola
- 432 MB contro 2,3: il numero che avevo pubblicato era di un processo che moriva
- Il test del default misurava le credenziali del runner, e HOME non veniva letta

## 2.2.155 — 2026-08-16

### Sotto il cofano
- La soglia del chip misurava quale font ha la macchina, non se il layout e' allineato

## 2.2.154 — 2026-08-16

### Sotto il cofano
- Otto agenti costavano 1,7 GB di CLI: ora possono costarne 5 MB
- I segni e il nome si allineano per costruzione, non con un numero tarato
- Il pannello provider torna sotto la soglia: due pezzi fuori, zero comportamento spostato
- Un test misurava il TMPDIR di chi lo lancia, non la regola che diceva di difendere

## 2.2.153 — 2026-08-16

### Sotto il cofano
- Il # apre il titolo, non chiude il nome del progetto

## 2.2.152 — 2026-08-16

### Sotto il cofano
- ⌘R era muto solo con una pane browser aperta, e la mappa sbagliata lo spiega tutto
- La stessa mappa filtrata teneva muti anche il tema e il salvataggio della finestra
- Chiudi la famiglia: ogni ricerca filtrata riportata alla collezione giusta, notifiche comprese
- Una domanda a cui i sottotask hanno gia' risposto smette di chiedere
- Rimettere in coda una card la faceva tornare in review da sola in 17 minuti

## 2.2.151 — 2026-08-15

### Sotto il cofano
- Il thread firmava «user» un'app che sa come ti chiami, e «share» era ritagliata da un overflow
- La consegna è il titolo: in modo largo sale sopra le colonne, e il diff smette di spingere giù la decisione
- Il brief salito in cima lasciava mezza colonna vuota sotto, e «dammi il link» aveva ancora due porte
- Una riga scritta dall'app occupava tre: nome sopra, testo, ora sotto
- Una freccia inline come callback ref: React la stacca e riattacca a ogni render, e sotto raffica non si ferma piu'

## 2.2.150 — 2026-08-15

### Sotto il cofano
- Il sipario da 320ms copriva un salto che non succede piu': misurato, e sono 204ms per apertura

## 2.2.149 — 2026-08-15

### Sotto il cofano
- il DOM non perde nodi, li tiene il virtualizzatore. Correggo quello che avevo scritto

## 2.2.148 — 2026-08-15

### Sotto il cofano
- Un budget tarato su UNA macchina e' una congettura: adesso ne ha due sotto

## 2.2.147 — 2026-08-15

### Sotto il cofano
- Un budget sotto la cadenza della macchina non lo rispetta nessun codice

## 2.2.146 — 2026-08-15

### Sotto il cofano
- Un glifo si trova per quello che E', non per la frase che porta scritta accanto

## 2.2.145 — 2026-08-15

### Sotto il cofano
- Un buco si conta in FRAME, e il cancello sulla fluidita' lo confrontava in millisecondi fra macchine diverse

## 2.2.144 — 2026-08-15

### Sotto il cofano
- I sedici rossi della nightly erano un tasto che esiste solo mentre ci passi sopra

## 2.2.143 — 2026-08-15

### Sotto il cofano
- Il metro della macchina si leggeva col righello sbagliato, le azioni non avevano un limite, e un SIGTERM non veniva mai verificato

## 2.2.142 — 2026-08-15

### Sotto il cofano
- Un banco non e' un cancello, il font di riferimento non si nomina, e il gestore di scheme non era dietro il firewall

## 2.2.141 — 2026-08-15

### Sotto il cofano
- La ripartizione della memoria c'era gia' nel payload e la leggeva solo un tooltip

## 2.2.140 — 2026-08-15

### Sotto il cofano
- Il riscaldamento dei contesti browser affamava il proprio riscossore: 254 avvii, zero reap

## 2.2.139 — 2026-08-15

### Sotto il cofano
- Il `.then` sul modulo lazy accecava knip, e il centro ORIZZONTALE non era mai stato valutato su Linux

## 2.2.138 — 2026-08-15

### Sotto il cofano
- Il banco: la pendenza del topic Nesimo e' zero, quella dell'agente e' un intero `claude`
- Quattro rossi che il cancello non bloccante nascondeva, e tre erano bug di prodotto
- Il banco della crescita non si impiantava, si FERMAVA: tre difetti suoi, nessuno sulla memoria

## 2.2.137 — 2026-08-15

### Sotto il cofano
- Due rossi che solo il runner poteva vedere: git senza identità e `WebSocket` che su Node 20 non esiste

## 2.2.136 — 2026-08-15

### Sotto il cofano
- `getProvider` lancia, e sette chiamate credevano tornasse `undefined`: il server moriva su ogni macchina senza la CLI di Claude

## 2.2.135 — 2026-08-15

### Sotto il cofano
- The board feed weighed 1.44 MB and a Host starting with "127." was the owner
- Il cancello del drag giudica un numero vero: la baseline è registrata, e il pomello che lo fa arrossire vuole 40 ms
- Il vocabolario del cancello sulla lingua è DATI, e la duplicazione che resta ha due nomi

## 2.2.134 — 2026-08-15

### Sotto il cofano
- Il banco delle rotte misura il disco, e la sua baseline ne conosce uno solo: i numeri del runner, scritti

## 2.2.133 — 2026-08-14

### Sotto il cofano
- Il banco misurava il portatile e lo chiamava regressione: ora il tubo fa da metro

## 2.2.132 — 2026-08-14

### Sotto il cofano
- Lo spread della namespace rendeva `shell/index` cieco a knip: i quattro nomi si scrivono

## 2.2.131 — 2026-08-14

### Sotto il cofano
- Un mock di modulo sopravviveva al suo file, e due rossi «di Linux» erano un ordine di lettura

## 2.2.130 — 2026-08-14

### Sotto il cofano
- La falsificazione del pezzo «dati» piantava un termine che il cancello ha l'ordine di ignorare

## 2.2.129 — 2026-08-14

### Sotto il cofano
- Il passo delle migration moriva su una corsa, e con lui tutti i cancelli dopo

## 2.2.128 — 2026-08-14

### Sotto il cofano
- I due cancelli sull'identita' erano rossi su OGNI runner, e nessuno poteva vederlo

## 2.2.127 — 2026-08-14

### Sotto il cofano
- La mappa correggeva un fatto sbagliato: GET /api/topics/:id non esiste, quindi togliere systemPrompt e' una rotta nuova, non una sfoltita

## 2.2.126 — 2026-08-14

### Sotto il cofano
- L'estrazione ha portato il nome vero in un file nuovo, e ha ripulito quello vecchio
- rotte: un banco sulle latenze che sa dire di no
- fluido: il metro dei frame lo detta la macchina, non il numero 60
- La baseline di bloat prende i due cancelli nuovi
- fluido dichiara perche' non sta ancora nei guard rails
- La potatura dei worktree esce da server.ts: 4.600 -> 4.349
- fluido e' tarato e in CI: il budget sta fra due misure, non fra due opinioni
- I test del cancello leggono il budget, non lo ricopiano
- Il microfono della board taceva ancora: 521e3b91 aveva fatto parlare solo la chat
- La nota vocale vuota si registra da sola, invece di sparire in un toast
- Il guscio non chiedeva il microfono: macOS lo negava senza dirlo
- La dettatura muta aveva due rami ancora, e uno nascondeva una chiave scaduta
- Il risultato di ogni tool viaggiava due volte: 8,20 MB per aprire una chat, 5,42 dopo
- Ventiquattro eventi di task erano ventiquattro letture da 1,44 MB: ora sono due
- Le risposte JSON uscivano non compresse: dal telefono la chat pesava 5,42 MB, ora 1,43
- Distingui il microfono muto dal modello che non capisce
- L'assemblaggio del contesto leggeva 4 MB di tool call per non guardarle: 14,5 ms -> 0,5
- ink era rosso su un gesto che non stava misurando, e non lo eseguiva nessuno
- La mappa delle prestazioni registra anche l'avvio: 967 topic archiviati su 977, e 150 KB di systemPrompt che leggono in due
- Gli stati senza corpo escono dalla compressione: un 304 non deve dichiarare byte che non ha
- I 7 rossi dello shard 1/4 erano gia' su main: verificato su una worktree pulita a 5474f4e7
- I commenti di questo giro passano all'inglese, e il costante FINESTRA_MS prende il nome che ha nel resto del file
- Il codice di questo giro parla inglese: commenti, nomi e dati di fixture
- Il WebSocket non comprimeva niente: 36,5 KB di bootstrap diventano 2,6 verso la LAN
- Anche il terminale comprime, ed e' li' che sta il rapporto piu' alto: 1.927 B -> 41
- Lo shard 1/4 rigirato con tutte le modifiche: stessi 234 verdi, stessi 7 rossi di prima

## 2.2.125 — 2026-08-14

### Sotto il cofano
- Togliere il nome vero dai file nuovi: il repo e' pubblico
- Una porta sola per «Rimanda indietro», e il testo ci passa dentro
- La spec nuova si dichiara ermetica, come pretende il presidio
- Di nuovo il nome vero fuori: il repo e' pubblico, e il ramo l'aveva riportato
- Il divieto sul nome vero va nell'envelope, non nella pezza dopo
- Un numero per la duplicazione e per i file troppo grandi
- Click all'inchiostro: tre numeri al posto di sette aggettivi
- Il nome vero era anche nel commento che vieta di scriverlo
- ink dichiara perche' non sta nei guard rails
- La sicurezza diventa un cancello invece di stare a memoria
- Aggiunge il cancello di sicurezza del checkout
- Il doctor accusava di furto le consegne ATTERRATE
- L'agente ACP gemini partiva col flag deprecato e senza credenziali
- I token di un turno non spariscono piu' col run che li ha bruciati
- In CI il cancello sull'identita' cercava il nome del RUNNER
- Sul telefono si vede UNA superficie alla volta, e porta il suo nome
- Le spec col dito misurano la forma di adesso, non quella del 12/08
- La card che entra in review senza evidenza adesso lo dice
- Il pannello «Piano» non ripesca un piano da una card gia' chiusa
- La spec della dettatura non era mai passata: apriva il menu e non cliccava
- Fai ritirare il ponte PTY quando resta senza nessuno
- Metti un tetto di wall-clock ai cancelli, cosi un test appeso da rosso
- Una sola definizione di token: il numero e' quanto e' costato
- Il typecheck e2e vuole i due campi non opzionali: `?? 0`
- Le due ricerche diventano una PAGINA sul telefono, e l'audit mobile ha un banco
- Distingui un server riagganciato da una sonda nei monitor anti-orfano
- Il payload della tray: cosa va nel menu, deciso in un posto solo
- Zittisci l'unico warning clippy del sidecar (map_or -> is_some_and)
- L'audit mobile giudica tutte e cinque le categorie, non due
- Il pannello impostazioni esce dal cassetto di una card: 3.241 -> 2.989
- Le notifiche native escono da lib.rs: 11.917 -> 11.289
- La tray non sapeva niente del lavoro: adesso dice la board

## 2.2.124 — 2026-08-14

### Sotto il cofano
- La board ha voce: un tasto, due gesti, e il vocale che falliva in silenzio adesso parla
- Sfissare col dito: il punto del tocco arriva alla lista, che decide
- Impronta della matrice riemessa dopo il tocco al composer
- Fissare col dito: la riga porta il punto alla griglia, che lo serve come un drop
- Una interruzione, una riga: gli avvisi di riavvio smettono di moltiplicarsi
- Il bordo dello schermo e' del menu, non della cronologia
- Versione 2.2.123
- Il feedback scritto mentre l'agent lavora non si perde piu' a fine turno
- La quarta porta e' il profilo, e la campanella passa a destra
- Il ref si pubblica con useImperativeHandle e si aggiorna in un effetto
- La chrome mobile misurata sulla forma nuova: quattro porte e la campanella a destra
- Versione 2.2.124

## 2.2.123 — 2026-08-14

### Sotto il cofano
- Togliere i dati personali dal repo, e mettere il cancello che li tiene fuori
- Chiudere i sei rossi, e riparare i cancelli che sbagliavano a misurare
- Due difetti visti da chi la usa: la lingua che sceglie da sola, e la card senza uscite
- Un'attribuzione non porta un nome proprio in un file tracciato
- Nona tornata: due rami davvero perduti, e la causa per cui si perdevano
- Il ramo puo' essere nullo: il test lo dichiara invece di farlo dedurre a tsc
- L'anello dei sottotask fermi: non si offre due volte un'uscita che gira a vuoto
- Uno step senza piu' un padre vivo torna nelle colonne
- La card dice che ad aspettare e' un turno pesante, non «in coda»
- La sidebar dice chi sei, non su cosa sei
- I tasti della fila hanno la faccia di un tasto, e l'angolo esterno segue l'arco dello schermo

## 2.2.122 — 2026-08-13

### Sotto il cofano
- RESIDENCY_BUDGET.native: riverificato, il fix _close non e' su main
- Il composer sceglie dove nasce il task: Todo o Backlog
- Due locator che cercavano una copy invece di un'identità
- Chiudere una pane browser adesso restituisce la memoria davvero
- Versione 2.2.122

## 2.2.121 — 2026-08-13

### Sotto il cofano
- Togliere dagli import i due nomi che white-laurel ha sostituito
- Il tetto pieno lascia una riga sulla card, con i numeri
- Diagramma di consegna: la riga del tetto pieno
- La flotta non deve stare sui core lenti: al plist manca ProcessType
- La suite unitaria diventa ermetica: ogni run la sua cartella
- Il lampo della card non lo taglia più la colonna, e vale per ogni colonna
- v2.2.120
- Il tetto auto misura la flotta, non il load average
- Fondere le due implementazioni doppie invece di scartarne una
- La riga del tetto pieno dice anche la fila e il fan-out
- CREATEFLASH-02: la card resta fuori dal composer anche dopo che si riapre

## 2.2.120 — 2026-08-13

### Sotto il cofano
- Un valore fuori dominio risponde 400 con la regola, non 500 con l'SQL
- Una review portata dal sistema smette di somigliare a una consegna
- Il contatore del debito non sta piu' accanto a Pubblica: ci sta dentro
- Un debito senza fotografia non e' un debito: lo stub lo dice per intero
- la card esce da review solo a merge CONFERMATO su main
- Ricostruire il file di test del tetto tenendo i casi di entrambi i rami
- La differenza si vede sulla board vera: e2e con le due card affiancate
- Versione 2.2.118
- Allineare i casi del padre in attesa alla regola che uno step in todo e' fermo
- Rendere ermetico il test della migration disjoint-cache: cartella per processo
- solo un merge confermato toglie una card da review
- Il banco dice «schermo bloccato» invece di «nessuna finestra»
- Il gate pre-review gira fuori dalla richiesta, a gambe da 25s

## 2.2.119 — 2026-08-13

### Sotto il cofano
- v2.2.118
- Smetti di contare due volte la cache, e di congelare il costo a meta'
- Riparare i nove difetti che i due avversari hanno trovato sul tetto
- Test di integrazione ermetici: cartelle di scratch per processo, non fisse
- Un file locale si apre perché lo serviamo, non perché apriamo file://
- Il freno del dispatch misura la CPU della nostra flotta, non il load della macchina
- Un rifiuto si legge: niente più pane bianche mute
- Un pavimento sulle risorse, perche' il tetto ora si puo' togliere
- Scrivere nel codice cosa dice la misura sul costo della CLI
- Correggere la spiegazione del costo mancante: non era il contatore vivo
- Sotto carico os.cpus() torna vuoto, e il tetto crede di stare su un core
- Versione 2.2.119: la consegna dell'errore sulla card riparte da main
- Tirare fuori dallo spawn la scelta del taglio, cosi' si puo' provare
- La seconda gamba del banco misura un agente, perche' due non stanno nel muro
- Correggi il commento sull'effort: CLAUDE_EFFORT è un output della CLI, non una leva
- Card doppie: fusione delle card e cancello sui doppioni alla creazione
- Versione 2.2.119
- Il gruppo di azioni diventa rosso solo se sono fallite tutte

## 2.2.118 — 2026-08-13

### Correzioni
- a per-project agent cap that commands nothing must not exist

### Sotto il cofano
- Tre backslash di troppo dentro un commento
- La regola sta in shared, e la leggono tutte e quattro le superfici
- L'interruttore si chiama come cio' che fa: Approva non fonde
- webview orfane: verificato che il secondo ascoltatore si aggiunge, e
- La nota del merge saltato arriva sulla card, e la via d'uscita esiste
- Test del chip: nomi e commenti in inglese, e i numeri rimisurati
- Il rosso deve dire chi e' davanti, non «elemento nascosto»
- Il test della nota sulla card ora puo' fallire: la sonda del land non risponde
- Le righe nuove in inglese: le tre che erano rimaste in italiano
- FOCUS-05 non slitta al New Chat: misurato, casca al click come gli altri
- Il piano rev.3: l'incognito nasconde il progetto, ma non impedisce di condividerlo
- L'archivio della board ha un ritorno: filtro e ripristino
- Le etichette riservate stanno dove le leggono in due
- La guardia guardava il campo sbagliato, e tre porte su tre non la usavano
- Il composer e' la seconda porta, e la nota azzurra restava appesa
- Una parola sola, e il tooltip smette di promettere un agente che non c'e'
- I test di parita' non misuravano nessuna superficie: ora una la misurano
- il giro dell'archivio, con la clip di consegna
- La notifica di review sceglie il titolo su isAsk, non sulla fence di question
- Il banco della prova ⌘R vive nel repo, non in /tmp
- v2.2.117
- main non compilava: commentAsksHuman usato e definito da nessuno
- Versione 2.2.118
- L'errore di un'azione sta SULLA card, non nella barra del board
- Banco ⌘R: il fuoco si guida davvero (cliclick assoluto, finestra grande, toast misurato)
- Un figlio fermo in `todo` è fermo quanto uno in backlog, e il padre lo dice
- v2.2.118
- I chip della card dicono il vero, oppure tacciono
- pin the dispatch tests to the cap that actually commands
- DRAWER-01 misura l'intento: il pannello non e' collassato, non 200px tondi
- Il tetto effettivo si calcola in un posto solo, e lo legge anche il client
- Uno store per il tetto globale: un valore, uno scrittore, una sonda
- Il tetto si vede dalle impostazioni della board, con quanti stanno girando
- Chiudere l'ultimo figlio rimette in moto il padre
- Una nota sotto una consegna smette di essere un rigetto
- Un numero senza stato, e due allarmi che dicevano la stessa cosa
- CODA-1 misurava la scatola del comando, e il cerchio dentro sta 6px piu' a sinistra
- Il chip che contava sessioni che nessuno ti aveva chiesto di guardare
- Lo store del pane diventa una cartella, e i comandi tornano a mordere fuori da macOS

## 2.2.117 — 2026-08-13

### Sotto il cofano
- «Dimentica questo sito» anche sulla pane condivisa
- La prova con un Chromium vero: l'autosave non resuscita il sito
- La forma del silo la dicono in due, quindi sta in shared/
- Il contratto della rotta lo prova un test che gira tutti i giorni
- Il test pesante spostava DATA_DIR anche quando lo si saltava
- Il video prova «Dimentica questo sito» sulla pane condivisa
- Chiudere un overlay non deve azionare anche cio' che sta sotto
- Lo stato di navigazione viene da WebKit, non da un eval sulla pagina
- Avanzamento dei download: i byte dal file, il totale se il sistema lo dice
- Trova nel pane: anche su QUALE corrispondenza sei, non solo quante
- Il client prende url/title/loading dal nativo, e l'eval non li riporta indietro
- Perche' l'osservatore KVO non puo' far saltare la chiusura
- Menu contestuale della pane: il pezzo recuperato dal turno prima
- Il menu del tasto destro e' montato nel pannello, e la copia immagine esiste
- Il menu Download dice a che punto e', non solo che sta succedendo
- La home di chi esegue non entra in un file tracciato
- Una consegna non e' una domanda: guarda le opzioni, non la fence
- Il ref del poll si aggiorna in un effetto, non durante il render
- In Progress non e' piu' un buco nero: il drop senza agente va in Todo, e si vede
- Done non fonde piu' di nascosto: l'interruttore della board si legge
- Il rifiuto chiude il giro: un test dalla porta reject fino al cancello
- La nota nomina l'interruttore com'e' scritto nell'interfaccia
- Pagina di prova per la pane nativa
- Le webview che non muoiono adesso lo dicono, invece di far sembrare lento il Mac
- Il diagramma del percorso: da dove viene ogni numero
- Una parola sola per ogni azione, e il de-duplicatore vede tutto lo schermo
- Installare le dipendenze prima di misurare, o il cancello misura la worktree
- Un link di dieci secondi fa non decide dove sei adesso
- webview orfane: svuota alla chiusura della finestra, e il battito che le rivendica
- Versione 2.2.117

## 2.2.116 — 2026-08-13

### Sotto il cofano
- Riallineare gli e2e all'etichetta vera, e rendere l'anteprima una fetta del drawer
- Tirare una card fuori da review conta come riapertura
- Il diagramma della regola: quattro porte, un solo segnale
- Due bottoni con lo stesso nome non possono fare cose opposte
- Togliere il percorso home dal file tracciato: il repo e' pubblico
- Versione 2.2.116

## 2.2.115 — 2026-08-13

### Sotto il cofano
- L'harness della fusione legge la DDL condivisa, non una copia
- Versione 2.2.114
- Un autore di commento e' un'identita', l'etichetta si ricava
- Tagliare il nome di una tessera fissata solo quando il + si vede davvero
- Chi scrive un commento firma con l'identita', non col titolo del task
- Le 404 righe gia' scritte si leggono, non si riscrivono
- Togliere il predicato che nessuno chiama
- the notes the server signs with your name live in one place
- pure rule for the card's comment pair
- the review card carries the request, not just the answer
- Togliere l'import inutilizzato lasciato dalla fusione dei due rami
- la cwd si codifica sostituendo OGNI non-alfanumerico
- Il filo di una card piega la contabilita' e lascia fuori le parole
- Da mobile la colonna Review seguiva la parola piu' lunga, non lo schermo

## 2.2.114 — 2026-08-13

### Sotto il cofano
- La sonda guarda il turno, non la colonna: il padre in review non e' piu' escluso
- Una domanda sola su «questo commit e' gia' dentro main»
- Non si ridispaccia lavoro che e' gia' su main
- Il genere della card se lo scrive la consegna, non l'agente
- Su una card chiusa, «non su main» dice anche quale ramo e come rimediare
- La card in review dice se la sua checklist e' congelata
- Il freno del peso misura NOI, e l'attesa ha una fine
- Il protocollo per gli umani dice anche come si deriva il genere
- La card dice chi tiene ferma la coda, non solo «in coda»
- Il ramo sul chip si legge davvero: via il prefisso che ce l'hanno tutti
- Il tetto dell'attesa conta il CARICO, non il turno di un altro pesante
- Il ripiego a sonda fredda e' un caso da tenere, non un dettaglio
- Il cancello guardava la discendenza, e il land RICOPIA: era quasi sempre inerte
- Il chip 'queued' ha due lettori: la stringa diventa una costante sola
- La card che sta gia' chiedendo non si fa zittire da «ferma»
- I motivi per cui un pesante non parte sono DUE, e la card ne accusava uno solo
- Il giro sul menu + torna indurito: senza, la spec brucia i 60 s dentro la suite
- Il cancello scambiava una decisione umana per un ridispaccio
- Compattare taglia i token del 47% e i dollari dell'11%, e sotto i 150k li fa salire
- Non sfrattare il proprietario del bridge quando e' solo lento
- Recintare con una spec chi puo' prendere il socket del bridge
- Portare in inglese i commenti del fix sul bridge
- Quando due card dicono la stessa cosa: la misura, con le ancore che separano i fratelli
- Fondere due card senza perdere niente, e un cancello sulla porta da cui entrano
- La misura dei doppioni si rifa' da riga di comando, in sola lettura
- Fondere due card non deve sbloccare chi le aspettava
- La scappatoia del cancello deve esistere dove passa l'agente
- Non forkare un universo vuoto quando il server e' solo lento a partire

## 2.2.113 — 2026-08-12

### Sotto il cofano
- Landare una card in review non la butta piu' in backlog come failed
- Il changelog non e' piu' un passo che qualcuno deve ricordarsi

## 2.2.112 — 2026-08-12

### Sotto il cofano
- Chiudere una pane non deve più cancellare la sessione condivisa
- Dimenticare un sito ora e' un comando, e dice cosa cancella prima di farlo
- Il kickoff dice che un sottotask in backlog e' un vicolo cieco
- browser_*: backend WebView2 e WebKitGTK, e un cancello che li guarda
- Tre forme sbagliate nei backend nuovi, e lo user-agent che mancava

## 2.2.111 — 2026-08-12

### Sotto il cofano
- Il segnaposto della versione usa il trattino corto
- La barra distingue le due gambe, e tiene due testimoni invece di uno
- Le fixture del ps non portano piu' il nome utente
- Il sidecar Chromium usa il portachiavi finto: niente piu' dialoghi di sistema
- Il TURN oltre-LAN resta fuori roadmap, e il README non mente piu'
- Anche il banco dei motori browser usa il portachiavi finto
- Le scelte tornano su OGNI card in review, non solo su quelle di un agente
- Un cancello SCADUTO non e' un rosso: non ha misurato niente
- Il verdetto che autorizza a cancellare guarda il contenuto, non la discendenza
- Il click sul canale dati aveva portato via la tastiera del telefono
- Un ramo potato dopo il proprio land non e' un land fallito
- Chiudere una tab non slogga più: via la cache, resta il login
- Il fan-out torna al profilo dispatch, sotto il governo della board

## 2.2.110 — 2026-08-12

### Sotto il cofano
- Il padre fermo sui figli parcheggiati CHIEDE invece di sparire in backlog
- Il banco A/B del giudice: dichiarato a knip, e senza byte NUL nel sorgente
- La soglia di compattazione e' 200k, non 100k: misurata su 351 sessioni vere
- Il timeout di 5s tingeva di rosso la card di chi passava di li'
- Il test del land segue il contratto vivo: due timestamp uguali si applicano entrambi
- Lo spazio dentro la risposta a una card non trascina piu' la card
- I chromium che apriamo portano un marchio, e all'avvio si spazzano quelli senza padre

## 2.2.109 — 2026-08-12

### Sotto il cofano
- Il numero della migration e' tutto il prefisso, non le prime tre cifre
- TERM-03 non perdeva frame: il prompt arrivava tardi, e 15s erano il muro
- landed: tre esiti invece di due, e il rosso resta solo sul debito
- L'harness della ragione di coda dichiara anche le colonne arrivate da main
- La prova per contenuto si legge in due modi, e vale anche senza il ramo
- La controprova di TERM-03: non era la singola attesa, era il tetto
- Sei cancelli entrano tutti in review, e il settimo e' un 400 invece di sparire
- Il land riallinea il ramo su main da sé, e il cancello migration smette di leggere i timestamp come «202»
- La DDL di tasks sta in un posto solo, e una colonna nuova fa rosso UN test
- La clip di consegna nasce corta invece di essere tagliata dopo

## 2.2.108 — 2026-08-12

### Correzioni
- **browser** · il secondo «+ → Browser» apriva niente

### Sotto il cofano
- L'anteprima riempie la card: il tetto in larghezza se ne va
- L'attesa dichiarata non costa un tentativo: le attese hanno un contatore loro
- Il cancello d'identita' confronta cartelle, non stringhe
- Versione 2.2.107
- Sul ramo video non c'era nessun campo: la tastiera la nomina il server
- La metà server del fuoco, provata su un Chromium vero
- Il drawer smette di mentire: chiuso non è vuoto, e uno stato non è un messaggio
- Un campo che la PATCH non sa applicare ora è un 400, non un 200 muto
- Il tipo che nessuno usa non è un contratto: via l'interfaccia esportata a vuoto
- Il park dell'attesa sfondata adesso avvisa
- Dichiarare le colonne del ritiro anche nell'harness della ricattura
- «In coda» non dice perché: la ragione viaggia con la card, e i due «in attesa» si separano

## 2.2.107 — 2026-08-12

### Sotto il cofano
- TILE-28 chiede il movimento per sé: la config lo spegneva per tutti
- Ricattura evidenza: rifare l'anteprima di una card gia' in review
- La ricattura si consegna: cancelli verdi, cartella giusta, clip di prova
- Un click nell'input non è un trascinamento: i sensori del drag diventano sordi
- Il WAL non lo gonfia quanta cache tieni, ma quante volte la riscrivi

## 2.2.106 — 2026-08-12

### Sotto il cofano
- Il pannello "Modifiche" mostra i file DELLA CARD, e continua dopo il land
- Fuori il trattino lungo dai testi che si leggono, spezzando le frasi
- I cancelli tornano verdi, e la scheda Profile regge il dito
- La prova del pannello Modifiche: tre stati, su un repo e un worktree veri
- Il land trova il ramo dalla CARD, non solo dall'agente
- Il bump di versione è un gesto solo: `bun run bump` scrive tutti e quattro i posti
- La cronologia delle notifiche esiste perché adesso qualcuno registra cosa manda
- La regola del bump non usa il trattino che la regola vieta
- Un gruppo si disegna finché tiene una tab: svuotato, sparisce
- Il gruppo si crea con le mani: l'iframe non si mangia più il drop
- Top bar della kanban: i numeri diventano frasi, e i progetti diventano filtri
- Il kickoff nomina CINQUE cancelli: `check:emdash` era il quinto e nessuno lo diceva
- Il numero della migration lo dà l'orologio, non un contatore

## 2.2.105 — 2026-08-12

### Correzioni
- **board** · il tetto dell'anteprima è un rapporto, non 144px fissi

### Sotto il cofano
- Il land in raffica non perde più le chiamate: coda serializzata + esito interrogabile
- La tastiera del pane browser segue il campo che tocchi, e la pagina non si scala
- via la sonda della scala che nessuno chiama
- Da mobile: la review vale una schermata, e il testo non si taglia dietro l'input
- Il refresh è un ritorno: niente si assembla sotto gli occhi
- Su mobile il dito comanda: il cassetto lo segue, i pinnati stanno fermi
- Le etichette che decidono chi chiude la card: `visibile` la deriva il diff, `invisibile` non se la scrive l'agente
- Le Impostazioni dal telefono: un pannello che ci sta, e zero componenti di sistema
- La chrome del telefono: in alto solo «Topics», in basso tre porte che seguono la curva dello schermo
- Le etichette sono TRE, non due: un piano non è invisibile — è invisibile il suo effetto
- Lo scheletro usa il rialzo di casa (guarded-10), che era anche l'unico nel bundle
- Il riferimento al task sulla card è un segno, non una parola
- «Ferma» nel menu della card: fermare un agente senza archiviare il task
- Scheda del task e sessione dell'agente: due gesti, due nomi
- statistiche d'uso reali + Rich Presence Discord gestita da Topics
- Le due guardie tornano verdi: niente nome utente nei test, tipi in shared/
- Le due funzioni della notifica convivono: i tasti su ENTRAMBE le voci, e la voce la sceglie il dispositivo

## 2.2.103 — 2026-08-12

### Sotto il cofano
- Il tetto ai risultati MCP era 25.000 token: quasi nessuno lo toccava
- La coda del turno parte TUTTA INSIEME, non uno alla volta
- Il task si copia: titolo + descrizione negli appunti dal drawer e dal tasto destro sulla card
- La barra si sposta dove la misura la mette: −30% token, −50% costo
- Il finto server MCP del banco legge stdin con un reader tipato
- Il drop dalla sidebar ignorava la cella su cui cadeva: apriva sempre nel serbatoio
- `done` deve voler dire ATTERRATO: chiudere una card ora landa il suo lavoro
- «Non è su main» è una riga, non un paragrafo allarmato
- L'interruttore spento non si vedeva, e lo stesso interruttore aveva due nomi
- Un padre con sottotask aperti torna in coda, non in review
- La coda non deve contenere card che non partiranno mai
- Chi aspetta non è esaurito: il parcheggio guarda la finestra
- Un padre non aspetta figli che nessuno prenderà
- Il doc di protocollo assente fa ROSSO, non una riga in `skipped`
- Il ramo di una card nasce da main, non dall'HEAD di chi sta lavorando
- I board si interrogano a turno, o il tetto globale ne affama uno
- open_browser_pane apriva un contesto vivo senza montare nessun pannello: il frame cadeva fra i due consumatori
- Il banco del tetto MCP è dichiarato in knip: era codice morto per il cancello
- Il 65% che il tetto non tocca è prefisso all'88%: decomposizione che chiude al 100%
- L'encode H.264 passa al SoC: -74% di CPU a 720p, -82% a 1080p
- Le due sonde nuove sono dichiarate in knip
- La sonda WebRTC è dichiarata in knip
- `ffmpeg` sta fra i binari esterni, come pkill e sqlite3
- Il pezzo più grosso del prefisso è UN tool: Workflow, 7.856 token a ogni richiesta
- Il client non ri-esporta un'etichetta che nessuno gli chiede
- Il flush sul percorso di montaggio costa zero quando non c'e' niente da salvare
- La card nuova esce da dietro il composer: il fondo utile della colonna è il vetro, non il bordo
- Smetti di tracciare il symlink `node_modules`, che portava un path assoluto
- Copri anche un SYMLINK chiamato node_modules, non solo la cartella
- Un'anteprima è ciò che qualcuno sa MOSTRARE: chiudi la porta al resto
- HEAD risponde come GET (era 404 su ogni path)
- Confina la spec della parità HEAD: mancava hermetic(test)
- Anteprima di review: due cancelli (identità della porta, contenuto della pagina)
- Iscrizione Apple: chi può farla e cosa Apple chiede, scritto dove sta il resto della firma
- Il quarto cancello entra nella barra: il kickoff nomina tutti e quattro
- Il browser che serve solo all'agent non ruba una pane: proposta della card inline in chat
- Un land fallito toglie la card da Done, e «non lo so» smette di somigliare a «niente da fare»
- L'esito del land arriva allo stato della card, nei DUE versi — e si registra invece di dedurlo
- Il terminale non partiva nel banco: spawn-helper di node-pty senza bit +x
- chi ha node_modules vecchie deve rifare bun install
- La guardia del mezzo pixel misura invece di confrontare: rossa a 5,5px, verde a 6
- Un land riuscito FERMA l'agente che sta ancora lavorando su quella card
- Una card che esce da Done lo dice, e chi l'ha chiusa decide chi la riapre
- Il secondo download di qualunque cosa non arrivava: riscrivevamo la destinazione
- Il menu si aggiustava dentro un effetto: ora si aggiusta durante il render
- Un sottotask in corso dice se lo lavora il padre o nessuno
- La prima asserzione non aspetta: il padre finto lo raccoglie il server
- Una notifica di Topics smette di essere solo un link: porta i tasti
- I tasti del banner risolvono il progetto dalla porta unica, non dal feed roots-only
- La prova del tasto: un banner di SOTTOTASK esegue davvero, e senza il fix muore
- 2.2.103

## 2.2.102 — 2026-08-11

### Sotto il cofano
- Il cancello sul codice morto non è più cieco su api.ts (né su altri 21 file)
- Il contatore «N in attesa» lo risolve il server, non la lista fetchata
- Il pannello del permesso ha una terza via: consente ORA e libera la sessione
- `bun run lint` torna verde su main: due errori atterrati senza che nessun cancello girasse
- Le tab di un task archiviato si smontano — record ui_state compresi
- Il tetto di concorrenza vale anche sul resume, non solo sui dispatch
- Una card che aspetta uno slot lo dice anche sul chip, non solo nel thread
- Un'attesa di slot viva non è un orfano: il recupero non se la mangia
- Mezzo pixel, non movimento ridotto: l'angolo della barra torna cliccabile e la suite gira a movimento ridotto
- Il registro dei banner non tiene un reset che nessun test chiama
- Un cassetto cookie solo, e un flip che non balla
- Le graffe in eccesso che il commit del merge si era portato dietro
- Il broadcast dei progetti impara l'incognito: una fan-out che valuta per socket
- Una card che esce da `done` dice perché: il land in conflitto firma la sua transizione
- Il finto fetch del test ha i tipi veri, non due `any`
- L'orchestratore non è un modo del composer: via il chip, la route e il tipo di sessione
- Il land pubblica il ramo CONSEGNATO, e dice cosa non coincide
- Al boot lo store di una sessione viaggia UNA volta: la sonda parcheggia lo scan, la riadozione lo adotta
- Le missioni: compiti a preset per la sessione di progetto accanto alla board
- Una porta unica «da un id al suo task, a qualunque profondità»
- Il vecchio offset di ripartenza non era la fine della fetta: era il suo inizio
- Il task appena creato si accende sulla board — e la board lo porta a schermo
- Il finto store parla la lingua di quello vero
- Clip di consegna: viewport 1440x760 (sotto la soglia di taglio 0.537) e didascalie sotto E2E_EVIDENCE
- Una card non chiusa offre SCELTE: opzioni ricavate dallo stato, il testo libero in coda
- Via la direttiva eslint che non serve più
- Un codice di chiusura chiesto su un socket che sta ancora nascendo si dice all'apertura, non si perde
- Il drawer del task prende UN solo scroll, e la consegna diventa una sezione
- Il blocco question torna byte-identico: il separatore sta nel RENDER, non nel salvato
- Il guscio del drawer ha un test che misura il caso peggiore, non 'un' task
- Lo stat del tentativo conta solo il lavoro PROPRIO, non quello ereditato
- Il conflitto di land si risolve rifacendo la BASE del proprio ramo, non portandoci dentro main
- board-doctor: i commit propri li chiede a own-commits.ts, non se li ricalcola
- ui-state:init non porta piu' le tab dei task: -36,8% di payload a ogni riconnessione
- Il protocollo di consegna era in .gitignore: nessuna worktree lo aveva
- Sessione adottata: seguire il FORK del transcript invece di ricongelarsi
- Dettatura provata parlando: mic finto alimentato da voce vera, ⌘⇧D e ⌘⇧R end-to-end
- Il costo non è quanto si è parlato: è contesto × chiamate, e adesso si vede mentre lavora

## 2.2.101 — 2026-08-11

### Sotto il cofano
- La spec chiedeva l'apertura forzata: ora chiede il manifesto
- Mandare all'orchestratore e non vedere niente tornare indietro è il muto che qui è vietato
- In modalità orchestratore l'intake non ha oggetto: tace
- Un padre non aspetta figli che nessuno prenderà
- Il manifesto ritrovava main spostato: il ponte MCP non è più in topics.ts
- La consegna registra i commit PROPRI della card, non la punta del ramo
- Chiudere un task si vede: Done in ordine di chiusura, e la card lampeggia
- WSOPEN-03 non si accontenta dell'evento: guarda la pane
- Dettatura e note vocali sui modelli allo stato dell'arte
- Sessione adottata: la chat non si congela più sullo snapshot dell'adozione
- Il resume che rinuncia si toglie dalla lista di chi aspetta
- Chi aspetta non è esaurito: il parcheggio guarda la finestra
- I board si interrogano a turno, o il tetto globale ne affama uno
- Il banner di message:new passa dall'unica porta, e consegna una volta sola
- La quota di core si rilegge a metà sessione, invece di morire con lo spawn

## 2.2.100 — 2026-08-10

### Sotto il cofano
- Il sorvegliante dice la sua una volta, e al secondo giro tace
- Dieci card, una sola decisione: il rapporto le legge in un blocco
- Due guasti di oggi diventano due controlli: il parametro buttato e la consegna non sua
- Due cassetti cookie: la sessione condivisa nasceva sloggata accanto a una pane nativa già dentro
- Il servizio poteva smettere di chiamarlo e i test restavano verdi
- Lo script della prova era codice morto per knip: ora è un comando
- Il merge cancellava l'IndexedDB, e il separatore era un byte NUL
- storage.json aveva i cookie in chiaro e i permessi di umask
- «Vince chi arriva» sloggava: un cookie nativo vecchio ma non scaduto buttava fuori un login più fresco
- TaskDetail parla due lingue: i letterali nel dizionario, l'italiano byte-identico così le spec e2e restano verdi
- Il piano si approvava a fiuto sulla prosa, e il blocco era un <pre>
- Le orfane ora si parcheggiano, ma solo alla seconda conferma
- Le due riconciliazioni del layout erano corpi di useEffect: ora sono funzioni con dei test
- Il roster dei terminali e la vita delle pane browser escono da useProjectLayout
- Aprire un file, un diff o un log erano tre copie della stessa regola: ora è una, con i test
- La tab È il risultato del task, e a app chiusa non la scriveva nessuno
- Address bar cerca invece di rompersi; le frecce si spengono ai bordi
- Un task può diventare sottotask: la PATCH sposta invece di rispondere 200 a vuoto
- Il kickoff del padre porta i suoi sottotask aperti
- Nidificare una card in CODA non è lavoro in volo
- Rilandare una card non lascia più un commit vuoto su main
- Il topic dice claude-code, ma senza quella CLI /model andava al gateway
- La prova che il lavoro è già landato è la patch a rovescio, non il patch-id
- Un padre con sottotask aperti torna in coda, non in review
- Rigenerate le prove dei casi limite: l'impronta seguiva sei file che ho cambiato oggi
- ⌘R è un gesto solo: monitor, menu e comando ricaricano tutte le finestre
- Il pick a vuoto lo riconosce solo git: si applica senza committare e si guarda lo stage
- Un agente del board non tira più immagini dentro il contesto: cancello, non consiglio
- «Manca un pezzo sotto» non è un conflitto, e all'agente serve saperlo
- Una raffica di errori del provider non brucia più i tentativi di un task
- Il tetto di concorrenza vale anche sul resume, non solo sui dispatch
- La finestra vuota adesso torna da sola: il proxy aspetta, il guscio guarda, la finestra rimbalza
- Chi paga riceve il gettone: il conio lo fa un servizio, non il terminale di Attilio
- «Ricrea la scheda» riconsegnava la stessa vista morta: l'etichetta si brucia
- «Aperto» aveva tre registri e nessuna autorità: ora il fatto è uno
- Una spec che confronta le tre risposte, che è la cosa che nessuno faceva
- Un tipo esportato che nessuno legge è codice morto, e il cancello lo dice
- La card di una shell in background legge il registro, non il ricordo
- Il giudice declassava per la qualità della descrizione, non per la taglia del lavoro
- Le colonne del board hanno un pavimento, crescono nello spazio libero e si fermano dove la card smette di leggersi meglio
- Il land si ferma quando due migration si prendono lo stesso numero
- Il comando allineava la scatola, non il cerchio: sei pixel di salto sotto il dito
- Il numero della migration non è più l'identità: due 089 si applicano entrambe
- Una card che aspetta uno slot lo dice anche sul chip, non solo nel thread
- I messaggi di sistema dicono la stessa cosa in metà delle parole
- Il box «Descrivi un task» non evapora se guardi altrove o apri un task
- La prova che il composer resta: tre casi, e sul codice vecchio erano rossi
- La tab della board non diceva niente: adesso dice quanti aspettano te
- Due asserzioni del fan-out inseguono i messaggi accorciati in f8ae7496
- Le asserzioni del fan-out inseguono i messaggi accorciati
- `done` deve voler dire ATTERRATO: chiudere una card ora landa il suo lavoro
- «Sei in fondo» era vero a vuoto: la lista non si era ancora misurata
- Muti un progetto intero e il telefono suonava lo stesso
- Rimetti le asserzioni del fan-out d'accordo col codice che sta QUI
- Il ramo di una card nasce da main, non dall'HEAD di chi sta lavorando
- 0966af52 riconciliata: il cancello sulle fasi vive torna su main
- il refactor del pane browser (card e718349b) torna su main
- 81bd4494 riconciliata: lo spinner immortale del browser Tauri si spegne
- 3ffbc11c riconciliata: il tono active del chip pane browser sale sopra 4,5
- «Non è su main» è una riga, non un paragrafo allarmato
- Il byte NUL in board-doctor rendeva il file invisibile a grep -r
- Il modale entra da opacity 0, ed è esattamente lì che veniva misurato
- Chi si riattacca a un turno non lo cancella prima di sapere se saprà riscriverlo
- La clip di consegna fa vedere le tre fasi: solo in E2E_EVIDENCE, la run normale non aspetta
- Il typecheck del server diceva «0 errori» senza aver mai lanciato tsc
- LinkProposal vive in shared/, non due volte
- L'anteprima si poteva chiedere ma non arrivava: il campo veniva buttato via
- La regola dell'anteprima ha tre rami, criteri misurabili e un posto solo
- L'anteprima che l'agente imposta arrivava a una rotta che non la leggeva
- Le attese del fan-out tornano al testo che main dice davvero
- Una cartella non e' un commit: il checkout si libera, il branch resta
- Il rosso deve nominare il danno, non il contatore
- La guardia sui reload muti cercava una forma, ora conta i siti
- «Ricrea la scheda» diceva «risolto» senza aver ricreato niente
- Il peso entra nello scheduler: un task che compila prende il turno da solo
- L'interruttore spento non si vedeva, e lo stesso interruttore aveva due nomi
- Il test delle sessioni shell salta anche sul 503, non solo sul 502
- I tre pannelli che si vedono solo in certi stati parlavano ancora italiano
- Lo Stop non butta più una chat che ha già lavorato: un predicato solo, e l'ultima parola è del server
- Il ponte del browser esce da topics.ts, e scegliere il pannello giusto ha finalmente dei test
- Il chip «in attesa di» nasce dal legame, non dalla lista: il bloccante lo risolve il server
- Il cancello sul codice morto era senza versione: `bunx knip` prendeva l'ultima, e due versioni davano due verdetti
- La clip di consegna mostrava i Checks sotto il bordo: verde non vuol dire in quadro
- Gli agenti del board vedono i nomi delle skill, non il catalogo
- Il recupero orfani guarda anche `queued`: una card che aspettava uno slot non resta ferma per sempre
- La checklist dell'agent resta sua anche quando il dispatcher rimescola
- La consegna registra il commit PROPRIO della card, non la punta del ramo
- Progetti d'org + incognito, autore sui messaggi, profili amici da GitHub
- Alla consegna il worktree della card perde le dipendenze, non il lavoro
- Porta sul ramo vivo il recupero degli orfani `queued` (già su main)
- Una quota di core ai SOLI agenti dispatchati: la build di uno non è più la macchina di tutti
- Porta sul ramo vivo la rotta che legge l'anteprima (già su main)
- ai-bridge: l'ack scaduto non uccide più il turno — il ponte è saturo, non morto
- Il recinto si apriva da solo sotto carico: il divisore era la leva sbagliata
- La differenza fra le due capacità è ora un test, non solo un commento
- Il report della misura: mediane per configurazione, corse rotte scartate
- Il recinto valeva solo per metà delle installazioni: anche codex lo attraversa
- La coda non deve contenere card che non partiranno mai
- L'orchestratore non è un pannello: è una sessione, e la board gliela si rilegge ogni turno
- Il risultato di un task è più di una tab, e ognuna ha un nome

## 2.2.99 — 2026-08-10

### Sotto il cofano
- Un feedback nuovo non nasce piu orfano: l'intake propone dove va
- Il giro completo, in video: si scrive, compare la proposta, si accetta
- Una build spedita non aveva con cosa verificare una licenza
- 2.2.99 — la prima versione che può verificare una licenza dove non c'è l'ambiente

## 2.2.98 — 2026-08-10

### Sotto il cofano
- L'effort lo sceglie il task, non la board
- Il nome che sta nel link non è più la chiave di casa
- Il server sapeva già rispondere sul piano, e nello schermo non c'era la domanda
- I sette motivi erano scritti due volte, e due elenchi divergono
- Il pane browser non poteva fallire a voce alta, e lo zoom moriva a ogni pagina
- Uno sforzo scelto dal classificatore deve potersi leggere
- 2.2.98 — 288% di contesto: il numeratore era vero, la finestra no
- Il giudice non classificava: gli arrivava un messaggio rotto
- Chi accende la barra non sa se la view è nata, e nessuno la spegneva
- Il tono active del chip pane browser mordeva a 3,90 sul proprio velo
- Muti un progetto intero e il telefono suonava lo stesso
- Un dispatch su tre pagava uno sforzo diverso per lo stesso task
- Rigenera la matrice dopo il giro di cherry-pick
- L'anteprima si poteva chiedere ma non arrivava: il campo veniva buttato via
- Un cancello sulle fasi vive: la catena, non i pezzi
- «Sei in fondo» era vero a vuoto: la lista non si era ancora misurata
- Il piano dell'amicizia parlava di un server che nel frattempo era cambiato
- **chat** · refresh Ago-2026 generative-UI landscape + correzioni anchor in-code (Fase 1)
- Il nome dell'anteprima era due: il doctor l'ha trovato appena acceso
- Il land prende i commit della card invece di rifiutare tutto il branch
- Il canale che ferma il turno su una persona viveva in mezzo a quaranta rotte
- Il video della pane condivisa non era nel pacchetto, e usciva solo dal checkout
- La demo del sito si ricostruisce al deploy, invece di stare vecchia in git

## 2.2.97 — 2026-08-10

### Sotto il cofano
- Diciassette bottoni si annunciavano «button» e basta, e quasi tutti chiudevano qualcosa
- 2.2.97 — le etichette accessibili sono nella app, non solo in git

## 2.2.96 — 2026-08-10

### Sotto il cofano
- Il poll aspettava, ma dereferenziava: un boundingBox nullo e' «non ancora», non un errore
- Il cancello del codice morto era rosso, e per due motivi diversi
- La versione stava in quattro file e ne bastavano tre per crederla allineata
- Il piano dei modali era una regola scritta e non fatta rispettare
- Le guardie chiedevano l'esistenza, e a servire era la capacità
- Le dipendenze dei due effetti dicevano il falso, in due direzioni opposte
- Il registro delle prove viveva solo sulla macchina di chi l'aveva scritto
- Un codice che arriva dal filo non è ancora un `CodiceAccount`
- Oltre 170 file di test non erano typecheckati da nessuna delle tre barre
- Due cicli di import sciolti nel punto in cui c'era davvero qualcosa in comune
- La MSRV dichiarata era una promessa che il codice non manteneva
- Il nome di chi lavora qui non deve viaggiare in un repo pubblico
- Un clic che non parte non è lentezza: è uno stallo, e va rotto con l'hover
- `.space-y-1 > div` prendeva il secondo div di SEI contenitori diversi
- Il cerchio di chiusura si mangiava lo «Stop» del turno che stava streamando
- Contare le voci prima di toccarne una: il flake dei checkpoint era un'attesa mancante
- La geometria salvata è dimezzata su tre valori su quattro, e la misura resta scritta
- Quattro rotte HTTP che nessuno chiamava, e il motivo per cui knip non le vedeva
- 2.2.96 — e stavolta i file in lockstep sono quattro

## 2.2.95 — 2026-08-10

### Sotto il cofano
- I quattro rossi erano i test, non il prodotto
- 2.2.95

## 2.2.94 — 2026-08-10

### Sotto il cofano
- Le sezioni aperte prendono l'altezza del loro contenuto
- 2.2.94

## 2.2.93 — 2026-08-10

### Sotto il cofano
- Il rientro segue l'aria, non la detta
- Pagina bianca dal telefono, e un titolo che respingeva chi doveva entrare
- «Non riesco a contattare Topics» era il cancello CSRF, e da curl non si vedeva
- Chiudi il rosso di tipi che avevo appena consegnato
- Le ultime tre superfici fuori dalla grammatica delle card
- 2.2.93

## 2.2.92 — 2026-08-10

### Sotto il cofano
- La pane si toglie di mezzo su dove STA, non su dove le era stato detto di andare

## 2.2.91 — 2026-08-10

### Novità
- **shell** · dopo un ⌘R la app dice «Ricaricata»

### Sotto il cofano
- Misura board contro chat: l'attrezzo, e i due codici d'uscita
- La domanda a meta' turno adesso arriva sulla card
- Allungare una campagna richiede di dire da DOVE
- La controprova del chip: dopo shutdown() l'effetto deve sparire
- Il comando non chiede un posto in fila: ci passa sopra
- La stessa card in sei posti diceva sei misure
- Contro la chat che useresti davvero, la board costa MENO
- La prova che il comando sta in coda, misurata dove viene disegnata
- Il passo era giusto nel codice e sbagliato sullo schermo
- Le due misure che decidevano se stesse invece di seguire la colonna
- Un test che non puo' fallire non e' un test
- L'attesa e' un evento, non una colonna: il chip persistito congelava il task
- Il land non pubblica i commit di un'altra sessione
- token-live: --json, la stessa misura senza la tabella intorno
- Rigenera la matrice dopo il cancello del land
- Non era una riga in piu': era la stessa barra contata due volte
- Lo slot esisteva sempre, la riga dentro no

## 2.2.90 — 2026-08-09

### Sotto il cofano
- Il filo torna sulla colonna, e la prima card non porta due mezzi passi

## 2.2.89 — 2026-08-09

### Sotto il cofano
- La riga era DIETRO la barra, non assente: la barra è un overlay e comincia a zero

## 2.2.88 — 2026-08-09

### Sotto il cofano
- **board** · il parcheggio failed non viaggia con il task fra board
- Il nodo è uno: il primo ospite che lo prende se lo tiene

## 2.2.87 — 2026-08-09

### Sotto il cofano
- I tre comandi scendono di un piano: una riga sotto il titolo, non in fila con lui

## 2.2.86 — 2026-08-09

### Sotto il cofano
- Rimetti i tre TASTI: la tendina era la risposta a una domanda che non era quella

## 2.2.85 — 2026-08-09

### Sotto il cofano
- Chi apre il link non deve leggere «relay»
- Le tre sezioni stanno in una riga, e ne vive una alla volta
- Revert "Le tre sezioni stanno in una riga, e ne vive una alla volta"
- Da chiusa i tre comandi stanno in una tendina sotto il titolo, e la barra non dipinge

## 2.2.84 — 2026-08-09

### Sotto il cofano
- Il cartello di approvazione diceva «viene dalla tua macchina» a chi arrivava da Internet
- Chi mette il cartello deve anche toglierlo
- Il menu sotto la webview: la sonda che distingue le due strade rimaste

## 2.2.83 — 2026-08-09

### Sotto il cofano
- Un'ombra separa due piani, un filo separa due zone dello stesso piano

## 2.2.82 — 2026-08-09

### Sotto il cofano
- Il velo unico della finestra è il velo del chrome, e non lo stende nessun altro

## 2.2.81 — 2026-08-09

### Sotto il cofano
- Il velo porta la tinta della superficie su cui galleggia, non quella del chrome

## 2.2.80 — 2026-08-09

### Sotto il cofano
- Un divisore si porta dietro quello che sta SOTTO, non quello che sta sopra

## 2.2.79 — 2026-08-09

### Sotto il cofano
- Subordinata è la RIGA, non il primo gruppo — e l'ultima card non tocca il fondo

## 2.2.78 — 2026-08-09

### Sotto il cofano
- Il filo era l'unica cosa che faceva sembrare diversa una tinta identica

## 2.2.77 — 2026-08-09

### Sotto il cofano
- Il ponte fra il browser e la macchina, e due guardie che nessuno reggeva
- Il ponte non arrivava: lo schema del salto locale era cablato a http
- L'aria fra due righe di chrome è UNA, e la seconda non la ripete

## 2.2.76 — 2026-08-09

### Sotto il cofano
- La rail di ripiego non la eseguiva nessuno: era la terza copia della stessa testata

## 2.2.75 — 2026-08-09

### Sotto il cofano
- Il titolo È l'apertore, e la card è una sola per tutti e due gli stati

## 2.2.74 — 2026-08-09

### Sotto il cofano
- Un passo solo, in tutte e due le direzioni — e il nome del progetto se ne va

## 2.2.73 — 2026-08-09

### Sotto il cofano
- Il sito si carica ma non si aggiorna: mancava il socket, e il filo si spezzava allo sfratto
- La barra chiusa non è una colonna: è una fila di card dentro la riga delle tab

## 2.2.72 — 2026-08-09

### Sotto il cofano
- La card torna una riga: «+», testo, microfono, invio

## 2.2.71 — 2026-08-09

### Sotto il cofano
- I tasti tornano grandi: mancava l'aria, non i pixel

## 2.2.70 — 2026-08-09

### Sotto il cofano
- Il box di un comando lo detta la RIGA, non il dito: 6 di aria come una tab
- Il cookie di una installazione non finisce piu' addosso alle altre
- Una tab che non hai toccato non l'hai scelta: è un'anteprima

## 2.2.69 — 2026-08-09

### Sotto il cofano
- Una regola sola per il ritmo: ognuno porta metà passo, e la somma fa sempre sei
- Il tubo aveva due capi e nessuna porta: adesso un browser puo' bussare
- Il testimone guardava un solo strato, e la tab sparisce in altri due

## 2.2.68 — 2026-08-09

### Sotto il cofano
- Un testimone al posto della quarta ipotesi: chi ha tolto la bozza lascia il nome

## 2.2.67 — 2026-08-09

### Sotto il cofano
- Smetto di indovinare: la tab resta finché non so chi la chiude

## 2.2.66 — 2026-08-09

### Sotto il cofano
- Sul telefono una tab è una tab: fondo, corpo e incasso tornano uno
- Sul telefono la riga selezionata era indistinguibile: il rialzo mobile andava a metà scala
- Una tab riattaccata non ha ricominciato a lavorare: sta solo ridisegnando
- Il passo fra due righe era mezzo: i margini collassano, e un test che non poteva fallire non se n'era accorto

## 2.2.65 — 2026-08-09

### Sotto il cofano
- Due righe portanti che la suite non sapeva di avere, e una corsa persa
- Perdere il fuoco per un fotogramma non vuol dire essere stati lasciati
- v2.2.65

## 2.2.64 — 2026-08-09

### Sotto il cofano
- L'ospite resta l'ospite anche entrando dal relay, non solo dalla porta del tunnel
- La barra delle tab non è più un ripiano: è un vetro, e la chat ci passa sotto

## 2.2.63 — 2026-08-09

### Sotto il cofano
- Entrare è un evento: il ruolo arriva col capo, e un posto resta a chi è di casa
- Dentro il recinto ciò che agisce sul messaggio; fuori, i termini con cui parte

## 2.2.62 — 2026-08-09

### Sotto il cofano
- Il bordo recinta quello che scrivi, non gli interruttori della sessione
- v2.2.62

## 2.2.61 — 2026-08-08

### Sotto il cofano
- «Sotto» era letterale: il testo si prende la riga, i controlli stanno sotto

## 2.2.60 — 2026-08-08

### Sotto il cofano
- Un tetto che si consuma è una scadenza: il canale torna indietro a ogni socket chiuso
- Il centro non è un'opinione: si misura dove sta il composer prima e dopo
- Via il filo sotto l'header della sidebar: lì non separava niente
- I permessi in testa, e a centrarsi è la barra — non il blocco

## 2.2.59 — 2026-08-08

### Sotto il cofano
- Una sessione non è più una corsia sola: la busta interna che il relay non vede
- La finestra che invia non e' piu' cieca al proprio pannello di permesso
- Un reset sulla propria corsia chiudeva in faccia a tutta l'altra
- Il relay conosceva un verbo solo: adesso rigioca una richiesta intera
- Il relay impara una terza porta, e per la prima volta qualcuno lo esegue
- Due byte invisibili rendevano il file di test illeggibile a grep e rosso al cancello
- Le pastiglie scendono al passo della colonna: 6, che è anche il pavimento
- Si decide su cio' che la cancellazione colpisce, non su un suo sottoinsieme
- Ogni pastiglia larga quanto il SUO numero: il vuoto in coda falsava le distanze
- Il testo pieno torna dove serve leggere: comandi e nome delle tessere
- Il primo piano si schiarisce: titoli delle tab, footer, glifi di ricerca
- Un socket dentro il tubo, e il «fermati» che prima nessuno poteva dire
- Il «+» e il cerca al testo pieno: non sono un gradino di gerarchia
- Una tab è una tab: un contratto solo per barra, tessere fissate e progetti
- Due difetti che passavano: il credito che si paga due volte e le intestazioni che l'ospite si scriveva addosso
- Il composer è una riga, e la chat vuota comincia dove guardi

## 2.2.58 — 2026-08-08

### Sotto il cofano
- La documentazione mandava i clienti a un menu che non esiste più
- L'autonomia era l'unico selettore che non sapeva delle bozze
- Lo Stop non cancella piu' una chat che ha gia' lavorato
- Il nome del ramo iniziale lo decide il test, non la config della macchina
- Una tool call E' attivita', e un PERMESSO a schermo e' attesa quanto una domanda

## 2.2.57 — 2026-08-08

### Sotto il cofano
- Il fondo stava sulla RIGA, non sulla card: le righe erano fasce a tutta larghezza
- La rubrica offriva e il cancello concedeva: erano due risposte alla stessa domanda
- Un passo solo per la colonna, e le sotto-tab smettono di essere card dentro card
- Togli l'env del deferral: da quel canale non si accendeva affatto
- La coda dei tolti stava dentro il JSX: si poteva cancellare senza rompere niente
- Un numero tagliato è un numero sbagliato, e la riga della board ha un passo solo
- Il pagamento non è ciò che è concesso: Stripe passa un gettone, non un permesso
- Tre passi, tre parentele: la coppia, le pastiglie, i gruppi
- Due dei tre gruppi non erano nemmeno nello stesso flex
- Un'icona senza il suo numero non dice niente: o la coppia intera, o il «+N»
- I progetti si stringono in un blocco: 8 fra le pastiglie, non 12
- Il tab bar rispetta prefers-reduced-motion anche nello scroll

## 2.2.56 — 2026-08-08

### Sotto il cofano
- Misura il prefisso invece di discuterne: scripts/prefix-budget.ts
- La fascia si assorbe invece di sommarsi, e gli estremi escono dall'angolo tondo
- Gli schemi dei tool MCP non viaggiano piu' nel prefisso di ogni richiesta

## 2.2.55 — 2026-08-08

### Sotto il cofano
- Grigi veri, la safe-area abitata, e tre forme diverse sulla stessa riga
- Il pannello prometteva una provenienza che nessuno scriveva, e l'elenco dell'ospite non era coperto
- Le bozze non si condividono, e ora togliere quella regola fa rosso
- Il contatore torna attaccato alla sua icona, e la safe-area si abita a metà
- Fattura una volta per chiamata API, non una per blocco di contenuto

## 2.2.54 — 2026-08-08

### Sotto il cofano
- Dentro un progetto le cose fissabili sono due, e il menu non ne offriva nessuna

## 2.2.53 — 2026-08-08

### Sotto il cofano
- Le pastiglie della board non sono bottoni: via il fondo, icone alla misura standard
- Condividere una chat: il pannello c'era, ma solo le schede sapevano dove trovarlo
- L'identita' git viaggia col comando, non con la macchina di chi scrive il test

## 2.2.52 — 2026-08-08

### Sotto il cofano
- Il bagliore non c'era perché UN tetto doveva servire l'eroe e 14.000px di prosa
- Via i contatori che si ammirano da soli, e due etichette che tenevano l'eroe al buio
- Le impostazioni si scompongono, e la scheda che mentiva esce
- L'aura esce di scena, e si porta via l'asse che serviva solo a lei
- ⌘N apre il menu, N è la cosa che crea — e la Shell si chiama Terminale
- Le icone dei progetti sparivano per ARITMETICA, non per un bug di stato
- Dei «due capelli» ne era rimasto uno, e la card si leggeva come coperchio
- Quindici flag della CLI, zero test: il punto che si rompe a ogni release
- Un default solo, sulla riga del provider — e il modello smette di essere del browser
- Le tre spuntine tornavano perché il permesso si chiedeva una volta PER FINESTRA
- Il dropdown non apre più pane: è il mestiere del «+»
- «Sistema» rileggeva noi stessi, e il tema chiaro era misurato una volta sola
- La lingua era una preferenza di sola facciata: il modello non la vedeva mai
- Spegnere la condivisione pubblica nascondeva il bottone, non il gesto
- Sembrava un'ombra perché era una RAMPA: la reference è un solido, e la differenza è la distribuzione
- Un ospite poteva diventare il dispositivo appena approvato
- L'alone era tenuto basso da DUE etichette e un bottone di vetro, non dal tetto
- Il «tre quarti» era un morso da quattro pixel: la famiglia si ridisegna su una griglia pari
- Quattro numeri in fila, e uno non aveva né nome né glifo
- La riga della Board era in corsa con la rete, e la rete vinceva sempre
- Due numeri con due origini per lo stesso bottone: a destra 6, sopra e sotto 5,5
- La barra dei progetti diceva di essere chrome e dipingeva la superficie più chiara della finestra
- Una quinta fan-out senza filtro non passerà più in silenzio
- Un logo largo diventava una scheggia alta sei pixel, e sembrava «l'icona non c'è»
- Il glifo di stato torna alla misura di tutti gli altri, e i numeri salgono sopra il minimo leggibile
- Nella stessa colonna convivevano due grammatiche: le tessere separate da una superficie, le righe da un filo
- «Se non ci entra la parola e c'è già l'icona, togliamola»: la soglia diceva 72 e servivano 104
- Una costante che si chiamava DIVIDERS e non disegna più nessuna linea
- Il gruppo esisteva e non si vedeva, e tu comparivi due volte
- Chi toglievi restava, e riaggiungerlo scavalcava la licenza
- L'indice dei progetti aveva UNA sola occasione, e se la perdeva l'icona non tornava più
- Il conteggio torna nelle pastiglie, e il posto lo libera il numero che non cambiava nessuna decisione
- Il tema scuro era «slavato» perché metà finestra non la dipingiamo noi, e non le avevamo detto niente
- Lo slot dell'icona passa a 20×12: in un quadrato da 12 un logo-scritta è quattro pixel di inchiostro
- Il blur campiona ciò che sta dietro la finestra, e il tema era nostro solo per metà
- L'installazione smetteva di sapere chi era alla seconda organizzazione
- Un gruppo cancellato si lasciava ancora rinominare, e la sua rubrica si leggeva
- Da «ho pagato Apple» a «la CI firma e notarizza», in quattro comandi
- L'alpha era la leva sbagliata: il grigio è la finestra bianca che hai dietro, misurata
- La misura che giustificava l'alpha non valeva: screencapture appiattisce il vetro
- La licenza sta sulla macchina, si legge senza chiedere a nessuno, e non può spegnerla
- Un disco che non scrive non è un acquisto rifiutato, e i posti li chiede chi aggiunge
- Quattro rifiuti che nessuno guardava: un gettone scaduto sul disco, una versione altrui letta come nostra
- Il tetto dei posti falliva in silenzio, e il silenzio somiglia a un guasto
- La macchina delle licenze era completa e inerte: mancava chi conia
- L'account si aggancia alla persona che c'era, e il servizio giù non toglie niente
- L'icona era scaricata e INVISIBILE: `load` non torna per un'immagine già in cache
- Dichiara la sola lettura su tutti i tool, non solo sul pannello domande
- L'attivazione atterrava su una riga e la lettura ne guardava un'altra
- Una cifra sola rispondeva a due domande: il dispositivo e il server sono due letture
- La riga della board è un colpo d'occhio: solo icone e numero, niente nome né divisore

## 2.2.51 — 2026-08-08

### Sotto il cofano
- Le tendine si aprivano VUOTE: il flip mancava, e il tetto veniva dal lato sbagliato
- Un comando nascosto dietro l'hover, col dito, non esisteva — e restava cliccabile alla cieca
- L'account non è mai un cancello: ORG-08
- Invita per nome chi non ha ancora collegato niente
- Il tipo diceva che l'ultimo commit c'è sempre; il server dice `null` da sempre
- Un modo per GUARDARE la landing costruita, senza deployarla da nessuna parte
- GRID-09 era rosso su una griglia pulita: contava una maniglia, non un divisore
- La raffica di apertura consegnava a un ospite roba d'altri
- L'ultimo rosso del gate era un budget, non un difetto
- «Flaky solo sotto sharding» era una spiegazione comoda: il browser non partiva
- 2.2.51 — il gate torna verde

## 2.2.50 — 2026-08-07

### Sotto il cofano
- Un pannello di permesso non sopravvive al turno che l'ha aperto
- La safe-area la scavalca il composer, non tutta l'app
- Il relay ha un dominio tuo, e la tua identità ha un nome
- 2.2.50 — solo il composer scavalca l'home indicator

## 2.2.49 — 2026-08-07

### Sotto il cofano
- Un permesso non è una domanda: gli do il suo stato
- Non era il raggio, era la distanza: il «+» smette di abbracciare l'angolo
- 2.2.49 — la distanza, non il raggio

## 2.2.48 — 2026-08-07

### Sotto il cofano
- «Crea un link per chi è fuori rete», e la parola tunnel non si legge
- Il vuoto attorno al ⌘N si misura sull'inchiostro, e i comandi smettono di gareggiare con la finestra
- 2.2.48 — l'inchiostro, non il box

## 2.2.47 — 2026-08-07

### Sotto il cofano
- Il comando prende il colore dalla piattaforma, e in tutta l'app resta una curva sola
- 2.2.47 — il vetro, la curva, il passo

## 2.2.46 — 2026-08-07

### Sotto il cofano
- Lo stato torna in fondo con gli account, i progetti si leggono, lo swipe non naviga
- Il pannello del permesso viveva in una colonna che nessuno legge
- Ignora `installation-id`, e registra dove è finito il lavoro sul relay
- Un link condiviso si apre davvero: pagina, cablaggio, revoca immediata
- 2.2.46 — lo stato in fondo, i progetti leggibili, i bordi che non rubano il gesto

## 2.2.45 — 2026-08-07

### Sotto il cofano
- Tre difetti dei popover che si vedono a occhio: nero su nero, voci irraggiungibili, e un popover che non stacca
- La macchina chiama fuori, e un link è una capacità su UNA cosa
- Un guardiano sui due vincoli che decidono se il conto è $10 o $416
- Le rotte dei link: la chiave esce una volta sola, e la scadenza non è opzionale
- I rossi sotto soglia, il menu 80px fuori schermo, e mezza riga d'intestazione che non era cliccabile
- Il bersaglio del dito lo decideva la LARGHEZZA dello schermo, non il dito
- Un permesso che nessuno poteva concedere adesso si preme

## 2.2.44 — 2026-08-07

### Sotto il cofano
- Anche la spunta della tab entra nella famiglia, e la colonna capovolta ha la sua prova
- Il relay è vivo su Cloudflare, e non può leggere quello che inoltra
- Sei correzioni sul giro di ieri: il cassetto si ricorda dov'era, il fantasma segue il dito
- Il fantasma del trascinamento non è una tessera della griglia
- Cronologia e remotes escono dal pannello: il piede non esiste piu'
- Stato e comandi in UNA riga di testa, e i progetti sulla board tornano a vedersi
- 2.2.44 — la riga di testa, e i progetti tornati sulla board

## 2.2.43 — 2026-08-07

### Sotto il cofano
- «Sola lettura» era una scritta, non una regola: un ospite poteva scrivere
- «Nessuna risposta» non si scrive più sopra un turno da 46 KB
- sharing-orgs: il soggetto di una concessione smette di essere il ferro
- L'ordine delle colonne della board è totale, e non si riordina dove non si può
- L'esito di un turno fallito si scrive solo se la riga è ancora la sua
- Una porta sola su grants, e il soggetto è già plurale dietro di essa
- Otto difetti trovati dalla verifica avversariale, incluso uno mio
- Il verdetto sopravvive alla rifusione: dice come è finita ADESSO
- Il bordo dell'accordion File lampeggiava, e la cronologia si offriva anche senza commit
- Chiedi conferma prima di archiviare un task con l'agent al lavoro
- persone e organizzazioni, e la proprietà resta LOCALE
- Il risolutore dei principali, e le concessioni a una persona diventano vere
- Su un telefono c'e' una superficie sola, e quindi un colore solo
- La rubrica dei destinatari, e si condivide con una PERSONA
- Il filtro dei frame passa dai principali, e la profondità due ha un allarme
- Fermare un fan-out taglia TUTTI i turni, non solo il primo
- L'interstizio frazionario esaurito rinumera la colonna invece di non fare niente
- Una riga tutta sua non ha un «sopra» e un «sotto» da offrire
- Un tunnel non estende il perimetro: lo rovescia. Ora ha una porta sua
- La guida del tunnel entra nel repo: descrive un pericolo, non una preferenza
- Col dito il gesto e' uno solo, e le cose che non servono se ne vanno
- Un git status di sfondo non ha il diritto di prendere l'indice sotto un commit
- Una sezione Git chiusa non ha bottoni da cliccare
- L'anteprima dello sfissaggio prometteva una riga che il filtro cancellava
- Una chat legata a un ESEGUIBILE: il ripiego contraddiceva il giro che l'aveva scartato
- La vibrazione su iPhone si puo' fare, fino a 26.4 — e i bersagli rimasti
- Il tick si chiede alla LABEL, non all'input — e il segno visivo si fa sentire
- Il tetto della coda smette di essere un'arma: si sfratta, non si rifiuta
- Un turno non si prende più i file di un altro
- La cronologia era schiacciata SOPRA, e la prima correzione guardava solo sotto
- Il relay: Cloudflare, e la parola «tunnel» non arriva all'utente
- Cookie → chi sei: una traduzione sola, non tre che divergono
- Misurato il costo del relay su turni veri: la stima era giusta per caso
- I termini di Cloudflare non bloccano il relay, e un vincolo paga due volte
- «Nessuna risposta» si decide DOPO la rifusione, non prima
- Il protocollo del relay, e un secondo relay che lo tiene onesto
- Segna fatti il protocollo del relay e il relay finto
- La chiave sta dove il server non la vede: il contratto di cifratura
- Un dispositivo si può spostare su un'altra persona
- Il default di SessionRoot si inverte: si monta l'app solo a chi è owner
- Il cartello chiede DI CHI È, e il ruolo smette di essere una scelta
- Riapri l'ultima tab; se non c'è niente da riaprire, la lista
- Il bordo riflesso, i grigi che erano ×1,14 troppo chiari, un box solo per i comandi di riga
- La colonna si riorganizza per il pollice, e il banner rientra dentro di lei
- Tieni premuto e trascina: i fissati si riordinano anche col dito
- Il piede del pannello git non si taglia piu': la lista cede, le intestazioni no
- Una riga di progetto si trova per ruolo, non per il testo che ci passa sopra
- 2.2.43 — la sidebar per il pollice

## 2.2.42 — 2026-08-07

### Sotto il cofano
- Changelog per 2.2.41
- Il filtro degli ospiti prendeva il telefono del proprietario, e mancava due fan-out su tre
- «Staged» e «Changes» mostravano lo stesso diff, e non era nessuno dei due
- Il ruolo ospite era raggiungibile solo con curl: ora si sceglie approvando
- L'errore di un turno è una riga sua, non una cornice attorno a tutto
- Ferma l'agent quando si archivia un task in corso
- Condividere qualcosa non arrivava all'ospite finché non ricaricava a mano
- La domanda «questo turno è finito male?» si pone in un posto solo
- Changelog per 2.2.42

## 2.2.41 — 2026-08-07

### Sotto il cofano
- Changelog per 2.2.40
- Una spia su fetch che non veniva mai ritirata sporcava gli altri file
- I miei due test erano instabili, e uno misurava una sidebar in movimento
- La vista dell'ospite era segnata come da fare, ed era fatta
- Una rete sotto le rotte di auth, prima di rifarle per le organizzazioni
- Il ponte AI non perde più un frame in silenzio
- Una riadozione che non riesce a parlare col ponte non cancella più la riga
- Un cambio di RUOLO non arrivava a nessuno: la delibera guardava il nome
- Un turno fallito non scrive più sopra il lavoro che la riga porta già
- L'albero dei file non muore piu' chiudendo la sezione, e un errore non lo cancella
- La fascia della safe-area e' lo STESSO pixel della sidebar, non un parente
- Le code delle lettere finivano sotto la forbice di `truncate`

## 2.2.40 — 2026-08-07

### Sotto il cofano
- Changelog per 2.2.39
- Gli script di un progetto vengono da tutti i manifest, non solo da package.json
- Se la fast mode non c'è, il bottone non c'è. Se c'è, sotto c'è quanto costa
- L'errore dei dispositivi non è più definitivo, e la riga sopra la barra ci porta
- La sezione Processi ha un'ancora stabile: testid e aria-expanded
- I PROCESS-* mockavano gli script nella forma di prima, e il pannello non nasceva
- Una costante che nessuno importa non è documentazione: è codice morto
- Il lucchetto del protocollo riconosce i tre auth:* dell'accoppiamento
- Le classi dei numeri a consuntivo escono dal file dei componenti
- Un file che esporta un componente E altro spegne il fast refresh
- Il rinomina aveva portato con sé il contenuto vecchio
- `DetectedScript` era dichiarato due volte, e il cancello degli script parlava ancora di package.json
- Venti rossi su ventuno, e nessuno comprato col silenziatore
- Lo sfondo non è più inventato: è l'arco della reference, misurato e con un cancello che lo dice
- «Insipido» non è un'opinione se ha un numero: quanto di ogni schermata è colorato
- Due pillole bianche su bianco che nessun cancello poteva vedere, e tre regole per elementi che non esistono
- Il menu agiva sul nulla, il messaggio stava su una riga, e ogni riga portava un buco
- Otto rilievi della review, e uno faceva riavviare l'app toccando la versione
- La condivisione era consegnata senza requisiti: ora li ha
- Tre task della board, e una mia frase da smentire
- La tessera fissata decide dalla LARGHEZZA, non da un'icona ancora in volo

## 2.2.39 — 2026-08-07

### Sotto il cofano
- Sfissare trascinando ARCHIVIAVA la chat, e lo stato del drag restava acceso

## 2.2.38 — 2026-08-07

### Sotto il cofano
- Changelog per 2.2.37
- Sotto il ⚡ c'è scritto quanto costa premerlo
- Lo scatto era un ciclo di dragleave, e a 32px la tessera va IN RIGA

## 2.2.37 — 2026-08-06

### Sotto il cofano
- La sidebar e' chrome: si salda alla barra di stato, dice l'ultimo messaggio, e si usa col dito
- Tre spazi uguali attorno al «+», la cosa vera sotto il cursore, e il gesto inverso

## 2.2.36 — 2026-08-06

### Sotto il cofano
- L'anteprima mostrava la cosa sbagliata, e alle misure sbagliate

## 2.2.35 — 2026-08-06

### Sotto il cofano
- Changelog per 2.2.34
- `useLongPress` era importato da HEAD e non tracciato: main non compilava
- Traccia SIDEBAR_HOVER: HEAD lo importava e non esisteva ancora
- Il piano ha UNA leva, e il lampo UN significato

## 2.2.34 — 2026-08-06

### Sotto il cofano
- Changelog per 2.2.33
- Una riga sola per il progetto nuovo, e nasce dove stanno gli altri
- Tessera piu' bassa, il «+» al centro del lato destro, e nessuna riga vuota

## 2.2.33 — 2026-08-06

### Sotto il cofano
- Changelog per 2.2.32
- Cronologia e remotes in fondo, attaccati, e le righe su una griglia sola
- Il pannello git smette di mostrare uno stato vecchio, per tre strade diverse
- Chiudi il socket agli ospiti: il gate controlla le richieste, non ciò che il server spinge
- Il «+» della riga arriva sulla tessera: e' l'unica strada che restava

## 2.2.32 — 2026-08-06

### Sotto il cofano
- un dispositivo che vede solo i task che gli condividi
- Il chevron va ACCANTO a cio' che identifica, non staccato sotto

## 2.2.31 — 2026-08-06

### Sotto il cofano
- Il segno di apertura e' lo STESSO chevron delle righe, in fondo al centro

## 2.2.30 — 2026-08-06

### Sotto il cofano
- Changelog per 2.2.29
- Una domanda all'umano non scade piu': il tempo non e' un motivo
- I numeri a consuntivo delle azioni si accendono sotto il puntatore

## 2.2.29 — 2026-08-06

### Sotto il cofano
- Il segno di apertura c'e' SEMPRE su un progetto, e sta in un angolo

## 2.2.28 — 2026-08-07

### Sotto il cofano
- Chiudi /preview, metti un tetto alle richieste, e dai una superficie alla revoca
- Segna i tre completamenti, e scrivi il vincolo del login Google prima di prometterlo
- Un progetto appena aperto non viene piu negato per cinque secondi
- Si mette in stage un blocco alla volta, non piu il file intero
- ⌘T apre una chat, e le scorciatoie rimappabili hanno le loro spec
- Il ⚡ smette di scambiare il modello: chiede la fast mode, o dice perché non può
- La riga dei metadati sparisce dalle corse di sola azione

## 2.2.27 — 2026-08-07

### Sotto il cofano
- Changelog per 2.2.26
- Dai al server un'identità: dispositivi appaiati, approvati dal Mac
- Cancellare vuol dire spostare nel cestino, non rm -rf
- Rendi visibile l'identità: il cancello, la conferma sul Mac, e chi sei sopra la barra
- Riallinea i documenti: «no built-in authentication» adesso è falso
- Il primo ritentativo dello stato git arriva dopo 2 secondi, non dopo 30
- La cronologia dei commit esce dal codice morto ed entra nel pannello
- Via la cartella dalla tessera: al suo posto il segno che si apre
- Revert "Sotto il ⚡ c'è scritto quanto costa premerlo"
- Togli l'etichetta sopra il corpo del comando

## 2.2.26 — 2026-08-07

### Sotto il cofano
- Il bordo grasso della sidebar progetto era una regola che scambiava «trascinabile» per «è una linea»
- Ogni riga della lista git dice quante righe cambia, non solo quali file
- L'anteprima del drop e' la tessera vera, non un rettangolo azzurro
- Changelog per 2.2.38
- Il comando si apre, e l'intestazione è il comando

## 2.2.25 — 2026-08-06

### Sotto il cofano
- Un solo passo verticale, e i task per stato si aprono dalla riga
- Changelog per 2.2.24
- La board dice quanti e in quale colonna, sulla riga. E si chiama Board
- Il piede resta in fondo anche con l'albero pulito, e git smette di essere blu
- Un modello solo: soggetto → concessione → risorsa, e la vitalità torna
- Il gesto di condividere: accanto allo stato del task, non dentro un menù
- Registra lo stato della condivisione, e i tre errori che l'hanno insegnata
- La vista dell'ospite, e chi entra decide cosa si MONTA — non cosa si vede
- Rimetti la riga della skill, e togli il blu ai blocchi di codice

## 2.2.24 — 2026-08-06

### Sotto il cofano
- Riporta la versione sopra il massimo mai committato: 2.2.24
- Changelog per 2.2.36
- Un messaggio che È un comando si legge come un comando

## 2.2.23 — 2026-08-06

### Sotto il cofano
- Remote Access: i test cercavano bottoni che non esistono da un rename
- Il drop da fuori dice dove finisce, e la board diventa una tessera
- v2.2.23 — e la versione torna a salire
- Changelog per 2.2.31
- Mostra TUTTI i dispositivi: il computer in elenco, chi è connesso adesso, e dove sei
- «Nuovo progetto» nella creazione task: c'era, ma non si vedeva
- Rimetti l'autonomia in vista, e falla partire da «agisce»

## 2.2.22 — 2026-08-06

### Sotto il cofano
- Rimetti a posto i quattro tasti della ricerca, e il progetto che spariva sotto di essi
- Changelog per 2.2.28
- Il selettore progetto è UNO: stessa lista, stessa icona, stessa ricerca
- Mostra l'identità anche sul computer, togli Tailscale dal menu, aggiungi il rinomina
- Ritira REMOTE-01 dalle specifiche, e ricostruisci il bundle servito
- Porta la scelta sul piano dove si guarda: sopra il composer

## 2.2.21 — 2026-08-06

### Sotto il cofano
- Il pannello git di una cartella non tracciata: dire di chi sono le cose, e offrire quella che manca
- Un varco fisso sotto l'ultima risposta, il cronometro che scorre davvero, e la coda al suo posto
- Changelog per 2.2.27
- Scrivi il separatore NUL come escape, non come byte

## 2.2.20 — 2026-08-06

### Sotto il cofano
- Il path dal client entrava senza bussare, e il grep girava per dieci giga
- L'anteprima del riordino mancava proprio nel caso piu' comune
- Via la vista per tipo, e il progetto diventa trascinabile
- v2.2.20 — tessere: anteprima del riordino, vista per tipo rimossa
- Le strisce sopra il composer si allineano, e due code smettono di chiamarsi uguale
- Changelog per 2.2.25
- Se la CLI non può più chiedere l'approvazione, la chiede Topics

## 2.2.19 — 2026-08-06

### Sotto il cofano
- La freccia torna tonda: `rounded-full` su un rettangolo fa un ovale
- La maniglia della barra non si dipinge, e stavolta c'e un test che lo tiene
- Le card dei tool non applicavano nessuna delle proprie classi

## 2.2.18 — 2026-08-06

### Sotto il cofano
- Sostituisci gli orologi con la causalità: un dispositivo dormiente non resuscita più le tab chiuse
- La barra si ridimensiona, e il pannello git smette di contraddirsi
- Ritira l'affermazione sul hit-test del commutatore di Spazio: non era misurata
- Il drop su un gruppo non spostava niente: una tessera chiusa non ha pane
- Tieni il formato del filo retrocompatibile: un client vecchio non deve buttare via i marcatori
- Segna lo stadio 1 come fatto, con l'evidenza e i due difetti che i test hanno pescato
- Riscrivi le voci dello stadio 1 su cio' che e' stato fatto, non sul piano
- Fissare trascinando, e sciogliere un gruppo senza sembrare di distruggerlo
- Il refresh non ti sposta più, la freccia guarda la geometria, e la bolla smette di essere blu
- Registra la mappa della ricerca in openspec
- Il piano non è una scrittura: mostralo come piano

## 2.2.17 — 2026-08-06

### Sotto il cofano
- Le tessere tornano larghe uguali, e un progetto fissato entra in un gruppo
- Tre cose che la sidebar diceva male: una riga senza nome, una sezione che si apriva sul vuoto, una linea assente
- La tabulazione saltava dentro la fascia di una tessera
- Il pane-store deve smettere di indovinare chi ha ragione confrontando due orologi
- La cornice riflette l'icona, con i colori dove stanno
- La luce si proietta invece di girare, e si accende solo da selezionata
- Piu' aria sotto il divisore, e l'alone a riposo scende
- Una riga che non si apre deve dire perché, o si legge come rotta

## 2.2.16 — 2026-08-06

### Sotto il cofano
- Una callback dell'albero che cambiava identità a ogni render, e una spec senza confine
- Il rischio numero uno non era coperto: ora TILE-6 lo guarda
- ⌘K e il menu «+» sono la stessa lista, e ora è un test a dirlo
- Le voci da creare escono dalla barra ed entrano nella lista, dove la tastiera arriva
- La spunta verde confermava la norma, e un chevron apriva il vuoto

## 2.2.15 — 2026-08-06

### Sotto il cofano
- Chiude le task: deadcode, bump, e il video dell'anteprima al suo posto
- Porta la versione a 2.2.15 e rimetti in piedi il bundle servito

## 2.2.14 — 2026-08-06

### Sotto il cofano
- Il chip va misurato, non guardato: gate sulla geometria della lettera
- L'albero dei file non finisce più al terzo livello, e smette di nascondere file tracciati
- L'albero dei file smette di essere una fotografia
- I fissati diventano tessere, e l'etichetta se ne va
- Il log dei processi smette di perdere righe, e un fallimento lascia una traccia
- Il menu non si presenta: via l'intestazione, e la lettera nuda anche su New Chat
- Il pin torna una scorciatoia: la tab fissata si chiude e la tessera resta
- Allinea la change a cio' che e' stato consegnato
- Due voci per un solo comportamento, e l'unica riga col verbo
- A cedere era sempre la colonna sbagliata, e il chevron del gruppo mentiva
- v2.2.14 — le tessere fissate

## 2.2.13 — 2026-08-06

### Sotto il cofano
- Sotto la risposta c'erano due righe: adesso ce n'è una, e appare solo se la cerchi
- Il gate aveva due lavori in una riga sola: resta quello che nessuna rete può fare
- Il bottone diceva «Funnel» e intendeva Internet: ora espone sul tailnet, e stavolta sale davvero
- Via la chiave che nessuno poteva consegnare, e lo shim resta per la ragione per cui era nato
- SECURITY.md prometteva di trattare come vulnerabilità ciò che abbiamo appena reso il default
- La prova che mancava alla change vecchia: la board si dipinge su uno schermo da telefono
- Chiudi il rosso della freccia «torna in fondo»: il test scrollava come nessun utente può
- Le tessere fissate: la change, prima del codice
- Un progetto fissato dalla tab non arrivava mai fra i Fissati
- Le fondamenta delle tessere: disposizione, tinta, e una scrittura che non cancella
- Il menu "New" era unificato di sopra e riscritto di sotto: tre bug in un punto cieco

## 2.2.12 — 2026-08-06

### Novità
- **tempi** · sidebar e tab dicono da quanto lavora, o quanto fa che ha finito
- **costi** · salva il MODELLO per messaggio e bonifica lo storico gonfiato 3x
- **tab** · ogni tab ha il suo permalink /tab/<tipo>/<chiave>, copiabile e risolvibile
- **chat** · pannello AskUserQuestion nativo via bridge MCP
- **browser** · import_chrome legge anche da Dia, Arc e Chromium

### Correzioni
- **costi** · i prezzi erano fermi a modelli ritirati, e il conto era il triplo
- **perf** · SessionActivity sottoscriveva l'orologio anche per le righe inerti
- **dashboard** · smetti di sommare come denaro i costi che sappiamo sbagliati
- **badge** · in split view spariva anche dalla cella che NON stavi guardando
- **osservabilita** · un modello senza prezzo e un parcheggio rifiutato ora si vedono
- **board** · su mobile nessun testo delle card sotto i 12px
- **board** · top bar responsive su mobile + stop alla scrollbar doppia sulle colonne
- **board** · colonna tiene UNA barra (standard thin), non azzera l'indicatore
- **layout** · una identità per pane + una pane rotta non abbatte la finestra
- **ask-user** · il pannello sopravvive a un umano che si alza dalla scrivania
- **ask-user** · sostituisci la long-poll con gambe corte, il socket non regge minuti a vuoto
- **topics** · don't report open-project/create-project as ok when bind fails

### Sotto il cofano
- **badge** · fissa l'invariante «un numero mostrato deve essere spiegabile»
- Rendi l'anteprima della consegna apribile come tab
- inventario chat nativa Topics vs CLI (tool, rese a schermo, interazioni)
- **layout** · lock 'una chiusura = un pane' (mai zero, mai due)
- **ask-user** · copri la giuntura bridge⇄route, non i due pezzi separati
- **ask-user** · l'e2e polla come il bridge vero e fa scadere le gambe apposta
- Porta il pannello della domanda alla misura del corpo chat e ridagli l'orologio
- Non dichiarare morto un turno fermo su una domanda, e non lasciare pannelli vivi su turni morti
- Dire «ci sono ancora» a ogni gamba: il terzo orologio che ammazzava le domande
- Distingui «aspetto te» da «sto lavorando» nella striscia del turno
- Rispondi a una domanda scrivendo in chat, non solo dal pannello
- Separa il tempo di lavoro dal tempo che l'agente passa ad aspettarci
- Non archiviare l'attesa dell'umano come durata del turno
- Distingui «ferma, aspetta te» da «sta lavorando» fuori dalla chat
- Riporta a zero il typecheck del server dopo il landing di import_chrome
- Chiedi al broker prima di uccidere un turno sopravvissuto
- Riporta a 200k la finestra dei modelli Claude nudi
- Smetti di inchiodare il modello di default a una generazione vecchia
- Metti la finestra da 1M come default ovunque la CLI la serva
- Distingui «l'hai fermato tu» da «la connessione è caduta»
- Mostra in chiaro quanti token erano rilettura e quanti nuovi
- Stampa i token in forma compatta anche nel totale
- Ferma il cronometro mentre la domanda aspetta te
- Misura la memoria del lato server come fa Monitoraggio Attività
- Non far morire la domanda per un riavvio del server
- Proponi l'attribuzione del consumo alla singola pane
- topics/snowy-flounder
- topics/seething-skiff
- topics/boundless-horse
- task/card-font-mobile-legibility
- topics/anteprima-tab
- Non buttare via il turno quando ricarichi la finestra
- **e2e** · dichiara il confine ermetico in pane-identity.spec
- Attribuisci il consumo del lato server alla singola sessione
- Archivia un topic in un posto solo, e falla riparare
- Aprire un progetto non rianima piu tutto cio che il parcheggio ha spento
- Un task creato via API nasce in backlog, non in coda di esecuzione
- browser_upload legge solo da radici consentite
- Il delegato nativo non si registra piu su una pane che qualcun altro serve
- Un diff si apre solo nella sua finestra di progetto
- Una finestra sola non ne mostra quattro
- Aprire una chat non ne archivia piu un'altra
- Revert "Aprire una chat non ne archivia piu un'altra"
- Il GC dei worktree dice PERCHE tiene quelli che tiene
- La board dice quanti checkout tiene questo progetto
- La todo della CLI 2.1.220 torna a essere una todo, non JSON
- Valutazione chrome-devtools-mcp: dove il browser di Topics e indietro davvero
- Un tentativo rimesso in coda non perde piu i commit che aveva fatto
- Una tab fissata non si chiude finche non la togli dai Fissati
- La tab riaperta con l'undo torna al suo posto, non in fondo
- Al riavvio del server le sessioni Claude si parcheggiano invece di rilanciarsi
- Bottone "Pulisci landati" sulla board, con l'esito che si spiega
- Aprire una chat non ne archivia piu un'altra — stavolta senza rompere le anteprime
- Il park e autoritativo: l'agente scartato non si riprende il task
- Il gate Focus dice quando e spento, e come accenderlo
- Il verso opposto dell'adozione: da Topics al terminale, in un click
- GET /screen: lo schermo del terminale, non il suo scrollback
- Il topic di un agente si ritira insieme al suo task
- Modalita notturna della board: dispaccia a macchina scarica, si ferma a un orario
- Il worktree impossibile si dice all'impostazione, non a ogni task
- Il watchdog dice PERCHE ha ucciso, non solo che ha ucciso
- Il test col browser vero esce dalla corsia unitaria (e smette di mentire)
- Censimento delle sessioni orfane — solo lettura, nessuna azione
- La board vede i rami che nessun task reclama
- Due spec che cadevano nella run seriale: una chiedeva la cosa sbagliata, l'altra passava per il motivo sbagliato
- Sessioni orfane: il censimento gira sul campo, in sola lettura
- Quattro test descrivevano il mondo di prima (o l'ambiente di chi li lancia)
- vedere le sessioni di un altro utente, e la parte che oggi non esiste
- la card notturna passa da boardApi, e «controllo» non e' «non risponde»
- Non far ripartire il server su un albero applicato a metà
- Quando il turno muore dentro Topics, dillo — e non perdere il messaggio
- Piano amicizia: deciso il relay cieco (end-to-end), con il prezzo scritto
- Livelli di autonomia cablati davvero, e via il flag che teneva spento il Chromium
- Mostra il consumo di una scheda passandoci sopra il mouse
- Segna fatte le fasi 3, 4 e 5 di per-pane-resource-usage
- convertito il file peggiore (TaskDetail), 760 → 740
- Attribuisci il consumo di una pane browser alla sua webview
- Segna fatta la fase 2: resta solo l'E2E
- tieni solo gli ultimi N snapshot datati
- Copri con un E2E il tooltip di consumo, e dove deve stare
- Segna completa anche la fase 3: la change non ha più task aperti
- la verifica che non riesce si riprova, e comunque lo dice
- Archivia per-pane-resource-usage e promuovi la capability
- secondo lotto — KanbanBoardPane, ChatInput, GitChanges (740 → 718)
- Ripara tre modi in cui local-shell-swap.sh falliva
- Il sito racconta il prodotto vero, e torna deployabile dal repo
- Il deploy non porta con sé una cartella che non è il sito
- Traccia anche le chat e le webview, non solo i terminali
- Il sito si legge meglio, e l'anteprima arriva prima di tutto
- Scelto il carattere: serif nei titoli, e la pagina smette di caricare i provini
- terzo lotto e un contatore che non mente
- Profondità vera, caratteri ricercati, e il download Linux che non scaricava
- La pane Browser dipinge di nuovo, e il sito nomina le sedici cose che taceva
- Dichiara il pannello domande per quello che è: sola lettura
- Le card mostrano il prodotto, non un disegno del prodotto
- I numeri del turno vivono sul messaggio, non nella striscia che li ascolta
- Togli il cronometro da accanto alla domanda
- La demo smette di essere una finestrella, e le floating splits si vedono
- Quattro cose che la chat diceva sbagliate
- Il consumo del turno non si azzera, e sopravvive a una ricarica
- Il pannello risponde come si risponde a voce
- Ridimensionare uno split dentro un progetto non riscrive più il grid intorno
- Una finestra raggruppa le sue TAB, non solo le sue chat
- La demo smette di rubarti lo scroll, e i capitoli si fanno spazio
- Un solo glifo per «sta lavorando», e il consiglio si vede
- Il gruppo è l'unità: la sidebar li mostra, e "Finestre" sparisce
- Una sola dichiarazione per PresenceTab, e il contratto WS dice la verità
- Il sito smette di sbattere fuori i lettori che contano
- Le immagini del prodotto smettono di essere illeggibili
- Il sito prende un motore, e con esso blog e wiki
- Gli script del sito seguono il sito
- La card di condivisione smette di essere un logo schiacciato
- Le regole di cache seguono gli asset generati
- La firma e' l'organizzazione, non una persona
- Il confronto, con i fatti presi dalle loro pagine e non dalla memoria
- Il lint torna verde, e non con dei disable
- Il wiki arriva a ventinove voci, e i collegamenti non possono marcire
- Passo di humanizer sul contenuto, misurato non a sentimento
- Quattro articoli, e il grafico che ha smentito il titolo
- Carta e strumento: il sito si ribalta, il prodotto resta l'unica cosa scura
- Un cancello per il sito, che prova anche quello che non e' markup
- Un commit sulla landing che cancella due componenti React
- Una nav sola, un footer solo, uno sprite solo. E la build smette di scrivere al posto mio
- I commenti smettono di viaggiare, e il gate legge anche title e description
- Il grafo torna a parlare di codice, e AutonomyLevel smette di esistere due volte
- Il blog smette di parlare del nostro guscio e comincia a parlare di quanto costano gli agenti
- Tre schemi al posto di tre numeri grossi
- Quattro cancelli che nessuno apriva, e i disable che ora devono dire perche'
- La pagina smette di essere carta e diventa la stessa rampa del prodotto
- Il theme-color e il commento dei grafici seguono il fondo nuovo
- Tre criteri di accettazione che risultavano "skipped" e nessuno li leggeva
- Un cricchetto sugli skip, perche' "24 passed, 3 skipped" non lo legge nessuno
- Il tetto a orologio non conta il tempo dell'umano
- Il watcher dei sub-agent esce dal file di rotte, e finalmente si puo' interrogare
- «Aspetta te» si legge dalla riga, e l'avviso del contesto dice cosa comporta
- Il glifo del progetto smette di contraddire il suo stesso fill
- L'aggancio dello scroll smette di trascinarti giù mentre leggi
- L'agente torna a essere il provider che hai scelto, e il feed che nessuno leggeva sparisce
- Il modello adesso SA di poter consigliare un'opzione
- Il gruppo scende dove stanno le sue tab, e può portarsele in una finestra
- La presenza risponde alla domanda giusta: quale gruppo vive in quale finestra
- Lo scroll della chat: i listener erano attaccati a niente
- Il gruppo staccato si VEDE, e il click va alla sua finestra: ora è un test
- Un agente dispacciato nasce libero, non nella modalita' che gli vieta di lavorare
- La freccia porta al fondo VERO, e la ricarica non riapre in cima
- Il gruppo AVVOLGE le sue tab, e non c'è più nessun posto separato dove vive
- Non chiedere a WebKit dov'è una pane: è la domanda che fa morire l'app
- Otto superfici erano rimaste calde sotto una pagina fredda
- Togli l'avviso di contesto dal caso in cui non c'è niente da decidere
- Di' cosa è successo quando una scheda riapre su una porta locale spenta
- Niente display doppio sulla strip: line-clamp imposta già -webkit-box
- Il gruppo contiene le sue tab, non le righe che gli capitano sotto
- Non caricare una scheda verso una porta locale che è spenta
- I gruppi non si alternano più: ci sono tutti, ognuno è una card che tiene le sue tab
- Una seconda home su /v3: cinque atti, scene invece di fotografie, e un campo che dura tutta la pagina
- Le lastre scure prendono la stessa grana, e il campo dichiara il suo tetto
- Il noindex della v3 non era in pagina, e il suo foglio di stile si scopriva troppo tardi
- Sonda prima di aprire, e non lasciare che la sonda diventi un blocco
- I fissati tornano sopra i gruppi, e una volta sola
- Il gruppo si vede anche sul lavoro: una cornice, minima e animata solo in luce
- La chat riapre in fondo anche quando l'ultimo messaggio è più alto della finestra
- Scheda su porta locale spenta: niente pane bianca, una schermata che parla
- Le scene erano un'app che non esiste: navy inventato, raggi a 3/5/7px
- Il cancello del contrasto era cieco all'opacita' degli antenati
- Sul telefono il ritaglio non ritagliava niente: 144px di lastra vuota
- Il branding non c'era: un PNG di due fumetti, e due tinte che non si parlavano
- La Board generale torna ferma in cima, sopra i fissati e fuori dai gruppi
- Ogni riga dei piani con del testo dopo il grassetto era rotta, anche in produzione
- Il campo era l'unica proprieta' della pagina giudicata a occhio — e non rispettava il proprio design
- Togli «Nuovo gruppo» dalla sidebar: un gruppo nasce portandoci una tab
- Un gruppo lo disegna UNA finestra sola — e la sua finestra si può muovere
- distingui il GESTO dell'utente dalla nostra stessa rimisura
- Il pannello di risposta non perde più quello che hai scritto
- La finestra-gruppo perdeva il suo gruppo: glielo cancellava la board
- The page had two grounds all along; only one of them was on the page
- A light that follows you, and a gate that can see it
- The light interludes were twice the reference's, and the flattest of them was 2,179px
- The hover is the affordance, because the card is the page
- One ground, one surface, and the seams had nothing left to join
- Ogni finestra vede tutti i gruppi, il ricarica le riguarda tutte, e una tab portata fuori si porta dietro un gruppo
- Il cartello è l'ultima risorsa: si porta davanti la finestra giusta e ci si sposta
- The background became the subject: nine thousand points and seven shapes
- Il ricaricamento non ti deposita più a metà chat
- Un'etichetta bruciata teneva in ostaggio il gruppo: ora la finestra ha un nome usa-e-getta
- One body and its halo, because both references turned out to be something else
- La barra chiusa si allinea ai tab, e smette di tacere
- Il corpo della skill non era la risposta, e 4.735 risultati erano un array JSON
- Un ramo remoto non ti stacca più HEAD, e il rosso torna a voler dire qualcosa
- La porta senza maniglia: il pairing funzionava, ma nessuno poteva consegnare la chiave
- Scorrere all'insù non ti combatte più, e una corsa di tool è una riga sola

## 2.2.11 — 2026-08-02

### Correzioni
- **notifiche** · a ogni avvio l'app riannunciava ogni chat gia' finita

## 2.2.10 — 2026-08-02

### Correzioni
- **release** · l'openssl di macOS e' LibreSSL e non conosce `-legacy`

## 2.2.9 — 2026-08-02

### Correzioni
- **release** · la firma macOS ha bisogno anche della FIDUCIA, non solo della chiave

## 2.2.8 — 2026-08-02

### Novità
- **signing** · identita' DEDICATA e stabile per Topics, senza abbonamento Apple

## 2.2.7 — 2026-08-02

### Correzioni
- **pairing** · «Reconnecting…» per sempre era un dispositivo NON APPAIATO
- **release** · un certificato macOS ASSENTE non deve buttare via l'intera release

## 2.2.6 — 2026-08-02

### Correzioni
- **ci** · allinea playwright-core, e i test che pretendono un ambiente lo dicano

## 2.2.5 — 2026-08-02

### Correzioni
- **ci** · il test leggeva uno stato globale che non azzerava, e a `check` mancava Chromium

## 2.2.4 — 2026-08-02

### Correzioni
- **ci** · riallinea il lockfile del client, e prendi il git rosso PRIMA della CI

## 2.2.3 — 2026-08-02

### Novità
- **chat** · /compact diventa un comando, non solo un bottone d'emergenza
- **chat** · «Compatta ora» anche nell'anello del contesto
- **chat** · /compact ha una UI vera, non lo spinner generico di un turno bloccato
- **terminal** · parcheggia le sessioni agente ferme, e rianimale da sole

### Correzioni
- **guscio** · il codice che ruba il fuoco non finisce piu' nel binario di release
- **sw** · un riavvio del server non serve piu' la shell vecchia dalla cache
- **agenti** · ruotare un token non spegne piu' un agente vivo per sbaglio
- **notifiche** · il banner partiva mentre GUARDAVI il terminale
- **hooks** · quota il path del wrapper, e RIPARA chi ce l'ha gia' sbagliato
- **web** · /boot.js rispondeva 404 — la PWA non registrava piu' il service worker
- **ui-state** · il tema non veniva MAI salvato sul server
- **icone** · «questo progetto non ha un'icona» non e' un errore, e' un 204
- **ui-state** · il primo click sul tema dopo il caricamento non veniva salvato
- **evidenza** · la review visiva dichiarava 9 screenshot e ne consegnava 7
- **pane** · il tipo 'opencode' di una tab terminale spariva a ogni idratazione
- **scripts** · il poll resuscitava DURANTE lo smontaggio, un timer orfano immortale per ciclo
- **spec-flow** · tre script di package.json crashavano con ENOENT
- **chat** · via dal CommandMenu un selettore di modelli che MENTIVA
- **rigenera** · su gateway piantato finalizzava un messaggio VUOTO senza dire niente
- **opencode** · due liste di tipi scritte a mano lo lasciavano fuori
- **resume** · il guard «non usare il contesto magro su una conversazione persa» non scattava MAI
- **token** · «1000K» — cinque copie di formatTokens, tre sbagliavano il confine col milione
- **sicurezza** · un ref di soli caratteri non ammessi legava la topic alla RADICE del workspace
- **e2e** · la suite cancellava i login dei browser di PRODUZIONE a ogni run
- **browser** · la webview nativa restava dipinta sopra l'app dopo aver chiuso la tab
- **db** · rigenera il manifest embedded — mancava la migration 074
- **browser** · una pane NATIVA lasciava acceso un Chromium headless fantasma
- **browser** · ⌘W chiudeva la tab qui e la lasciava aperta sul telefono
- **browser** · niente Browser nel menu «+» di una finestra pop-out
- **browser** · la DELETE del contesto veniva ANNULLATA quando partiva durante l'unload
- **browser** · la webview nasce figlia della finestra ospite, non sempre di main
- **browser** · 11/13 reperti dell'audit lifecycle — sessione, contesti orfani, test vacui
- **browser** · il contesto fantasma muore se non lo guarda NESSUNO, non solo se l'ho creato io
- **pane** · UNDO_CLOSE non lascia piu' una ghost pane — ma il rosso E2E ha un'altra causa
- **perf** · la CPU nella status bar era la media di VITA dei processi, non quella attuale
- **processes** · le shell in background morte spazzano i figli orfani invece di lasciarli vivi
- **attenzione** · la tab «Progetto» restava blu su una chat gia' letta
- **attenzione** · una chat CHIUSA teneva acceso il progetto, e non c'era modo di spegnerla
- **browser** · browserState era una scrittura MORTA — ora ha una colonna

### Prestazioni
- **db** · l'indice mancante su messages(timestamp) — 19 ms -> 0,2 ms sui KPI
- **boot** · la bonifica dei tool orfani non scandisce piu' tutta la storia
- **chat** · scorrere una chat ridisegnava App e l'intera griglia 4 volte al secondo
- **messaggi** · tre punti caricavano e riparsavano `blocks` per poi buttarlo via
- **e2e** · gli shard si dividono per DURATA, non per numero di test
- **e2e** · durate riallineate su una passata sola, e via le cartelle shard vecchie

### Sotto il cofano
- togli il codice che nessuno chiama — knip da 71 a ZERO
- **objc2** · fetta 1 — traffic lights + appearance su objc2
- **objc2** · fetta 3 — vibrancy su objc2
- **objc2** · fette 4-6 — pane browser, residui e via cocoa/objc/block
- **server** · via 18 residui che knip non poteva vedere
- **sw** · il rimbalzo del server si simula rifiutando la connessione, non staccando la rete
- **e2e** · i mock di pari origine vanno su context.route, non page.route
- **e2e** · allinea le asserzioni ui-state al contratto nuovo
- **pane-undo** · un rosso-atteso che falliva per il motivo SBAGLIATO copriva zero
- **chat-scroll** · niente skip sulla precondizione — se lo scroller manca, e' IL difetto
- **grid-split** · due test dei divisori saltavano SEMPRE, ora creano il divisore
- **sidebar** · AC-1 seminava una chiave localStorage MORTA, e il fixme diceva la cosa sbagliata
- **client** · via l'isola demo morta — 5 file typecheckati a ogni build per niente
- **codice** · cinque commenti che descrivevano un guscio archiviato nella v2.0.0
- archivia il referto dead-code e cancella una cartella fixture vuota
- **contratti** · la scala effort riscritta 11 volte -> shared/effort.ts, e parsePatch derivato dai campi di AppSettings
- **e2e** · lucchetto sul sorgente — globalSetup non puo' piu' cancellare fuori dai suoi dati
- **split-sync** · il conteggio finale si polla, non si campiona a meta' rimonto
- **e2e** · spezza i due file che facevano da pavimento allo sharding
- **e2e** · sette test che non potevano fallire ora falliscono
- **lint** · eslint pulito, e un comando per tenerlo tale
- come si lanciano davvero i test, e le due trappole che costano una run
- **e2e** · TOPICS_E2E_BUNDLE_DIR — un bundle costruito altrove
- le spec browser-* cadono per CARICO, non per un difetto
- **e2e** · lo screenshot di evidenza non va in un percorso della MIA macchina

## 2.2.2 — 2026-07-31

### Novità
- **changelog** · l'inglese non e' piu' meta' italiano

### Correzioni
- **contratto ws** · riallineo il registro dopo il merge — 97 tipi
- **e2e** · la suite si ammazzava i browser da sola
- **link** · un URL in un commento della board non era cliccabile
- **updater** · il controllo al boot non piazza piu' un errore a ogni avvio

### Sotto il cofano
- **changelog** · rigenero per la 2.2.1 e traduco le 22 voci nuove
- **pulizia** · alzo il cricchetto del bundle e tolgo tre porte murate
- **e2e** · i tre rossi erano il dialog nativo diventato React
- **board** · via la superficie 'output', non la costruiva piu' nessuno
- **repo** · chiudo i 13 tag wip/* — inventario e verdetto
- **versione** · 2.2.2 in lockstep + changelog rigenerato

## 2.2.1 — 2026-07-31

### Novità
- **security** · auth-gate su /api,/ws,/preview — loopback-trusted + token + anti-CSRF
- **ux** · presenza finestre in sidebar + "Stacca il gruppo in una nuova finestra"
- **ux** · i gruppi di questa finestra in sidebar, con "Stacca" per gruppo
- **ux** · il gruppo E' la finestra — sezione "Finestre" unica in sidebar
- **ux** · pannello di configurazione della chat nel composer (effort + autonomia)
- **board** · badge di sovraccarico visibile nell'header quando load supera i core
- **sessioni** · Topics vede le sessioni Claude esterne — scanner ~/.claude/projects, badge sidebar, guardia dispatcher
- **sessions** · censimento delle sessioni Claude ESTERNE (badge board + guardia dispatcher)
- **dispatch** · agente in attesa dichiara l'attesa e rilascia lo slot
- **dispatch** · guardia repo-occupato in HOLD + auto-resume invece di bloccare
- **contesto** · il ring mostra il contesto VERO, e avvisa prima della compaction
- **effort** · una sola superficie, e uno slider al posto delle cinque pill
- **0.4** · il turno dice PERCHÉ è finito — vocabolario ACP al posto di done/error/aborted
- **board** · commenti riga per riga sul diff, in un commento solo
- **board** · checks pre-review — niente review senza i comandi verdi
- **board** · timbra chi ha portato il task in review
- **contesto** · standardizza stream:context sul blocco ACP usage_update
- **provider** · parla Agent Client Protocol — un agente nuovo costa una riga
- **ws** · modella i 16 messaggi che il server mandava senza contratto
- **ws** · il tipo di un broadcast ora lo decide il registro, non la stringa
- **processi** · le shell in background dell'agente diventano stato vivo
- **click-to-edit** · manda HTML potato + CSS calcolato + ritaglio dell'elemento
- **fan-out** · manda lo stesso task a N agenti in parallelo e falli scegliere
- **shell** · `browser_list` — sapere quante WKWebView sono davvero vive
- **diagnostica** · una sonda che dice CHI tiene la heap, invece di farlo indovinare
- **usage** · un monitor che mette la bolletta accanto al serbatoio
- **contesto** · avvisa quando ogni chiamata rilegge troppo, non solo quando la finestra finisce
- **pairing** · il client presenta il token, e un peer remoto autenticato non e' piu' CSRF
- **sidebar** · una vista che raggruppa per STATO, non per tipo di pane
- **token** · quanto di un messaggio era CACHE — il dato c'era e veniva buttato
- **token** · il consumo del turno si vede CRESCERE, invece di apparire alla fine
- **token** · il costo si legge sulla SINGOLA azione, non solo sul turno
- **chat** · l'effort sta sul controllo che lo cambia, e 1M si legge
- **handoff** · adotta in una topic una sessione Claude Code viva dal terminale
- **chat** · l'effort sul controllo che lo cambia, la finestra su OGNI modello
- **notifiche** · un task che si arrende ora te lo dice
- **settings** · le preferenze salivano al server e non tornavano MAI giu'
- **push** · la fine risposta della chat ti sveglia col nome del topic e ti ci porta
- **notify** · gate le notifiche di turno su Focus/Non disturbare
- **shortcuts** · registro unico TS↔Rust, il Rust è generato
- **notify** · mute per topic/progetto + badge PWA che conta i completamenti
- **ui** · EmptyState condiviso + Spinner unificato nei 4 file più densi

### Correzioni
- **ux** · ContextMenu topic in IT + verbo unico "Archivia" + via console.log diagnostici
- **ux** · toast d'errore sul fallimento-commit di archive/close (PendingAction)
- **security** · scheme-guard su TUTTI i navigate del browser (LFI/SSRF)
- **security** · gate anche /media/ (read remota-senza-token dei file ~/.topics/media)
- **security** · gate il WS PRIMARIO /ws (+ /uploads) — era ungated (leak chat/ui-state su LAN)
- **ux** · "Sposta nello Spazio" riabilita "Principale" + barra Spazi segue il floating
- **ux** · raggruppa da sidebar — ripristina il drag + apri/registra il topic droppato
- **dev** · il loop del banner "nuova versione" + coerenza sidebar/status/spazi/board
- **ux** · i popover della chrome sidebar non escono piu' dal viewport
- **ux** · status bar su UNA riga — l'affollamento tolto alla fonte, non con altezza
- **auth** · il controllo delle sessioni non dipende più da un token OpenClaw
- **auth** · il controllo sessioni accetta il token agent nativo, non solo il gateway OpenClaw
- **chat** · la compaction non "gonfia" più il contesto, un solo divider, niente vocali vuoti
- **moondream** · il sorgente era invisibile a grep — 2 byte NUL grezzi
- **bridge** · i daemon staccati non tengono più aperto il nostro stderr
- **client** · il manifest dichiara ciò che usa davvero
- **sync** · una tab addormentata non riporta più indietro gli altri device
- **e2e** · anche il teardown normale uccideva i Chromium degli ALTRI
- **browser** · la pane in modalità DOM mostrava un VUOTO bianco, non uno stato
- **panes** · archiviare un topic lasciava il tab VIVO sui client aperti
- **webrtc** · chiudi le quattro strade per cui il sidecar restava vivo a vuoto
- **webrtc** · mieta l'orfano stantìo all'avvio, non al primo offer
- **webrtc** · il retry CDP si arrende invece di ritentare per settimane
- **audio** · garantisci la chiusura dell'AudioContext del ding di completamento
- **shell** · timbra il rev sull'index servito da disco e avvisa invece di ricaricare
- **gc** · verifica prima di distruggere — un branch si reapa solo se il contenuto è davvero su main
- **coda** · i messaggi in uscita non evaporano più
- **checkpoint** · il rollback taglia il ramo, non l'albero
- **dispatch** · un turno la cui sessione è morta non resta appeso su "lavora"
- **gc** · un task piantato in "lavora" da giorni restituisce il checkout, non i commit
- **landing-audit** · risolvi il repo dall'id di board, non dal ProjectStore
- **status** · il contatore smette di annunciare sessioni che nessuno vede
- **sidebar** · la riga legge lo stesso conteggio del suo tab, non uno zero cablato
- **guardia** · i NUL del test diventano escape, il file torna greppabile
- **memoria** · chiudi le WKWebView che il reload lascia senza proprietario
- **bundle** · non accusare di crescita chi ha solo il watcher acceso
- **guardia** · il separatore di chiave torna un escape, non un byte NUL
- **chat** · il turno arriva in fondo anche se il flusso si stacca sotto
- **build** · il rebuild in watch non lascia piu /public senza index.html
- **usage** · la finestra da 1M si vede, e la cache non si paga come input fresco
- **memoria** · una superficie nascosta non ha pane visibili, quindi non ha pavimenti
- **terminale** · smetti di credere che l'app sia in secondo piano quando non lo è
- **perf** · dai al contatore una finestra deterministica, invece di quella che capita
- **memoria** · non sfrattare mai una pane che possiede una WKWebView
- **memoria** · togli il reaper — ricaricare tornava gratis, e l'avevo reso caro io
- **chat** · la cache dei messaggi stava mangiando la quota, e con lei i messaggi da inviare
- **chat** · libera la quota all'avvio, invece di aspettare la prossima scrittura
- **perf** · calcola la CPU dal tempo di CPU, invece di curare il numero di sysinfo
- **voce** · rilascia gli elementi audio, invece di limitarti a metterli in pausa
- **contesto** · manda solo cio' che e' cambiato, invece di ripetere il progetto a ogni messaggio
- **chat** · quattro buchi trovati mettendo alla prova la dedup del preambolo
- **perf** · la CPU della status bar era 41,67 volte troppo bassa
- **edit** · Rigenera passa dall'envelope canonico, invece di rifarsi il contesto a mano
- **contesto** · un milione e' la finestra DI SERIE, non una variante
- **memoria** · svuota il documento di una pane browser prima di chiuderla
- **effort** · il selettore per-topic era morto sul terminale
- **costi** · la cache a un'ora costa il doppio, e il TTL sta scritto nell'usage
- **chat** · sette buchi trovati mettendo alla prova il lavoro di oggi
- **terminale** · un roster vuoto non prova che la sessione sia morta
- **editor** · l'errore di caricamento non e' piu' un buffer scrivibile — ⌘S sovrascriveva il file
- **chat** · un messaggio accodato non perde piu' Plan Mode (ne' Fast Mode, ne' il modello scelto)
- **voce** · un vocale che non parte adesso lo dice
- **chat** · il silenzio non e' morte — il watchdog chiede al server invece di sentenziare
- **contesto** · una sola verita' su finestra e soglie, invece di cinque copie
- **terminale** · le pane opencode non venivano MAI persistite
- **dashboard** · meta' dei KPI leggeva tabelle che nessuno scrive
- **contesto** · il Context Inspector era spento su ogni provider tranne openclaw
- **provider** · la scelta del default viveva solo in memoria
- **board** · le approvazioni restavano appese se il task usciva da review
- **chat** · i token per file erano raschiati da una frase, o inventati
- **chat** · la lentezza dello stream si DICE, non si scrive nel messaggio
- **agents** · il roster non si aggiornava, e un evento era rifiutato dal suo schema
- **topic** · via il selettore di autonomia, che mostrava "Chiedi" e non chiedeva
- **board** · il cap globale cambiava solo nella finestra che lo toccava
- **pairing** · il token mancava sui 46 percorsi che non passano da api.ts
- **perf** · il contatore CPU distingue "non misurato" da "misurato quasi zero"
- **perf** · la RAM del lato server non e' il solo processo Bun — 27 MB contro 2166
- **tab** · una tab resta blu finche' non la GUARDI, non finche' non la sfiori
- **unread** · "letto" aspetta la soglia, non l'istante del focus
- **tab** · lo stato si dice a parole, e il blu del tier e' UN colore
- **unread** · il badge arriva davvero in background — una sola politica di lettura
- **chat** · la chat non lampeggia piu' mentre scrivi
- **chat** · il composer non ruba piu' il fuoco al picker
- **chat** · niente fantasmi sotto il composer, niente bottoni schiacciati
- **chat** · lo stop su un turno MUTO non lascia piu' una bolla vuota
- **db** · le 170 bolle vuote gia' in DB se ne vanno, e cancellare un messaggio non lascia piu' pin appesi
- **provider** · due turni utente di fila non fanno piu' 400 sull'API Anthropic
- **chat** · «ferma» non fa piu' PARTIRE il messaggio in coda
- **notifiche** · il nome della topic non si spacca piu' a meta' nel banner
- **notifiche** · una consegna sola faceva TRE banner
- **push** · la notifica ti svegliava e poi ti lasciava a cercare da solo
- **notifiche** · Impostazioni prometteva banner che non arrivano MAI
- **tastiera** · Escape con Impostazioni aperto AMMAZZAVA il turno dell'AI
- **lint** · due errori rossi ereditati dal lavoro sui token
- **tastiera** · Escape non interrompeva NIENTE, e ⌘⇧R ricaricava la finestra
- **modali** · Escape su un lightbox ammazzava la risposta dell'AI dietro
- **chat** · /clear svuotava lo schermo, non la memoria del modello
- **sessioni** · due spawn nello stesso millisecondo e una sessione ripresa ripartiva vuota
- **pane** · una pane che si rompe non porta giu' le altre
- **chat** · il turno respinto torna in coda invece di corrompere lo stream
- **board** · la Board era illeggibile in tema chiaro — ora segue i token
- **a11y** · tolgo le tre schermate che parlano due lingue insieme
- **chat** · via i 4 alert() che CONGELANO l'app invece di dire una cosa
- **a11y** · fisso la regola 'superficie rialzata' nei due temi + fix del bare bg-white rimasto
- **a11y** · i 7 window.confirm CONGELAVANO la webview — ora ConfirmDialog React
- **audit** · chiudo i rilievi dell'audit pre-merge sui contratti e sulla cache
- **coda** · un messaggio in coda non sparisce piu' se l'invio va storto
- **board** · una causa sola non manda piu' N notifiche identiche
- **guscio** · la diagnosi delle notifiche si aggiorna, e Cmd+Shift+R detta

### Prestazioni
- **client** · hljs highlight deferito in streaming + split chunk dnd-kit
- **e2e** · la suite era per metà sleep — 14,5 → 6,8 min a parità di esiti
- **e2e** · via 12 attese morte su /api/ui-state/panels (10s a vuoto l'una)
- **e2e** · panels 65s -> 12s, e un test che non verificava il progetto
- **e2e** · via 15s di pause dal gate PR — e una che NON va tolta, documentata
- la status bar mostrava 59 MB su 6937 reali, e le pane nascoste non erano nascoste
- congela le pane nascoste, lo switch di tab cala del 23-28%
- **client** · taglia i render globali e le richieste ridondanti allo switch di tab
- **terminal** · coalescia le scritture xterm quando nessuno guarda
- **aura** · non disegnare le aure senza box di layout
- **chat** · instrada anche i due lettori SSE nel coalescer rAF
- **browser** · niente reflow per una pane nascosta, niente eval a schermo spento
- il rAF dell'aura si parcheggia, il terminale contiene il proprio layout
- **chat** · contieni il layout della lista messaggi + guardia sui frame a riposo
- **fps** · dimezza il duty cycle del contatore e togli il +1 dalla misura
- **cobrowse** · il replayer rrweb si parcheggia quando nessuno lo guarda
- **aura** · il ticker dell'onda va a 30fps, non al refresh del display
- **cobrowse** · il timer live segue il flusso, non solo la visibilità
- **terminale** · niente redraw per una pane senza layout — la cache di xterm non si popola
- **terminale** · coalesce i fit anche durante il resize della FINESTRA nativa
- **layout** · confine di layout sul guscio delle pane — il caret non rilayouta più tutta l'app
- **frame** · spegni i guardiani che restavano accesi senza pubblico
- **render** · il chip degli agenti si sottoscrive da solo, App non rilegge più tutto
- **memoria** · metti un tetto alle pane montate, invece di tenerle tutte per sempre
- **frame** · spegni i cicli per-pane che girano quando non li guarda nessuno
- **frame** · dichiara le zone di trascinamento al render, non con un observer su body
- **chat** · smetti di ricostruire a ogni token quello che non è cambiato
- **chat** · un token non ri-renderizza piu' tutta l'app
- **mcp** · fuori dalle chat i server che si riavviano a ogni spawn
- **history** · non spedire il duplicato che il client scarta comunque
- **chat** · i mutatori dei tool non ri-idratano la timeline intera
- **processi** · la rilevazione pollava a 4s per sempre, anche a riposo
- **chat** · gli eventi dei tool andavano a OGNI finestra, anche a chi non guarda
- **sub-agent** · la lista delle azioni era quadratica, e sette schemi WS erano morti
- **processi** · il log si legge quando c'e' qualcosa, non ogni due secondi
- **memoria** · i trascritti delle chat che nessuno guarda tornano indietro

### Sotto il cofano
- **changelog** · includi i fix 2.2 post-bump (ux + sicurezza) con EN
- test/fix(suite): unit-suite deterministica e verde (2804/0), niente hang
- **lint** · azzera i 17 warning eslint del client (0 warning, 0 errori)
- **e2e** · allinea topic-management alle label IT del ContextMenu (2.2)
- **e2e** · fix branch-nav — semina radici-sorella con parentId:null esplicito
- **changelog** · rigenera 2.2 coi fix hardening (sicurezza /media + perf hljs/dnd-kit)
- **e2e** · reload usa waitUntil:'load', non 'networkidle' (app chatty con WS/SSE)
- **e2e** · command-palette usa goToApp + open() deterministico (era 7+ fail)
- **e2e** · BOARD-01 asserisce il dropdown dispatch, non la pill rimossa
- **changelog** · rigenera 2.2 col fix sicurezza /ws + fix UX sposta-spazio/barra-Spazi
- **changelog** · rigenera con i fix UI (raggruppa da sidebar, presenza finestre + stacca gruppo)
- **e2e** · SPACE-04 verifica il ritorno a "Principale" abilitato (fix #3)
- **e2e** · SIDEBAR-WINDOWS verifica il render della sezione presenza finestre (#4a)
- **ux** · elimina il double-fire di topics:open-topic + dedup finestre-staccate
- **changelog** · rigenera con i gruppi in sidebar (IT + EN)
- **changelog** · rigenera con la sezione Finestre (IT + EN)
- **e2e** · BOARD-06 usa il toggle dispatch attuale, non la pill rimossa
- **ux** · righe di menu del board sui token condivisi + ultimi 3 popover senza clamp
- **e2e** · scroll-to-bottom ancorato al pane del SUO topic (era ordine-dipendente)
- **e2e** · grid-split rende AUTORITATIVO il pane-store (era ereditato)
- **e2e** · reopen-closed-tab — il seed deve OUT-RANKARE lo stato gia' salvato
- **e2e** · board.spec ermetica — reset del workspace in beforeEach + probe del "+" robusto
- **e2e** · tool-call-ui semina il workspace (aveva dipendenza INVERSA)
- **e2e** · resetPaneStore azzera davvero — mancavano tombstones e spaces
- Revert "test(e2e): resetPaneStore azzera davvero — mancavano tombstones e spaces"
- **pulizia** · rimuove 4 file morti del client
- **pulizia** · rimuove gli export morti (occorrenza unica nel repo)
- **deadcode** · knip era un config orfano, ora è un check che si può lanciare
- **demo** · il mock di useWebSocket non esporta più un default fantasma
- **e2e** · il seeding del pane-store passa da una primitiva sola, con retry
- **e2e** · il cleanup d'emergenza non ammazza più i browser di altri repo
- **tracker** · CCS-07 azzerava il buffer con un broadcast ancora in canna
- **e2e** · panels cercava etichette inglesi che non esistono più
- **server** · via 5 simboli morti — knip li segnalava, il grep li conferma
- **shared** · projectHash aveva 3 copie della stessa djb2, ora una sola
- **client** · via il codice morto che knip segnalava, confermato a grep
- **e2e** · la suite non era ermetica — i test si sporcavano a vicenda
- **e2e** · via 392 righe di test per funzionalità che non esistono più
- **e2e** · due guardie che non potevano fallire, più una soppressione morta
- Elimina il leak di processi zombie della shell Tauri
- Ripara l'orphan monitor dell'ai-bridge, rotto sotto Bun
- **e2e** · il seed del pane-store non poteva fallire, e seminava topic chiuse
- **e2e** · sostituisci le attese a tempo con la condizione che stavano aspettando
- **layout** · estrai l'algebra dei gruppi e testa quella, non la sua fotocopia
- **e2e** · togli gli ultimi sleep e le asserzioni che non asserivano
- **e2e** · le PERF non misuravano niente — tre metriche rotte su tre
- **e2e** · il layout interno del progetto sopravviveva al reset delle pane
- Sposta l'indirizzo del server di test in un posto solo, e con esso la suite in parallelo
- Spegni le pane di una finestra progetto in secondo piano
- Pota il test doppione e i getter che nessuno chiamava
- mai fallire quando il checkout condiviso è su un ramo dev
- **e2e** · fermati subito se il bundle del client non c'è, invece di 500 rossi finti
- **e2e** · riporta la riga del progetto nella sidebar dei test terminale
- **e2e** · rimetti verdi CHK4-01, CHK10-01 e la cattura frame cloud-session
- **mcp** · tools/list attendeva una lista senza wait_for_condition
- **sonda** · registra QUALI token di class si accendono e spengono, e su chi
- **sonda** · intercetta chi SCRIVE le classi, non chi le ha già scritte
- **landing** · "done" deve voler dire "è su main", non "è in una colonna"
- **guardia** · niente byte NUL nei sorgenti
- **e2e** · confine ermetico per file — ogni spec riparte dalla baseline
- aggiorna i lock del protocollo WS per stream:context e rimetti il (+) dove esiste
- **chat** · una sola autorità sullo scroll, non tre ref che si riparano
- **cli** · TOPICS_NO_OPEN, così il test non dirotta il browser dell'umano
- **chat** · misura il layout della chat invece di guardarlo
- **e2e** · congela il bundle e campiona finché basta, invece di sperarci
- **openspec** · proposta autonomous-credential-store — login/registrazione autonomi
- **openspec** · review — origin binding, entitlement self-signed, chat.db WAL
- **e2e** · rifiuta di girare su un bundle vecchio o a metà
- contratto WS: un registro solo in shared/, il mirror del client sparisce
- 3.3: colleghi il contratto server↔client a UNA dichiarazione, non due specchi
- 3.3: chiudi gli ultimi specchi e metti un cricchetto che ne impedisca di nuovi
- 3.4: dai alla chat un obiettivo che sopravvive alla compattazione
- **e2e** · l'obiettivo entra nell'envelope e sopravvive al reload
- **cancelli** · accendi strict sul server e fai girare le verifiche già scritte
- Leggi i modelli dal CLI installato invece che da una lista scritta a mano
- Sblocca le chat che restavano appese a caricare
- **bundle** · metti un cricchetto sotto la dimensione del bundle
- **disco** · report di cosa è sicuro cancellare, come script e non come documento
- **knip** · togli l'amnistia su scripts/ e dichiara chi chiama cosa
- **residenza** · reggi anche in mezzo agli altri, non solo da solo
- **acp** · i due test di abort aspettano il turno, non 150 millisecondi
- **openspec** · registra il giro delle misure e le leve chiuse
- **contesto** · E2E sul preavviso di COSTO e sul latch separato per motivo
- **e2e** · fail-fast in locale, cosi' un server morto non si traveste da 88 regressioni
- **legacy** · via tre isole senza consumatori, tenendo cio' che le circonda
- **stream** · la replica del timer non modella piu' un'annotazione che non esiste
- **tipi** · via i re-export che nessuno importava, e un tipo dichiarato due volte
- **e2e** · uno shard che non esegue test e' un FALLIMENTO, non una nota a pie' di pagina
- **openspec** · archivia le 5 change che sono davvero chiuse, e riversa i loro requisiti
- **sidebar** · AC-2 percorre l'anello delle TRE viste, non il ping-pong fra due
- **token** · chiudo il buco che avevo dichiarato sul numero live
- **notifiche** · cancello la pipeline `claude-event`, nata morta e mai cablata
- **macos** · arma la firma Developer ID con env APPLE_* (attiva quando i secret esistono)
- **macos** · runbook Developer ID (export cert + 6 secret GitHub) per sbloccare i banner
- **openspec** · la sezione S dice cosa e' stato fatto DAVVERO
- **e2e** · 8 rossi accusavano il codice, il server era stato ammazzato da fuori
- **e2e** · un worktree di dispatch non puo' piu' rubare la porta del checkout vero
- **e2e** · l'allarme sulla morte del server accusava un riavvio VOLUTO
- **versione** · 2.2.1 in lockstep

## 2.2.0 — 2026-07-23

### Correzioni
- perf re-parse markdown O(n^2) + stop prompt notifiche spurio su Tauri

### Sotto il cofano
- test/lint: riallinea 12 test-drift al contratto corrente + lint 0 errori

## 2.1.129 — 2026-07-23

### Correzioni
- **changelog** · reset del toggle 'Sotto il cofano' nel click handler, non in un effect (lint react-hooks/set-state-in-effect)

## 2.1.128 — 2026-07-23

### Novità
- **board** · preview di review garantita — il server promuove l'evidenza del commento di consegna
- **chat** · tool call experience — running sincronizzato all'utilizzo reale, gruppi con conteggi+highlights, durate, hljs nei card
- **dev** · hot-reload su richiesta — niente più reload a sorpresa
- **board** · apri il risultato del task come tab browser nel workspace
- **board** · file consegnati come lista scaricabile + apribili come tab
- **chat** · card tipizzate per Monitor, BashOutput, KillShell, NotebookEdit, Skill, SlashCommand, LSP + Bash in background
- **chat** · strip sticky del todo corrente sopra il composer (CHAT-TODO-01)
- **chat** · compaction del contesto visibile e persistente (CHAT-COMPACT-01)
- **chat** · indicatore di turno giocoso + scroll-anchor all'invio
- **notifications** · notifica a fine task sull'edge verso review
- **browser** · default nativo WKWebView sul desktop (fine del mirror lento by-default)
- **chat** · rendi il multi-select nella card AskUserQuestion
- **chat** · tempo coerente — rollup a ore + footer via formatDurationMs
- **chat** · tracciamento contesto — delta pre→post compaction + comando /context
- **browser** · auto-share cross-device (nativo da solo, condiviso quando un altro device guarda)
- **chat** · autocomplete degli slash custom nel composer (/vai, /commit, …)
- **browser** · pausa stream e traccia WebRTC per le pane non visibili (P3-3b)
- **sidebar** · "da quanto è l'ultimo aggiornamento" su righe chat e progetti
- **sidebar** · i sotto-agenti spawnati da una chat si annidano sotto la chat
- **chat** · strip sotto-agenti nel topic da cui partono
- **recovery** · boot-reconcile dimentica le sessioni con transcript orfano
- **changelog** · changelog per-versione — modale in-app (IT) + pagina sul sito (EN)

### Correzioni
- **board** · Rifiuta/Approva prendono la nota scritta + composer del drawer auto-grow
- **chat** · stream degli args parziali durante la generazione dell'input del tool
- **browser** · screenshot su file + path, mai base64 nel contesto
- **board** · la deep-link /task/<id> apre il drawer anche a boot freddo (corsa con l'hydrate)
- **browser** · typing echo live nel co-browse — rrweb sampling.input 'last'→'all'
- **webrtc** · reap del sidecar orfano prima di respawnare — stop all'accumulo CPU
- **browser** · localhost non-framable → DOM co-browse, non iframe bianco
- **browser** · bridge di input robusto su WKWebView — stop ai link che scappano nel browser di sistema
- **worktree-gc** · reap i branch squash-landed, non solo gli antenati
- **tauri** · il nav-guard non apre più i link del browser pane in Dia
- **chat** · la chat non perde piu' il messaggio — finalizzazione turno solida
- **chat** · niente piu' tool 'running' all'infinito quando il turno muore
- **chat** · pulizia al boot dei tool 'running' orfani (spinner infinito)
- **chat** · finalizza anche i tool 'pending' orfani (oltre a 'running')
- **chat** · finalizza i tool orfani anche nella colonna blocks (spinner infinito)
- **chat** · spiegazione sui turni interrotti + verifica sessione finita
- **layout** · split, drag e focus piu' solidi e consistenti
- **browser** · cattura input nel frame principale per il co-browse DOM (WKWebView-safe)
- **pwa** · self-heal dei bundle stantii (fine di "index non trovato")
- **chat** · il watchdog non uccide più un turno vivo (parità CLI)
- **chat** · slash /model, /effort, /reasoning su claude-code (niente più 400)
- **browser** · il pane nativo non si conta come viewer (stop al reset ogni 2s)
- **chat** · il turno foreground sopravvive al restart del server (reload-survival)
- **sidebar** · ordina i terminal Claude Code per attività reale, non createdAt
- **panes** · chiusura browser cross-device propagata live (tab non resta sulla PWA)
- **chat** · fold del riassunto di auto-compaction (gestione a livello UI)
- **panes** · anche la chiusura browser GLOBALE scrive il tombstone cross-device
- **chat** · un solo indicatore di turno (gate sull'ultimo messaggio)
- **chat** · il topic si aggiorna quando si scrive, non solo su rename/archivio
- **chat** · re-ancora lo scroll al cambio altezza del composer e fix clip shimmer
- **terminal** · l'attività ricalcolata al riavvio usa l'mtime del transcript, non ora
- **sessions** · riconcilia al boot le phase "working" orfane, niente più chat ferme un'ora
- **claude-code** · il reaper di inattività non uccide più un turno vivo
- **claude-code** · il timeout del turno è per inattività, non a muro dei 30min
- **desktop** · chiedi l'Accessibility una sola volta, non a ogni avvio
- **chat** · la chat non perde l'aggancio allo scroll durante lo streaming
- **chat** · il topic si aggiorna a fine turno, non solo su POST utente
- **chat** · lo scroll-up in streaming rilascia subito il pin (niente trappola in fondo)
- **terminal** · mostra overlay 'Sessione terminata' + Riprendi invece di pane vuota
- **terminal** · guardia eta' >10s per l'overlay 'Sessione terminata'
- **chat** · sveglia il topic quando un sotto-agente MCP termina
- **sidebar** · allinea il tempo di chat e progetti su updatedAt (coerenza)
- **sidebar** · mostra "agg. X fa" sulla riga progetto (era l'unica senza)
- **chat** · il sotto-agente sveglia la chat col risultato reale, anche via /stop
- **subagent** · il seed del prompt verifica la consegna e ri-invia se swallowed
- **subagent** · il seed verifica l'ECHO del prompt nel composer e ri-digita
- **chat** · il thread non si tronca più con radici duplicate
- **chat** · riallinea il thread della pane aperta su topic:updated
- **chat** · carica l'intero thread (limite 500) invece dei soli ultimi 100
- **chat** · il thread caricato è SEMPRE completo, niente tetto fisso
- **chat** · niente divider di compattazione duplicati che spezzano la chat
- **worktree** · reap dimentica le sessioni Claude dei topic legati (no orfani-da-reap)
- **sessions** · spegni il fantasma 'tocca a te' quando la sessione è dimenticata

### Prestazioni
- **chat** · coalescing per-frame dei delta live + clamp degli output enormi

### Sotto il cofano
- **board** · BOARD-13 — Rifiuta con nota porta la nota nel thread e il composer auto-cresce
- **chat** · fix purezza ElapsedTimer (lint) + archive openspec chat-tool-experience
- **board** · allinea BOARD-11 al link path-based e rendi BOARD-14 robusto all'ordine
- **board** · E2E 'Apri nel workspace' + allinea BOARD-11 al deep-link path-based
- **openspec** · proposta chat-claude-code-parity — la chat come rimpiazzo pieno di Claude Code CLI
- **layout** · rimuove il dead code dropZone/DropZone/DropEdge
- **openspec** · aggiunge CHAT-PERF-01 (perf streaming) ed estende le card tipizzate ai tool oggi unknown
- **browser** · proposta openspec host-nativo + co-browse cross-device, con spike motore
- **browser** · Fase 1 — decisione substrato host nativo + piano esecutivo file-level
- **browser** · registra il flip default nativo anticipato in Fase 1
- **chat** · ricerca competitor generative-UI in chat + proposta approccio (Fase 1)
- **e2e** · harness due-device + regressione chiusura browser cross-device
- **chat** · rimuove la preview dei comandi sotto il wrap azioni
- **e2e** · regressione finestra history — topic >100 msg carica la testa

## 2.1.127 — 2026-07-20

### Correzioni
- **start-prod** · settle di 10s dopo il SIGTERM di hot-reload — mai più SIGTERM al server durante l'init
- **chat** · ogni evento provider bumppa lastActivity dello stream — StaleStream non falcia più i turni tool-heavy
- **server** · handler di segnale early — un SIGTERM durante l'init non uccide più il processo con 143
- **chat** · reattach a due fasi — scan muto della coda dello store, attach live solo dal turno aperto
- **board** · elimina lo scroll-escape che nasconde il drawer TaskDetail su mobile
- **browser** · navigate MIRATO alla pane target — con gli split le pane browser navigavano in lockstep

### Sotto il cofano
- **panes** · regressione — la finestra detached non scrive MAI il pane-store condiviso

## 2.1.126 — 2026-07-20

### Correzioni
- **chat** · le chat sopravvivono a hot-reload e auto-compact — detach nel broker + reattach al boot + watchdog liveness
- **browser** · enableDomMode cavalca la prima navigazione — niente video forzato quando set_render e nav arrivano insieme
- **chat** · sweep di boot selettivo — riadotta solo i turni a metà, reap-a i figli broker idle/orfani
- **chat** · il segnale mid-turn dello sweep va catturato PRIMA del reset dei partial al boot
- **chat** · il reset dei partial al boot risparmia le sessioni con figlio vivo nel broker
- **panes** · finestra detached read-only verso il pane-store condiviso

## 2.1.125 — 2026-07-20

### Correzioni
- **browser** · createContext single-flight — la race al primo tocco orfanava il context col recorder DOM

## 2.1.124 — 2026-07-20

### Correzioni
- **browser** · il DOM mode regge late-joiner e reconnect — takeFullSnapshot su recorder vivo + bundle idempotente

## 2.1.123 — 2026-07-20

### Novità
- **browser** · il mirror DOM è nativamente interattivo — selezione testo, hover, scroll locale istantaneo

## 2.1.122 — 2026-07-20

### Correzioni
- **board** · drawer espanso full-screen se troppo stretto, due colonne senza tagli

## 2.1.121 — 2026-07-20

### Novità
- **board** · lightbox per l'evidenza di review (immagine + video) sovrafinestra
- **board** · drawer a due colonne responsive (wide desktop)
- **board** · ID del task copiabile nella card, dopo il progetto
- **board** · ID memorabile (slug) nella card E nel drawer, allineato + copiabile

### Correzioni
- **board** · drawer non più schiacciato — info scrollabile + preview modesta
- **board** · chiudere una browser-tab di un task si propaga cross-device
- **browser** · nascondi il cursore replay di rrweb in modalità DOM — niente dot che rincorre il mouse (feel nativo, non streaming)

## 2.1.120 — 2026-07-20

### Novità
- **browser** · auto-fallback a DOM quando il video WebRTC fallisce cross-device
- **browser** · sessione condivisa + DOM di default su Mac (Opzione A)
- **browser** · sposta lo switch Nativo↔Server nel menu ⋯ (non è "Condividi")
- **board** · video-evidenza di review (clip Playwright/spec-flow), non solo screenshot

### Correzioni
- **board** · ritira anche la tab stranded su /login quando manca lo screenshot
- **board** · un task in review non è mai 'working' → niente doppio input feedback
- **tauri** · ⌘R ricarica l'app anche con focus in un pane/terminale
- **board** · l'agente non propone più 'Landa e pubblica' — publish separato (protocollo #6)

## 2.1.119 — 2026-07-20

### Novità
- **board** · anteprima della consegna anche nel drawer del task — immagine intera (object-contain), click per aprirla piena
- **kanban** · review-ready previews — live preview server + screenshot evidence per task
- **browser** · protocollo canale DOM — varianti set_render/render_mode/dom_event additive (T1 stadio A)
- **browser** · canale DOM lato server — inietta rrweb on-demand, fan-out dom_event, bootstrap late-join (T1 stadio B)
- **browser** · DOM co-browse lato client — Replayer rrweb nativo, toggle DOM/video, fallback su errore video, input gated agent-lock (T1 stadio C)

### Correzioni
- **board** · includi i file untracked nella diff di review del task
- **reload** · banner su bundle bloccato, chip versione a runtime, apply SW in waiting
- **desktop** · getMediaUrl assoluto via serverHttpBase — <img> non passa dal fetch shim
- **browser** · rrweb DOM revocabile — stop recording quando nessuno guarda, niente addInitScript permanente (review commit B)
- **browser** · maschera esplicita dei campi password nel DOM stream (hardening review)
- **browser** · inietta rrweb via CDP Runtime.evaluate (esente da CSP) — la modalità DOM restava su video sui siti con Content-Security-Policy
- **board** · review parte dallo screenshot, non dal dev-server login-gated

### Sotto il cofano
- **cobrowse** · DOM streaming rrweb — browser vero non video, riusabile co-op+multi-sessione
- **cobrowse** · live-check del broker — fan-out, gate co-op, isolamento multi-sessione (7/7 verde)
- **data** · media di Topics sotto ~/.topics (legacy ~/.openclaw in fallback)
- **browser** · DOM co-browse verificato — server browser reale (bootstrap+incrementali+revoca) + e2e client (ricostruzione nativa+input); buffer dom_event pre-mount (T1 stadio D)

## 2.1.118 — 2026-07-20

### Correzioni
- **mobile** · niente split nei progetti su mobile — flatten dei gruppi in una tab-strip unica
- **shell** · Cmd+R/Reload ricarica la finestra FOCUSSATA, non sempre 'main'

### Sotto il cofano
- **mobile** · guard — un progetto collassa in una tab-strip unica su telefono

## 2.1.117 — 2026-07-20

### Novità
- **board** · anteprima della consegna sulla card — preview_image (migration 055) + thumbnail allowlist-gated

### Correzioni
- **browser** · il select-element (Cmd+Shift+E) mappa sulla superficie <video> WebRTC, non sull'<img> rimosso

### Sotto il cofano
- **browser** · allinea la suite E2E alla superficie <video> WebRTC + stato condiviso a due viewer

## 2.1.116 — 2026-07-19

### Novità
- **browser** · toggle 'Condividi sessione' sul Mac — la pane passa dalla WKWebView nativa allo stream server-side che telefono/web vedono live (stessa sessione)

## 2.1.115 — 2026-07-19

### Novità
- **statusbar** · badge 'auto' quando il dev-reload è attivo (senza popup)
- **board** · card — cluster agent in alto a dx, priorità inline, checklist in review
- **browser** · protocollo signaling WebRTC (webrtc_offer/answer/ice) su /ws/browser
- **browser** · sidecar webrtc-bridge di produzione (attach-to-target, track condivisa, keepalive)
- **browser** · broker server WebRTC — spawn lazy del sidecar + relay SDP/ICE su /ws/browser
- **browser** · render path WebRTC client — <video> shared-session, negozia su WS, fallback JPEG (opt-in)
- **browser** · WebRTC unico transport (default-ON, zero JPEG) — iframe dove frameable, video altrimenti, errore+Riprova

### Correzioni
- **browser** · il pane streaming (web/mobile) naviga su initialUrl quando il contesto server è vuoto
- **browser** · nascondi il badge 'Live' quando la pagina è in errore
- **browser** · togli la chip 'Live' e non seminare url locali morte
- **board** · de-affolla il cluster in alto a dx della card
- **browser** · keyframe WebRTC su timer wall-clock (1s) — pagine statiche non restavano nere (fame di IDR a conteggio frame)
- **browser** · negozia WebRTC su nav/url, non sul primo frame JPEG — evita spinner infinito 'Avvio sessione condivisa'
- **webrtc** · risolvi il deadlock del sidecar che wedgiava la sessione condivisa

### Sotto il cofano
- **dev** · proxy target di Vite configurabile via VITE_PROXY_TARGET
- **dev** · script build:client:watch per rebuild client gestito (Processi Topics)
- **browser** · misura tetto fps CDP screencast (90+fps, no docker WebRTC-over-CDP)
- **browser** · client CDP in Rust — screencast ack-gated a 60fps (stage 1 sidecar WebRTC)
- **browser** · transport WebRTC H.264 end-to-end (webrtc-rs+openh264, no docker) — validato
- **browser** · prova fan-out N-viewer WebRTC (stessa sessione condivisa) — validato N=2,3

## 2.1.114 — 2026-07-19

### Novità
- **board** · l'agente può proporre anche "Landa e pubblica" (merge + push/deploy)

### Prestazioni
- **browser** · pausa lo screencast headless quando il pane web è in iframe-mode

## 2.1.113 — 2026-07-19

### Novità
- **browser** · discover installed Chrome/Dia extensions for the Chromium sidecar
- **browser** · il sidecar Chromium carica le estensioni installate dell'utente (Opzione 1)
- **browser** · attiva l'engine switch lato server dietro flag TOPICS_CHROMIUM_ENGINE
- **browser** · toggle Native↔Chromium nel pane web + remount sull'engine switch
- **board** · scorpora Approva dal landing; l'agente propone "Landa su main", tu decidi

### Correzioni
- **security** · SSRF guard on framing probe + force-download untrusted browser downloads
- **browser** · drop download links whose href isn't under /media/browser/downloads/
- **dispatch** · mirror del commento anche in auto-consegna a review senza commento fresco
- **dispatch** · l'agente è obbligato a commentare a ogni consegna, niente più mirror finto

### Sotto il cofano
- **browser** · guida di attivazione drop-in dell'engine switch (parte LIVE, task 54601eeb)
- **browser** · la guida engine switch riflette steps 1-3 cablati (flag off), resta solo il LIVE

## 2.1.112 — 2026-07-19

### Novità
- **browser** · T2 — native iframe render mode for framable sites (CodePen-style)
- **board** · conteggio messaggi umani sulla card (interazioni nel thread, esclusa l'AI)

## 2.1.111 — 2026-07-19

### Novità
- **server** · broker ai-bridge default-on (opt-out), off solo su Windows
- **board** · sessione = lavoro (Passaggi + reasoning coerente con la chat), riga-modalità sul composer
- **dispatch** · a fine turno l'agent lascia sempre un commento di consegna
- **board** · orario ultimo aggiornamento sul task + colonna review ordinata per aggiornamento
- **notify** · il click sulla notifica di completamento apre il task
- **browser** · native-grade web streaming pane — responsive viewport+HiDPI, WS reconnect, console/download

### Correzioni
- **board** · nascondi il composer anche mentre scrivi nella quick-reply della card
- **board** · le colonne arrivano fino in fondo (via desktop e mobile)
- **board** · nascondi i turni umani/dispatcher dai Passaggi della sessione
- **board** · il composer del task resta sopra la tastiera su mobile

### Sotto il cofano
- **spike** · neko/WebRTC co-op transport evaluation + LAN PoC artifacts
- **spike** · neko/WebRTC co-op transport decision doc (moved from docs/, which is gitignored)

## 2.1.110 — 2026-07-19

### Correzioni
- **board** · niente tasto espandi sul drawer mobile + 'Board' compatto su phone
- **board** · nascondi il composer 'Descrivi un task' quando un task è aperto
- **board** · una navigazione fallita non azzera più l'URL seminato della tab

## 2.1.109 — 2026-07-18

### Novità
- **board** · drawer mobile = full-overlay sopra la topbar + swipe-to-close

### Correzioni
- **board** · l'output consegnato è una normale tab browser, non 'Output'

## 2.1.108 — 2026-07-18

### Novità
- **board** · header responsive + colonna Review più larga anche su mobile
- **board** · scroll-snap delle colonne a tutti i breakpoint (anche desktop)
- **board** · steering del task in corso + stato allineato al progetto + accordion spazio di lavoro

## 2.1.107 — 2026-07-18

### Novità
- **board** · nascondi sezioni vuote + menu opzioni ⋯ nel drawer

## 2.1.106 — 2026-07-18

### Novità
- **board** · Kanban mobile = carosello scroll-snap, review non più sticky

### Sotto il cofano
- **board** · accordion del drawer coerenti (Descrizione/Sottotask/Modifiche)

## 2.1.105 — 2026-07-18

### Novità
- **board** · descrizione e sottotask collassabili, Modifiche fuori dalla chat

## 2.1.104 — 2026-07-18

### Sotto il cofano
- **board** · il drawer replica il layout della card

## 2.1.103 — 2026-07-18

### Sotto il cofano
- **board** · header del drawer a una riga come la card

## 2.1.102 — 2026-07-18

### Correzioni
- **board** · il drawer del task scrolla e i chip dell'header vanno a capo

## 2.1.101 — 2026-07-18

### Novità
- **board** · il drawer del task usa UNA sola GroupLayout (una tab bar sola)

## 2.1.100 — 2026-07-18

### Correzioni
- **board** · la striscia sotto la descrizione mostra solo le schede chiuse

## 2.1.99 — 2026-07-18

### Novità
- **board** · store task-scoped per il layout browser + soft-close delle tab
- **board** · browser del task sul motore di layout reale + anteprima riapribile
- **board** · striscia browser sempre presente sotto la descrizione con + come entry point utente

### Correzioni
- **desktop** · auto-update salta i build debug (no swap del cargo run con la release)

### Sotto il cofano
- **openspec** · proponi task-browser-real-layout (tabbar browser sul motore di layout reale)
- **dispatcher** · rimuovi il segnale morto 'fuzzy' dal model-picker

## 2.1.98 — 2026-07-18

### Novità
- **browser** · registro engine per-pane — acquire/release ref-counted del sidecar (server-half dell'engine switch)
- **board** · tab browser di proprietà del task nel drawer (dietro flag)
- **board** · multi-tab per il browser del task (+ / chiudi / attivo)
- **board** · browser di proprietà del task — fork agente + label inventario
- **desktop** · auto-update silenzioso opt-in per la shell in dev locale

### Correzioni
- **board** · tab Output non più bianca su URL irraggiungibile + pagina demo
- **browser** · chiudi le pane aperte da un terminale (no più ghost)

### Sotto il cofano
- **browser** · catalogo performance del pane (subtask #4) grounded sul codice

## 2.1.97 — 2026-07-18

### Novità
- **sessions** · reaper per sessioni headless abbandonate — running→dormant senza segnale PTY
- **board** · path-based deep-links /task/<uuid> (drop ?task=slug~uuid)
- **dispatch** · gate di quiescenza — restart pianificati non tagliano turni in volo
- **ai-bridge** · daemon broker a pipe pulite con store durevole offset-addressable
- **ai-bridge** · client singleton verso il daemon (spawn/attach/write/signal/kill)
- **ai-bridge** · provider dietro flag TOPICS_AI_BRIDGE — turni via broker
- **ai-bridge** · reattach a metà turno nel provider (4 casi)
- **ai-bridge** · cablaggio reattach — reconcile, chat route, runHeadlessReattach
- **worktree** · GC periodico dei worktree — fix all'origine del pile-up
- **server** · niente auto-restart su approve; hot-reload graceful opt-in

### Correzioni
- **dispatch** · il reap su 'nothing' salta i worktree con modifiche non committate
- **tauri** · stop global ⌘-tap monitor crashing on every focus-out
- **dispatch** · coaching allegati dice la dir giusta (~/.openclaw/media, non uploads)
- **board** · deep-link ?task= affidabile + URL che riflette il drawer
- **board** · ~ separator literal nel link ?task= (niente %7E)
- **dispatch** · pavimento a sonnet nel model-picker — haiku solo giudice, mai esecutore
- **ai-bridge** · dispose() disarma l'auto-reconnect (no respawn del daemon al teardown)
- **ai-bridge** · EBADF store-write — chiudi il fd in onDead, non in kill; gitignore store dir
- **provider** · spawn la sessione nel cwd del topic, non in HOME
- **chat** · interruzione/exit puliti non sono errori (come Claude Code)
- **board** · colonna Review sticky con backdrop opaco su mobile
- **claude-code** · sessione CLI persa non è più un crash-loop del dispatch

### Prestazioni
- route per-token deltas to topic subscribers, memo Card, delta-scan localhost

### Sotto il cofano
- auto-regen hooks + graph-age in the context hint
- install hooks into shared .git/hooks (robust vs global/broken hooksPath override)
- show model once, inside the time/effort chip
- **ai-bridge** · isola TOPICS_AI_BRIDGE_SOCKET nel test-server (come il PTY)
- **prod** · source ~/.topics-server-env se presente (flag locali per-macchina, non nel repo)
- env audit Fase A: dedupe alias, rimuovi PTY bridge Node legacy, docs/ENV.md
- dead-code sweep — knip config + report, remove converters.ts & duplicate toolIcon.ts
- env audit Fase B: promuovi toggle comportamento a Settings store + UI
- void→.catch(log) sui path umani + warn throttled sui catch load-bearing
- syncWS LWW gate + claude-code per-session serial queue
- **board** · estrai il cluster TaskDetail + Card/Composer/Picker da KanbanBoardPane

## 2.1.96 — 2026-07-17

### Correzioni
- **client** · stop al loop di reload da index cacheato — reload cache-busted + cap tentativi

## 2.1.95 — 2026-07-17

### Correzioni
- **provider** · complete() non restituisce più lo stream-json grezzo come risposta

## 2.1.94 — 2026-07-17

### Correzioni
- **dispatch** · il self-restart post-landing aspetta che la coda merge si svuoti

## 2.1.93 — 2026-07-17

### Novità
- **scripts** · watch-board-tasks — watcher dei task board per sessioni Claude Code
- **tauri** · global right-⌘ tap focuses the task composer
- **dispatch** · radici della consegna — gate commit su review, reap worktree post-merge, landing area-aware

### Sotto il cofano
- Add 'watching' phase for Monitor-armed sessions + muted aura
- monitorArmed flag survives Stop + hook/repo wiring

## 2.1.92 — 2026-07-17

### Correzioni
- **dispatch** · parseTier non è più haiku-biased — match esatto, poi prima occorrenza

## 2.1.91 — 2026-07-17

### Correzioni
- **dispatch** · il reject resetta il budget tentativi (nuovo ciclo di lavoro)

## 2.1.90 — 2026-07-17

### Novità
- **board** · UN solo cap globale specificato (auto o numero), via il cap per-progetto

## 2.1.89 — 2026-07-17

### Novità
- **browser** · sidecar Chromium on-demand — backbone dell'engine switch del pane

### Correzioni
- **board** · il chevron settings è attaccato al testo 'Board generale', nudo

## 2.1.88 — 2026-07-17

### Novità
- **dispatch** · approve → merge su main + rebuild client se tocca client/
- **board** · hotkey Cmd+Shift+; per aprire il task composer
- **board** · il tap del ⌘ destro apre il task composer (sostituisce ⌘⇧;)

### Correzioni
- **board** · search e chip filtro alla STESSA altezza (h-6 esplicita)
- sticky review column con max-h-screen su mobile
- **board** · larghezze colonne kanban di nuovo FISSE su desktop (w-72/w-80)
- **board** · search a larghezza fissa (niente allargamento al focus) + dropdown globale = solo chevron

### Sotto il cofano
- Responsive design: Kanban sticky columns + mobile layout

## 2.1.87 — 2026-07-16

### Sotto il cofano
- **board** · via la pill 'agent: on/off' (duplicava il dropdown) + search alta come i chip

## 2.1.86 — 2026-07-16

### Correzioni
- **routes** · /api/system/dispatch-capacity era irraggiungibile (dead code)

## 2.1.85 — 2026-07-16

### Novità
- **board** · cap agent GLOBALE (machine-wide) + dropdown settings su ogni header

## 2.1.84 — 2026-07-16

### Novità
- **voice** · scaffolding task vocali — dialog + status bar + store (WIP)

### Correzioni
- **terminal** · crea il socket set se manca invece di perdere la connessione

### Sotto il cofano
- **tauri-browser** · handler WS nominati + removeEventListener in cleanup

## 2.1.83 — 2026-07-17

### Novità
- **board** · il composer si allunga al focus (min-h 4.5rem), non resta a 1 riga

### Correzioni
- **desktop** · la finestra non perde più la posizione a relaunch/aggiornamento — geometria in punti LOGICI + save su ExitRequested

### Sotto il cofano
- **project-icon** · resolver condiviso reattivo — una probe per path, tutte le superfici insieme

## 2.1.82 — 2026-07-17

### Correzioni
- **project-icon** · recovery via fetch→blob quando la <img> fallisce ma fetch passa

### Sotto il cofano
- **project-icon** · log [icon] con ua/referer/sec-fetch-dest per diagnosi requester

## 2.1.81 — 2026-07-17

### Novità
- **chat** · lo scroll delle chat sopravvive al reload — chiave device-local + preserve nell'hydrate

### Correzioni
- **project-icon** · purge 'none' persistito subito + TTL breve sui none non verificati

## 2.1.80 — 2026-07-17

### Novità
- **composer** · preserva cursore/selezione oltre l'hot reload — chat + board
- **project-icon** · favicon data-URI inline + fuzzy scan nomi brand

### Correzioni
- **dispatch** · al riavvio del server i task working RIPRENDONO la stessa sessione, non ripartono da zero

## 2.1.79 — 2026-07-16

### Sotto il cofano
- **project-icon** · via il monogramma — solo icona reale o zero ingombro

## 2.1.78 — 2026-07-16

### Sotto il cofano
- **board** · filtri con i picker Menu del composer, via l'opzione auto
- **sidebar** · e2e icone progetto (monogramma + favicon reale) + testid sul monogramma

## 2.1.77 — 2026-07-16

### Novità
- **board** · cap agent 'Auto' dimensionato dalle risorse macchina
- **project-icon** · monogramma deterministico per progetti senza favicon

## 2.1.76 — 2026-07-16

### Sotto il cofano
- **layout** · rimuovi dead code ProjectWindow/ProjectHeader

## 2.1.75 — 2026-07-16

### Correzioni
- **project-icon** · risoluzione favicon estesa + stop cache 'none' persistita

## 2.1.74 — 2026-07-16

### Novità
- **board** · selettore modello nel dettaglio task + header card ripulito

## 2.1.73 — 2026-07-16

### Novità
- **board** · filtri inline nella top bar (via l'imbuto)

## 2.1.72 — 2026-07-16

### Novità
- **board** · diff unificato stile GitHub su Pubblica e sui task

### Correzioni
- **dispatch** · standard auto opus-first nel classificatore modelli

## 2.1.71 — 2026-07-16

### Novità
- **board** · icona 'consegnato' + chip modello reale sui task
- **board** · controllo 'Pubblica' — push/deploy per-progetto dalla board
- **board** · standard modello per-board + anteprima commit su Pubblica

### Correzioni
- **panes** · persisti la tab Board — 'board'/'kanban' mancavano dalla whitelist sanitize
- **board** · il modello sul task risolve sempre dal topic se non pinnato

## 2.1.70 — 2026-07-16

### Correzioni
- **version** · il chip mostra la versione del CLIENT in esecuzione, non della shell

## 2.1.69 — 2026-07-16

### Correzioni
- **board** · le card non sforano piu la colonna con token lunghi

## 2.1.68 — 2026-07-16

### Correzioni
- **ci** · sana i lint client che tenevano rosso il job 'check'

## 2.1.67 — 2026-07-16

### Correzioni
- **board** · la route board settings persiste dispatchAutoMerge
- **dispatch** · auto-heal dei binding morti — un task in todo legato a un topic reaped riparte

### Sotto il cofano
- **ws** · allinea il contratto REGISTERED_INBOUND_TYPES a ui:bundle-rev

## 2.1.66 — 2026-07-16

### Novità
- **board** · auto-merge opt-in su Approva (programmatico + AI sui conflitti)

## 2.1.65 — 2026-07-16

### Correzioni
- **cmd-palette** · 'Apri Progetto' apre il picker, non onOpenProject senza path

## 2.1.64 — 2026-07-15

### Novità
- **board** · filtri Kanban + header task ridisegnato

## 2.1.62 — 2026-07-15

### Correzioni
- **desktop** · hot-reload solido — niente SW sotto Tauri + no-store sul disk-serve
- **desktop** · hot-reload deterministico su ogni launch (login-item incluso)

## 2.1.60 — 2026-07-15

### Sotto il cofano
- **git** · ignora artefatti runtime del worktree (.topics-daemon, ui-state-backups)

## 2.1.59 — 2026-07-15

### Correzioni
- **board** · togli robottino inline + include WIP task-surface (altra sessione)

## 2.1.58 — 2026-07-15

### Novità
- **board** · piano leggibile + task senza progetto girano di nuovo, senza label

## 2.1.57 — 2026-07-15

### Correzioni
- **dispatch** · niente catch-all 'generale' e niente plan-first automatico

## 2.1.55 — 2026-07-15

### Novità
- **chat** · Context Inspector come popover sul composer (era pannello laterale)
- **board** · metriche live sulle card — modello · tempo-esecuzione · token
- **dispatch** · chip 'fallito'/'da sistemare' distinti dallo stop; restart non brucia il retry budget
- **board** · toggle 'piano prima' su task esistente (PATCH planFirst)
- **dispatch** · un task lavorato ma non consegnato va in review, non 'fallito'
- **board** · tab 'Piano' nel task + descrizioni md formattate + tempo live coi secondi
- **dispatch** · ottimizzazione consumo token — MCP snella, envelope lean, retry cap 2

### Correzioni
- **board** · kanban pulito — selettore senza plumbing interno, catch-all standalone al primo livello
- **daemon** · server singleton solido — worktree isolato + porta esclusiva
- **board** · anteprima card senza markdown grezzo
- **board** · la card renderizza il markdown del commento agent (era grezzo)
- **server** · index.html con Cache-Control no-store (desktop non più stantìo)
- **board** · card senza taglio/fade + testo domanda leggibile
- **board** · moveToProject azzera lo stato di dispatch stantìo
- **dispatch** · agent catch-all trova il proprio task via topic legato, non via cwd
- **board** · nascondi la label 'senza progetto' sulle card

### Sotto il cofano
- Project selector: enrich descriptions, fix layout shift, separate Open/Create buttons

## 2.1.54 — 2026-07-14

### Novità
- **board** · workspace per-task splittabile (Stage 1) + deep-link apribile

### Correzioni
- **db** · persisti Topic.standalone (migration 044) — non era MAI salvato

## 2.1.53 — 2026-07-14

### Novità
- **dispatcher** · 'modello auto' = classificatore LLM veloce, non più default fisso

## 2.1.52 — 2026-07-14

### Novità
- **board** · tab-sessione temporanea (preview) + sessioni catch-all standalone, mai sotto un 'generale' fantasma

## 2.1.51 — 2026-07-14

### Novità
- **board** · Esc chiude il drawer, review espansa non taglia la board, link al task copiabile

### Sotto il cofano
- **e2e** · BOARD-11 — Esc chiude il drawer + copy-link deep-link

## 2.1.50 — 2026-07-14

### Sotto il cofano
- **design** · input-glass meno chiaro (bianco 3.5% dark / 35% light)

## 2.1.49 — 2026-07-14

### Correzioni
- **design** · input = vetro CHIARO, non glass-surface scuro

## 2.1.48 — 2026-07-14

### Novità
- **design** · anche la bolla input chat nel tier vetro

## 2.1.47 — 2026-07-14

### Novità
- **design** · chat topics + kanban nel tier frosted — via lo sfondo opaco, ereditano la vibrancy

## 2.1.46 — 2026-07-14

### Novità
- **dev-reload** · bundle rev — reload solo su cambio reale + freshness check alla connessione WS

### Correzioni
- **board** · drawer come fratello di layout — la kanban si stringe e scrolla, mai tagliata; card cliccata tenuta in vista

## 2.1.45 — 2026-07-14

### Correzioni
- **board** · URL assoluti verso l'opener esterno — via il 'browser topics' fantasma

### Sotto il cofano
- **links** · assolutizzazione in openExternalOnce — un punto solo per tutti i chiamanti

## 2.1.44 — 2026-07-14

### Correzioni
- **board** · anteprima chiudibile, PDF visibile (viewer non sandboxato per /api/media), consegne autoconsistenti

## 2.1.43 — 2026-07-14

### Correzioni
- **board** · tasti espandi/chiudi sempre visibili nel drawer stretto; link esterni via opener Tauri

## 2.1.42 — 2026-07-14

### Novità
- **board** · gli allegati sono l'output — anteprima a destra, click in-app

### Correzioni
- **board** · allegati agent mai zittiti + apri-sessione dalla board generale + review 32rem

## 2.1.41 — 2026-07-14

### Novità
- **board** · draft persistiti lato server — composer e risposte nel drawer

## 2.1.40 — 2026-07-14

### Correzioni
- **board** · review card a tutta larghezza, descrizione e ultima parola più leggibili

## 2.1.39 — 2026-07-14

### Correzioni
- **board** · via il pallino-priorità dallo slot fisso; target minimi per tasti e icone

## 2.1.38 — 2026-07-14

### Novità
- **board** · colonna Review larga + backoff sui turni morti all'istante

## 2.1.37 — 2026-07-14

### Novità
- **board** · mai 'senza progetto' — l'auto ricade nel catch-all 'generale'

## 2.1.36 — 2026-07-14

### Correzioni
- **board** · task senza progetto in Todo — chip ambra 'assegna un progetto per partire'

## 2.1.35 — 2026-07-14

### Correzioni
- **board** · refetch al risveglio della finestra — il ticker non conta più le ore di sleep

## 2.1.34 — 2026-07-13

### Correzioni
- **board** · i chip auto dicono DI COSA sono auto; via 'Nessun progetto' dal picker

## 2.1.33 — 2026-07-13

### Novità
- **board** · progetto 'Auto' + chip compatti + composer più largo

## 2.1.32 — 2026-07-13

### Novità
- **board** · priorità come concetto vero — coda per priorità, selettori, 'automatica' valutata dall'agent

### Correzioni
- **board** · 'Intelligenza automatica' al posto di 'Auto', via footer modello, flush cache icone v4

## 2.1.31 — 2026-07-13

### Sotto il cofano
- **ui** · niente monogramma lettera — solo favicon/standard reali o nulla

## 2.1.30 — 2026-07-13

### Novità
- **board** · task annidati a cascata illimitata + commenti agent brevi
- **ui** · ogni progetto ha sempre un'icona — favicon/manifest reale o monogramma
- **board** · step checklist dell'agent + superficie di review del task (KANBAN-08/09)
- **board** · consegna mai muta — agent → review richiede un suo commento
- **board** · feedback UI del dettaglio — StatusIcon Linear-style, identità agent neutra, loading ovunque, drawer live
- **board** · thread per step — rispondere su un sottotask ri-kicka l'agent
- **board** · step-add = assegnazione, resume bufferizzato mid-turn, edit inline, errori nel drawer
- **board** · selettore progetto nell'intestazione del task — sposta, apri, nuovo
- **board** · 'serve te' vs 'finito (AI)' + review actions nella zona domande, header arioso
- **board** · composer flottante + stop dell'agent + plan-first + sessione inline
- **board** · allegati nei commenti task — stessa pipeline della chat
- **board** · interruttore di start globale + composer con selettore progetto Menu
- **board** · storico stato nel thread, selettore stato nel drawer, effort agent (tempo+token), DnD posizionale
- **board** · anteprima live dello streaming nel drawer mentre l'agent lavora
- **board** · continuità sessione su timeout, dipendenze blocked-by, model per-task
- **board** · composer con autocomplete progetto e modello, deps UI, markdown, favicon
- **board** · task senza progetto + icona progetto sempre visibile (monogramma)

### Correzioni
- **session-tracking** · AskUserQuestion/ExitPlanMode nel tail JSONL = ambra, mai spinner
- **ui+server** · tab chat come le altre (brand provider, no icona decorativa) + favicon progetti aperti
- **board** · dispatch funzionante sui progetti reali + feedback visibile ovunque
- **board** · claim senza placeholder topic — la FK su assigned_topic_id lo vietava
- **context** · awareness block punta al worktree per i topic worktree-bound
- **ui** · niente icona sulle chat topic — brand solo sui terminali Claude Code/Codex
- **board** · question quick-reply solido (formato server-side) + utility tab in sidebar
- **board** · commento dal drawer su review agent-driven = risposta (reject+resume)
- **board** · iframe output senza allow-same-origin (sandbox bypass verso l'app)
- **ui** · bump icon cache v2->v3 — flush stale 'none' che nascondevano favicon vere
- **board** · messaggi agent senza card né titolo, edit inline senza layout shift
- **ui** · version popover non esce più dallo schermo (clamp left nel viewport)
- **sidebar** · mai PUT prima dell'idratazione — un client fresco azzerava i pin di tutti
- **ws** · stream:end schema fedele — messageId opzionale (+reason/topicId/usage)
- **sidebar** · click su un browser dentro un progetto ora focussa la SUA tab
- **chat** · soft-timeout stream 120s → 60s per feedback più rapido
- **board** · allegati filtrati sull'allowlist di /api/media in SCRITTURA
- **board+core** · resolver progetti anti-husk, ragionamento a fette nel drawer, API no-store
- **board** · il selettore progetto non collassa più il composer (WebKit)
- **board** · i sottotask non sono card (feed root-only) e mai dispatch-eligible; chip pulito su done
- **dispatch+boot** · retry budget azzerato dal drag umano in Todo; niente più vite build al boot
- **board** · drag affidabile — la card sorgente non vola più, overlay in portal
- **board** · drop mirato — pointer-first collision (colonna vuota non perde più contro le card vicine)
- **board** · padding bilanciato nel composer collassato
- **board** · anteprima streaming SUL blocco sessione, non sotto lo spinner
- **board** · topic agent nascono chiusi — niente tab auto in tabbar

### Sotto il cofano
- **board** · e2e robusti — probe dei trigger +, exact-match Approva, timeout cold-start
- **openspec** · stato kanban-agent-authoring aggiornato post fix FK + isolamento worktree
- **openspec** · stato aggiornato — nesting, question server-side, comment cap, sidebar utility
- **ui** · niente monogramma progetti — icona reale (favicon/manifest) o nulla, mai forzata
- **openspec** · anteprima live dello streaming nel delta KANBAN-09

## 2.1.29 — 2026-07-12

### Correzioni
- **browser** · broadcast nav/response su ogni page load, non solo nav client (#26)

## 2.1.28 — 2026-07-12

### Correzioni
- **browser** · il contesto ricreato riapre l'ultima pagina, non about:blank (#25)

## 2.1.27 — 2026-07-12

### Correzioni
- **web** · parity sidebar Fissati + sanitize sidebar-state + tastiera mobile (#24)

## 2.1.26 — 2026-07-12

### Correzioni
- **db** · saveSingleTopic non cancella più il mapping --resume della chat (#23)

## 2.1.25 — 2026-07-12

### Correzioni
- **browser** · niente flash dei pane nativi all'apertura di un dropdown (#22)

## 2.1.24 — 2026-07-12

### Correzioni
- **chat** · render + tool UX unificata, modello per-topic allo spawn, tracking live e pane-sync causale (#21)

## 2.1.23 — 2026-07-12

### Novità
- **chat** · selettore effort per-topic + tool MCP per guidare le chat Topics (#20)

## 2.1.22 — 2026-07-12

### Prestazioni
- **sidebar** · pane browser nativo sulla slide via Core Animation, un solo IPC (#19)

## 2.1.21 — 2026-07-11

### Sotto il cofano
- Perf deep-audit: event loop, leak, re-render, katex lazy, hardening Rust (#18)

## 2.1.20 — 2026-07-11

### Correzioni
- **updater** · suppress the toast while the VersionPopover is open (#17)

## 2.1.19 — 2026-07-11

### Sotto il cofano
- Backlog sweep: palette jump-to-message, Tauri SIGABRT firewall, dead code (#16)

## 2.1.18 — 2026-07-11

### Correzioni
- **browser** · focus hook v3 — event-driven focus-acquiring click detection (#15)

## 2.1.17 — 2026-07-11

### Correzioni
- **client** · retry del fetch topics anche su WebKit — 'Load failed' ora matcha (#14)

## 2.1.16 — 2026-07-11

### Correzioni
- **ux** · sweep live — board fantasma chiudibile, focus browser al primo click, countdown visibile (#13)

## 2.1.15 — 2026-07-11

### Correzioni
- **panes** · move-to-project scrive il tombstone — la tab spostata non resta duplicata (#12)

## 2.1.14 — 2026-07-11

### Novità
- **chat+browser** · conversation pack + nav-error nativi + fix Add-pane su client vuoto (#10)

## 2.1.13 — 2026-07-11

### Novità
- **chat+providers** · Esc interrompe lo streaming + effort-tier badge nel picker (#9)

## 2.1.12 — 2026-07-10

### Novità
- **chat+browser** · rendering parity (syntax/KaTeX/Mermaid) + chat-ux reliability + remote pane close (#8)

## 2.1.11 — 2026-07-10

### Novità
- **kanban** · task auto-dispatch — drag→todo runs a task-scoped agent, answer from the board (#7)

## 2.1.10 — 2026-07-10

### Sotto il cofano
- **release** · 3-stage tauri-release (create → build → publish) + auto-ship every merge

## 2.1.9 — 2026-07-10

### Sotto il cofano
- ship releases via scripts/ship.sh (local tag push), drop dead RELEASE_PAT branch

## 2.1.8 — 2026-07-10

### Sotto il cofano
- **auto-bump** · togli il match [skip-bump] che falsa-skippa gli squash-merge

## 2.1.7 — 2026-07-10

### Novità
- **kanban** · board generale + agent authoring, native Tauri notify/clipboard, auto-bump, de-brand login-state (#6)

## 2.1.6 — 2026-07-09

### Correzioni
- **tauri** · banner fallback via signed terminal-notifier when UN is denied
- **tauri** · gate apply_traffic_lights to macOS so Windows/Linux compile
- **lint** · clear the 18 react-hooks v7 errors so the CI check gate goes green
- **e2e** · green sidebar, command-palette, agent-management specs
- **browser,e2e** · sync url on WS connect + de-flake browser-cluster e2e
- **layout** · id fantasma non-UUID scatena storm analyze + undo evince bystander
- **browser** · riapri la tab browser pinnata di progetto dentro il progetto, con URL
- **browser** · pin di progetto riapre nel progetto con url via store origine durevole
- **sidebar** · il pin browser di progetto chiuso resta annidato nel progetto e mantiene il titolo
- **terminal** · reopen di una Claude Code dormiente riusa la sessione via revive

### Sotto il cofano
- unbreak main gate — skip node-pty's Bun postinstall + stub sidecars for cargo check
- fix Linux Chromium resolution — headed binary is at depth 3

## 2.1.5 — 2026-07-07

### Novità
- **updater** · anchor the update toast above the version chip
- **terminal** · standalone PTY bridge as a Rust sidecar (fresh-install terminals)

### Correzioni
- **tauri** · traffic lights now hide immediately when the logo menu closes
- **terminal** · sweep auto-names live Claude sessions even without a hook
- **tauri** · traffic lights reappear on logo click with a browser pane open
- **tauri** · tighten traffic-light spacing to native macOS pitch
- **pinning** · Fissa works for browser tabs — one canonical pin key for all types
- **tauri** · tighten traffic-light pitch a touch more (20→18pt)
- **pinning** · show the Fissato pin glyph on browser sidebar rows + all tabs
- **tauri** · browser_open no longer aborts on a not-yet-loaded pane
- **pinning** · align the browser sidebar pin glyph with chat/terminal rows
- **tauri** · vertically center the traffic lights on the app's 40px titlebar
- **terminal** · open shell/claude-code tabs on a fresh install
- **tauri** · deliver macOS banners via UNUserNotificationCenter
- **tauri** · surface UN authorization outcome; document macOS 26 signing requirement

## 2.1.4 — 2026-07-06

### Novità
- **aura** · speed tracks token throughput + feather the outer edge
- **ui** · unified popover foundation — Menu primitive + useDismissable + placement
- **aura** · blurred glow band along the wave (no framed corners, softer)
- **aura** · fill window-edge → wave (soft vignette), not just a band
- **layout** · 'Reimposta pannelli' collapses the standalone grid to one tabbed cell
- **layout** · add 'Disponi automaticamente' — auto-tile panes into a balanced grid
- **layout** · drop UX v2 phase 1 — relative drop zones + label-free gutters + center-merge primitive
- **layout** · drop UX v2 phase 2 — every position works on both surfaces

### Correzioni
- **sidebar** · sync browser row title with the tab via pane store
- **aura** · geometric soft-falloff (no per-frame blur) + pause only when hidden
- **aura** · smooth the haze — 16 nested contours, adaptive to aura count
- **browser** · preserve OS focus during agent act (no focus theft)
- **browser** · grace-defer native close so auto-split remount reuses the view
- **aura** · fill to square canvas edge, let host round the corner
- **aura** · kill banding — half-res, 14 layers, firmer blur
- **sidebar** · portal cursor context menus + add browser row right-click menu
- **aura** · dither the falloff — kill 8-bit gradient banding
- **sidebar** · legibility on the attention fill + unify the chat-row loader
- **aura** · smooth corners (no offset-inversion notch) + drop dither
- **layout** · 'Reimposta pannelli' from the header menu resets the standalone grid
- **layout** · 'Reimposta pannelli' re-equalises a dragged single-row standalone split
- **layout** · global 'Reimposta pannelli' flattens every surface with a split
- **aura** · scale-proportional geometry + calm corners (soft-clamp)
- **aura** · calm corners — fade the wave to 0 near each corner
- **security** · timing-safe gateway-token checks + narrow Vite allowedHosts
- **correctness** · guard autoBind crash + drop duplicate terminal-reload overlay
- **chat** · release mic on unmount, surface upload failures, OverflowMenu→Menu
- **git/editor** · confirm destructive actions, guard diff race, correct stop arg
- **modals/menus** · guard failed saves, role=dialog, measured menu geometry
- **browser** · scope download queue per pane, memoize native handle, gate debug
- **layout** · set dropEffect='move' on the PaneTabBar container dragover
- **layout** · register topic:switch pane, purge closed project/terminal panes
- **tauri** · gate self-test IPC commands to debug, drop dead dep + capability
- **tauri** · unregister live-resize observer when a detach window closes
- **diff** · render Aider blocks for extensionless files
- **chat** · abort provider on stream timeout + make finalizeStream idempotent
- **chat** · re-read Plan Mode on topic switch
- **server** · route agent thinking/thought deltas (were unreachable dead code)
- **server** · stop isStreaming() orphaning stale partial messages
- **server** · type-guard topic name + system-message content
- **client** · guard log-poll overlap and cap paused activity buffer
- **server** · swallow fire-and-forget push rejections
- **client** · register project panes in validation effect so the tab actually opens
- **client** · mic stays hot after End Call, useMobile listener leak, close-panel double-click
- **tauri** · browser_open reuse skips the navigate when already at that URL
- **client** · stream catchup no longer bleeds a prior turn's tool card into a new bubble
- **server** · owner-scope native-executor unregister (reconnect race dropped fresh registration)
- **server** · defer screencast start so a native-pane registration cancels it (phantom Chromium leak)
- **scripts** · ai-review-screenshots.sh died on its own zsh shebang (bashisms in the pair loop)
- **server** · type-guard heartbeat body (half-written session row on bad bind types)
- **server** · identity-guard the delayed SIGKILL in killRunningScript (PID reuse)
- **client** · six component bugs from the components-A sweep
- **server** · refuse Chrome-cookie decryption when sanitization empties the domain filter
- **server** · owner-scope codex per-session cleanup (overlapping turns corrupted state)
- **server** · worktree delete — prune when dir is gone, unwatch git dir, un-break queue GC
- **server** · clear the context-snapshot ring when a topic is deleted
- **server** · LRU-cap the transcript-title scan caches
- **server** · clear the 30-min message timer + detect stderr patterns on the accumulated tail
- **server** · log usage-file corruption instead of silently zeroing the day
- **client** · five hook bugs from the layout/hooks sweep
- **client** · nine Chat/Project bugs from the components-B sweep
- **perf** · statusbar tells the truth about app weight + CPU under Tauri
- **tauri** · re-anchor the window on-screen on every bring-to-front path

### Prestazioni
- **aura** · render the blurred wave via a low-res canvas (real soft blur, 60fps)
- **server+client** · kill hot-path table-scans, blocking IO and resource leaks
- **chat** · ref-stable onCopy/onTogglePin so MessageBubble memo holds while streaming
- **chat** · memo ChatPane so a stream chunk in one pane skips re-rendering idle panes

### Sotto il cofano
- **ui** · route worst-offender menus through the Menu primitive (phase 1)
- **ui** · unify sidebar + context-menu dismissal on useDismissable (phase 2)
- **ui** · unify chat pickers/mentions on useDismissable + add listbox ARIA (phase 3)
- **ui** · remove dead overlay-menu path + converge last menus (phase 4)
- **dead-code** · remove unused agent-epoch-store module + test
- **e2e** · run the real E2E suite in CI, dedup layout helpers, isolate env
- **api** · drop dead client API namespaces + their exclusive types
- **state** · dedup sync backoff, register ui-state:patch, drop dead legacy fields
- add 2026-07-06 consolidation audit (fixes applied + deferred items)
- **browser** · excise dead Electron-CDP path (~1.2k LOC)
- **api** · drop dead Kanban/Board types + demo mocks
- **e2e** · drop dead "kanban board renders" spec
- **audit** · record D1/D3/E3 closed, A1/A2/E6 deferred
- **audit** · record bug-hunt fan-out — 2 confirmed fixes, rest rejected
- **audit** · record second bug-hunt tornata — 11 confirmed fixes
- **audit** · tornata 3 in progress — 13 fixes committed, surfaces + rejections recorded
- **e2e** · drop-zones v2 spec + de-flake grid-split; role=menu on the tab context menu
- **audit** · record drop UX v2 (relative zones, center merge, stack-above) + E2E de-flake
- **layout** · align dropFeedback gutter test with the v2 idle-hairline contract
- **audit** · tornata 3 complete — c2/c4 batches close the full-surface sweep (27 bugs + drop UX v2)
- **ws** · lock ui-state:patch into the inbound registry contract
- **release** · 2.1.4

## 2.1.3 — 2026-07-04

### Novità
- **server** · SDK-passthrough control tools + shared switch/create-topic cores
- **context** · openclaw decision gate — skip control-tool blocks + log degradation
- **sidebar** · add "Reimposta pannelli" to the Topics ▾ menu
- **pane-sync** · mirror close-tombstones cross-device via ui_state
- **tabs** · consistent tab names — browser page title, unified fallbacks
- **tabs** · rename chat and browser tabs from the tab context menu
- **terminal** · auto-name Codex sessions from the rollout, Shell from cwd
- **aura** · activity-driven SVG wave replaces working-aura orbiters

### Correzioni
- **browser/tabs** · stop cross-surface browser dup + closed-tab resurrection
- **ui-state** · stop orphan-cleanup from wiping a project's own tabs on boot
- **layout** · give flattenGridRows the liveItemKeys union its group twin has
- **spaces** · gate the create-cap on LIVE space count, not raw registry size
- **server** · make move-to-project pane splice an atomic read-modify-write
- **layout** · stop split-down from wiping existing rows when source isn't materialized
- **spaces** · make cross-device space delete an absorbing latch
- **spaces** · drop deleted space's grid overlay from localStorage
- **browser** · snap pane zoom to a round ladder + single source of truth
- **browser** · harden engine recovery, click fidelity, project url + trim observe context
- **browser** · settle after act/open + warn when refs shift (action→result fidelity)
- **tauri** · concurrent proxy startup + per-window vibrancy state
- **browser** · park native pane at real size, not 1×1 (fixes unsized viewport)
- **browser** · update title/url/favicon for background (hidden) native tabs

### Prestazioni
- **terminal** · drop dead per-chunk work from the streaming path
- **session-state** · coalesce session:state frames to one commit per frame
- **browser** · cap the observe snapshot with a total-size budget

### Sotto il cofano
- **server** · control-tool unit + MCP handler + move-to-project idempotency
- **e2e** · port cloud-session-project-open header to the open_project tool/endpoint
- **openspec** · archive replace-markers-with-tools + tauri-browser-agent-parity
- remove orphaned coachmarks + dead webhooks stack
- **pane-store** · delete the dead `projects` subsystem + splitGroup action
- remove dead isElectron branches (Electron archived in v2.0.0)
- sweep confirmed dead code (barrels, dupes, unused exports)
- remove orphaned coachmarks.test.ts (useCoachmarks deleted in v-cleanup)
- **server** · remove dead /api/spaces route (no client consumers)
- **layout** · remove dead addSoloCell footgun helper
- **layout** · correct stale SplitTree header (it IS the live split renderer)
- **client** · remove dead Electron IPC surface (window.electronAPI)
- **cleanup** · drop inert Electron E2E mocks + apply live-space gate to PaneTabBar
- **layout** · cut the unwired layoutTree edit engine
- **layout** · remove the dead splitMap prop plumbing
- **layout** · dedup the drag-image pill into spawnDragGhost
- **browser** · poll in-flight guards, reap unregister, drop dead exports
- **release** · 2.1.3

## 2.1.2 — 2026-07-03

### Novità
- **ui** · git build-sha in the version popover — freshness at a glance

### Correzioni
- **panes** · open_project from a terminal tab now actually shows the project
- **tauri** · floating card rounds only the webview's BOTTOM corners
- **server** · harness markup never becomes a session title
- **tauri** · browser corners round ONLY at window corners, floating included
- **tauri-browser** · only steal tab focus on a REAL click into the pane
- **tauri** · corner-flush tolerance = window radius; flush math vs the HOSTING window
- **tauri** · clip native panes to the window during live resize
- **tauri** · persist + restore window position across displays
- **tauri** · clip the REMOTE content layer — mask subview layers too
- **build** · ESM import for execSync — the build sha was silently empty
- **server** · reflect requested headers in desktop CORS preflight

## 2.1.1 — 2026-07-03

### Novità
- **ui** · working aura v3 — animated colored inner shadow, not a border
- **ui** · non-uniform aura motion — counter-wheel + irregular breathe
- **notifications** · OS banners for terminal Claude sessions
- **context-menu** · wire terminal-tab rename, sidebar pop-out, align project menu
- **ui** · aura v4 — organic, non-repeating motion (Siri-like randomness)
- **ui** · aura v5 — real waves, born/swelling/dissolving along the edge
- **ui** · aura v7 — depth waves: the glow's reach undulates along the edge
- **ui** · aura v8 — full-perimeter depth waves
- **ui** · aura v9 — traveling waves: rotating uneven conic band + fast swells
- **dev** · bundle hot-delivery — rebuilt /public auto-reloads open windows
- **ui** · aura v11 — true perimeter orbiters + tighter, faster v10 tuning
- **ui** · aura v12 — one continuous traveling wave, no discrete dots

### Correzioni
- **sidecar** · isolate + disable the PTY bridge in standalone mode
- **journal** · disable gateway sync in standalone mode (no ConnectionRefused spam)
- **ci** · first cross-platform Tauri build — cfg-gate Reopen, drop broken Apple signing
- **ci** · NO_STRIP for linuxdeploy — the bun sidecar doesn't survive strip
- **shell** · retry the external-server probe before sidecar fallback
- **ci** · Linux ships deb+rpm — AppImage's linuxdeploy chokes on the sidecar
- **ui** · restore the aura wrapper + masked band rules eaten by the v5 rewrite
- **tauri** · modals occlude native browser panes structurally via MODAL_PANEL
- **panes** · dedup terminal tabs via a single cross-surface session locator
- **test** · durability test leaked its fetch stub into the whole bun-test process
- **panes** · reap dead terminal tabs from restored project layouts on restart
- **tauri** · match browser-pane corner radius to the host OS window radius
- **notifications** · gate banner focus-suppression on window OS focus, not just active tab
- **sidebar** · Fissa entry for terminal rows + tab-bar context menus
- **aura** · working ring only on confirmed-active phase, never on create/attach
- **tauri** · round ALL browser-pane corners to the card radius in floating splits

### Prestazioni
- **ui** · aura band disc rasterized at pane size, GPU-scaled 2.4x
- **server** · incremental transcript-title scan — read only appended bytes

### Sotto il cofano
- **db** · drift gate for the embedded-migrations manifest
- **terminal** · standalone PTY-bridge gate unit test + TOPICS_EMBEDDED alias
- **types** · React 19 RefObject over deprecated MutableRefObject
- **ws** · lock ui:bundle-updated into the inbound registry contract
- **e2e** · checklist UI verification — sidebar resize/border, focus-existing-tab, context menus, Spazi, modal-over-pane invariant

## 2.1.0 — 2026-07-02

### Novità
- **ui** · Apple-Intelligence working glow on active chats
- **layout** · 'Reimposta pannelli' — flatten splits back to first level
- **shell** · 'Reimposta pannelli' in the app menu + Electron-parity traffic lights
- **spaces** · Spazi — workspace groups for app-level tabs
- **shell** · installed-app hot-reload — disk-served /public with auto-reload
- **sidebar** · Fissati — Arc/Dia-style pinning for chats and projects
- **windows** · pop-out to real OS windows with cross-window presence
- **ui** · make the working glow actually pop — two-comet ring + breathing halo
- **terminal** · auto-name Claude Code chat tabs from the session topic
- **tauri** · self-contained release with bundled server sidecar + auto-update

### Correzioni
- **ui** · sidebar resize grab band + activity subline spacing
- **panes** · closed tabs stay closed after reload, for every pane kind
- **split** · coherent split system across every surface and group kind
- **mcp** · open_project and create_project work from terminal Claude tabs
- **sidebar** · resize drag froze the instant the pointer crossed a native browser pane
- **sidebar** · resize handle at the real sidebar edge, not x=0
- **ui** · working glow on terminal Claude panes, not just chats
- **shell** · traffic lights must never vanish — fail-safe reposition
- **status** · AskUserQuestion and ExitPlanMode read as 'your turn', not 'working'
- **sidebar** · closing a pinned chat archives it — kills the resurrection loop
- **sync** · project pane channel writes are now durable — no more dead-id tabs
- **panes** · durable per-id tombstones — closing 50+ tabs can't resurrect old ones
- **sidebar** · no resting edge line on the resize handle
- **daemon** · treat a pre-boot lock as stale even if its pid is now alive

### Prestazioni
- **ui** · idle-prefetch the ⌘K palette chunk + contain:layout on split cards

### Sotto il cofano
- **electron** · archive the Electron shell — v2 is Tauri-only
- **ws** · contract locks updated for the presence protocol
- **ws** · outbound lock — presence:windows joins the 82-type set

## 2.0.0 — 2026-07-02

### Novità
- **status** · show live Claude Code agent count in the status bar
- **porting** · Tier-1 native shell + local-serve architecture
- **porting** · CEF spike crate + confirm cef-rs builds on macOS
- **browser** · glass chrome, edge-to-edge view, inline dev controls, responsive resize mode
- **status** · version popover with auto-update box + fix refresh spinner
- **tauri** · Topics renders natively + connects to data server (Tier-1)
- **tauri** · Electron-parity window chrome — frameless titlebar, vibrancy, floating splits
- **browser** · toolbar inherits window vibrancy (cell bg transparent)
- **status** · align memory to macOS footprint (≈ Activity Monitor)
- **tauri** · window drag + on-demand traffic lights (Electron chrome parity)
- **tauri** · native browser pane (multi-webview) + dropdown occlusion + floating transparency
- **tauri** · per-region floating vibrancy (frosted cards + clear gaps)
- **tauri** · force-show traffic lights in fullscreen (no-exit-trap)
- **layout** · pure n-ary split-tree engine (layoutTree) — P2 foundation
- **tauri** · native folder picker (selectDirectory via tauri-plugin-dialog)
- **tauri** · native theme sync (set_theme — NSWindow appearance + vibrancy re-tint)
- **layout** · legacy PanelGridRow[]/GroupLayoutRow[] -> layoutTree adapters (P2)
- **layout** · tree -> legacy reverse adapters + round-trip fidelity tests (P2)
- **layout** · split controller geometry helpers — dropZone + pxToWeightDelta (P2)
- **tauri** · system tray with Show/Quit (baseline)
- **tauri** · hide-to-tray on window close (+ ⌘Q-safe quit)
- **layout** · <SplitTree> recursive renderer + <Divider> (P2, additive)
- **layout** · useSplitController hook — completes the P2 component layer
- **tauri** · View menu zoom in/out/reset (⌘=/⌘-/⌘0)
- **tauri** · Help menu — Topics on GitHub (opener)
- **layout** · splitTreeEngine setting (experimental, off) + Settings toggle
- **layout** · wire splitTreeEngine into PanelGrid (behind flag)
- **layout** · remove artificial pane-count cap + sharper split previews
- **tauri** · native completion notifications (parity)
- **tauri** · persist window size/position across launches (parity)
- **tauri** · auto-updater infrastructure (plugin + signed-release config)
- **tauri** · dev hot-reload — watch /public, reload webview (Electron parity)
- **floating-splits** · wider stacco between floating cards (2px → 6px gap)
- **terminal** · azione "Ricarica" nel menu tab per riavviare una sessione in-place
- **tauri** · native autoresizing frost cover during resize gestures
- **terminal** · overlay "Riavvio…" durante il reload (niente flash grigio)
- **terminal** · overlay "Sessione scaduta" con id/info + tasto Ricarica inline
- **tauri** · always-on-top global shortcut (Cmd/Ctrl+Alt+T) — Electron parity
- **tauri** · add View ▸ Always on Top menu item for discoverability
- **layout** · opt-in overlay sidebar — true zero-frame-drop toggle (Settings ▸ Appearance)
- **tauri** · overlay sidebar default → zero frame-drop sul toggle
- **tauri** · browser_eval_js — read-side agent primitive for native pane (no CEF)
- **tauri** · full browser chrome + real nav/state on the native pane
- **tauri** · browser console capture → real console badge on the pane
- **tauri** · browser device/responsive emulation (UA + letterbox)
- **tauri** · find-in-page match counts on the browser pane
- **tauri** · DevTools (Web Inspector) toggle on the browser pane
- **tauri** · select-element (Cmd+Shift+E) on the browser pane
- **tauri** · browser downloads → DownloadStrip on the native pane
- **tauri** · agent activity pill on the browser pane
- **tauri** · opt-in streaming browser → agent can drive the pane on Tauri
- **tauri** · native-pane agent-delegation core (transport seam + dispatch guard)
- **tauri** · native-pane agent delegation — WS wiring + client executor + e2e
- **tauri-browser** · native browser_screenshot (WKWebView takeSnapshot → base64 PNG)
- **tauri** · persist window size + round browser-pane corners + AppKit focus reclaim
- **tauri** · wire the auto-updater on Tauri (was dead despite full Rust infra)
- **browser** · controllo agente nativo sul pane Tauri (observe/act/extract)
- **browser** · Phase 2 — vision read_screen/point sul pane Tauri nativo
- **browser** · Phase 4 — scheme-guard LFI + history dropdown sul pane Tauri
- **settings** · notifyEvenWhenFocused on by default
- **layout** · wire project GroupLayout to the split-tree engine (behind flag)
- **browser** · surface `untrusted` on native-pane browser_act results
- **tauri** · set a Content-Security-Policy + add a headless browser/perf self-test
- **vibrancy** · frost the browser address bar + instant tab geometry
- **browser** · browser_upload — agent uploads a local file to a page file input
- **browser** · browser_status — real url/title/viewport/loading for the agent
- **tauri** · "Open at Login" (autostart) — Electron parity
- **tauri** · dynamic dock badge + menu-bar tray glyph from attention total
- **tauri** · clickable tray menu — jump to any topic needing you
- **browser** · async browser_eval on the native pane via callAsyncJavaScript
- **browser** · real system-browser handoff + honest native-pane op hint
- **status** · tiered session status — amber "act now" vs blue "done", legible fills, live activity feed
- **tauri** · window.open in-place navigation, per-topic cookie isolation, WKHTTPCookieStore commands
- **browser** · save/load/import login state on the Tauri native pane

### Correzioni
- **porting** · desktop server is HTTPS/WSS (trusted Armonia Local CA), not http
- **status** · agent count from real loading signals + de-dup dropdown memory
- **status** · breathing room above the system panel + drop dead row hovers
- **status** · cut the confusing/contradictory numbers (WS, Tab aperti, PC load)
- **browser** · transparent address bar at rest
- **browser** · toolbar inherits window vibrancy (no own background)
- **status** · align CPU/memory tiles, restore honest "Tab aperti" + update chip
- **status** · refresh counter resets after spin + ticks live
- **browser** · don't make the native-browser cell transparent (it blanks the view)
- **status** · label memory honestly as RSS (vs Activity Monitor footprint)
- **browser** · reap idle Chromium + arm context reaper at creation
- **browser** · single-flight ensureBrowser launch
- **tauri** · unfreeze split-out browser tabs + usable browser placeholder
- **browser** · keep split-out browser tab draggable + cleaner drag ghost
- **tauri** · remove env-gated dev eval hook (dynamic-code-eval finding)
- **tauri** · restore native vibrancy + make sidebar topbar draggable
- **tauri** · P0 stop-the-bleeding — nav-guard, ⌘W, single-instance, SSE, drag-drop, perf
- **tauri** · vibrancy renders — drop negative layer.zPosition (excluded it from behind-window blur)
- **tauri** · show project actions in the add-menu under Tauri (isElectron→isDesktop)
- **layout** · harden splitTreeEngine per adversarial review
- **tauri** · version popover shows real OS, not 'Web' (platform via UA fallback)
- **layout** · thread onEqualize into recursive SplitTree (column dbl-click-equalize)
- **tauri** · real HW-acceleration detection (was hard-coded OFF → false FPS alarm)
- **tauri** · HW-accel status without a WebGL probe (was killing vibrancy)
- **tauri** · vibrancy restored — robust isTauri gate + synchronous first paint
- **tauri** · ⌘R / ⌘⇧R reload via renderer (native menu accelerator is swallowed by WKWebView)
- **tauri** · frost tracks sidebar collapse live (was lagging → stale grey edge)
- **tauri** · rAF-track the frost (was setTimeout-debounced → lagged every resize)
- **tauri** · restore frost (revert rAF debounce) + isolated window-resize live-track
- **tauri** · track window-edge resize natively (reflow frost from AppKit's resize delivery)
- **tauri** · window-resize frost cover (native, sized each Resized step)
- **tauri** · vibrancy/chrome commands die once browser panes mount (multi-webview)
- **tauri** · pane "tutte grigie" — frost-cover non sollevato su Resized spurio
- **tauri** · tab drag ghost rendered as a file in WKWebView
- **tauri** · fit terminals AFTER revealing them, not while content-visibility:hidden
- **tauri-browser** · native-pane occlusion/perf/focus — structural, no hide-kludges
- **tauri-sidebar** · overlay-only on desktop-Tauri — kill the terminal-blank kludge
- **tauri** · round window content corners for native browser panes; keep sidebar strip
- **tauri** · dismiss FPS panel on collapse, track native pane in slide, show WebKit scrollbars
- **tauri** · ref-count terminal resize brackets; correct stale reclaim comment
- **layout** · de-stale useSplitController.close; document the engine resize floor
- **sidebar** · balance the resize bracket across a rapid collapse→expand burst
- **sidebar** · FLIP animates only on collapse/expand toggle, not on width resize
- **sidebar** · store + cancel the FLIP Play rAF (robustness, from adversarial review)
- **dnd** · WKWebView non chiude più il pane droppato su uno split
- **terminal** · DOM renderer on Tauri — @xterm/addon-canvas crashes on xterm v6
- **dnd** · WKWebView dropEffect close-bug fix + drop obsolete [dnd-debug] logs
- **browser** · sync-hide native view on dragstart + gate screencast on pane visibility
- **browser** · la barra indirizzi eredita la vibrancy
- **tauri** · browser self-occlusion freeze, floating-splits divider seam, embed-model docs
- **security** · token-gate /api/terminal/sessions/:id/send and /buffer
- **tauri** · restore the verified CSP (was nulled as an incident precaution)
- **tauri-browser** · activate a native pane's tab when you click inside it
- **browser** · React-controlled fill/type + clear/triple_click, one action source
- **browser** · per-session browser panes + don't swallow session-initiated opens
- **browser** · navigate force-opened browser panes on Tauri (initialUrl seed)
- **focus** · faster browser-pane focus-on-click + standard tab-cycle shortcuts
- **focus** · forward app shortcuts to renderer when a browser pane holds focus (Tauri)
- **vibrancy** · sync sidebar frost with the collapse/expand slide (Tauri)
- **sync** · reconnect the WS immediately on foreground so mobile re-syncs at once
- **tauri** · dock-icon reopen + persist always-on-top (Electron parity)
- **split** · let a tab drop onto a pane's inner edge that abuts a divider
- **browser** · raise agent vision budget 5→20 + reset it per navigation
- **status** · tighten the activity subline under the row name
- **notifications** · OS system banner only for actionable events, not every turn-end
- **notifications** · drop in-app toasts, OS banner on action-required OR finish
- **server** · 409 on project-name collision, 400 on switch to archived topic
- **panes** · pop-out never destroys the pane when window.open fails

### Prestazioni
- **tauri** · browser panes show a placeholder instead of streaming
- **layout** · DOM-direct divider drag in SplitTree (zero re-render, top UX)
- **tauri** · kill implicit CA animations on vibrancy reconcile (sidebar-toggle FPS)
- **tauri** · native CAAnimation for the sidebar frost (kill the 5-step follow stutter)
- **layout** · dedup drop-target state on dragover (kill laggy drop-area previews)
- **tauri** · kill sidebar-toggle jank from DOM-terminal reflow (WebKit)
- **tauri** · coalesce xterm fit() across the sidebar slide (on top of content-visibility)
- **client** · migrate WS schemas zod → zod/mini (~14KB gz off the bundle)
- **tauri** · gate browser screencast frames on pane visibility
- **sidebar** · startTransition the toggle → zero dropped frames at the click
- **tauri** · restore sidebar push-and-reclaim without the terminal-reflow freeze
- **tauri** · adaptive synchronised sidebar push + floating-splits gap match
- **tauri** · skip redundant bounds re-pushes; bound download set; harden locks
- **tauri** · only poll the VISIBLE browser pane for url/title/console
- **sidebar** · FLIP the push so the slide is 60fps with N live terminals (no snap)
- **sidebar** · round the FLIP invert delta to whole px (native-pane edge anti-jitter)
- **sidebar** · empirical layout-cost proof of the FLIP + performance contract
- **sidebar** · composited FPS verified lock-proof (FLIP 0 dropped frames vs old all-dropped)
- **sidebar** · real-WebKit verification of the FLIP layout cost (lock-proof)

### Sotto il cofano
- **porting** · resolve D1 (native CEF browser), D2 (native pty), D3 (PWA)
- **porting** · confirm cef-rs crate feasibility for D1 native browser
- **porting** · record verified local-serve architecture + Tier-1 progress
- **porting** · reclassify D2 native pty to Tier 2 (terminals stay server-served in Tier 1)
- **porting** · record CEF macOS .app-bundle blocker (dedicated session needed)
- **porting** · route openExternalOnce through the shell bridge
- **porting** · record Tier-1 core end-to-end validation (~90MB, data flowing)
- **porting** · CEF macOS spike GREEN — engine builds+runs+renders (real Chromium)
- **porting** · concrete CEF<->Tauri integration design (all APIs confirmed)
- **status** · de-dup + de-noise the status-bar panel (audit follow-up)
- **tauri-migration** · overnight autonomous loop — backlog + protocol + deadline
- **tauri** · add Tauri release pipeline (tauri-action, universal mac + win + linux)
- **layout** · P2 split-system integration guide
- **tauri** · correct the misleading .tauri-mac / vibrancy comment in index.html
- **layout** · nested-path + collapse + deep-normalize edge cases for layoutTree
- overnight migration — FINAL SUMMARY (loop ended 10:02)
- **layout** · golden geometry gate — adapters+computeRects reproduce legacy flex pixels
- **layout** · make stack-fullness tests track MAX_STACK_DEPTH (not hardcoded 4)
- **layout** · move resizeWeights into splitController + test it
- Day 2 — split engine wired into PanelGrid + reviewed
- conclusion ledger — verifiable parity done, blocked items + why
- updater + window-state infra done; remaining updater release steps
- split UX polished (DOM-direct divider, sub-stack decision)
- **tauri** · real Topics app icon (was a placeholder mark)
- **browser** · document the load-bearing RawCdpPage→Page cast + why PageLike is deferred
- **claude-tasks-sync** · clarify the poll is a correctness backstop, not a fallback
- **terminal** · extract the idempotency cache into a tested pure module
- **terminal** · record the 2026-06-28 Canvas-renderer measurement + why DOM stays
- **tauri** · verify native-pane delegation through the REAL dispatcher
- **tauri** · extract + unit-test server.ts's WS delegation-frame handler
- **tauri-browser** · headless proof of the screenshot NSImage→PNG chain
- **tauri-browser** · native-delegate round-trip over a REAL WebSocket
- **client** · add build:watch script (Tauri /public hot-reload loop)
- **tauri** · env-gated sidebar FPS self-test — measure the toggle on a real WKWebView
- **tauri** · report xterm/pane counts in the FPS self-test (heavy-case context)
- **tauri** · rAF-driven split-resize FPS probe + fit corner-demo on primary display
- **tauri** · split-resize FPS probe measures STEADY STATE (warm-up excluded)
- **tauri** · align PORTING-PLAN with shipped reality (audit 2026-06-29)
- **tauri** · correct audit's browser-pane durability claim (keep-alive ladder)
- **tauri** · §8 — deferred audit follow-ups with entry-points + required verification
- **tauri** · mark §8 poll-gating done
- **tauri** · correct useTauriBrowser capability header to match reality
- **tauri** · §8b — FLIP push live-verification checklist (headline FPS + native-pane tracking)
- **tauri** · §8b — floating-frost composes with FLIP (sidebar-width trigger preserved, lockstep)
- **tauri** · §8b — FLIP mechanism empirically verified lock-proof
- **tauri** · §8b — concrete FLIP live-verification run sequence (rebuild + FPS_SELFTEST)
- **tauri** · §7b — security config audit; csp:null is the only §7 gap + candidate CSP
- fix(dnd)+chore: close two more WKWebView dropEffect gaps; drop stale canvas comments
- **tauri** · regenerate app icons + add android/ios icon sets
- **settings** · de-flag sidebar + Tauri browser to one solid path each
- **layout** · golden-geometry gate + unify split-tree floor to 0.1
- **browser** · drop dead geometry-agnostic isOccluded/getOverlayRects
- **layout** · de-flag split-tree engine — make it the default, delete legacy
- **layout** · unify the shipped split-tree builder + make the golden gate test it
- **tauri** · focus the window before FPS/split self-tests + report minFrameMs
- green the suite — align dropFeedback + browser_act specs with shipped behavior
- **tauri** · empirical headless frame-budget probe (TOPICS_COST_SELFTEST)
- **tauri** · drop the CSP — it was unverified against terminal panes
- **porting** · correct browser agent parity 5/13 → 10/13
- **tauri** · drop the CSP again — it breaks live text rendering in WKWebView
- **desktop** · externalize index.html boot scripts to /boot.js
- **scripts** · remove orphaned one-off scripts, annotate start-electron-only.sh
- fix stale claims (AI_PROVIDER default, dev workflow), archive completed migration docs
- **openspec** · archive 3 completed changes, truth-up replace-markers tasks
- **unit** · fix stale expectations, anchor test globs, strip tests from staged server-dist
- **types** · hoist user-input wire envelopes into shared/types

## 0.1.0 — 2026-06-25

### Novità
- add server routes for activity, agents, checkpoints, journal, memory, usage, and more
- refactor layout to pane/group architecture
- enhance chat with plan mode, memory, checkpoints, and offline queue
- add sidebar panels, agents/context/journal views, usage tracking UI
- update shared components, modals, browser, terminal, and App.tsx
- add dev:server and dev:client scripts
- polish tab bar styling and panel layout
- refactor sidebar tools into dropdown menu
- improve chat resilience and instant auto-name
- resilient streaming with in-memory buffer
- add multi-row/column grid layout with VS Code-style splits
- resilient chat with draft persistence, SSE dedup, and stream catchup
- expandable PlanView with markdown and unified overflow menu
- streaming indicators in sidebar and multi-topic context tracking
- cross-group DnD, edge-drop splits, context rings, and tab polish
- AI-powered auto-naming via gateway LLM call
- wire cross-window streaming and polish sidebar resize
- fixed-width tabs and cross-group tab DnD
- migrate storage to SQLite and add abort endpoint
- per-session abort controllers and stop streaming
- sidebar Topics dropdown menu and tools panel
- terminal reconnection and session management
- DOM-level grid resize for fluid dragging
- browser isolation - a11y snapshots, cookie persistence, selector actions, context indicator
- browser isolation per topic via BrowserService + CDP
- restructure Processes sidebar — scripts API, process log pane, ports in System Status
- make keyboard shortcuts electron-aware
- show git status colors in file explorer
- split staged/unstaged in git changes, add remote management
- add project status indicators to sidebar and tab bar
- refactor browser panel to screenshot-based CDP viewer
- add message branching (edit & branch navigation)
- add Web Push Notifications
- PWA auto-update banner + service worker versioning
- show build timestamp in sidebar status bar
- refresh/update button in sidebar status bar
- mobile bottom bar + compact sidebar for tablet/mobile
- move tab bar to bottom on mobile/tablet (flex-col-reverse), keep top on desktop (lg:flex-col)
- Electron — replace BrowserView with main window, add dev mode identity
- draft panes, agent spawn cards, browser sidebar, and layout improvements
- add TLS support, dev-mode proxy, and build infrastructure
- improve PWA for mobile Safari — icons, safe areas, theme colors
- gateway WebSocket integration and server-side UI state sync
- persist terminal sessions across restarts, add mobile touch keys
- chat message queuing, retry on error, tool result streaming
- file explorer multi-select, drag-drop, batch git ops, editor UX
- sub-agent polling via JSONL, gateway streaming, process log persistence
- layout cross-tab sync, touch sidebar, empty-state UX, project layout persistence
- uniform sidebar accordions — chevron after label, file toolbar
- tab bar portal menu, floating add button, sidebar overlay layout
- redesign toast notifications — portal, compact style, expose context
- pinned active topics when project/section collapsed in sidebar
- terminal paste-image, explicit git push remote/branch, stream cleanup
- auto-open project pane when terminal cwd matches known project
- show project name badge on terminal sidebar items
- cross-device panel sync via server + WS
- render MEDIA markers inline in message content
- FileSearch arrow-key navigation and command palette entry
- always inject project awareness context + prefer HTTP streaming
- **01-02** · create API fixtures module for test data setup/teardown
- **01-01** · create dnd, scroll, and ws domain-specific helper modules
- **01-02** · create 11 page object fixtures and composition entrypoint
- **01-03** · add structural data-testid attributes to React components
- **01-03** · add infra validation spec and conventions doc
- **02-01** · add data-testid and aria-label for chat E2E test locators
- **02-01** · create SSE mock helpers and test upload fixture
- **02-04** · add message action toolbar tests with hover, copy, and pin verification
- **02-02** · rewrite core chat E2E tests with SSE mocks and ChatPage fixture
- **02-05** · add chat input feature tests and update createTopic fixture
- **03-01** · add delete confirmation dialog and system prompt/context files to modals
- **03-01** · convert sidebar drag-reorder from native HTML5 DnD to dnd-kit
- **03-02** · create TopicManagementPage fixture and extend API fixtures
- **03-02** · add topic management E2E tests with 7 passing CRUD tests
- **03-03** · add E2E tests for topic settings, folders, unread, color, and drag-reorder
- **04-01** · add command palette E2E tests covering CMD-01, CMD-02, CMD-03, CMD-06, CMD-07
- **04-02** · add file search, message search, and shortcuts modal tests
- **05-01** · add data-testid attributes to all Board components
- **05-01** · extend KanbanPage fixture and API fixtures with approval/memory helpers
- **05-02** · add kanban board E2E tests for KANBAN-01 through 05 and KANBAN-10
- **05-03** · add KANBAN-06 through 09 E2E tests with TDZ and fixture fixes
- add Playwright global setup for E2E test isolation
- **06-01** · add data-testid attributes to 8 file-related components
- **06-01** · add file explorer fixture and test scaffold with git repo setup
- **06-02** · implement FILE-01 through FILE-06 E2E tests
- **06-03** · implement FILE-07 through FILE-09 E2E tests
- **07-01** · add data-testid attributes and enhance terminal fixture + API helpers
- **07-01** · add TERM-01, TERM-02, TERM-05 terminal E2E tests
- **07-02** · add TERM-03 reconnect and TERM-04 multi-instance E2E tests
- **08-01** · add data-testid attributes and extend DashboardPage fixture
- **08-01** · add dashboard E2E tests DASH-01 through DASH-05
- **08-02** · add activity feed SSE and journal pane E2E tests (DASH-06, DASH-07)
- **09-01** · expand agent fixture with mock data and page object methods
- **09-01** · add E2E tests for AGENT-01 through AGENT-04
- **09-02** · add E2E tests for AGENT-05, AGENT-06, AGENT-07
- **10-01** · add data-testid attributes and expand context/settings fixtures
- **10-01** · add E2E tests for CTX-01 through CTX-07
- **10-02** · add settings panel E2E tests (SET-01 through SET-04)
- **11-01** · extend layout fixture with project, sidebar, and context menu helpers
- **11-01** · add layout-navigation tests for LAYOUT-01 through LAYOUT-05
- **11-02** · add LAYOUT-06 and LAYOUT-07 E2E tests
- **12-01** · add cross-feature interaction E2E tests
- **12-02** · add CROSS-02, CROSS-06, CROSS-07 cross-feature E2E tests
- **quick-260329-2cs** · isolate E2E tests on dedicated server port 3334
- isolated test server on HTTP port 3334 with seed data
- **quick-260329-evh** · fix sidebar, system, and mobile-responsive tests for isolated server
- **quick-260329-evh** · fix panels, grid-split, context-and-layout, and mobile tests
- **260329-hkn** · add WS subscriptions to AgentSpawnCard and BrowserSidebarControl
- **260329-hkn** · optimize SessionHistory polling and reduce dashboard interval
- add x-openclaw-scopes header to gateway API calls
- **14-01** · add dashboard:updated WS broadcasts to boards.ts and agent-heartbeat.ts
- **14-01** · add cron:updated WS broadcasts to cron.ts
- **16-01** · add Split Right and Split Down context menu for grid panel splitting
- **17-01** · add data-testid attributes to MessageParts.tsx tool call components
- **17-01** · add data-testid attributes to MessageContent.tsx media/attachment components
- **17-02** · extend SSE helpers with tool call and media mock functions
- **18-01** · add WS subscription to useDashboard + fix auto-refresh label
- **19-01** · add sample spec annotation to first chat test
- **19-02** · add spec-coverage.ts traceability matrix script
- **20-02** · write topics spec TOPIC-01 CRUD & Lifecycle section
- **20-01** · write chat spec CHAT-01 and CHAT-02 sections
- **20-02** · add TOPIC-02 Organization section to topics spec
- **20-01** · complete chat spec with CHAT-03 and CHAT-04 sections
- **21-01** · write kanban board behavioral spec with 35 GIVEN/WHEN/THEN scenarios
- **21-03** · write agent monitoring behavioral spec with 32 scenarios
- **21-02** · write layout behavioral spec with 36 GIVEN/WHEN/THEN scenarios
- **22-03** · add context and memory behavioral spec
- **22-02** · write terminal behavioral spec with 17 GIVEN/WHEN/THEN scenarios
- **22-02** · write dashboard behavioral spec with 26 GIVEN/WHEN/THEN scenarios
- **22-03** · add command palette and settings behavioral spec
- **22-01** · write files and git behavioral spec
- **23-02** · annotate 91 layout tests with spec requirement IDs
- **23-02** · annotate 30 file/kanban/cross-feature tests with spec IDs
- **23-01** · annotate chat, agents, topics, and sidebar tests with spec IDs
- **23-01** · annotate terminal, dashboard, commands, and context tests with spec IDs
- **23** · add missing spec annotations to 11 tests across 5 files
- **24-02** · add 10 kanban gap closure tests (KANBAN-11 to KANBAN-20)
- **24-02** · add 4 agent gap closure tests (AGENT-08 to AGENT-11)
- **24-03** · add 10 file explorer and git gap closure tests (FILE-10 to FILE-19)
- **24-03** · add 5 command palette gap closure tests and CMD-01 annotations
- **24-01** · add 8 dashboard gap closure tests with spec annotations
- **24-01** · add 5 terminal gap closure tests with spec annotations
- **openspec** · archive complete-spec-coverage — 17 specs, 35 requirements, 556 scenarios
- **26** · wire CronJobsPanel + build WebhooksPanel into sidebar toolbar
- **27-01** · add infra fixture with mock helpers for cron, webhooks, remote, system panels
- **27-02** · create browser/process fixture with mock helpers
- **27-02** · add 13 E2E tests for ScriptRunner, BrowserSidebarControl, RemoteBrowserPanel
- **files** · add Show in Finder context menu and root-level file creation
- **layout** · sync project layout from server on load with tab-sync E2E tests
- **layout** · add server-sync on load to PanelGrid (grid rows, solo topics)
- add performance spec + CLS tests + fix white flash
- add visual stability testing — screenshot diff + DOM mutation monitoring
- auto-run AI visual review after every test run
- terminal session resume on server restart
- /project slash command for chat-based project management
- crash recovery, always-on-top toggle, persistent preferences
- add Open Project folder picker from command palette
- external file drop, terminal improvements, sidebar & layout refinements
- traffic lights hover, empty dir upload, file explorer UX polish
- external file drop with folder support, toast feedback, and visual indicators
- PTY bridge daemon with Unix socket for session persistence
- traffic lights tied to Topics dropdown, viewport overlay mode
- unified tab notification badges with sidebar sort
- multi-provider AI abstraction (OpenClaw + Claude)
- **electron** · open external URLs in system browser
- **editor** · add PDF/HTML/media viewer support in both FilePane and EditorTabs
- **tabs** · tab persistence, recently closed (Cmd+Shift+T), and UI undo (Cmd+Z)
- **dnd** · allow drag-split for all pane types, not just chat/project
- **open-project** · open directory as project tab from Claude Code or sidebar
- **command-palette** · show recently closed tabs in Cmd+K
- **providers** · add claude-code CLI provider
- **terminal** · add Resume button for ended claude-code sessions
- **editor** · render raw HTML in MD preview via rehype-raw
- **terminal** · enable iOS-style touch-scroll with momentum on mobile
- **layout** · drop-between divider with widened hit-zone (#7)
- **layout** · split-down inserts row adjacent to source, not at the bottom (#8)
- **layout** · per-cell vertical sub-stack ('split-down' lands under source column) (#9)
- **layout** · tri-state focus visualization for project tabs
- **providers** · multi-provider picker + Codex/OpenAI auto-detect + diagnostics (#16)
- **providers** · cross-window picker sync, tool-call rows, codex hardening
- **messages** · chronological content-blocks timeline + provider history
- **db** · add projects + worktrees tables, topics.worktree_id FK (016-018)
- **types** · add Project + Worktree types and naming generator
- **services** · ProjectStore, WorktreeStore, WorktreeManager + AppContext wiring
- **routes** · /api/projects + /api/worktrees with WS broadcasts
- **topics** · bind worktree_id at create/update + cwd resolution
- **git-watcher** · support git worktrees + optional worktreeId broadcast
- **client** · Project + Worktree types, API client, useProjects/useWorktrees hooks
- **modals** · worktree picker in New Topic + read-only worktree section in Topic Settings
- **types** · WSProjectMessage + WSWorktreeMessage discriminated union
- **daemon** · Phase B — singleton lock + state file + control HTTP + LaunchAgent IPC
- **topics** · Phase C — initial message queue (TOPIC-IM-01)
- **machines** · Phase D — multi-machine domain + heartbeat ticker
- **updater** · Phase E — electron-updater + sticky "Restart to Update" toast
- **ux** · Phase F — no-flash boot 3rd layer + scoped notifications + caffeinate
- **design** · Phase G — 3-layer token system + window chrome polish + animation set
- **cli** · Phase H — minimal `topics` CLI binary
- **polish** · close out deferred items from Phase A→H
- **client** · Things3-style pending-action countdown for soft-destructive ops
- **client** · context ring in chat input, global ⌘1-9 across all tabs, claude-code model selector
- **providers** · persist claude-code session id for --resume + codex history continuity
- **panes** · inline countdown ring on tab/sidebar — drop the bottom-right toast
- **panes** · extend countdown to terminal/browser sidebar; skip read-only tabs; remove redundant 'Open as project' icon
- **30-01** · add Topic.browserState type + remove 19 orphan browser IPC handlers
- **30-01** · browser-state-store pure module + bun:test coverage
- **30-01** · BrowserService persistence + runtime Chromium path + explicit targetId Map
- **30-02** · WS protocol envelope + /ws/browser/:contextId upgrade handler
- **30-02** · real CDP screencast + Playwright dispatchInput in BrowserService
- **30-02** · WS-first useRemoteBrowser + connection indicator + click ripple
- **30-03** · add browser tool definitions + Moondream client + handler skeleton
- **30-03** · implement BrowserService observe/annotate helpers + handler bodies + WS broadcast registry
- **30-03** · expose 6 browser agent tool endpoints under /api/browsers/:id/agent/*
- **30-03** · KILL OpenClaw browser bridge -- remove browserTargetIdCache + isolation injection from topics.ts
- **30-04** · provider tool format adapters + browser_* dispatcher
- **30-04** · forward browserTools through claude + openai providers
- **30-04** · wire browser_* dispatcher into topics.ts onToolStart
- **30-04** · take_control + agent overlay + URL history + localhost iframe
- **30-04** · SelectElementOverlay backend + chat:insert-text bridge
- **30-04** · /browser slash command + sidebar tab card + listener
- **30-05** · add Phase 30 perf spec section + perf-baseline.json
- **30-05** · fill BrowserProcessPageV2 fixture body + 5 helpers
- **30.1-01** · expose browserNative IPC bridge in Electron preload
- **30.1-01** · add BrowserNativeManager + 8 IPC handlers in Electron main
- **30.1-01** · server CDP probe + browser-cdp-dispatcher
- **30.1-01** · wire CDP dispatcher into tool handler + REST endpoints
- **30.1-01** · client-side useNativeBrowser hook + Electron render branch
- **30.1-polish** · DevTools toggle button + Cmd+Opt+I shortcut for native browser
- **30.1-overlay** · transparent BrowserWindow for menus above WebContentsView
- **notifications** · topic completion toast + native desktop alerts
- **panes** · top-level "split right/down" works with a single tab
- **panes** · keep-alive ladder for top-level (StandaloneChatGroup)
- **history** · buildProviderHistory helper — DB as conversation source of truth
- **30.1-polish** · Chrome-parity UX (A.1-A.5 + B.1-B.2)
- **openclaw** · forward conversation history so the gateway can rehydrate
- **30.1-polish** · permissions + downloads + select-element + reflow (C+D+E)
- **panes** · pulse terminal tabs while their pty is producing output
- **agents** · per-tool detail rendering + sub-agent visibility
- **context** · canonical envelope types + provider strategy registry
- **context** · assembleTopicContext + 27 unit tests
- **context** · adaptEnvelope + composeSystemMessages + regression test
- **context** · in-memory snapshot ring (5 envelopes per topic)
- **context** · preview & snapshots endpoints
- **client** · canonical envelope inspector view
- **chat** · unified composer button with smart stop/queue/send toggle
- **chat** · ask-user-tool — pause stream, show form, resume on submit
- **ws** · Zod validation for /ws/browser/:contextId protocol — WS-01 partial
- **schemas** · Zod schema for ToolCallDetail union — NORM-01 foundation
- **ws** · Zod validation for /ws main channel inbound — WS-01 extension
- **chat** · wire parseToolCallDetail at renderer boundary — NORM-01 live
- **ws** · welcome/hello handshake with version + capabilities — WS-02
- **db** · sanitize ToolCallDetail at hydration boundary — NORM-01 complete
- **agents** · explicit FSM module for agent sessions + profiles — AGENT-01 foundation
- **v3** · WS-04 contract test + AGENT-FSM adoption at heartbeat checker
- **agents** · extend FSM adoption to profile updates — AGENT-01 complete
- **ws** · outbound emit-side Zod validation registry — WS-01 outbound
- **ws** · expand outbound registry to 37 types — domain broadcast coverage
- **ws** · outbound registry FULL coverage — 87 types, WS-01 complete
- **v3** · outbound 100% + client inbound + AGENT-02 epoch + AGENT-04 NaN fix
- **claude-code** · topics-app MCP server bridges open_browser_pane to CLI
- **activity** · expose /api/activity/log query endpoint
- **chat** · /project slash command — create / open / info
- **electron** · global keyboard shortcut for Always-on-Top
- **notifications** · cover all tab types + fix dead chat-notif path
- **master-topic** · Agent Teams Master mode + kanban jump-to-tab
- **browser** · bidirectional chat↔browser focus + pre-shift on tab close
- **claude-sessions** · canonical lifecycle tracker for Claude Code sessions
- **claude-sessions** · live phase indicator on chat tabs
- **master** · rename ARCHIVIA→COMPLETA + surface Claude Code terminals in Master
- **loading** · aggregate streaming signal onto project tab + sidebar row
- **tabs** · roll child loading + notifications up to the project tab
- **tabs** · loading spinners for browser + agent tabs, rolled up to project
- **notifications** · wire Claude session states into the badge system
- **server** · central pty activity tracking for terminal/claude-code sessions
- **mcp** · Phase-1 CLI bridge tools — processes & tasks, project-scoped
- **master** · pure parser for the ## Next proposal contract
- **master** · ingest endpoint — proposals become persistent kanban cards
- **master** · kanban proposal cards + ingest trigger on reply end
- **ui** · terminal→browser pane, deferred terminal close, cool palette pass
- **status** · Claude session phase tracking + Electron tray
- **processes** · surface Claude-launched dev servers in Processes panel
- **master** · terminal buffer scrape for ## Next (subscription-safe ingest)
- **master** · terminal-Master wiring — role prompt + buffer-scrape ingest
- **master** · session control — read/write/close MCP tools + live PTY test
- **desktop** · cross-platform packaging + in-app auto-update
- **master** · free periodic attention monitor (model-free ping)
- **master** · surface master:digest as a toast + monitor API
- **master** · monitor on/off toggle next to the sidebar Master button
- **landing** · Aurora OS promo site for topics.armonia.io
- **landing** · faithful real-app hero, richer texture, SVG icons, OS-first download, no em dashes
- **landing** · use the real app UI screenshot + GitHub icon + fix OS hint
- **landing** · interactive React demo replaces the screenshot
- **landing** · realistic app demo — faithful dark IDE chrome, generic data
- **status** · unify tab/sidebar/project notifications + loading into one model
- **landing** · hero uses the REAL app components (mock data)
- **landing** · hero demo IS the real app (mock backend, generic data)
- **landing** · feature Claude Code sessions + 2×2 split, fix NaNd build chip
- **landing** · hero shows TWO projects open at once (the multi-project figata)
- **landing** · 3 projects open, no git tab, processes visible, one done
- **selection** · one neutral "selected" surface for tab bar + sidebar
- **sidebar** · light the active inner tab of a focused project, not just the folder
- **master** · pimp the Master pane — identity + starter prompts + proposals
- **board** · pure recommendation + autopilot engine for the Agents Board
- **master** · bindable auto-pilot via Claude Code /loop
- **landing** · hero mockup shows 3 open projects + browser preview
- **landing** · render hero app at a larger logical viewport (bigger-screen feel)
- **landing** · restore hover straighten on hero, minus the zoom
- **board** · Agents Board section — status + preview + action + Autopilot
- **sidebar+tabs** · card rows, split mini-map, project-tab parity, icon allowlist
- **landing** · refresh demo to latest board/Master/tab design + fix terminal logo
- **quick-260606-1uk** · Settings showBoard/showMaster + total Board/Master opt-out
- **quick-260606-1uk** · header reorg — drop icons + SidebarControls, move into Topics ▾
- **quick-260606-1uk** · inline live search next to Topics ▾
- **grid** · double-click a divider to equalize the split (1/n)
- **electron** · keep traffic lights visible in full-screen
- **electron** · opt into macOS notch safe-area
- **ui** · frosted-glass popovers + GridLoader working-indicator
- **sync** · cross-device project tab identity via ui_state + additive union hydration
- **sessions** · track topic-less terminal Claude sessions + pty-idle reaper/revive
- **notifications** · native OS banners + pty-finished safety net
- **landing** · ghost-cursor demo session + gap-free mascot + page refresh
- **panes** · unified add-tab menus, Claude/Codex agent picker, sidebar actions
- **header** · icon-only Search twin of the + button; New… palette moves to ⌘N
- **updater** · self-managed mac auto-update for unsigned builds
- **panes** · ⇧⌘T reopen-closed-tab, ⌘K history unification, fix reopen swap
- **scripts** · signed Topics Host launcher to anchor macOS TCC for computer-use
- **landing** · tease the demo above the fold, refined type, fix 'for you' badge
- **scripts** · Topics Host self-requests Screen Recording + Accessibility (TCC)
- **cloud** · cloud sessions open & nest into Topics projects
- **cloud** · open any cloud session as a first-class interactive chat
- **browser** · split beside chat on session-open, reuse if open, tab cue
- **cloud** · conversational project placement + cloud identity + hardening
- **cloud** · cloud cue in ⌘K + sessionKey shape guard on adopt
- **layout** · split a project tab into a single column (cellStacks), not a full-width row
- **layout** · floating-splits — desktop-only detached rounded panels
- **layout** · floating-splits — transparent window so gaps show the real desktop
- **layout** · per-region native vibrancy — frosted panels + clear-desktop gaps
- **layout** · live vibrancy tracking during divider resize
- **ws** · per-topic delta subscription — server scaffolding (P6, step 1/3)
- **browser** · import_chrome — seed the native pane from the user's real Chrome logins
- **layout** · weight project cells by internal splits on equalize
- **agent-control** · move_session_to_project MCP tool + move-to-project endpoint
- **signals** · blue "awaiting feedback" tab/row for stopped chats
- **browser** · expose pane observe/act via MCP + persist the CDP target map
- **signals** · extend awaiting-feedback blue to terminal + project tabs
- **signals** · awaiting-feedback = solid electric-blue tab background
- **browser** · drive the pane from a terminal session, not just a chat topic
- **browser** · vendor Jarvis ref-based snapshot/diff engine + ops surface
- **browser** · unify agent tool surface to Jarvis parity (snapshot/diff + full interaction)
- **browser** · add browser_read_screen (vision->text via Moondream)
- **browser** · login sharing — browser_save_state/load_state (Jarvis interop)
- **browser** · block file://chrome:// for agent navigation (browser_open)
- **orchestrator** · MCP tools for a Claude session to spawn & drive sub-agents
- **browser** · non-shifting agent-activity pill with live action description
- **tools** · migrate claude-code topic/project control from markers to MCP tools
- **browser** · close the browser pane when the page calls window.close()
- **tools** · wire codex onto topics MCP + make topic/project/browser prompts tool-only
- **perf** · live FPS history + PC/Topics perf diagnostics in status bar
- **browser** · dev toolbar — pretty URL, zoom, device, quick console, history menu
- **browser** · render ⌘K above the native browser via an overlay-host window
- **ui** · unified popover design-system + responsive browser address bar
- **splits** · auto-rebalance the outer grid when an inner project split changes
- **splits** · auto-equalize project-internal splits + weighted vertical balance
- **perf** · real total app memory + CPU in status bar (not just server RSS)
- **porting** · Tier-1 Tauri spike + low-footprint porting plan

### Correzioni
- remove unused variable warnings for production build
- UI polish — sidebar streaming stop, message layout, system status
- SW network-first strategy to prevent stale module errors on refresh
- eliminate skeleton flash with synchronous cache init
- use Playwright ariaSnapshot() instead of deprecated accessibility API
- ports always visible, no sub-accordion for scripts, tab opens only on running click
- show active ports in Processes sidebar section
- per-process ports, persist script state across server restarts
- remove loading spinner from ScriptRunner
- fetch scripts and running state together to avoid idle flash
- remove Suspense spinners from Files and Tasks sections
- eagerly import FileExplorer and TaskBoard in sidebar
- show minimal spinner in ScriptRunner while loading
- improve scrollbar behavior and simplify kbd styling
- swap time and archive button on hover in topic items
- handle detached HEAD state in git status and branch list
- improve script stop reliability and zombie detection
- improve streaming performance and markdown rendering
- wire editMessage/switchBranch through App and PanelGrid
- TS errors for production build, rebuild public/
- prevent horizontal overflow on mobile chat
- chat input overflow on mobile, prevent horizontal scroll
- responsive tabs on mobile, prevent overflow/clipping
- force cache clear + hard reload on refresh button
- move refresh button next to build timestamp, fix nested button
- allow horizontal scroll on tab bar (mobile touch), remove global overflow-x-hidden
- textarea clipping at tablet/medium widths
- add min-w-0 + overflow-hidden at all flex levels to prevent content overflow on iPad/tablet
- inline code and long paths overflow in message bubbles
- force max-width calc(100vw) on message bubbles mobile + overflow-hidden on message list
- message bubble max-width uses calc(100vw - 5rem) on mobile to account for sidebar
- force overflow-x hidden on html/body/root, constrain all child widths
- tab bar overflow-visible → overflow-x-auto, tabs scroll without pushing content wider
- add min-w-0 to ProjectWindow root flex container
- add min-w-0 to StandaloneChatGroup + GroupLayout containers — fixes mobile overflow
- move safe-area-inset-bottom from form to ChatPane container, remove extra line under textarea
- disable pinch-to-zoom on mobile (user-scalable=no, maximum-scale=1)
- remove safe-area padding from ChatPane, set dark background on html/body to prevent white flash on overscroll
- force 100dvh + maxHeight on root container for iOS PWA viewport
- lock html/body/#root to 100dvh + overflow:hidden — prevent page scroll on iOS PWA
- use fixed inset-0 instead of h-screen/100dvh — fixes iPad PWA dead space below textarea (also fixed duplicate style prop override)
- inline style position:fixed + bump CACHE_VERSION to 3 to force PWA update
- add min-h-0 to ChatPane, change PanelGrid to overflow-hidden — prevent content from exceeding viewport height on iPad
- use safe-area-inset on fixed container edges — iPad PWA safe area fix
- revert to inset:0, remove viewport-fit=cover — eliminate safe area gaps on iPad
- compact sidebar header on mobile — smaller buttons (w-8), shorter header (h-11), consistent font size
- normalize mobile sizes to match desktop — remove all oversized mobile-only padding, buttons, margins
- compact sidebar items — h-11/44px → h-8/32px, text-13px → text-12px on mobile
- normalize ALL remaining mobile-oversized elements — buttons, icons, padding unified with desktop sizes
- compact project sidebar — file items 44px→28px, section headers h-10→h-8, close button w-9→w-7
- add 70px left padding to sidebar header for macOS traffic lights (Electron frameless window)
- change status-bar-style from black-translucent to default — keeps system bar separate from app content on iPad
- try black status-bar-style for proper iPad safe area separation
- restore viewport-fit=cover + black-translucent, use safe-area-inset-top to push content below iPad system bar
- revert tab bar to top position always — ensures header visible under iPad system bar for projects
- always show top bar even when no tabs open — empty state with header + sidebar toggle
- uniform tab sizes (minWidth 120px), normalize tab bar button sizes
- hook resilience — agent cache, topic fetch timeout, WS cleanup
- SSE tool call status — send tool_result and contentOffset inline
- terminal WebSocket auto-reconnect on HMR/server restart
- **02** · fix SSE route pattern regression from parallel worktree merge
- **03** · preserve treeitem role and remove aria-disabled from dnd-kit sortable attributes
- **03-04** · fix renderLevel root-level sort and add visual DOM order assertion to TOPIC-12
- **03-04** · rewrite TOPIC-11 test to use context menu color UI instead of API bypass
- **03** · fix failing E2E tests — fixture roles, WS intercept, drag scroll
- **05** · fix KANBAN-03 cross-column move test — use API move + reload verification
- remove duplicate globalSetup in playwright.config.ts + cleanup worktrees
- **02-06** · fix SSE helper route pattern from **/chat/** to **/api/chat
- **02** · correct SSE route pattern to **/api/chat/* for session key paths
- **02** · dual SSE+history mock for chat tests — root cause: history wipe
- **13** · fix 4 failing chat E2E tests and harden test infrastructure
- **15-01** · resolve CommandPalette projectPath for project panes
- **15-03** · stabilize E2E tests — fix wrong ports, seed test data, fix history mocks
- **16** · remove topics-only guard from split handlers — allow any pane type
- **16** · enable drag-to-split for all top-level pane types
- restore tab drag-reorder in split grid layout
- resolve pane ID collisions, O(n²) group sync, and stale callback refs
- resolve PanelGrid and GroupLayout robustness issues
- resolve state architecture issues in layout system
- **18-02** · fix context toggle race, budget bar NaN, and file search regex crash
- **18-03** · fix BreadcrumbNav cache, EditorTabs race, ScriptRunner closure, verify SessionHistory filter
- skip no-op tab reorder when dropped at same position
- grid split edge cases — guard non-topic splits, add unsolo, enforce limits
- enforce grid split limits + add comprehensive layout edge case E2E tests
- **24** · fix 4 failing gap closure tests (DASH-08, DASH-12, FILE-11)
- **openspec** · convert agents spec to valid OpenSpec format
- **openspec** · convert chat spec to valid OpenSpec format
- **openspec** · convert topics spec to valid OpenSpec format
- **openspec** · convert context and commands specs to valid OpenSpec format
- **openspec** · convert files spec to valid OpenSpec format
- **openspec** · convert kanban spec to valid OpenSpec format
- **openspec** · update coverage script regex for new heading format
- **openspec** · convert terminal spec to valid OpenSpec format
- **openspec** · convert layout spec to valid OpenSpec format
- **openspec** · convert dashboard spec to valid OpenSpec format
- **openspec** · convert all specs to valid OpenSpec format and update coverage regex
- **25-01** · EditorTabs abort cleanup, App.tsx validation guard and ref sync
- **25-01** · PanelGrid resize uses data-attribute selectors instead of sibling navigation
- **28** · correct spec annotation IDs for coverage tracking
- **chat** · improve stream reliability with timeout, error propagation, and stale cleanup
- **chat** · unblock tool call events for HTTP fallback sessions
- **gateway** · auto-sync token, circuit breaker, real-time status broadcast
- **gateway** · add full operator scopes, clean up debug logging
- **gateway** · use webchat client ID, register handler before sendChat
- **chat** · re-enable WS chat path for tool call visibility
- **chat** · skip message:new WS broadcast for own SSE sessions
- **chat** · use HTTP for chat, WS only for tool events (hybrid approach)
- **chat** · always register WS tool handler in HTTP path
- **chat** · enable WS path + always register tool handler
- **chat** · strip internal markers before broadcasting in WS path
- **chat** · tighten topic auto-switch rules to prevent false positives
- adapt performance test selectors to Topics HTML
- eliminate flash/flicker on load — inline critical CSS + localStorage pre-render
- resolve visual stability bugs — topic switch, page load, sidebar toggle
- AI review delegates to OpenClaw instead of direct API calls
- robust Chromium cleanup — teardown kills by user-data-dir, setup has signal handlers for crash
- gateway health check uses GET / instead of session_status
- allow project tabs to split alongside via DnD and context menu
- pass terminal type through project pane pipeline
- sidebar tab-sync — only show items with open tabs
- persist project tab sync in sidebar across reloads
- suppress repeated git/status 400 for non-git paths
- return 200 for non-git paths in git/status API
- show project terminals under their project in sidebar
- match terminals to most specific project path
- show all project topics when project tab is open
- show all project children when project tab is open
- merge callback + persisted panes for project sidebar sync
- always focus project tab when clicking project in sidebar
- prevent tab reorder from triggering grid-level edge splits
- split pane guards and dropdown positioning
- auto-sync active terminals as project sub-tabs
- prevent file drop from navigating away in Electron
- prevent background windows from overriding shared terminal size
- terminal touch detection and toolbar types
- tab DnD cross-group indicator and stale edge split zone
- prevent topic tabs from being dropped during HMR/page reload
- **electron** · prevent multiple instances via single-instance lock
- **electron** · exec Electron binary directly for launchd parentage
- **quick-260410-f5b** · only pass sidebar toggle to top-left panel
- **quick-260410-f5b** · reorder JSX so toggle button wins Electron drag region
- **quick-260410-f5b** · reorder tabbar/toggle JSX in 6 header branches
- **quick-260410-f5b** · symmetric tab padding when no sidebar overlay
- **notifications** · detect session completion via active→idle transition
- **topics** · system-message endpoint now increments unread count
- **project-window** · guard against transient empty topicIds wiping chat tabs
- **undo** · move reopen-closed-tab listener after callback definition
- **project-window** · don't persist empty openChatTopicIds before initial sync
- **dnd** · allow terminal/browser/session-viewer tabs to split via context menu
- **topics** · add updateUnreadCount to all stream:end paths
- **project-window** · suppress persistence until chat sync completes
- **terminal** · open links via shell.openExternal in Electron
- **tabs** · anchor pane context menu to tab position and portal it
- **editor** · resolve relative image paths in MD preview
- **editor** · MD preview images render GitHub-style + allow sibling media
- **pane-store** · close audit-found correctness gaps in layout reducer (#2)
- **terminal** · clickable wrapped URLs + restore GUI session for `open`
- **layout** · split bugs — stale focus highlight + collapsed split-down row (#3)
- **layout** · wire groupIsFocused on GroupLayout's PaneTabBar (#4)
- **layout** · preserve grid layout across reload (race with pane hydrate) (#6)
- **layout** · hoist split-substack hooks above empty-state early return (#10)
- **layout** · split-down survives reload (close persistence race + sync closure bug) (#11)
- **layout** · drag-drop reliability + structural cleanup (#12)
- **build** · drop unused isNativeApp + align popClosedTab return type
- **panels** · register pane entity in store before pushing into openPanels
- **layout** · click on pane content focuses its group
- **panels** · preserve focused tab across reload + click-to-focus in standalone group
- **layout** · forgiving split-drop + pre-hydrate focus guard
- **layout** · always preventDefault on tab dragover so split drop fires
- **persistence** · include activeChatTopicId in project save effect deps
- **layout** · dim project group focus ring when project isn't App-focused
- **panels** · cmd+W closes focused inner sub-tab before App-level pane
- **panels** · scope ⌘1-9 sub-tab shortcut to the App-focused group only
- **panels** · reopen-closed for project panes + recent projects in cmd+K
- **panels** · tombstone closed terminal sessions so reload can't resurrect them
- **server** · solid PTY-bridge lifecycle (single-instance, ack, watchdog)
- **server** · don't keep claude-code sessions that fail to launch as 'dormant'
- **panels** · top-bar utility tabs no longer leak as 'Topic not found' inside projects
- **panels** · App-level draft creation no longer absorbed by focused project
- **sync** · cross-window topic+message sync, device-local drafts
- post-merge rebuild storm + accidental ui_state wipe
- **server** · boot-time cleanup of orphan topic refs in ui_state
- **client** · break Effect 7 ↔ HYDRATE ping-pong with PURGE_ORPHAN_PANE
- **server** · augment PATH and allocate PTY for /api/scripts/run
- **server** · set npm_config_yes for spawned scripts
- **client** · register project pane in store before opening (Open as project)
- **providers** · recompute default when openclaw gateway is offline
- **electron** · always open link clicks in the system browser
- **client** · land App-level panes in group:default by default (cmd+K focus snap-back)
- **client** · always write project layout to localStorage, gate only server PUT
- **server** · atomic saveSingleTopic, FK CASCADE on claude_code_sessions, server-validated /chat/abort wipe
- **chat** · clear tool spinners — dedup cumulative tool_use snapshots from claude-code provider
- **browser-service** · auto-discover Chromium when bundled path missing
- **30.1-polish** · hide WebContentsView when DOM overlay is shown
- **electron** · force "+" tab button clickable in drag region
- **panes** · project tabs/terminals actually close after the soft countdown
- **30.1-overlay** · theme matching + position alignment
- **panes** · keep-alive panes + history-fetch dedup so tab switch doesn't reload
- **30.1-devtools** · dock DevTools inside Topics window by default
- **30.1-lifecycle** · cleanup orphan WebContentsView + robust split layout
- **panes** · keep-alive uses stableKey + always renders active pane
- **30.1-dnd** · persist WebContentsView across React DnD remount
- **30.1-dnd** · hide WebContentsView during global drag operations
- **30.1-persist** · persist browser pane in store so it survives reload
- **providers** · claude before openclaw — drop the openclaw default fallback
- **chat** · rebuild provider history from the DB, not the client POST body
- **claude-code** · replay DB history when --resume is forced to wipe a session
- **30.1-e2e** · browser-* suite green — DATA_DIR isolation + close race
- **panes** · keep-alive hides browser WebContentsView reliably
- **panes** · re-measure browser bounds on transitionend (split / reflow)
- **browser** · three concrete bugs around split, sidebar label, close
- **browser** · three more sync bugs around split, sidebar, reload
- **panes** · restore icon polish in <PaneAddMenu> — mobile size + per-pane accent
- **panes** · revert per-pane colour tint in <PaneAddMenuItems>
- **panes** · curated item order in <PaneAddMenu> matches pre-unification
- **panes** · brand-tint every menu icon + unify trigger across all 3 callsites
- **panes** · brand-tint Electron overlay menu to match web portal
- **stream** · resilient timeout — survive long sub-agent waits, recover after silence
- **claude-code** · real-time onToolResult — process user events with tool_result blocks
- **electron** · make updates fully opt-in (no surprise downloads/installs)
- **refresh** · kill three sources of "the app refreshes by itself"
- **electron** · asset watcher default OFF — opt-in via TOPICS_AUTO_RELOAD=1
- **electron** · asset watcher default ON again, opt-OUT via TOPICS_AUTO_RELOAD=0
- **prod** · single-instance lock for start-prod.sh
- **chat** · defense-in-depth against history wipe on stop
- **types** · WS message union refactor — restore literal narrowing, unblock build
- **tests** · unit suite goes 396/0 green, no more cross-test contamination
- **chat** · stream:catchup carries toolCalls + blocks for mid-stream attach (#17)
- **ui** · sidebar↔topbar pending-action sync — countdowns mirrored everywhere
- **chat** · close tool→pane loop + harden marker strip against chunk splits
- **project-window** · wire browser:navigate + browser:open-and-navigate listener
- **project-window** · tear down browser context server-side when pane closes
- **cmd-n** · scope new chat to focused project + place pane in focused group
- **tabs** · faster close countdown (3s→1.5s) + accent color for project tabs
- **activity-monitor** · persist event buffer across server restarts
- **audit** · correct dishonest task markings + scan integration tests
- **streaming** · drop stale activeStreams entries to prevent ghost catchup
- **electron** · poll index.html with fs.watchFile for reliable prod reloads
- **tabs** · uniform soft-close affordance for every pane type
- **tabs** · already-active sessions now light topic rows + tab bars
- **tabs** · hydrate already-streaming sessions so topic rows + tabs show spinner
- **tabs** · set projectPath on top-level project panes so tab indicators render
- **tabs** · terminal tab shows its own loading spinner
- **sidebar** · terminal/claude-code session rows show loading spinner
- **panes** · standalone Claude Code tab stays standalone — no home-as-project catch-all
- **ui** · bug-fix pass — DnD scoping, phase-authoritative loading, reload persistence
- **ui** · free ⌘⇧T from the browser + make tab DnD previews self-clearing
- **master** · run Master on claude-code provider (subscription), not claude-code-team
- **master** · don't hard-fail Master creation on provider availability
- **layout** · three split/clone bugs — home catch-all, mixed-group new chat, no-solo terminals
- **mcp** · use https base-url for topics MCP gateway when TLS enabled
- **e2e** · isolate PTY bridge so tests never kill live sessions
- **layout** · scope pane DnD feedback + file-open to the owning window
- **build** · move mac entitlements out of gitignored build/ dir
- **build** · unblock mac (unsigned) + linux deb release
- **build** · remove invalid '//' key from mac config (broke electron-builder schema for all platforms)
- **build** · build each mac arch on its native runner
- **master** · open Master as a terminal TAB, not a chat pane
- **landing** · remove real app screenshot (contained private project names)
- **landing** · emulate macOS vibrancy in hero so it matches the real app
- **sidebar** · Claude Code terminal rows use chat selection semantics
- **release** · strip node_modules symlinks for universal merge — v1.0.2
- **release** · x64ArchFiles for universal merge — v1.0.3
- **sidebar+landing** · project sidebar sections shrink instead of overlapping
- **landing** · scale hero to 2 open projects (3 was too cramped at hero size)
- **selection** · clean fill, no ring/shadow — stop open rows looking selected
- **master** · tab icon (crown) + hide from sidebar list + tab-style shortcuts
- **landing** · drop hero hover zoom/tilt — it made the scaled demo jump
- **master** · single 'open-master' path — no more chat-master fallback
- **landing** · static hero tilt, hover glows instead of re-tilting
- **board** · Board full-width like Master + agents shown as kanban columns
- **landing** · kill the real zoom/crop — legacy .window-real :hover transform
- **grid** · preserve manual row heights on add + enforce split limits in project
- **grid** · sanitize persisted project layout on load + guard NaN cell width
- **grid** · clamp divider to edge (no dead-zone) + unify min pane size + cache size
- **grid** · keep divider drag tracking over iframe/native browser panes
- **landing** · clean full-block Claude mascot in correct brand orange; hide Board/Master in demo
- **hooks** · drop dead _SafeArea* helpers; hoist TimeSeriesChart callbacks
- **hooks** · real correctness fixes surfaced by react-hooks rules
- **sidebar** · remove stray loading spinner next to the search launcher
- **hooks** · POST over HTTPS to the TLS-only :3333
- **mobile** · edge-to-edge safe-area + theme-color sync + touch terminal resize
- **infra** · keep PTYs alive across server restarts; make start-prod kill-safe
- **purge** · remove archived/deleted chats from every ui_state shape
- **loading** · ground loading signals in real activity, not spurious events
- **panes** · route panes created from a solo cell's + into that cell
- **layout** · harden split/closed-tab/sync state machines (audit HIGHs)
- **resize** · drag slop, lost-mouseup recovery, full overlay protocol everywhere
- **state** · boot-window pane survival, terminal reopen meta, sync dedupe guards
- **project** · ghost panes, double-commits, browser context lifetime, focus rule
- **grid** · primary-tab extraction, cell re-key in place, stacked-pane drags, persisted-layout sanitizing
- **links** · dedupe external-link opens; reconcile PTYs on bridge reconnect
- **codex** · resolve the Codex.app binary for PTY panes + CLI 0.131 usage fields
- **landing** · render the demo mascot seam-free via cell background fill
- **landing** · real Claude Code logo seam-free via Canvas renderer + faster cursor
- **electron** · always open a window + tray, even if the bundled server is slow/blocked
- **sidebar** · list project terminals only while their tab is open
- **panes** · converge open tabs across clients by UNION on hydrate
- **terminal** · lossless reattach via the authoritative session list
- **pty** · force a UTF-8 locale so accented output doesn't mojibake
- **terminal** · coalesce xterm fit during split-drag to kill per-frame flicker
- **ui** · kill reload flash — instant initial tab-scroll + cached favicon slots
- **client** · unblock tsc -b — silence TS6 baseUrl deprecation
- **signals** · don't badge a still-working Claude terminal as finished
- **ui** · only one tab reads as selected in a split (soft → outline)
- **unread** · clear unread optimistically on focus to stop badge flicker
- **layout** · dedup panes/groups at render + hydrate (no duplicate windows)
- **signals** · stop false-positive loading/notifications on resize & tab-open
- **chat** · self-heal a chat spinner stuck after a lost stream:end
- **browser** · stop native browser panes opening white on session-open
- **layout** · floating-splits — reveal real vibrancy + flush window edges
- **layout** · floating-splits — flush edges in the standalone grid too
- **context** · stop PROJECT_* markers leaking into LLM history; centralize marker grammar (audit P4)
- **server** · burn down 6 server type errors; ratchet baseline 34→28 (audit P3)
- **e2e** · unblock E2E collection — context-settings injected `require` in ESM scope
- **server** · narrow zod result via `in` so formatZodIssues type-checks; ratchet 28→27
- **server** · enable strictNullChecks; ratchet baseline 27→19 (audit P3)
- **server** · correct context-analyze warnings type to match client + runtime (audit P3)
- **server** · type finalMessages as ChatMessage[]; ratchet 18→14 (audit P3)
- **server** · tidy ask-user type-guard + gateway httpStatus union access; ratchet 14→11
- **server** · clear remaining type errors — server typecheck now 0; ratchet is a hard gate (audit P3)
- **server** · tear down leaked timers/watchers on shutdown (audit P8)
- **git** · stop trimming porcelain XY status — fixes staged/unstaged misclassification (audit)
- **usage** · pricing fuzzy-match billed short model names at the wrong rate (audit)
- **providers** · scope abort(sessionKey) to one session, not all in-flight streams (audit)
- **voice** · validate voiceId, unpredictable STT tmp dir, TTS length cap (security review)
- **server** · register voiceRouter in the dispatch chain (re-apply, lost to shared index)
- **layout** · clear dragActive on stopPropagation'd split drops (stuck "Full-width row" strip)
- **layout** · keep project split dividers visible in floating-splits mode
- **tabs** · ⇧⌘T no longer reopens two tabs in Electron
- **claude** · start Topics-spawned sessions at the shell effort tier (ultracode)
- **server** · bind dual-stack (::) so nothing can squat localhost:3333
- **ws** · emit undefined (not null) sourceClientId on ui-state broadcasts
- **ci** · hoist dragActive state above its first use in GroupLayout (eslint error)
- **ci** · guard the beforeunload hook against a partial-window test env
- **ui** · stop project favicons vanishing after a server blip (poisoned icon cache)
- **release** · sync electron-app lockfile + correct author email
- audit high-value bugs — topic:switch focus-steal, browser screencast leak, git mislabel
- **server** · close audit robustness gaps — timeouts, timer leaks, undrained stderr
- **ws** · align WS contract types/schemas with the real wire (kill gate-invisible drift)
- **client** · streaming hot-path waste, redundant polling, IPC listener leak, grid cap
- **electron** · trust loopback cert hosts + only kill caffeinate on a real quit
- validate CODEX_APPROVAL_MODE + make useWSSubscription stale-closure-proof
- **electron** · default-deny sensitive browser permissions + add a consent bar
- **browser** · per-context screencast fan-out + heartbeat the browser WS sockets
- **electron** · bundled-server crash-restart + plist XML-escape + non-orphaning prod script
- curated low-severity hardening (a11y, leaks, release safety)
- **client** · weighted-equalize reads weights lazily + NewTopicModal poll cancels on unmount
- **electron** · set-bounds no-op on missing view + recover off-screen window
- **server** · plug CDP/timer/map leaks found by audit sweep
- **client** · preserve drafts/split config on hydrate + ghost cleanup + O(n) reorder
- **electron** · no-op nav IPC handlers on a stale native-browser view
- **browser** · flush caches on teardown + settle after load_state + quiet WS log
- **prod** · stop the production server reloading on every server/ source edit
- **browser** · persist+restore browser tab URL like a chat tab
- **prod** · stop the production renderer reloading on every client/ source edit
- **electron** · keep the vibrancy window painting across display + sleep/wake
- **client** · stop per-render effect churn + handle push-init rejection (audit #2)
- **browser** · persist tab URL deterministically at open (not just onUrlChange)
- **vibrancy** · pin per-region frost behind content (z-order) — fixes blank panes
- **electron** · scheme-guard the native browser view against agent-driven file://
- **browser** · solid project + standalone browser-tab behavior (URL seed + dedup)
- **server** · write mutable state to a writable dir so a downloaded app boots
- **server** · don't exit when GATEWAY_TOKEN is absent — the gateway is optional
- **server** · bind all IPv4 in the packaged app so 127.0.0.1 reaches the server
- **browser** · mirror Jarvis handle-sanitize for shared login-state interop
- **electron** · clear a stale server holding :3333 before spawning (self-heal EADDRINUSE)
- **terminal** · find user-installed `claude`/`codex` via the login-shell PATH
- **browser** · drive the real native pane from MCP, not a Playwright phantom
- **vibrancy** · make per-region frost transparent to the cursor (hitTest nil)
- **browser** · bind project browser pane to its own contextId + allow CDP origin
- **browser** · raw-CDP dispatcher so browser_* drives the native pane under Bun
- **browser** · eval returns the expression value + stop the per-tool-call view flash
- **browser** · native tab survives refresh + caps moondream read_screen loop
- **browser** · keepalive heartbeat keeps the native pane's CDP target alive between MCP turns
- **browser** · don't reap the native pane when the window is hidden (about:blank/localStorage loss)
- **dnd** · one clear drop indicator + unmistakable split targets
- **dnd** · split preview is pure fill — drop the seam line (one indicator)
- **browser** · never silently drive the off-screen Playwright phantom in the desktop app
- **browser** · force a VISIBLE pane open when open_browser_pane mounted nothing
- **dnd** · make the full-width-row drop zone discoverable
- **sidebar** · list project-internal browser panes too (not just top-level)
- **sidebar** · nest project-internal browser panes UNDER their project
- **browser** · rebind a project's shared browser pane to the caller's contextId
- **browser** · persist project browser panes across app reload
- **dnd** · insert divider clears the cell region (no double preview)
- **browser** · stop force-open from duplicating a project-owned browser pane
- **orchestrator** · hard-gate /agents/* on GATEWAY_TOKEN (close unauth RCE)
- **perf** · stop FPS monitor double-counting (~200fps) on status-bar open
- **browser** · hide native pane while overlays are open (⌘K, modals, toolbar dropdowns)
- **splits** · visible hover handle on resize dividers
- **splits** · make resize handles hittable on hover (clip fix)
- **splits** · always-visible resize handles (floating mode)
- **codex** · persist draft-chat provider pick + stop 1h sweep deleting dormant codex
- **splits** · divider z-50 so hover wins over pane content (revert always-on)
- **splits** · faint resting seam for top-level dividers in floating mode
- **codex** · make codex PTY sessions persist + resume across restart
- **browser** · route toolbar dropdowns through the native overlay menu
- **splits** · soften floating-mode resting seam to barely-visible
- **pty** · anchor spawned PTYs to the real $HOME, not a sandbox HOME
- **tray** · self-heal stale Claude status glyph via periodic re-sync
- **splits** · flex-grow project columns, dedup project browser, hide resting divider seam
- **browser** · self-heal reaped native views + stop get-cdp-target-id log flood
- **lint** · clear the eslint error blocking CI on main
- **splits** · weight outer equalize by the ACTIVE project in a multi-tab cell
- **splits** · center the divider hover bar + kill the post-hover black flash
- **perf** · make status-bar diagnostics honest (build-time, heap, buckets, CPU)

### Prestazioni
- server-side caching, WS broadcasts, and git file watcher
- **topics** · replace single-topic loadTopics() N+1 scans with indexed lookups (audit P7)
- **server** · batch-load topic relations + bound gitStatusCache (audit #2)
- **render** · kill per-frame main-thread work from vibrancy observer + awaiting-pulse
- **browser** · cache targetId->Page to kill per-op CDP walk churn
- **dnd** · DOM-direct sub-stack divider resize (live, no re-render)
- **anim** · pause CSS animations while the window is backgrounded
- **terminal** · blur the Copy button only on hover, not at rest
- **css** · drop static will-change:width on .sidebar-transition

### Sotto il cofano
- Initial commit — Topics companion app for OpenClaw
- update types, dependencies, and design system tokens
- simplify UI, add restart confirm, fix browser pane handling
- Revert "feat: mobile bottom bar + compact sidebar for tablet/mobile"
- Revert "fix: add 70px left padding to sidebar header for macOS traffic lights (Electron frameless window)"
- back to inset:0 without viewport-fit=cover — iPad topbar is not a safe area
- remove unused SVG files for Vite and React from client and public directories
- remove dead components and unused hooks
- normalize icon sizes and clean up unused imports
- shared WS-driven hooks for scripts, git, context, and agents
- remove obsolete agent autonomy RFC document
- extract renderProjectHeader for consistent sidebar project rows
- gitignore staging env, certs, local db, test artifacts
- add project research (stack, features, architecture, pitfalls)
- **01-01** · eliminate waitForTimeout and networkidle from helpers.ts
- **02-03** · add markdown and plan mode rendering tests
- **02-03** · add spawn card and diff block rendering tests
- track chat.spec.ts before worktree merge
- combine chat.spec.ts from parallel worktrees (02-02 + 02-03 + 02-04)
- **quick-260329-2cs** · remove 30 agent worktrees and add cleanup script
- **02-06** · add CHAT-14 auto-scroll on new streamed message test
- **15-01** · add E2E test for CommandPalette projectPath in project context
- **16-02** · add E2E tests for grid panel splitting via context menu
- **17-02** · add E2E tests for tool call and attachment rendering
- **18-03** · add E2E tests for FIX-06/07/08/09 regressions
- **18-01** · add E2E tests for Dashboard WS refresh and label fix
- **18-02** · add E2E tests for FIX-03 toggle race, FIX-04 NaN budget, FIX-05 regex crash
- **18** · mark phase 18 complete — all UX regression fixes verified
- add E2E tests for layout edge cases (24 scenarios)
- **19-01** · initialize OpenSpec with Claude Code skills
- resolve merge conflicts from parallel executors
- **25-02** · add E2E regression tests for phase 25 fixes
- **27** · E2E tests for infra features — 30 tests across 7 panels
- **27** · mark phase 27 complete + planning artifacts
- **28-01** · add CHAT-05 checkpoint timeline E2E tests
- **28-01** · add CMD-02 push notifications and FILE-03 context menu E2E tests
- **28-02** · extend dashboard tests with DASH-02/03 deeper coverage
- **28-02** · extend kanban and agent tests with KANBAN-03/04 and AGENT-03 coverage
- real E2E tests for tool call and media rendering (no mocks)
- clean up diagnostic logging from tool call pipeline investigation
- remove diagnostic logging from gateway event investigation
- remove Spaces spec (redundant with Projects feature)
- remove empty test helpers barrel file
- convert Electron app from JavaScript to TypeScript
- redesign sidebar with unified timeline and extracted components
- cleanup unused imports and fix theme parsing
- add external file drop E2E spec
- split persistence — layout local-only, tab identity server-synced
- add tab notification badges change proposal and phase 29
- **ui** · simplify connection status indicator
- **electron** · remove global shortcut for always-on-top toggle
- Phase 30: Unified pane state + tab-system reliability fixes (#1)
- **layout** · remove pendingSplitRef dead code (#5)
- **ProjectWindow** · split god-component into 4 hooks (#13)
- **StandaloneChatGroup** · split into 3 hooks (#14)
- **App** · split god-component into 4 hooks (#15)
- **types** · WSMessage discriminated union + post-review fixes
- **types** · remove `as any` from blocks/sendOptions/stream:end
- **phase-a** · add-project-worktree-domain change proposal
- **integration** · Phase A end-to-end domain coverage (11 cases)
- **phase-a** · mark tasks complete + flag e2e/build deferrals
- **phase-a** · VERIFICATION.md — green/deferred status report
- **e2e** · worktree-domain.spec.ts + 25 do-not-break walkthrough
- PHASE-A-TO-H-SUMMARY.md — end-to-end migration map
- relocate repo to ~/Projects/topics-app (out of OpenClaw workspace)
- **electron** · sync package-lock with electron-updater dep
- **panes** · retire wrong-shape project-layout sync + wire close-now on standalone tabs
- **panes** · Things3-style empty-circle + L→R progress fill on tab/sidebar/project
- **30-01** · add Wave-0 stubs for BROWSER-CHAT-01 persistence
- **30-02** · wave-0 stubs for BROWSER-CHAT-02 WS streaming
- **30-03** · add Wave-0 stubs for browser agent control (5 test.fixme)
- **30-04** · wave-0 stub browser-tab-open.spec.ts (6 test.fixme)
- **30-05** · fill browser-persistence.spec (BROWSER-CHAT-01)
- **30-05** · fill browser-ws-streaming.spec (BROWSER-CHAT-02)
- **30-05** · fill browser-agent-control.spec (BROWSER-CHAT-03)
- **30-05** · fill browser-tab-open.spec (BROWSER-CHAT-04)
- **30-05** · adapt phase 27 browser-process.spec to WS-first arch
- **30.1-01** · browser-electron-native spec scaffold
- Revert "fix(30.1-polish): hide WebContentsView when DOM overlay is shown"
- **panes** · unify "+" / add-pane menu — single shared component
- **panes** · cleanup pass after the keep-alive / browser refactor
- **panes** · one canonical <PaneAddMenu> — true single source of truth
- **panes** · migrate the third add-menu (App "New" sidebar header) to <PaneAddMenu>
- **agents** · tool-detail normalizer suite
- **openspec** · topic-context-canonical change
- **context** · topics.ts uses canonical envelope; analyze becomes wrapper
- **openspec** · ask-user-tool-input change proposal
- **heartbeat** · add last_seen_at to in-memory schema — eliminate log noise
- **worktree** · await materialisation in integration test — kill cleanup race
- **browser-tool-dispatcher** · add unit coverage
- **useChat** · consolidate marker strip into cleanInvisibleMarkers helper
- **stream** · extract computeCleanBroadcastDelta + lock contract with 14 unit tests
- **openspec** · archive 7 completed changes
- **openspec** · close 3 deferred tasks in add-project-worktree-domain
- **openspec** · archive terminal-session-resume (all tasks verified)
- **openspec** · archive chat-fast-mode (41/41 verified in code)
- **openspec** · archive 5 implemented phase changes
- **openspec** · archive tab-system-reliability (audit-resolved)
- **openspec** · archive sidebar-redesign (23/23 verified in code)
- **openspec** · archive add-project-worktree-domain (61/61 resolved)
- **openspec** · archive tab-drag-fix-and-nested-grid (deferred refactor)
- **openspec** · promote 9 add-project-worktree-domain tasks DONE
- **openspec** · close last 2 add-project-worktree-domain tasks
- **openspec** · close 9 carry-over tasks in 2026-03-31-complete-spec-coverage
- 100% spec coverage + deflake panels file-explorer test
- **repo** · gitignore generated UAT artifacts + tune Master prompt
- **claude-phase** · single shared indicator across tabs + sidebar
- **streaming** · single context + canonical indicators across surfaces
- **streaming** · absorb terminal into context, drop deprecated props
- **shared** · NotificationBadge widget + basename() utility + getProjectLabel
- **contexts** · TopicsContext for topics + terminalSessions + workspaceProjects
- **layout** · extract LazyPane suspense wrapper
- **panes** · registry-driven close handlers in usePaneLifecycle
- **types** · shared/types.ts as single source for client+server unions
- **server** · adopt rowToMemory converter + drop local slugify dup
- **hooks** · useWSSubscription + adopt useRefMirror at remaining sites
- **tests** · shared integration helpers — setupTestDataDir + createTestAppContext
- **signals** · unify all tab loading + notification signals behind one store
- **openspec** · propose refactor-master-into-kanban change
- **master** · extract ingest core to testable module + integration test
- **openspec** · record implementation status for refactor-master-into-kanban
- **openspec** · supersede with interactive-claude-primitive (subscription-safe Master)
- **security** · sanitize repo for public release
- **master** · dispatch round-trip for write/close session tools + status
- download-first README + legal files for public release
- **master** · monitor is user-controlled, never auto-started
- reframe Topics as a Claude Code / agent workspace + Cursor alternative
- **deploy** · vercel.json — serve landing/ as static site
- **e2e** · assert notification badge parity between tab bar and sidebar
- **release** · universal macOS build (x86_64+arm64), drop dead macos-13 Intel job
- v1.0.1 — universal macOS build
- **contributing** · add Releasing guide (universal macOS build)
- **openspec** · retire agent-conductor integration (project archived)
- **master** · remove dead MasterBoardStrip + chat-master ingest
- **openspec** · mark interactive-claude-primitive approved (implemented)
- **board** · one kanban per surface — agents move to the Agents pane
- **sidebar** · replace inline topic search with ⌘K launcher
- remove Master/Board subsystem + move connection status to status bar
- **cleanup** · remove dead orphan modules + stale board test
- **deps** · drop unused client deps (codemirror meta, autoprefixer)
- **lint** · honour the _-prefix unused convention in eslint config
- **cleanup** · remove dead exports + genuine unused vars
- **lint** · allow intentional empty catch blocks
- **lint** · lint-tail cleanup + fix dead always-true guard
- **types** · replace no-explicit-any with precise types (46 files)
- **lint** · scope react-hooks compiler rules to the project's setup
- **lint** · drive client to zero eslint problems
- **hooks** · register only the 5 load-bearing session events
- **tracker** · remove the unwired terminal-session tracking path
- **tabs/sidebar** · trailing-edge loading, hover-reveal close, project split-minimap
- **master** · remove dead Master leftovers after the feature was dropped
- **loading** · unify GridLoader with SplitMiniMap grammar
- **release** · auto-tag + dispatch release on main version bump — v1.1.0
- bump checkout/setup-node to Node-24-ready majors
- **landing** · rebuild demo bundle on the final client
- **landing** · rebuild demo bundle with the audit fixes
- **release** · v1.1.1 — 30 audit fixes (resize/state/project/grid) + ⌘N add palette, icon-only Search
- **landing** · rebuild demo bundle with the header/shortcut polish
- **sidebar** · share row padding/inset constants with the tab bar
- **sidebar** · one ROW_INSET on every axis, matching the tab bar
- **landing** · rebuild demo bundle with the merged link/padding work
- **release** · v1.1.2 — external-link dedupe, PTY-bridge reconcile, sidebar/tab-bar padding unification
- **release** · v1.1.3 — mac auto-update without Apple signing
- **updater** · drop dead macUpdateTmpDir (staging is sibling-based now)
- **landing** · use the real Claude Code logo as the demo mascot
- **release** · v1.1.4 — Codex.app PTY resolution + real demo mascot
- **release** · v1.1.5 — installed app always opens + is quittable from the tray
- **ui** · restore soft-fill for the dimmed-active tab
- **cloud** · verify FE open+nest and Cloud badge against the built client
- **audit** · apply 124 verified safe-auto fixes from full monorepo audit
- add push/PR quality gate + unblock the client build typecheck (audit P3)
- **server** · add server tsconfig + typecheck ratchet (audit P3, part 2)
- remove dead Kanban E2E suite (audit P9, test footprint)
- add Playwright spec-collection gate (catches transpile/import breakage)
- **client** · remove dead board/task API clients (audit P9, client dead code)
- **client** · remove dead boards/approvals/tags API clients (audit P9, cont.)
- **client** · delete dead AgentCard component (audit P9, client dead code)
- remove dead board fixtures (createTask/createApproval/createBoardMemory) (audit P9)
- **server** · remove dead legacy task routes + helpers from topics.ts (audit P9-server)
- **client** · remove dead agentActionsApi (audit P9, client dead code)
- **server** · delete the dormant agent-api board router (758 LOC) — LIVE-verified (audit P9-server)
- **ws** · drop 17 dead outbound types + fix inbound variant count (audit P9/P6)
- **server** · extract remote-access/tunnel endpoints into a router (audit, god-file)
- **server** · extract auto-name handler into a sub-router via dep-injection (audit, god-file)
- **server** · extract media + upload endpoints into a router (audit, god-file)
- **server** · extract the /api/history handler into a router (audit, god-file)
- **server** · extract switch-branch into a branches router (audit, god-file)
- **server** · extract message-edit + streamEditResponse into a router (audit, god-file)
- **server** · drop now-unused createBranchMessage from topics ctx destructure
- **server** · drop dead imports + now-unused ctx destructure from topics router
- **server** · extract the ~1500-line /api/chat streaming engine to chat.ts
- **review** · fix 3 low-severity doc-accuracy findings from the session review
- **mcp** · add shipped import_chrome tool to tools/list expectations
- **e2e** · cover double-click-to-equalize on a split divider (GRID-07)
- **e2e** · cover vertical double-click-to-equalize (GRID-08)
- **e2e** · make screenshot-evidence specs assert real behavior (kill green-but-empty)
- **types** · narrow SidebarTab to 'remote' + clarify WSMessage catch-all docs
- **lint+test** · zero eslint warnings + fix the test-isolation window polluter
- **release** · v1.2.0
- **cleanup** · delete confirmed-dead exports (zero consumers)
- typecheck Electron main on every PR + assert production strip before release
- **ws** · update outbound-registry contract to the corrected wire types
- **e2e** · harden two green-but-empty split assertions
- **e2e** · cover unarchive round-trip + fix stale palette placeholder
- **mcp** · add browser_observe + browser_act to tools/list expectations
- **browser** · E2E for unified surface + login-state; fast-fail stale refs
- **terminal** · record why the DOM renderer is the deliberate, verified choice
- **release** · v1.2.1 — fix fresh-machine startup hang (writable data dir)
- **release** · v1.2.2 — gateway-token no longer blocks clean-machine startup
- **release** · v1.2.3 — bind all IPv4 so 127.0.0.1 reaches the bundled server
- **release** · v1.2.4 — self-heal EADDRINUSE by clearing a stale :3333 holder
- **release** · v1.2.5 — Claude/Codex tabs resolve the CLI via login-shell PATH
- **markers** · delete the stream-marker grammar/detect/strip pipeline
- **ws** · register browser:force-open in the outbound contract guard
- **release** · v1.3.0 — session orchestrator, browser self-heal + dev toolbar, FPS monitor, markers→MCP

