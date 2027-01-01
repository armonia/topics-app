### Requirement: MENU-01 — Un menu ha la larghezza del suo ruolo, mai del suo contenuto

Ogni menu, tendina e sottomenu SHALL prendere la larghezza da una scala sola
(`MENU_WIDTH` in `lib/popoverStyles.ts`), per ruolo: 240 px un menu di comandi e
i suoi livelli, 320 px il menu di una riga della colonna e i suoi livelli, uguale per
chat, progetto, cartella, pagina e terminale, 320 px una lista con ricerca o un modulo breve, 420 px un
pannello. Nessun menu SHALL superare la finestra meno 16 px. Una `Select` SHALL
seguire il suo grilletto fra 160 e 320 px, più lo spazio della spunta, e SHALL allargarsi, fino a un
pannello, quanto basta perché una scelta che nel grilletto sta su una riga ci stia anche nell'elenco. Il menu utente e il pannello degli avvisi di sistema, che si
aprono da una riga larga quanto la colonna, SHALL essere largo quanto quella riga e partire dal suo
stesso bordo, mai sotto 320 px, e SHALL seguirla se la colonna cambia larghezza. Le altre eccezioni SHALL essere
dichiarate nella scala con il loro perché: la tendina della board di un progetto,
232 px, che resta dentro la colonna a ogni sua larghezza, la tabella della board, il foglio dei
provider, il visore dei file. Un livello SHALL avere la larghezza del menu che lo
ospita, salvo che sia un modulo o un pannello di dati.

La larghezza NON SHALL cambiare passando da un livello all'altro, né quando
arrivano i dati: un nome lungo si tronca, una frase va a capo. Un controllo SHALL
fallire se un punto d'uso scrive una larghezza sua.

In un livello da 320 px la spiegazione di una preferenza SHALL stare sotto la
riga, larga quanto la riga, col nome e il controllo da soli sulla prima.

#### Scenario: un titolo di 80 caratteri
- **GIVEN** una chat con un titolo di 80 caratteri
- **WHEN** apro il suo menu e passo su Cambia colore, Disposizione e Sposta
- **THEN** il menu e ogni livello sono larghi 320 px, come il menu di un progetto, e nessuna riga ne esce
- **WHEN** scelgo Archivia
- **THEN** il menu è chiuso e la domanda sta nel dialogo di conferma dell'app

#### Scenario: il menu utente segue la colonna
- **GIVEN** la colonna a 256, a 320 e alla sua larghezza massima, 400 px
- **WHEN** apro il menu utente
- **THEN** il suo bordo sinistro è quello della scheda utente, e quello destro anche dove la scheda è larga almeno 320 px; altrove il menu è largo 320 px

#### Scenario: una scelta più lunga di quella in vigore
- **GIVEN** una tendina stretta, col valore corto, e fra le scelte una più lunga
- **WHEN** la apro a 375, 834 e 1440 px
- **THEN** ogni scelta che nel grilletto starebbe su una riga è su una riga, e l'elenco sta nella finestra

#### Scenario: una preferenza con la spiegazione
- **WHEN** apro Aspetto dalle Impostazioni
- **THEN** «Lingua» e «Fuso orario» hanno nome e selettore sulla stessa riga, interi, e la spiegazione sotto a tutta larghezza

#### Scenario: il menu di un progetto, col limite e il profilo predefinito
- **WHEN** apro col tasto destro il menu di un progetto a 1440 e a 375 px
- **THEN** è largo 320 px, sta nella finestra, e ogni passo del limite si legge intero, su due righe

Un menu contestuale aperto NON SHALL cambiare posizione. Si apre sotto e a destra
del punto, si ribalta solo dove l'altro lato lo contiene intero, altrimenti sale
di quanto manca. Ciò che arriva dopo lo allunga fino al suo limite (il margine
della finestra, o il punto se è aperto verso l'alto) e da lì scorre dentro.

Una voce che arriva dopo l'apertura SHALL aggiungersi solo in fondo al menu, mai
sopra o in mezzo a voci già disegnate. Una voce che non si può usare SHALL
mancare, oppure dire il perché: non resta spenta senza spiegazione.

#### Scenario: una voce che arriva in ritardo
- **GIVEN** il menu di un progetto aperto a 1440x900 e a 1440x700, col limite e una voce ancora in lettura
- **WHEN** arrivano
- **THEN** `top` e `left` sono quelli dell'apertura, nessuna voce già disegnata si sposta, quelle in ritardo stanno tutte in fondo, e l'ultima si raggiunge scorrendo il menu

#### Scenario: un progetto accorpato, o padre di tre
- **GIVEN** il menu aperto di un progetto accorpato a un altro, oppure di un padre con tre figli accorpati
- **WHEN** arrivano «Separa» e «Togli», o i tre «Separa»
- **THEN** «Chiudi» e «Archivia» sono dov'erano, e le voci nuove stanno sotto a tutto

#### Scenario: l'hub risponde prima dei dati del progetto
- **GIVEN** il menu di un progetto aperto prima che l'hub abbia risposto
- **WHEN** risponde l'hub, e solo dopo arrivano i dati del progetto
- **THEN** la sua sezione c'è, una volta sola, in fondo al menu, e «Archivia» è dov'era

#### Scenario: niente a cui accorpare
- **WHEN** il progetto è l'unico
- **THEN** «Accorpa nel progetto…» non c'è

#### Scenario: i progetti di «Sposta» arrivano in ritardo
- **WHEN** l'elenco dei progetti arriva col livello già aperto
- **THEN** si aggiunge dopo ciò che è già elencato

#### Scenario: le scelte del profilo predefinito
- **WHEN** apro il menu di un progetto
- **THEN** Motore, Modello, Effort, Fast e Delega hanno l'etichetta a sinistra e la scelta a destra, tutte con la stessa x e la stessa larghezza, senza testo tagliato, e icone, titoli ed etichette partono dalla stessa x

#### Scenario: un numero scritto in un punto d'uso
- **GIVEN** un `<Menu>` con `minWidth`, un numero in `width` o una classe `w-…`
- **THEN** `client/src/lib/menuWidth.test.ts` fallisce nominando file e riga
