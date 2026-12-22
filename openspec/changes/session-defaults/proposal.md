# Profilo predefinito della sessione

## Perché
Ogni chat nuova parte col modello, l'effort e il Fast di fabbrica del motore: chi lavora sempre con lo stesso profilo lo rimette a mano a ogni chat, e un progetto che ne vuole un altro non ha dove dirlo.

## Cosa cambia
- **Default globali** nelle impostazioni dell'app: motore, modello, effort, Fast. Il modello dei sotto-agenti è l'impostazione che esiste già (`taskSubagentModel`), non una seconda.
- **Override per progetto**: le stesse cinque voci sulla riga del progetto, tutte nullable; null = segue il globale. API `GET|PUT /api/projects/:id/session-defaults`, e `GET /api/session-defaults` per il solo livello globale.
- **Una chat nuova** (`POST /api/topics`) nasce col profilo risolto (progetto, poi globale) per ciò che la richiesta non nomina. Modello ed effort del profilo appartengono al suo motore: se la richiesta nomina un altro motore non si applicano.
- **Sotto-agenti**: il modello del profilo (progetto, poi globale) è il pavimento delle spawn dentro una card, come già faceva `taskSubagentModel`; un `model` esplicito sulla spawn vince sempre. Le spawn delle chat restano fuori, come prima.
- **Impostazioni**: sezione «Profilo predefinito», globale e nelle impostazioni del progetto.
- **Client**: hook `useSessionDefaults(projectId)` → `{ defaults, app, project }`.

## Fuori
Le card della board: il loro motore e modello li decide la board, non il profilo.
