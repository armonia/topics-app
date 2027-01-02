### Requirement: LAYOUT-TABS-02: La tab di un progetto porta i suoi numeri

Su desktop la tab di un progetto SHALL scrivere accanto al nome i file cambiati in git, i processi accesi, i file aperti e il
budget come «usato oggi/quota» (per esempio 1%/30%). Uno zero NON SHALL essere
scritto. Una tab NON SHALL far partire per sé letture di git, `git fetch` né
interrogazioni dei processi: scrive ciò che l'app o il server sanno già. Per le
finestre mai aperte nella pagina legge i file dal record delle tab sincronizzato
e lo stato git dall'unica lettura `GET /api/git/known`, che restituisce i
repository già sorvegliati e non lancia git; i processi dall'unica lettura
`GET /api/scripts`, senza porte. Un dato che nessuno conosce NON
SHALL lasciare un posto vuoto.

QUANDO LO SPAZIO CALA cede prima il nome, fino a una tab di 144 px (in una fila sotto i 600 cede ancora, ma dopo i numeri), poi questi numeri, dal meno
importante (file, processi, git, budget). Il numero delle domande che aspettano la persona NON SHALL
sparire mai né essere tagliato, in nessuna densità: la tab NON SHALL scendere sotto la larghezza che
gli serve, e sul telefono, ridotta a quadratino, SHALL mostrare icona e numero, non un puntino. È la sola
cosa sulla tab che chiede qualcosa. Sul progetto in primo piano non c'è: lo dicono le chat della sua barra
(TABSLOT-02). Ogni numero SHALL dire al passaggio del puntatore cosa conta, e un clic
SHALL portare al suo posto: git, processi e file nella colonna del progetto, il
budget nella pagina dei consumi. Sul telefono i numeri NON SHALL esserci.

LE DOMANDE DELLE TAB FUORI VISTA. Quando la fila scorre, in fondo SHALL restare fermo un numero sull'ambra piena delle tab che chiedono,
con quante domande aspettano nelle tab che non si vedono, di chat o di progetto: un clic SHALL portare alla prima.
Una tab in vista lo dice da sé e NON SHALL contare qui, come la chat in primo piano, che ha le domande sullo schermo.
Senza domande fuori vista NON SHALL esserci, né lasciare un posto vuoto. Se le tab ci stanno tutte NON SHALL
comparire: NON SHALL tagliare lui l'ultima tab col posto che prende.

#### Scenario: due tab in una finestra larga
- **GIVEN** un progetto con un file modificato, a 1440 px, con due tab
- **THEN** la sua tab scrive il numero dei file cambiati

#### Scenario: 28 tab di progetto mai aperte
- **GIVEN** 28 tab di progetto, 22 sullo stesso repository
- **WHEN** passano più di tre minuti
- **THEN** non è partito nessun `git fetch`, nessuna lettura di stato git e nessuna dei processi; al più una lettura `/api/git/known` e una `/api/scripts` per tutte insieme

#### Scenario: un progetto mai aperto nella pagina
- **GIVEN** un progetto con un file aperto, uno modificato e un processo acceso, che il server sorveglia già
- **WHEN** la pagina si carica senza aprirne la finestra
- **THEN** la sua tab scrive i tre numeri e nessuna lettura di stato è partita per lui

#### Scenario: dodici tab
- **GIVEN** lo stesso progetto con dodici tab
- **THEN** i numeri non ci sono

#### Scenario: un nome più lungo della tab più larga
- **GIVEN** un progetto il cui nome non sta in 480 px
- **THEN** il nome è tagliato e i suoi numeri si leggono

#### Scenario: venti tab, e in un progetto aspettano due domande
- **GIVEN** una barra di 20 tab a 1024 px, con un progetto non in primo piano che ha due domande aperte
- **THEN** finché la sua tab è fuori vista, in fondo alla fila c'è il 2, e un clic porta alla domanda
- **WHEN** la fila scorre fino a quella tab
- **THEN** il 2 è sulla tab, intero, e in fondo alla fila non c'è più
