# La tab che diventa il campo: studio, fase A (27/12)

Base delle prove: l'app del ramo `topics/top-bar-inline` (#6037), dati finti. Nessuna riga di prodotto toccata.

## Le regole, in ordine d'importanza
1. **Il campo è la tab.** Un clic sulla tab attiva, o ⌘L, seleziona l'indirizzo dov'è scritto. Il nome resta fermo accanto e diventa grigio, l'indirizzo prende il colore pieno: si scambiano il peso, non il posto. Sullo schermo c'è un campo solo.
2. **Se l'indirizzo non è in vista** (tab stretta, telefono) il campo comincia dove cominciava il nome, stessa riga e stesso corpo.
3. **La tab si allarga sopra le altre, non le spinge.** Fino a 640, verso destra. Con meno di 640 si accontenta del posto che c’è, fino a 420. Sotto i 420 cresce verso sinistra, mai sopra la colonna: è l’unico caso in cui il testo si sposta, insieme alla sua tab.
4. **Due porte, una forma.** Clic o ⌘L: il campo e i suggerimenti. Tasto destro, tre puntini, pressione lunga, Shift+F10: il menu. Mai tutti e due insieme, che oggi fanno una lista di 15 voci. Il pannello è sempre la tab che scende, senza un secondo titolo.
5. **I suggerimenti sono le righe di ⌘K** (`NewTabOption`), filtrate da ciò che si scrive. Oggi non lo sono: `rankSites` in `TabSheetBody.tsx:224` non riceve il testo, l'elenco resta uguale qualunque cosa si scriva.
6. **Ogni menu comincia con una riga di gesti a icone**, poi le righe coi loro stati, poi «Questa tab» e «Chiudi», uguali per tutti i tipi. Un livello solo per ciò che è della tab, al posto di Tab e Disposizione.
7. **L’indirizzo è scritto corto anche nel campo**, se no il testo salterebbe di 12 caratteri (`https://www.`). Copiato tutto intero, esce l'indirizzo completo. `http://` resta scritto.

## I casi difficili
| Caso | Risposta |
|---|---|
| Tante tab strette | si allarga a 640 coprendo le vicine; Esc e torna stretta |
| Indirizzo lungo | selezionato dall'inizio, scorre dentro il campo come in ogni browser; niente «…» mentre si scrive |
| Ultima tab a destra | cresce a sinistra |
| Tab di lato | il campo è nel titolo della finestra, che è la tab. La riga della colonna resta com'è (variante A): 240 px non bastano a un indirizzo |
| Finestrella della topic | la scheda si allarga quanto la finestrella, coprendo le altre schede e non i tasti della finestrella |
| Telefono | un tocco sul titolo del browser apre il campo in quella riga, i suggerimenti arrivano alla tastiera. Tenuto premuto: il foglio dal basso coi comandi |
| Trascinamento | il campo nasce al rilascio del clic, non alla pressione: oltre 4 px è un trascinamento, come oggi. In modifica la tab non si trascina |
| Doppio clic | sulle altre tab rinomina, come oggi. Sul browser attivo il primo clic apre già il campo, quindi il secondo sceglie la parola: rinominare sta in «Questa tab» |
| Movimento | un gesto, 150 ms, tab e pannello insieme. Con movimento ridotto è immediato |

## Tasto destro e clic
Oggi stesso foglio con fuoco diverso. **Non resta giusto:** aveva senso quando il campo stava nel foglio. Col campo nella tab il clic serve a scrivere e il tasto destro a comandare. I tre puntini passano dal campo al menu, perché oggi fanno la stessa cosa del clic. Dal campo i tre puntini restano visibili e portano al menu.

## Tastiera, dito, VoiceOver
- ⌘L o Invio sulla tab: campo. Giù e su scelgono, Invio va, Esc rimette testo e larghezza, il fuoco torna alla tab. Shift+F10: menu. Nel menu, sinistra e destra si muovono fra le icone della prima riga, giù passa alle righe.
- **Il campo non può stare dentro `role="tab"`**, che per VoiceOver non ha figli: la superficie va disegnata sopra la tab, come fa già il foglio di oggi. È un `combobox` di nome «Indirizzo» col suo elenco.
- La riga di icone: ogni icona ha nome e suggerimento. Dito: 44 per icone e righe.
- iOS ingrandisce la pagina su un campo sotto i 16 px: il campo è a 16 e si disegna rimpicciolito al corpo del titolo.

## Cosa si prende dagli altri (a memoria, non riaperti oggi)
- **Arc**: il clic sull'indirizzo apre la stessa palette dei comandi. Prendo le righe uguali ovunque, non il pannello al centro: il testo salterebbe.
- **Safari, tab compatte**: la tab attiva è il campo. È il modello. Non prendo il nome che sparisce mentre si scrive.
- **Dia**: un campo solo per indirizzo, ricerca e domanda. C'è già in ⌘K: qui si aggiunge solo «Cerca sul web».
- **Zed**: percorso a briciole in testa al file, una volta. Prendo questo.
- **VS Code**: ogni briciola apre i suoi vicini. C'è già e resta. Non prendo la seconda riga sotto le tab.
- **Finder**: ⌘⇧G per scrivere un percorso, e il percorso cliccabile. Prendo tutti e due nello stesso punto.

## Comandi per tipo
«In vista» = riga di icone o prima schermata del menu. Manca = nessun codice trovato oggi.

| Tipo | In vista | C'è già | Manca | Da togliere |
|---|---|---|---|---|
| **Browser** | indietro, avanti, ricarica, copia, zoom, dispositivo | anche: apri nel browser del Mac, cerca, console, download, DevTools, condivisione fra dispositivi, motore, resa, dimentica sito, riprendi il controllo, riporta in chat | **Condividi** (foglio di sistema); **permessi** di fotocamera, microfono, posizione: oggi chiede il motore, nessuna scelta salvata (`browser_panes.rs:789`); **elenco degli accessi** | il campo nel foglio con la seconda favicon; «Dimentica questo sito» rosso al primo livello; i livelli Pagina, Sessione, Tab, Disposizione |
| **File** | salva, confronta, a capo, copia percorso, Finder | salva (⌘S), confronto (si apre da Git), a capo, anteprima, copia percorso; Finder, duplica, cestino e rinomina solo dall'albero dei file | **percorso scrivibile**; **cronologia di un file** (`/api/git/log` è della cartella); «Chiedi di questo file» c'è solo per i File del Mac | la riga del percorso sotto il titolo: lo dice due volte |
| **Cartella** (File del Mac) | nuovo file, nuova cartella, copia percorso, Finder | nuovo file e cartella, Finder, cerca, incolla, mostra i file di sistema | **percorso scrivibile**, **terminale qui**, **copia percorso** della cartella, **apri come progetto** da qui | la riga delle briciole sotto la tab |
| **Progetto** | nuova chat, terminale, pagina web, file | anche: Board, Git col ramo, processi, avvia uno script, copia percorso e Finder (dall'albero), condividi, fissa, archivia | **impostazioni del progetto**: ci sono solo quelle della Board | niente: File, Git e Processi restano tasti sul titolo (approvati) e nel menu dicono lo stato a parole |
| **Chat** | ferma il turno, rinomina, fissa, copia link | tutto, più cerca, sposta, impostazioni | niente | il nome ripetuto in testa al foglio |
| **Terminale** | ricarica, rinomina, fissa, copia l'output | tutto, più cerca; copia l'output c'è solo dentro il terminale | **apri la sua cartella** | il nome ripetuto |
| **Board** | nuova card, vista, filtri | sono già nella barra della Board | niente | nel menu non vanno: sarebbero doppi |
| **Utilità** | cerca dove c'è | cerca, fissa, copia link | niente | il nome ripetuto |

Il campo nella tab: per browser, file, cartella e progetto dice **dove sei** e Invio ci va, coi suggerimenti. Per chat e terminale dice **come si chiama** e Invio salva il nome: lì resta il doppio clic di oggi, perché un clic distratto sulla chat aperta non deve metterla in modifica.

## Requisiti da riscrivere (`openspec/specs/layout/spec.md`)
- **TABSHEET-01**: una superficie con due contenuti. Clic e ⌘L: campo nella tab più suggerimenti. Tasto destro, tre puntini, pressione lunga, Shift+F10: comandi. Aggiungere: un solo campo a schermo; x, y e corpo del testo uguali fra riposo e modifica; le altre tab non si muovono; larghezza 640, menu 320-420.
- **TABSHEET-02**: via l'ordine Pagina, Strumenti, Sessione, Tab, Disposizione. Nuovo: riga dei gesti, zoom e dispositivo su una riga, righe con stato, «Questa tab», «Chiudi». Il tetto di 11 righe resta. «Un livello con una voce sola non esiste» resta.
- **TABSHEET-03**: la tabella per tipo va sostituita con quella qui sopra; browser senza «indirizzo» in testata; file, cartella e progetto escono da «utilità».
- **TABSHEET-04**: sul telefono il tocco sul titolo del browser apre il campo; il foglio dal basso perde la testata, il nome intero solo se in cima è tagliato.
- Con loro: `BROWSER-TAB-ADDRESS-01` (lo stato in modifica), `TOPIC-BROWSER-02` in `remote-browser/spec.md:2753` (i tre puntini), LAYOUT-TITLE-02 (percorso intero nel titolo), CTXMENU-01 invariato.

## Conflitti
- **#6037 (`topics/top-bar-inline`)**: nessuno di disegno, è la base. Tocca `PaneTabBar.tsx`, dove nasce il campo: la fase B parte dopo che è entrata. Oggi su GitHub risulta in conflitto con main.
- **`topics/palette`**: non tocca il foglio. Servono le sue righe (`NewTabRows.tsx`): la fase B parte dopo che è entrata, se no nasce un terzo disegno. `Suggestion.tsx` sparisce dal foglio.
- **Fra loro due**: provata l'unione, conflitto vero in `NewTabFrame.tsx`; l'altro, `HubUsageSection.tsx`, non lo tocca nessuno dei due e viene dalla base diversa.
- 54 file e2e nominano il foglio o il suo campo, 7 la riga del percorso: è il grosso del lavoro di prova.

## Misure sulle scene (Chromium, 1440 salvo dove scritto, chiaro e scuro)
| Scena | Tab | In modifica | Testo: x a riposo e in modifica | Campi a schermo |
|---|---|---|---|---|
| Titolo del browser | 414 | 640 | 424,7 e 424,7 | 1 |
| Tab in alto | 300 | 640 | 424,7 e 424,7 | 1 |
| Dodici tab, la prima | 181 | 640 | 286 e 286 | 1 |
| Dodici tab, l'ultima | 181 | 640 | 1243 e 818, con la tab | 1 |
| 834, dodici tab, la prima | 158 | 566 | 286 e 286 | 1 |
| 3440, indirizzo lungo | 969 | 969 | 424,7 e 424,7 | 1 |
| Telefono 390 | 244 | tutta la riga | 96 e 96 | 1 |
| File, percorso | da «src» | 560 | 422,7 e 422,7 | 1 |

Corpo 13 e stessa altezza di riga in tutte, tranne il telefono: 1 px più giù, da togliere in fase B. Nel file la prima cartella non si muove, i nomi dopo si stringono perché la freccia diventa una barra.
Menu del browser: 8 righe più due di comandi, 367 px. File 7, progetto 7, chat 5, cartella 5.

## Fase B, in quattro consegne
Se la faccio io: circa 3 ore, quasi tutte di prove in fila sul PC e di CI, non di scrittura. Parte dopo l'ingresso di #6037 e `topics/palette`.
1. Campo nella tab del browser, suggerimenti di ⌘K, telefono e finestrella. È quella che il proprietario ha chiesto e sta in piedi da sola.
2. Il menu nuovo per tutti i tipi, solo coi comandi che esistono già.
3. File e cartella: percorso scrivibile, una riga in meno sotto il titolo, terminale qui.
4. Ciò che manca davvero, da decidere a parte: Condividi, permessi dei siti, cronologia di un file, impostazioni del progetto.

## Come leggere le tavole
- La proposta è disegnata sopra l'app viva, partendo dalle misure della tab vera: non è codice di prodotto e non risponde ai clic.
- La pagina del negozio è un'immagine posata nella pane: il browser di prova non raggiunge il sito. Dalla foto di oggi ho nascosto la riga d'errore che ne usciva fra i suggerimenti.
- «Oggi» è la versione web di prova. Nell'app sul Mac il menu di oggi ha in più i livelli Pagina e Strumenti.
- Nelle foto di oggi l'anello blu sulla prima riga è spezzato ai lati: è un difetto vero, si cura con la fase B.

## Non provato
- Tastiera, VoiceOver, trascinamento e doppio clic: sono regole scritte, non comportamenti provati.
- WebKit, l'app vera sul Mac (vetro, pagina nativa sotto il pannello) e un iPhone vero con la sua tastiera: quella nella tavola è un rettangolo.
- Finestrella della topic, terminale, Board e utilità: decisi qui, senza tavola.
- L'ultima tab a 834: nella scena copriva la colonna di 74 px. La regola «mai sopra la colonna» viene da lì e non è stata rifotografata.
- Le righe su Arc, Safari, Dia, Zed, VS Code e Finder vengono dalla memoria: le guide cercate oggi non rispondevano o non ne parlavano.
