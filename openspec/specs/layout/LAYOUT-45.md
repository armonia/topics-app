### Requirement: LAYOUT-45 — La colonna laterale tiene la forma, si muove una volta sola e scorre sotto testata e piede

Dal 23/12, da 768 px in su. Un progetto della barra laterale SHALL avere lo stesso raggio,
lo stesso rientro e la stessa larghezza da aperto e da chiuso. Aprirlo o chiuderlo SHALL
essere un movimento solo: altezza e fondo della card, righe in entrata e in uscita, freccia e
tutto ciò che sta sotto partono e arrivano entro due fotogrammi, con la stessa durata e la
stessa curva; nessuna posizione salta, nemmeno premendo più volte di seguito, e con il
movimento ridotto il cambio è istantaneo. La fascia di un progetto fissato SHALL aprirsi e
chiudersi con lo stesso movimento.

Il tastino Board di un progetto SHALL tenere una sola forma e una sola larghezza mentre il
progetto si apre o si chiude: i contatori si mostrano tutti solo se ci stanno in entrambi gli
stati. Accanto a una pagina nativa, che copre la metà esterna della presa, il pollice SHALL
rispondere su 12 px tutti dentro la colonna.

I nomi dei progetti SHALL stare al loro posto dal primo fotogramma: un'icona non ancora nota non
riserva spazio, e sposta il nome una volta sola, la prima volta che il dispositivo la incontra.

La barra di scorrimento della colonna e della fascia di un progetto fissato SHALL stare nel
margine destro di 6 px, mai sopra una card; a riposo non si vede e quando compare non sposta
niente. Il pollice SHALL potersi trascinare, con una presa di 12 px a cavallo del bordo della
colonna che non toglie clic a nessuna card, e un clic sul resto del binario SHALL scorrere di
una pagina. Fra due righe vicine nello stesso contenitore SHALL esserci un passo solo, 6 px, anche
fra una tessera fissata e le righe della sua fascia, sopra e sotto.

La testata e il piede della colonna SHALL galleggiare sulle righe che ci passano sotto. Il loro
fondo sfocato SHALL avere la forma di una tab (stessi angoli, rientro, distanza dalle righe, filo
e tono) e SHALL comparire solo quando sotto c'è una riga: a riposo non si nota. Oltre la forma, sopra
la testata e sotto il piede, non SHALL vedersi niente delle righe; una riga che si vede appena
sotto la testata SHALL restare cliccabile fino al bordo della forma, e sotto la forma mai. Sul
fondo comparso le icone delle due barre SHALL stare ad almeno 3:1 e i testi ad almeno 4,5:1.
Una riga raggiunta da tastiera SHALL fermarsi fuori da testata e piede. Una chat senza
anteprima SHALL avere il nome al centro della riga. La freccia di una riga che aspetta l'utente SHALL avere lo stesso
inchiostro del nome, in chiaro e in scuro.

#### Scenario: aprire e chiudere un progetto con altri sotto

- **GIVEN** due progetti aperti e una chat sotto di loro
- **WHEN** si chiude e si riapre il primo, campionando ogni fotogramma
- **THEN** card, righe, freccia, secondo progetto e chat partono e arrivano insieme, entro due fotogrammi
- **AND** raggio, rientro e larghezza della card sono gli stessi prima e dopo

#### Scenario: una colonna che non ci sta in altezza

- **GIVEN** più righe di quante ne entrano nella finestra
- **WHEN** si scorre la colonna
- **THEN** l'indicatore sta a destra di ogni card e le righe non cambiano posto né larghezza
- **AND** il fondo della testata compare solo dopo che una riga le è passata sotto, quello del
  piede sparisce quando la lista è finita

#### Scenario: un genitore che aspetta, nel tema scuro

- **GIVEN** una chat con un figlio, tutti e due in attesa dell'utente
- **WHEN** la riga del genitore prende il fondo dell'attesa
- **THEN** la sua freccia ha il colore del nome, non quello del fondo

Al passaggio del mouse i comandi di una riga NON SHALL coprire i suoi conteggi a pastiglia. Una riga di chat
con un turno aperto ha due comandi (ferma e chiudi): la sua fine SHALL tenere il loro posto per tutto il
turno, non solo al passaggio, così un conteggio non si sposta sotto il puntatore che va a premerlo.

#### Scenario: ferma e chiudi accanto al conto dei sottoagenti
- **GIVEN** una chat con un turno aperto e un sottoagente
- **WHEN** il mouse passa sulla sua riga
- **THEN** il quadrato di ferma e il cerchio di chiusura non toccano il conto
