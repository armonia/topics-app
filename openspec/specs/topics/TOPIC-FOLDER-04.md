### Requirement: TOPIC-FOLDER-04 — Ogni cartella e ogni progetto ha un colore suo

Ogni cartella e ogni progetto della colonna SHALL avere una tinta sua, chiusi e aperti: quella scelta dalla persona, o per un
progetto quella della sua icona; dove non c'è, una ricavata dal suo id fra quelle di fabbrica (`ownTint.ts`), più chiara di
una scelta. Un'icona nera o grigia non dà colore. La tinta SHALL valere per la riga e per ciò che contiene, e ripartire da
capo dentro ogni contenitore: lo stesso colore scelto è uguale a ogni profondità.

Una chat con figli SHALL avere la sua solo da aperta, per avvolgerli. Una chat senza figli SHALL prendere quella di chi la contiene.

LA TINTA NON CAMBIA MAI DA SOLA. Quella di fabbrica SHALL venire solo dall'id: aggiungere, spostare, chiudere, archiviare o
riaprire una riga NON SHALL cambiare quella di nessuna, neppure la sua, e SHALL essere la stessa su ogni dispositivo. Due vicini
uguali possono capitare. Finché l'icona di un progetto non ha risposto, il progetto SHALL restare senza tinta.

Una tinta di fabbrica SHALL stare ad almeno 30 gradi dai colori degli stati (ambra, rosso, blu), che restano i più forti della
colonna. Ogni testo SHALL restare almeno a 4,5:1, in chiaro e scuro.

#### Scenario: una riga nuova, spostata, archiviata, riaperta
- **GIVEN** sette cartelle senza colore scelto
- **WHEN** se ne aggiunge una, se ne sposta una anche dentro un'altra, se ne archivia una e la si riapre
- **THEN** ognuna ha ancora la tinta di prima

#### Scenario: il colore scelto dalla persona
- **GIVEN** una cartella a cui la persona dà un colore
- **THEN** la cartella ha quello, e le altre tengono il loro

#### Scenario: una riga che chiede fra le tinte
- **GIVEN** un progetto con la sua tinta e dentro una chat che chiede, una in errore e una con novità
- **THEN** le tre righe sono ambra, rossa e blu piene, come fuori da ogni tinta
