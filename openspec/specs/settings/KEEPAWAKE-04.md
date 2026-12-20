### Requirement: KEEPAWAKE-04 - Sveglio qualche minuto prima di un job programmato, se la persona lo chiede

Con un anticipo impostato (minuti, da 1 a 30) Topics SHALL tenere la stessa
asserzione anche mentre il prossimo job programmato (le card ricorrenti
comprese) parte entro quell'anticipo, senza turni in volo. La finestra SHALL
essere solo nel futuro: un job scaduto che non parte non SHALL tenere sveglio il
computer. Un valore assente vale 0, cioè spento: chi non tocca nulla non vede
cambiare nulla.

#### Scenario: un job tra due minuti, anticipo tre
- **GIVEN** anticipo 3 minuti, nessun turno in volo, un job dovuto tra 2 minuti
- **WHEN** passa il controllo periodico
- **THEN** l'asserzione SHALL esistere, e SHALL sparire quando l'orario del job è passato
