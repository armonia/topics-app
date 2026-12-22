# Le copie vecchie della mappa dei topic non restano vive

## Perché
- Ogni `topic:updated` crea una nuova mappa dei topic, archivio compreso (16.000 voci nel workspace vero). Callback ricreate in render diversi si trattengono a vicenda attraverso il contesto di chiusura condiviso, e con loro restano vive le mappe vecchie: una in più a ogni aggiornamento.
- Misurato in Chromium su `main`, con 2.100 topic archiviati: 1 copia all'apertura, 11 dopo 10 aggiornamenti, 41 dopo 40, sia nella finestra di progetto sia in una chat in anteprima che riceve messaggi; 22 in una chat di progetto in anteprima.
- Nel WebKit vero, con 16.000 topic e 100 aggiornamenti: +100 copie da 384 KB e circa +100 MB allocati su `main`; +4/+5 copie e circa +40 MB con la cura.

## Cosa cambia
- Le callback della finestra di progetto e della chat restano stabili e leggono i valori correnti al momento del gesto.
- A schermo non cambia nulla: gli scatti in `visual-proof.json` lo provano.

## Barra
- `tests/e2e/topics-map-retention.spec.ts`: al massimo 6 copie vive dopo 40 aggiornamenti, nella finestra di progetto e nella chat (requisito LEAK-02).
