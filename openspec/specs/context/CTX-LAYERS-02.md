### Requirement: CTX-LAYERS-02 — Dall'ispettore si modifica il testo intero

Lo strato Agente dell'ispettore SHALL offrire sempre la modifica del prompt di sistema della
chat, anche quando è vuoto. L'editor di una fonte SHALL partire dal testo intero e mai
dall'anteprima, che è tagliata. Un salvataggio non riuscito SHALL lasciare aperto l'editor
con il testo scritto.

#### Scenario: un prompt più lungo dell'anteprima
- **GIVEN** una chat con un prompt di sistema oltre i 200 caratteri
- **WHEN** l'utente apre l'editor, aggiunge una riga e salva
- **THEN** il prompt salvato contiene tutto il testo di prima più la riga
- **AND** il peso dello strato Agente cresce

#### Scenario: una chat senza prompt
- **GIVEN** una chat senza prompt di sistema
- **WHEN** l'utente apre l'ispettore
- **THEN** lo strato Agente mostra la riga del prompt con il suo pulsante di modifica
