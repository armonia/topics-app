### Requirement: STORAGE-WAL-04 — La copia dei topic vivi si scrive al massimo una volta al minuto, e solo per ciò che è cambiato

Con agenti al lavoro ogni finestra da 2 s porta un cambiamento vero, e
`topics-cache` (1,2 MB) si riscriveva intera ogni volta: il 30/12/2026 era il
57% di un giornale di 710 MB. La copia dei topic vivi SHALL essere scritta
subito alla prima risposta del server e poi al massimo una volta al minuto,
comunque scaricata su `pagehide` e a documento nascosto. Finché ciò che cambia
resta piccolo, SHALL essere scritto solo quello, in `topics-cache-delta`, senza
riscrivere la copia intera; il boot SHALL leggere le due insieme.

Le anteprime delle chat (`topic-previews-cache`) e la cronologia del browser
SHALL avere la stessa finestra, con la prima scrittura immediata. Togliere un
sito dalla cronologia, o un indirizzo che porta un segreto, SHALL essere scritto
subito.

#### Scenario: venti topic che cambiano stato ogni secondo per due minuti
- **GIVEN** mille topic vivi, venti dei quali cambiano ogni secondo
- **THEN** i byte scritti per la copia SHALL essere meno di un decimo di quelli
  di una riscrittura ogni 2 secondi
- **AND** la lettura al boot SHALL restituire l'ultimo stato scritto, con i topic
  aggiunti e senza quelli tolti
