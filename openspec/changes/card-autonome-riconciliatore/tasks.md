# Lavoro

Il codice lo fanno card separate, già aperte dalla Regia: da questa change non se ne aprono altre. I loro id non sono arrivati a chi ha scritto questo file, quindi sotto ci sono i pezzi di lavoro, in ordine, e non le card. Le prime tre sono le fondamenta; dalla 3 in poi una per causa, dalla più frequente. Lo stato lo dice git e il test, non la casella. Ogni pezzo: test rosso senza la cura, verde con la cura; `bun run gates:deliver` verde.

## Fondamenta

### 0. La misura, riproducibile (KANBAN-RECON-09)
Script con la query, classi di intervento, chi ha agito (persona, chat, motore) su ogni passaggio di stato. Poi il numero in Topics, per board.
**Barra**: sulla finestra 16-23/12 dà 383 card e 52 senza intervento, oppure lo scarto è spiegato riga per riga.

### 1. Nucleo del riconciliatore (KANBAN-RECON-01, 02)
Funzione pura stato -> passo, registro delle azioni nel database, giro unico. Prima gira in sola lettura accanto alle porte di oggi e registra le differenze.
**Barra**: test di riavvio a metà di ogni tappa; 0 azioni doppie, 0 card senza passo.

### 2. Chi fa ogni passo (KANBAN-RECON-03, 04)
Default per board, scelta sulla card, «La prendo io», «Ridalla all'AI», «tocca a».
**Barra**: un test per scenario; verifica a schermo del comando sulla card.

## Cause

### 3. Rimando dalla revisione, 251 (KANBAN-RECON-05, 06)
Revisore su ogni consegna con prove; un solo conteggio dei giri al posto dei tre tetti di oggi.
**Barra**: i due scenari di ciascun requisito; lo stesso rosso per 3 giri cambia modello.

### 4. Verdetto e approvazione, 213 (KANBAN-RECON-03, 05)
La revisione riuscita porta all'unione se `approval = ai`; alla persona solo le classi riservate; vista separata dal resto.
**Barra**: una consegna tecnica va a done senza alcun intervento.

### 5. Rimessa in coda, 78 (KANBAN-RECON-01, 08)
Turni morti, macchine mute, tentativi finiti: il passo dopo lo decide il nucleo.
**Barra**: agente ucciso a metà, la card riparte da sola con il suo lavoro.

### 6. Unione da rilanciare, 47 (KANBAN-RECON-02, 07)
Coda di unione e fase CI ricostruite dallo stato; rossi delle macchine rilanciati.
**Barra**: riavvio con un'unione in coda, l'unione avviene una volta.

### 7. Conflitto, 45 (KANBAN-RECON-07)
**Barra**: due card sullo stesso file, la seconda si risolve e atterra senza persona.

### 8. Chiusura a mano, 35 (KANBAN-RECON-01)
Già sul ramo principale, consegna senza codice con prova, doppione.
**Barra**: un caso per tipo si chiude da solo con la prova scritta.

### 9. Motivo e ora di ripresa (KANBAN-RECON-08)
**Barra**: 0 card aperte ferme oltre 30 minuti senza motivo e ripresa.
