# I 20 file e2e più lenti: cosa resta nel browser e perché

Misure del 28/12, in un contenitore Linux a 4 core, solo Chromium, stessa macchina
prima e dopo. **In CI non è stato misurato niente** e WebKit non è installato qui.

## Risultato

| | prima | dopo |
|---|---:|---:|
| secondi, 20 file | 1.640 | 1.215 |
| casi nel browser | 154 | 148 |
| secondi, i 5 file toccati | 439 | 106 |
| secondi, i 15 file non toccati | 1.202 | 1.110 |

I 15 file non toccati si muovono dell'8% da soli (durante la misura «prima»
giravano anche altre prove): il guadagno dovuto alle modifiche è di circa 333 s,
il 20%. **Dimezzare non è raggiunto.**

## Per file

«Solo il browser» = che cosa può vedersi rompere solo lì.

| file | s prima | s dopo | casi (nel browser) | solo il browser vede | fatto |
|---|---:|---:|---|---|---|
| sleep-wake-recovery | 198 | 198 | 2 → 2 | riaggancio della pagina dopo un server o un ai-bridge fermo | niente: le pause di 100 s e 60 s sono il caso |
| chat-turn-end-still | 136 | 38 | 6 → 6 | pixel che si muovono a fine turno | attesa fissa tolta |
| chat-accordion-no-shift | 137 | 120 | 20 → 20 | geometria a ogni fotogramma, fuoco da tastiera | niente |
| long-session-growth | 138 | 110 | 1 → 1 | memoria, nodi e listener che restano | niente: meno cicli = rilevatore meno sensibile |
| chat-infinite-scroll | 132 | 126 | 14 → 14 | scorrimento, ancoraggio, tastiera | niente |
| chat-silent-tool-live-relight | 105 | 8 | 1 → 1 | lo Stop che torna sulla pagina viva | orologio della pagina e rilascio del turno |
| chat-silent-tool-live-cut-history | 94 | 28 | 4 → 4 | corsa fra risposta troncata, storia in volo e socket | idem |
| chat-silent-tool-live | 72 | 12 | 2 → 2 | lo Stop durante uno strumento muto | idem |
| project-chat-live-turn | 86 | 83 | 8 → 8 | socket e pannelli nascosti (lista virtuale) | niente |
| browser-pane-attach | 73 | 72 | 8 → 8 | pannello che si monta e apre la sua socket | niente |
| usability-audit | 62 | 54 | 14 → 14 | dimensioni dei bersagli, contrasto, copertura | niente |
| bell-groups | 61 | 46 | 5 → 5 | foglio sul telefono, ordine disegnato, riprova | niente; candidato: le attese del polling dell'hub |
| chat-scroll-down-jitter | 55 | 51 | 3 → 3 | sobbalzi mentre si scorre | niente |
| chat-fork-new-chat | 53 | 50 | 11 → 11 | scheda, fuoco, menu | niente; candidato: rotta di rifiuto e export (2 casi, 3 s) |
| split-dnd-matrix | 48 | 48 | 24 → 24 | trascinamento e geometria | niente |
| context-features | 45 | 44 | 6 → 6 | livelli di menu, telefono | niente; candidato: le attese del polling dell'hub |
| chat-join-mid-turn | 42 | 41 | 2 → 2 | bolla senza buchi mentre il turno corre | niente |
| chat-native-tool-phases | 41 | 38 | 5 → 5 | stato della riga nel tempo, modulo della domanda | niente |
| board-dispatch-load-gauge | 32 | 19 | 13 → 7 | popover, freni, spesa, geometria, telefono | 6 casi scesi in un test di componente |
| agents-jobs | 30 | 29 | 5 → 5 | foglio sul telefono, navigazione a livelli | niente; candidato: le attese del polling dell'hub |

Ogni funzione tiene il suo percorso vero nel browser: nessun file è stato svuotato.

## Guasti provati

Ogni guasto è stato introdotto nel codice, con la prova vecchia e la nuova lanciate
sullo stesso guasto, poi tolto.

| guasto | casi rossi, uguali fra vecchia e nuova |
|---|---|
| anello del carico arrotondato a una cifra | GAUGE-01, 02, 03 |
| secondo indicatore nel pannello delle impostazioni | GAUGE-05 |
| Mac non misurato scritto come 0% | GAUGE-08 |
| chip della coda controlli anche con zero in attesa | GAUGE-CQ0 |
| la bolla rinominata a fine turno ripete l'animazione d'ingresso | tutti e 6 di fine turno |
| il registro perde un turno vivo dopo 2 s | 3 di turno silenzioso (storia in volo: riga, turno successivo; chi guarda) |
| una riga viva non riaccende un turno chiuso | rilancio dello Stop |
| una storia più vecchia della fine (o dello Stop) riaccende il turno | 3 (riga, turno finito, Stop premuto) |
| la risposta troncata spegne chi ha inviato | 2 (riga, chi ha inviato) |

Il guasto della bolla rinominata ha trovato un errore nella prima versione veloce:
il caso «risposta rapida» restava verde, perché il turno finiva mentre l'animazione
d'ingresso era ancora in corso. Ora il campionatore registra il turno vivo per
1,5 s prima di lasciarlo finire.

## Cosa resta per andare oltre il 20%

I file che misurano solo geometria, scorrimento, trascinamento e memoria
(accordion, infinite-scroll, long-session, usability, jitter, split-dnd) valgono
circa 510 s dei 1.215. Per arrivare a 820 s agli altri 14 ne resterebbero 310 su
705: non ci si arriva senza togliere copertura.
