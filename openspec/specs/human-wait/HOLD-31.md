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
