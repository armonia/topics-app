### Requirement: MENU-01 — Un menu ha la larghezza del suo ruolo, mai del suo contenuto

Ogni menu, tendina e sottomenu SHALL prendere la larghezza da una scala sola
(`MENU_WIDTH` in `lib/popoverStyles.ts`), per ruolo: 240 px un menu di comandi e
i suoi livelli, 320 px una lista con ricerca o un modulo breve, 420 px un
pannello. Nessun menu SHALL superare la finestra meno 16 px. Una `Select` SHALL
seguire il suo grilletto fra 160 e 320 px. Le altre eccezioni SHALL essere
dichiarate nella scala con il loro perché: la tabella della board, il foglio dei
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
- **THEN** il menu e ogni livello sono larghi 240 px e nessuna riga ne esce
- **WHEN** scelgo Archivia
- **THEN** il menu è chiuso e la domanda sta nel dialogo di conferma dell'app

#### Scenario: una preferenza con la spiegazione
- **WHEN** apro Aspetto dal menu utente
- **THEN** «Lingua» e «Fuso orario» hanno nome e selettore sulla stessa riga, interi, e la spiegazione sotto a tutta larghezza

#### Scenario: il menu di un progetto, col limite e il profilo predefinito
- **WHEN** apro col tasto destro il menu di un progetto a 1440 e a 375 px
- **THEN** è largo 320 px, sta nella finestra, e ogni passo del limite si legge intero, su due righe

#### Scenario: un numero scritto in un punto d'uso
- **GIVEN** un `<Menu>` con `minWidth`, un numero in `width` o una classe `w-…`
- **THEN** `client/src/lib/menuWidth.test.ts` fallisce nominando file e riga
