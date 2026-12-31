# La board, dal quadro generale alla card

## Perché
Con una trentina di progetti e più di duecento card la board non si legge in uno sguardo: per sapere dove serve una persona si scorre. Serve una vista sola, che vada dal quadro di tutti i progetti alla singola card, dove le card crescono invece di sparire e il cursore si preme senza mirare (DESIGN.md, 30/12).

## Cosa cambia
- **Cinque scatti in fila**: Progetti, Versioni, Titoli, Compatte, Intere. Gli ultimi tre sono le densità che c'erano. Valgono dove ci sono colonne (Kanban e Lista); nella board di un solo progetto non c'è «Progetti». La scelta si ricorda per board.
- **Progetti**: un riquadro per progetto con un quadratino per card (ambra aspetta te, azzurro ci lavora un agente, grigio ferma) e tutta la board in una schermata.
- **Versioni**: gli stessi riquadri con le versioni vere; una versione apre il suo pannello.
- **Apertura sul posto**: un progetto premuto si allarga a tutta la riga e mostra le sue colonne vere, con gli altri intorno.
- **Continuità**: cambiando livello ogni card in vista cresce o si restringe da dov'è a dove va.
- **Quando cambia il contenitore** (dai riquadri dei progetti alle colonne degli stati, e ritorno) viaggia solo il quadratino: il titolo si apre quando è arrivato, o si chiude prima di partire. Così nessuna scritta passa sopra un'altra.
- **Un numero solo**: la casella Board, la tab, il segno della board di un progetto e la pagina nuova tab contano con la regola dei quadratini (`cardStanding`): ambra le card che aspettano la persona, azzurro quelle con un agente sopra adesso. Campanella, Dock, tray, cartelle chiuse e `/api/needs-you` contano ancora le cose chieste.
- **Ciò che è chiuso resta visibile**: una versione, un gruppo «In attesa», un progetto chiuso mostrano un quadratino per card; aprendoli diventano righe, e un quadratino premuto apre la sua card. A ogni livello ogni card ha una forma.
- **Il cursore non cambia mai il layout** scelto (Kanban o Lista): un cursore che lo faceva fu tolto il 9/11 proprio per questo.
- **Cursore**: ogni scatto è una cella col suo nome; si preme, si trascina, risponde a frecce, Home, Fine, `+`, `-` e al pizzico sul trackpad.
- Lo scheletro di caricamento ha la forma del livello lasciato.
- Con le corsie per progetto le card delle versioni restano nelle corsie e la striscia delle versioni non c'è: hanno il loro livello.

## Barra
`specs/acceptance.md`.

## Fuori
- Le viste Tabella, Chi la segue e Workflow, e il server.
- Pubblicazione: il ramo resta locale finché il committente non l'ha visto.

## Deciso da me
- Il cursore sta sulla barra in alto quando ci entra dopo tutti gli altri comandi (schermi molto larghi). Dove non entra sta fermo appena sotto la barra, sopra le colonne: a 1440 i suoi cinque nomi manderebbero nel foglio il filtro dei progetti e il raggruppamento. Le card gli passano dietro, come alla testata di una colonna. Non va mai nel foglio.
- Il volo è una copia per card in un livello sopra le colonne, ritagliato sulla board: così non passa sopra la barra né sopra il campo in basso.
- Le card chiuse, quando si chiede di vederle, sono quadratini vuoti in fondo al loro progetto.

- A «Titoli» il titolo prende tutta la larghezza; progetto, canale e agente stanno in una seconda riga piccola, la priorità è un segno.
- La Review resta in due parti anche in un progetto aperto sul posto; a «Titoli» anche le card che vanno avanti da sole sono una riga.
- A uno schermo molto largo le colonne della board intera si fermano alla loro larghezza di lettura; dentro un progetto aperto si dividono tutto il riquadro.
- Lingua e misure dello schermo le ascolta un posto solo per tutta l'app (`lib/windowStore.ts`): prima ogni card aggiungeva decine di ascoltatori, ed era metà dell'attesa.

## Non ancora specificato
- Come si comporta lo zoom con due dita sul telefono.
