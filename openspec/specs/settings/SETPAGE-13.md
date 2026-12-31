### Requirement: SETPAGE-13 — La sezione Sistema dice come sta il terreno degli agenti, chi lavora e quanto costa

La sezione Sistema SHALL avere in cima un indice «Vai a», sempre in vista, e le voci
Salute, Agenti e lavori, Prestazioni, Terminali vivi, Processi (solo dove c'è l'hub),
Spazio su disco e Strumenti degli agenti, ognuna con il suo indirizzo. La Salute SHALL
dire un problema per riga, col bottone che porta dove si aggiusta, e con nessun problema
una riga sola. Il campionamento veloce, la lettura dei terminali e quella del disco
SHALL girare solo mentre la loro voce è a schermo. Ogni lettura fallita SHALL dirlo e
offrire «Riprova».

#### Scenario: Ogni voce per indirizzo
- **GIVEN** la pagina Impostazioni
- **WHEN** apro `#impostazioni/system/<voce>`
- **THEN** il titolo della voce è in vista ed evidenziato

#### Scenario: Terminali fuori vista
- **GIVEN** la sezione Sistema in cima
- **WHEN** non ho scorso fino ai terminali
- **THEN** l'elenco dei terminali non viene chiesto al server

#### Scenario: Scrivere in un terminale
- **GIVEN** un terminale acceso fuori da Topics
- **WHEN** lo apro, scrivo una riga e premo Invio
- **THEN** il server riceve la riga e il campo si svuota

#### Scenario: Senza hub
- **GIVEN** un'installazione senza hub
- **THEN** non c'è la riga Processi, né la voce nell'indice, né Funzionalità
