### Requirement: TOOLTIP-03 — Il suggerimento non copre ciò di cui parla né ciò che gli sta accanto

Il suggerimento NON SHALL mai coprire il proprio elemento né prendere il mouse, SHALL
restare dentro la finestra, SHALL essere largo al massimo 280 px e alto al massimo otto
righe. Fra i lati SHALL scegliere il primo che non copre né controlli né testo; se
nessuno è libero SHALL scegliere quello che copre meno.

#### Scenario: un tasto in mezzo ad altri
- **GIVEN** un tasto con controlli accanto e spazio libero vicino
- **WHEN** il suggerimento compare
- **THEN** NON SHALL toccare né il tasto né i controlli vicini
