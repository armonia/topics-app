### Requirement: CHROME-UNDER-04 — I comandi di una pane stanno sulla barra, non in una riga sotto

Board, file, differenze, modifiche, log e file del computer NON SHALL avere una riga ferma
di comandi sotto la barra: i loro comandi SHALL stare sulla barra che porta il loro nome,
senza ripeterlo (`PaneCommands`). Fa eccezione il solo cursore della board (`KANBAN-108`), che SHALL restare
sempre in vista: dove la barra non ha posto per i suoi nomi sta fermo sotto di lei, e le card gli passano dietro. Dove non ci stanno SHALL raccogliersi in un pulsante che
li apre tutti; la barra NON SHALL scorrere di lato né far uscire un comando dal bordo.

Un'intestazione che serve mentre si scorre (di una colonna della board, della tabella)
SHALL restare ferma sotto la barra, sopra ciò che passa, e fra la barra e lei NON SHALL vedersi
mezza card (30/12). Trascinare una card in cima a una
colonna scorsa SHALL riportare su la colonna.

Sul telefono la ricerca della board SHALL restare una riga sua (`KANBAN-MOBILE-02`), ferma sotto
il titolo, e le card SHALL passarle dietro. Uno
stato che la pagina deve dire («Frenato», «Non salvato») SHALL restare sulla barra quando i
comandi vanno nel pulsante.

#### Scenario: la board larga
- **GIVEN** la board a 1440 px, a colonne, a tabella o per progetto
- **THEN** ricerca, viste e «Nuova» sono sulla barra, e a riposo niente è nascosto
- **WHEN** le card scorrono
- **THEN** passano dietro l'intestazione della colonna e dietro la barra

#### Scenario: poco posto
- **GIVEN** la board a 834 e a 390 px
- **THEN** un pulsante apre tutti i comandi, e niente esce dal bordo

#### Scenario: un canale con poco posto
- **GIVEN** la conversazione di un canale a 834 e a 390 px
- **THEN** accanto all'icona del servizio c'è il nome del progetto, accorciato se è lungo
