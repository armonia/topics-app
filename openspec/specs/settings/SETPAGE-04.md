### Requirement: SETPAGE-04 — Le scelte sull’aspetto e sulla colonna si vedono mentre si fanno

Aspetto SHALL mostrare i temi come finestre in miniatura e un'anteprima della
finestra che segue testo, densità e larghezza della chat; Colonna e tab SHALL
mostrare la colonna come la lasciano le scelte in corso. I nomi nelle anteprime
SHALL essere d'esempio, mai quelli della persona. Una voce diversa dal valore
di partenza SHALL mostrarlo accanto al nome, con un clic per tornarci. I
controlli dello stesso tipo SHALL finire sullo stesso bordo, e le tendine avere
una sola larghezza.

Memoria, processore e fluidità in fondo alla colonna SHALL avere ognuno il suo interruttore,
accesi all'inizio: spento, la cifra SHALL sparire dalla colonna e dall'anteprima, il nome resta.

#### Scenario: Il testo più grande si vede subito
- **GIVEN** Aspetto con il testo a 13 px
- **WHEN** porto il testo a 16 px
- **THEN** l’anteprima e l’app usano 16 px, accanto a «Testo» c’è «13 px», e dopo un ricarico è ancora 16
