### Requirement: TOOLTIP-03 — Il suggerimento sta accanto a ciò di cui parla, e non lo copre

La distanza fra il suggerimento e il suo elemento SHALL essere sempre fra 4 e 8 px, su un
lato qualsiasi: più lontano non si capisce a cosa si riferisce. Se l'elemento sta dentro
una riga, la distanza si misura dalla riga. Il suggerimento NON SHALL mai coprire il
proprio elemento né la riga sotto il puntatore, NON SHALL prendere il mouse, SHALL restare
dentro la finestra, SHALL essere largo al massimo 280 px e alto al massimo otto righe.

Fra i lati SHALL vincere quello che copre meno comandi e meno testo, scorrendo lungo il
lato per scansarli; un comando sulla stessa linea dell'elemento conta il doppio, perché è
lì che va il puntatore dopo.

#### Scenario: un tasto con un lato libero
- **GIVEN** un tasto con controlli accanto e un lato libero
- **WHEN** il suggerimento compare
- **THEN** SHALL stare a 4-8 px dal tasto e NON SHALL toccare i controlli vicini

#### Scenario: un'icona in testa alla barra laterale
- **GIVEN** un'icona con comandi su ogni lato
- **WHEN** il suggerimento compare
- **THEN** SHALL stare comunque a 4-8 px, senza coprire le icone sulla sua linea

#### Scenario: un'icona al bordo della finestra
- **GIVEN** un'icona contro un bordo o un angolo
- **WHEN** il suggerimento compare
- **THEN** SHALL stare tutto dentro la finestra, a 4-8 px dall'icona
