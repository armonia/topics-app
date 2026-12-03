# Contesto e memoria governati da Topics

## Perché
- Una sessione di Claude Code nella app desktop parte con circa 104k token prima di aver fatto niente. Misurata sulla richiesta vera (106.263 token sulla prima risposta, 106.192 ricostruendo la richiesta dal transcript e contandola, scarto 71): strumenti sempre caricati 41k, prompt dell'app 16k, istruzioni dell'utente 14k, indice della memoria 9k, elenchi (skill, strumenti differiti, agenti, istruzioni dei server MCP) 15k, stile 3k, testi degli hook 2k. Nessuno lo vede: lo si scopre solo ricostruendo la richiesta a mano.
- Il transcript di Claude Code registra già la richiesta intera (`api-request-shape` e `api-request-blob`), e la prima risposta porta il totale esatto (`usage`). Topics può misurare ogni strato senza server finti né chiamate al modello.
- Le leve esistono ma stanno in file sparsi: `permissions.deny` toglie dalla richiesta uno strumento o un server MCP intero (provato: anche i server della app desktop e i nomi differiti), `skillOverrides` accorcia una skill al solo nome o la lascia solo come comando `/nome` (documentato e provato). Un interruttore in Topics le rende governabili da chi non apre i file.
- Gli strumenti costano senza che si veda chi li usa: su 283 sessioni desktop in 30 giorni, tre strumenti di base e un connettore mai chiamati pesavano 3k token a sessione; un server con 61 strumenti montato sempre non è stato chiamato da nessuna sessione in 14 giorni; un server da 3,7k token è servito una volta al mese. La decisione «tolgo o tengo» oggi richiede uno script a mano sui transcript.
- La memoria vive in quattro sistemi che si sovrappongono: la memoria automatica di Claude Code (gli indici `MEMORY.md`, troncati oltre 25.000 caratteri o 200 righe), un servizio di memoria esterno agganciato agli hook, un richiamo per prompt e un indice di ricerca. Il passaggio di consegne fra sessioni è legato al repo: con sei sessioni aperte nello stesso repo arriva a una a caso e si consuma lì (visto il 02/12).
- IFScale (arXiv 2507.11538): anche i modelli migliori seguono il 68% di 500 istruzioni e favoriscono le prime. Ogni riga caricata sempre costa attenzione, non solo token; la guida ufficiale dei costi (code.claude.com/docs/en/costs) chiede di misurare con `/context` e di spegnere ciò che non serve.

## Cosa cambia
- **Sistema › Harness › Avvio delle sessioni** (T1): per ogni harness che Topics conosce, il contesto di partenza strato per strato con i token, il totale esatto, la sessione da cui viene e la data. Ogni strato che ha una leva porta il suo interruttore: un server MCP o uno strumento acceso/spento (`permissions.deny`), una skill «intera / solo nome / solo comando» (`skillOverrides`). Vale dalla sessione dopo, e lo dice. Le contraddizioni fra regole già trovate restano nella stessa pagina, accanto agli strati da cui vengono.
- **Strumenti governati da Topics** (T4): Sistema › Strumenti diventa il posto unico di ogni fonte di strumenti di ogni harness: server MCP dell'utente, figli di un gateway MCP (montati, parcheggiati), connettori della app, strumenti di base, skill, il catalogo degli strumenti di casa che gli agenti leggono a richiesta. Per ognuno: peso all'avvio (da T1), uso misurato (in quante sessioni degli ultimi 30 giorni è stato chiamato) e la sua leva (negato, parcheggiato, skill accorciata). La stessa riga, con lo stesso interruttore, compare in Harness e in Strumenti: un dato, due viste.
- **Altri harness** (T3): motore nativo di Topics (esatto, lo assembla Topics), Codex, jcode, con lo stesso modello a strati; dove manca il dato la riga dice cosa manca.
- **Memoria in un sistema solo** (T2): Topics è la fonte. I depositi di Sistema › Memorie hanno un ruolo dichiarato in configurazione (fonte, lettore, indice, ritirato); il richiamo per prompt passa da una sola rotta di Topics; un sistema ritirato si archivia, non si cancella. Il passaggio di consegne è un oggetto di Topics legato alla sessione o alla card che continua, mai al repo. Un indice di memoria sopra il 60% del limite di troncamento è un problema in Sistema › Salute.

## Barra
`specs/acceptance.md`: test per traccia, scenari e2e con video, mutazioni sui punti critici. Ciò che è verde resta verde.

## Fuori
- Cambiare il prompt della app desktop o di Claude Code: si misura e si mostra, non si riscrive.
- Il contenuto delle regole dell'utente: Topics mostra peso, doppioni e contraddizioni, il testo lo cambia l'utente.
- Il conteggio esatto per strato con l'API dei token: la stima tarata sul totale esatto basta per decidere; il conteggio vero è una traccia a parte se la stima sbaglia di oltre il 15% su uno strato.

## Deciso dall'agente
- La misura legge il transcript, non intercetta la rete: nessun proxy, nessuna chiamata in più. I token di uno strato sono stimati dai caratteri con un rapporto per tipo di testo (prosa, schema degli strumenti, elenchi di nomi), poi riscalati perché la somma dia il totale esatto della prima risposta.
- Gli interruttori scrivono solo `permissions.deny` e `skillOverrides` nelle impostazioni utente di Claude Code (cartella da `CLAUDE_CONFIG_DIR`, default `~/.claude`), con copia di sicurezza prima di ogni scrittura e scrittura atomica. Nessun'altra chiave si tocca.
- Il passaggio di consegne si consegna per id di sessione o di card; senza destinatario resta in attesa e si vede in Sistema › Memorie, non si indovina.

## Non ancora specificato
- Quale sistema di memoria esterno resta come lettore (cattura degli eventi) e quale si ritira: dipende da ciò che il loro uso misurato dirà in T2.
