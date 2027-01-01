### Requirement: LAYOUT-50 — Chiuso vuol dire chiuso

Chiusa una riga che ne tiene altre (cartella, progetto, chat con figli), sotto NON SHALL restare niente: né la chat davanti,
né chi lavora, né chi chiede, né sotto-agenti, card o pagine. La riga chiusa SHALL dire tutto coi suoi totali e col suo colore
(LAYOUT-47) e, se la riga davanti è lì dentro a qualunque profondità, SHALL accendersi al suo posto.

NIENTE SI RIAPRE DA SOLO. Una chat che parte, chiede o finisce, una scheda aperta o chiusa altrove, un ricarico NON SHALL
riaprire ciò che la persona ha chiuso. SHALL aprirsi se la persona va apposta a una riga che è lì dentro (campanella, una
domanda, un link) e mentre una ricerca trova qualcosa dentro.

IL SERVER NON CONTRADDICE LA PERSONA. Finché non ha registrato la chiusura di una cartella, nessuna sua risposta e nessun
elenco letto prima SHALL riaprirla; se in quel momento non risponde, la chiusura SHALL ripartire da sola finché non arriva,
senza avvisi. Se il server la rifiuta, vale ciò che dice il server.

#### Scenario: un progetto chiuso con agenti al lavoro
- **GIVEN** un progetto aperto con la chat davanti, una che lavora, una che chiede e una in errore
- **WHEN** la persona lo chiude
- **THEN** sotto non resta nessuna riga, e quella del progetto è accesa come davanti, coi totali di prima

#### Scenario: due cartelle chiuse mentre il server è lento
- **GIVEN** un server che risponde dopo 3 secondi
- **WHEN** la persona chiude una cartella e subito dopo un'altra
- **THEN** restano chiuse tutte e due, anche quando arriva la risposta alla prima

#### Scenario: il server si sta riavviando
- **GIVEN** un server che risponde con un errore
- **WHEN** la persona chiude una cartella
- **THEN** resta chiusa, e quando il server torna la trova chiusa anche lui

#### Scenario: un'altra scheda e un ricarico
- **GIVEN** un progetto chiuso a mano, con la sua scheda ancora aperta
- **WHEN** la persona apre un'altra chat, o ricarica
- **THEN** il progetto è ancora chiuso
