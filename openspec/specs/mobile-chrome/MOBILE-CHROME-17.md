### Requirement: MOBILE-CHROME-17 — Dentro una chat la fila in basso non c'è

Sotto i 768px, con una chat davanti e la colonna chiusa, la fila in basso (`MobileChromeBar`) NON SHALL esserci (30/12,
Attilio: «da mobile inutile mostrare la bottom bar in chat»). «Chat» è ogni pannello con il campo di scrittura di una
chat, anche dentro un progetto. Il campo SHALL stare subito sopra la fascia dell'indicatore (`--sab`) e il trascritto
SHALL guadagnare l'altezza della fila. Con la colonna aperta, e in ogni altra schermata, la fila SHALL esserci.

Il campo SHALL avere un posto solo: aprire e chiudere la colonna NON SHALL spostarlo, la tastiera SHALL spostarlo una
volta sola per verso, e un ricarico SHALL disegnare la chat già così dal primo fotogramma, senza la fila.

Ciò che la fila contava NON SHALL perdersi: in una chat il pulsante che apre la colonna SHALL portare il numero della
campanella (stessa fonte, stesso segno), anche nel suo nome accessibile; a zero, niente. Dove la fila c'è, NON SHALL
portarlo. Gli avvisi (`SystemNoticeBar`) SHALL stare sopra il campo, mai sopra il testo o i tasti, e in una chat vuota,
col campo a metà schermo, in basso sopra l'indicatore. La lista SHALL restare a un tocco, o a uno scorrimento dal bordo.

#### Scenario: una chat davanti
- **GIVEN** un telefono con `--sab` a 34px e una chat davanti
- **THEN** la fila non c'è, il campo finisce 34px sopra il fondo e l'ultima riga è intera sopra il campo

#### Scenario: la colonna e le altre schermate
- **WHEN** si apre la colonna
- **THEN** la fila c'è, e il campo dietro non si è mosso
- **WHEN** si apre la bacheca
- **THEN** la fila c'è

#### Scenario: tastiera e ricarico
- **WHEN** la tastiera si apre e si chiude
- **THEN** il campo fa un solo spostamento per verso
- **WHEN** si ricarica la chat, da sola o dentro un progetto
- **THEN** in nessun fotogramma c'è la fila

#### Scenario: un avviso
- **GIVEN** un avviso acceso
- **THEN** sta sopra il campo, che resta al suo posto, e l'ultima riga è intera sopra l'avviso

#### Scenario: qualcosa aspetta
- **GIVEN** tre card che chiedono una risposta e una chat davanti
- **THEN** il pulsante che apre la colonna porta il numero della campanella, nel nome accessibile anche
- **WHEN** si va sul Profilo
- **THEN** il pulsante non lo porta più
