### Requirement: LAYOUT-TABS-01: Ogni tab è larga quanto il suo nome

Su desktop una tab SHALL essere larga quanto serve al suo nome intero, fra 96 e
320 px (una tab browser almeno 200, una board 190). Quando le tab non ci stanno
SHALL stringersi insieme, e SHALL perdere più spazio quella usata meno di recente.
Finché nella barra ci stanno 96 px per tab, cambiare tab NON SHALL cambiare le
larghezze. Il passaggio del puntatore NON SHALL cambiarne nessuna. Sul telefono
le larghezze restano quelle di `LAYOUT-42`.

#### Scenario: tre nomi di lunghezza diversa
- **GIVEN** tre chat con nomi di lunghezza diversa in una barra larga
- **THEN** le tre tab hanno larghezze diverse e nessun nome che ci starebbe è tagliato

#### Scenario: la barra si riempie
- **GIVEN** più tab di quante ne stiano al loro nome intero
- **THEN** si stringono insieme, e quella usata meno di recente è la più stretta a parità di nome

#### Scenario: il puntatore passa sulle tab
- **WHEN** il puntatore passa su ogni tab
- **THEN** nessuna larghezza cambia
