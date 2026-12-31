### Requirement: TOPIC-FOLDER-04 — Ogni cartella e ogni progetto ha un colore suo

Ogni cartella e ogni progetto della colonna SHALL avere una tinta sua, chiusi e aperti: quella scelta dalla persona, o per un
progetto quella della sua icona; dove non c'è, una ricavata dal suo id fra quelle di fabbrica (`ownTint.ts`), più chiara di
una scelta. Un'icona nera o grigia non dà colore. La tinta SHALL valere per la riga e per ciò che contiene, e ripartire da
capo dentro ogni contenitore: lo stesso colore scelto è uguale a ogni profondità.

Una chat con figli SHALL avere la sua solo da aperta, per avvolgerli. Una chat senza figli SHALL prendere quella di chi la contiene.

Una tinta di fabbrica NON SHALL essere uguale a quella del vicino sopra o sotto, né a quella del contenitore, e SHALL stare ad
almeno 30 gradi dai colori degli stati (ambra, rosso, blu), che restano i più forti della colonna. Finché un contenitore ha
una tinta per ogni riga, l'ordine delle righe NON SHALL cambiarle. Ogni testo SHALL restare almeno a 4,5:1, in chiaro e scuro.

#### Scenario: una cartella senza colore con due progetti
- **GIVEN** una cartella e due progetti senza colore né icona
- **THEN** la cartella e i due progetti hanno tre tinte diverse, le stesse dopo un ricarico e se si scambiano di posto

#### Scenario: il colore scelto dalla persona
- **GIVEN** una cartella a cui la persona ha dato un colore
- **THEN** la cartella ha quello, e le righe accanto con una tinta di fabbrica ne hanno un'altra

#### Scenario: una riga che chiede fra le tinte
- **GIVEN** un progetto con la sua tinta e dentro una chat che chiede, una in errore e una con novità
- **THEN** le tre righe sono ambra, rossa e blu piene, come fuori da ogni tinta
