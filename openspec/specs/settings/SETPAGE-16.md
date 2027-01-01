### Requirement: SETPAGE-16 — Un dispositivo appaiato può tutto o solo ciò che condividi

Sulla riga di ogni proprio dispositivo la sezione Dispositivi SHALL offrire due scelte: «Può tutto»
e «Solo ciò che condividi» (sul telefono dentro il «⋯»). Un dispositivo con la seconda SHALL leggere
solo le chat e le card condivise con lui, al livello dato a ognuna, come un ospite: niente scrittura
in chat, terminali, impostazioni, dispositivi. Il limite SHALL stare nel server, uguale su chiamate,
canale vivo, file e media, e SHALL valere subito, anche su un canale già aperto.

La scelta SHALL farla solo chi può tutto, mai dal dispositivo che la riceve. Il computer che ospita
i dati, uno schermo e una macchina per gli agenti SHALL restare fuori: hanno permessi loro. Un valore
che non si legge SHALL valere «Solo ciò che condividi»; i dispositivi appaiati prima della scelta
SHALL restare come erano.

#### Scenario: Limitare un telefono con l'app aperta
- **GIVEN** un mio telefono con l'app aperta
- **WHEN** scelgo «Solo ciò che condividi»
- **THEN** le sue chiamate a ciò che non è condiviso sono rifiutate e il canale aperto si chiude
- **AND** quello nuovo non riceve niente di una chat non condivisa

#### Scenario: Riprendersi i permessi
- **GIVEN** un dispositivo limitato
- **WHEN** prova a cambiare la propria scelta
- **THEN** il server rifiuta
