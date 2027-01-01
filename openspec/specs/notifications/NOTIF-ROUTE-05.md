### Requirement: NOTIF-ROUTE-05 — Una persona può usare un suono suo

Accanto ai suoni generati una persona SHALL poter dare un file audio suo, uno per persona, di
al massimo 5 secondi e 4 MB. Il file SHALL essere portato a un formato solo (WAV mono a 16 bit)
e alla sonorità degli altri, conservato sul server e scelto per il tipo che si stava
impostando, in una scrittura sola. SHALL valere dopo un ricarico e su ogni finestra di quella
persona, e nessun altro SHALL poterlo leggere. Darne un altro SHALL sostituirlo. Dare un file
NON SHALL farlo suonare.

Un file troppo lungo, troppo pesante, illeggibile o muto SHALL essere rifiutato con una frase
accanto che dice cosa fare, senza cambiare la scelta. Il server SHALL rifiutare con 400 ciò che
non ha quel formato e quella durata, con le regole di NOTIF-ROUTE-02 su chi può scrivere. Se il
file non c'è più o non arriva, l'avviso SHALL suonare con «Classico», mai restare muto.

#### Scenario: un file corto
- **GIVEN** un file audio di un secondo
- **WHEN** lo scelgo per «Decidi tu» e ricarico
- **THEN** la sua scheda SHALL esserci, col nome del file, ed essere quella segnata

#### Scenario: un file troppo lungo
- **WHEN** scelgo un file di 6 secondi
- **THEN** accanto SHALL comparire che dura più di 5 secondi e che va tagliato
- **AND** la scelta di prima SHALL restare
