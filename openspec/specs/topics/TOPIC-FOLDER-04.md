### Requirement: TOPIC-FOLDER-04 — Ogni cartella e ogni progetto è un riquadro suo, grigio se nessuno gli ha dato un colore

Ogni cartella e ogni progetto della colonna SHALL avere un riquadro suo attorno a sé e a ciò che contiene, anche dentro una
cartella, chiuso e aperto. Il riquadro SHALL essere grigio; SHALL avere un colore solo se l'ha scelto la persona. Né l'id né
l'icona di un progetto danno colore al riquadro.

Il colore NON SHALL passare da chi contiene a chi è contenuto: ogni riquadro riparte da capo e il suo fondo SHALL coprire quello di
fuori, senza lasciarlo trasparire, anche nell'app con la finestra traslucida. Lo stesso colore SHALL essere uguale a ogni profondità.
Dentro un colore il grigio SHALL essere sempre lo stesso; grigio dentro grigio SHALL cambiare di un passo, fino al terzo livello.

Chiudere e aprire SHALL cambiare solo l'altezza: posto, larghezza, raggio e fondo della riga restano. Ambra, rosso e blu delle righe
SHALL essere gli stessi sopra un grigio e sopra un colore. La riga davanti SHALL avere un fondo che nessun riquadro ha. Ogni testo SHALL restare almeno a 4,5:1, in chiaro e scuro.

#### Scenario: senza colore dentro una cartella verde
- **GIVEN** una cartella verde con dentro un progetto e una sottocartella senza colore, con un suo progetto
- **THEN** i tre sono grigi, e il verde si vede solo attorno a loro

#### Scenario: un colore scelto dentro un altro
- **GIVEN** una cartella verde con dentro una viola scelta dalla persona, con dentro un progetto
- **THEN** la sottocartella è viola come lo sarebbe da sola, e il progetto è grigio

#### Scenario: tre grigi uno dentro l'altro
- **GIVEN** una cartella, una sottocartella e un progetto, tutti senza colore
- **THEN** ogni riquadro ha un grigio diverso da quello che lo contiene

#### Scenario: la riga davanti
- **GIVEN** un riquadro grigio con dentro righe chiuse e un riquadro più scuro
- **WHEN** la persona va su una di quelle righe
- **THEN** il suo fondo si distingue da quello di ogni riga e riquadro vicino

#### Scenario: una cartella nuova
- **WHEN** la persona fa una cartella senza toccare il colore
- **THEN** nella finestra è scelto «Nessun colore», e la cartella è grigia

#### Scenario: chiudere
- **WHEN** la persona chiude la sottocartella
- **THEN** la sua riga resta dov'era, con lo stesso riquadro
