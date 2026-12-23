# Il sistema degli agenti in due repo

## Deciso da me
22/11: il piano completo, approvato come pacchetto. Il suo dettaglio d'istanza (cartelle, servizi, stato della macchina) sta nel repo dei dati dell'installazione, cifrato, e non qui. Per `topics-app` vale questo: i moduli entrano senza storia, uno alla volta, ognuno solo con il cancello verde.

## Perché
Un'installazione di Topics con i suoi agenti oggi vive in molti repo. Il codice di servizi che ogni installazione userebbe (canali di messaggistica, proxy delle chiamate al modello, gateway MCP, server MCP, script di operazioni, harness) sta fuori da `topics-app`, mescolato con i dati di un'istanza. La forma giusta è di due repo: `topics-app` per il codice, pubblico e generico; un repo dei dati privato e cifrato per ogni installazione.

`topics-app` stesso ha un debito con la regola zero: file non di test che citano il percorso della cartella d'istanza o id di agenti scritti nel codice.

## Cosa cambia in `topics-app`
- **Cartelle nuove:** `services/channels`, `services/hub`, `services/mcp-gateway`, `services/mcp`, `scripts/ops`, `harness/`. Ciò che varia fra installazioni sta nelle impostazioni o nel repo dei dati, con un default vuoto che funziona. Dove c'è di mezzo la privacy il default è chiuso: niente esce verso provider esterni finché non è configurato.
- **Un cancello** `check:instance-strings`, a cricchetto per percorso, che gira sia in CI sia nel pre-push.
- **Un job di CI per modulo**, e il flusso di rilascio di Topics non ricompila `services/`.

## Barra
`acceptance.md`.

## Fuori
- **Lo stato e l'inventario di una singola installazione:** stanno nel suo repo dei dati, mai qui.
- **Le tracce fuori da questo repo** (rendere generici i moduli, installare le copie, scambiare i servizi vivi, ritirare i repo vecchi): si seguono nel repo dei dati e sulla board dell'installazione.
- **Le change da cui dipende, che non si rifanno:** `agents-in-topics-home`, `lavori-programmati-in-topics`, `agenti-e-sistema`, `hub-tutto-in-topics`, `chiamate-vocali` (la voce), `nodo-principale-a-mano`, `limiti-consumo-progetto`.

## Deciso dall'agente
- **Import senza storia.** La storia dei moduli resta cifrata nel repo dei dati. Riscrivere la storia pubblica non serve, perché non ci entra.
- **Il cancello legge dalle impostazioni** gli id degli agenti e i pattern d'istanza: un test pubblico non li scrive.
- **Canali: nomi.** Il crate e il binario restano `jarvis-channels` e le etichette del gestore di servizi restano `com.jarvis.*`: rinominarli cambierebbe il servizio vivo, e lo scambio è un'altra card (mai un riavvio da un turno). Un secondo utente li sceglie in installazione; il rinomino è una change a sé.
- **Canali: ciò che l'import lascia fuori.** Gli script di misura che leggono i database di una persona, e `JARVIS_CHANNELS_DIARIO` senza valore vuol dire nessun diario. Gli script di migrazione dei lavori leggono le radici sincronizzate da `JC_SYNCED_ROOTS` e `JC_RUNTIME_ROOTS` (vuote per default). I nomi di persone nei test sono sostituiti da nomi inventati. La lista dei rami aperti del vecchio repo sta nel repo dei dati.
- **Canali: CI.** Job `channels` con filtro di percorso (`services/channels/**`), `cargo test` più il test dello script di migrazione. Il flusso di rilascio non lo nomina: lo prova `release-flow-skips-modules.test.ts`.
- **Hub: ciò che l'import lascia fuori.** Entra solo il nucleo Rust (`hub-core`, `hub-service`) con i suoi test e `hub-reload.sh`. Restano fuori la dashboard Node, i registri e le fixture di una persona, gli script di scambio e rollback del servizio vivo, il bench contro l'originale Node e gli studi (elenco in `services/hub/README.md`). Un test del servizio, fermo dal cambio «una sessione prende solo le richieste della sua cartella», è stato riallineato: la richiesta dichiara la cartella.
- **Hub: CI.** Job `hub` con filtro di percorso (`services/hub/**`), `cargo test` sul workspace.
- **I documenti pubblici descrivono la forma, non una macchina:** niente numeri, nomi di servizi, orari o percorsi di un'installazione.

## Non ancora specificato
- Il perimetro del cancello su `openspec/`: alcune change esistenti citano percorsi d'istanza. O ha una soglia sua o resta fuori.
- Come un secondo utente installa i servizi, e quanto dura a freddo la build CI dei canali (si legge dalla prima esecuzione del job `channels`, 405 crate).
