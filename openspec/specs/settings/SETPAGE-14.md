### Requirement: SETPAGE-14 — «Cambiate» elenca le scelte diverse dal valore di partenza

La pagina SHALL avere un registro solo che, per ogni impostazione, dice il valore di
partenza, come si legge, come si scrive e come si dice a parole. I valori di partenza
SHALL venire da dove l'app li applica e non SHALL essere riscritti altrove.

Quando almeno una scelta è diversa dal valore di partenza, l'indice SHALL avere in
fondo la voce «Cambiate» con quante sono, e accanto a ogni sezione «1 cambiata» o
«N cambiate». Con nessuna la voce non SHALL esserci. La pagina SHALL elencare per
ognuna il nome, che porta alla voce, la sezione, il valore attuale e il tasto «Torna a
<valore di prima>», che la rimette com'era. Il tasto SHALL stare intero su una riga: dove
non c'è posto accanto SHALL andare sotto il nome, a tutta larghezza. Senza scelte diverse SHALL dire «Tutto come
all'inizio»; finché una fonte non è stata letta non SHALL dirlo, e una lettura fallita
SHALL offrire «Riprova».

#### Scenario: Cambio e rimetto
- **GIVEN** un'installazione dove nessuno ha scelto niente
- **WHEN** ingrandisco il testo e apro «Cambiate» dall'indice
- **THEN** c'è una riga col testo, 16 px, e il tasto «Torna a 13 px»; premendolo la riga sparisce
- **AND** la voce «Cambiate» non è più nell'indice

#### Scenario: Il nome porta alla voce
- **GIVEN** la pagina «Cambiate» con una riga
- **WHEN** premo il nome
- **THEN** si apre la sua sezione con la voce in evidenza

#### Scenario: Il valore di prima più lungo, sul telefono
- **GIVEN** il numero sul Dock cambiato, su uno schermo largo 375
- **WHEN** apro «Cambiate»
- **THEN** «Torna a Tutto ciò che è acceso» è intero su una riga, sotto il nome e a tutta larghezza
- **AND** «Torna a Mai» resta accanto al suo valore
