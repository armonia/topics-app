### Requirement: KEYBOARD-02 — La misura della tastiera non ricorda niente

L'altezza intera della pagina SHALL essere riletta a ogni misura e mai conservata: una
rotazione, il ritorno dell'app dallo sfondo o una tastiera già aperta all'avvio SHALL dare
la stessa risposta di una partenza da zero.

#### Scenario: giro il telefono e torno
- **GIVEN** un telefono girato in orizzontale e rimesso in verticale
- **WHEN** tocco il campo di una chat
- **THEN** il campo sta sopra la tastiera
