## ADDED Requirements

### Requirement: HOLD-30 — «Aspetta una persona» è UNA regola, calcolata dal server

Se una card o una chat aspetta una persona SHALL essere deciso da una funzione sola (`waitOnPerson`), sul testo intero e sul server, e SHALL viaggiare come campo. Nessun client SHALL rifare il calcolo sull'anteprima del testo.

#### Scenario: una domanda in fondo a un testo lungo
- **GIVEN** una card in review la cui domanda sta oltre i primi 240 caratteri
- **WHEN** si apre la board
- **THEN** la card è fra quelle che aspettano una persona

#### Scenario: una causa di macchina non aspetta una persona
- **GIVEN** una card ferma perché un nodo non è pronto
- **WHEN** si calcola chi aspetta una persona
- **THEN** la card non è fra quelle

### Requirement: HOLD-31 — Un elenco, un numero

`GET /api/needs-you` SHALL rispondere l'elenco di ciò che aspetta una persona, su tutte le board, una riga per cosa, e ogni numero (Dock, tray, PWA, campanella) SHALL contare quelle righe quando `dockCount` è `needs-you`. Con il default `lit` ogni numero SHALL restare quello di oggi.

#### Scenario: una cosa in due posti è una riga
- **GIVEN** una voce del registro che nomina una card aperta che aspetta una persona
- **WHEN** si legge `/api/needs-you`
- **THEN** compare una riga sola per quella card

#### Scenario: la card si chiude, la voce si chiude
- **GIVEN** una voce legata a una card
- **WHEN** la card va in done
- **THEN** la voce non è più nell'elenco

### Requirement: HOLD-32 — Una domanda di una persona non si perde

Una voce senza `ttl` SHALL restare aperta finché qualcuno la chiude. Nessuna regola automatica SHALL chiudere una card su cui una persona ha scritto dopo la consegna.

#### Scenario: sessanta giorni dopo
- **GIVEN** una voce senza `ttl` aperta sessanta giorni fa
- **WHEN** gira la pulizia
- **THEN** la voce è ancora aperta

### Requirement: HOLD-33 — Una nota di sistema per causa si sostituisce

Le note di sistema sulla stessa card per la stessa causa (sessioni esterne vive) SHALL stare in un solo spazio che si sostituisce, non accumularsi.

#### Scenario: due sessioni esterne in sequenza
- **GIVEN** una card con una nota «sessione esterna»
- **WHEN** la dispatcher ne scrive un'altra
- **THEN** la card ne ha una sola
