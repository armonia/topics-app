### Requirement: LAYOUT-TABS-02: La tab di un progetto porta i suoi numeri

Su desktop la tab di un progetto SHALL scrivere, solo nello spazio che resta dopo
il nome intero, i file cambiati in git, i processi accesi, i file aperti e il
budget come «usato oggi/quota» (per esempio 1%/30%). Uno zero NON SHALL essere
scritto. Una tab NON SHALL far partire per sé letture di git, `git fetch` né
interrogazioni dei processi: scrive ciò che l'app sa già, per esempio da una
finestra di quel progetto aperta prima. Quando lo spazio cala i numeri SHALL sparire prima che il nome si
stringa. Ogni numero SHALL dire al passaggio del puntatore cosa conta, e un clic
SHALL portare al suo posto: git, processi e file nella colonna del progetto, il
budget nella pagina dei consumi. Sul telefono i numeri NON SHALL esserci.

#### Scenario: due tab in una finestra larga
- **GIVEN** un progetto con un file modificato, a 1440 px, con due tab
- **THEN** la sua tab scrive il numero dei file cambiati

#### Scenario: 28 tab di progetto mai aperte
- **GIVEN** 28 tab di progetto, 22 sullo stesso repository
- **WHEN** passano più di tre minuti
- **THEN** non è partito nessun `git fetch`, nessuna lettura di stato git e nessuna dei processi

#### Scenario: dodici tab
- **GIVEN** lo stesso progetto con dodici tab
- **THEN** i numeri non ci sono

#### Scenario: un nome più lungo della tab più larga
- **GIVEN** un progetto il cui nome non sta in 320 px
- **THEN** la sua tab non scrive numeri
