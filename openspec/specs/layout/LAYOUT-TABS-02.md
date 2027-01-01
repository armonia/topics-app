### Requirement: LAYOUT-TABS-02: La tab di un progetto porta i suoi numeri

Su desktop la tab di un progetto SHALL scrivere, solo nello spazio che resta dopo
il nome intero, i file cambiati in git, i processi accesi, i file aperti e il
budget come «usato oggi/quota» (per esempio 1%/30%). Uno zero NON SHALL essere
scritto. Una tab NON SHALL far partire per sé letture di git, `git fetch` né
interrogazioni dei processi: scrive ciò che l'app o il server sanno già. Per le
finestre mai aperte nella pagina legge i file dal record delle tab sincronizzato
e lo stato git dall'unica lettura `GET /api/git/known`, che restituisce i
repository già sorvegliati e non lancia git; i processi dall'unica lettura
`GET /api/scripts`, senza porte. Un dato che nessuno conosce NON
SHALL lasciare un posto vuoto. Quando lo spazio cala i numeri SHALL sparire prima che il nome si
stringa. Ogni numero SHALL dire al passaggio del puntatore cosa conta, e un clic
SHALL portare al suo posto: git, processi e file nella colonna del progetto, il
budget nella pagina dei consumi. Sul telefono i numeri NON SHALL esserci.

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
- **GIVEN** un progetto il cui nome non sta in 720 px, o a cui la fila non lascia il nome intero
- **THEN** la sua tab non scrive numeri
