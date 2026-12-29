### Requirement: CHAT-FIELD-02 — Il campo della chat è una riga sola

Sotto la card del campo NON SHALL esserci un'altra riga. L'anello del contesto SHALL stare
dentro la card, prima del microfono, col numero solo vicino al limite. In cima al «+» SHALL
esserci il modello con il valore in uso, la modalità veloce e, se la chat si scosta dai permessi
soliti, i permessi con il ritorno al solito; in quel caso il «+» è acceso.

Il modello SHALL comparire nella card solo quando non è quello abituale (o cambiano sforzo,
velocità o strada) e la card è larga almeno 30rem. `/model`, `/effort` e la scorciatoia aprono lo
stesso pannello di prima.

Vuoto, il campo SHALL essere alto una riga a ogni larghezza e in ogni lingua: il segnaposto (messaggio,
risposta, progetto) NON SHALL andare a capo, qualunque cosa gli stia accanto. Su una card più stretta di
32rem il modello SHALL cedere spazio per primo (senza il segno della strada, il nome accorciato ma
leggibile); se non basta, il segnaposto si accorcia sulla sua riga.

#### Scenario: il modello abituale
- **GIVEN** una chat col modello predefinito
- **THEN** la card mostra «+», il testo, l'anello, il microfono e l'invio
- **AND** il «+» dice il nome del modello, e da lì si apre il pannello che lo cambia

#### Scenario: il modello accanto al campo sul telefono
- **GIVEN** una chat con un modello non abituale, a 390 e a 360
- **WHEN** il campo è vuoto
- **THEN** il segnaposto sta su una riga, il campo è alto come i bottoni accanto e il nome del modello si legge

> Prove: `tests/e2e/composer-placeholder-one-line.spec.ts`.
