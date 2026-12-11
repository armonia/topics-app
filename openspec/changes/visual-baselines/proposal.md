# Gli schermi del telefono si confrontano come immagini

## Perché
Spostare la campanella nel Profilo ha rotto 15 e2e: le spec del telefono fissano a mano coordinate e posizioni di elementi nominati. Ogni ritocco voluto costa ore di test riscritti, e ciò che nessuno ha pensato di fissare passa lo stesso.

Stato dell'arte: Playwright `toHaveScreenshot` con baseline generate in un'immagine Docker fissa (`mcr.microsoft.com/playwright`) è la pratica documentata da Playwright stesso per evitare differenze di font tra macchine; la tolleranza è zero pixel, con una soglia per file misurata e motivata dove un file balla davvero. I servizi (Chromatic, Percy, Argos) aggiungono revisione via web a pagamento: qui basta un commento sulla PR con prima/dopo/diff. Le regole universali (44px, niente scroll orizzontale) restano asserzioni DOM generiche, come fa axe-core.

## Cosa cambia
- `tests/visual/screens.spec.ts`: home, chat, impostazioni (telefono 402x874 e desktop 1280x800) e board, in attesa, cerca, profilo (telefono), dati fissi e orologio fermo. Ogni stato: invarianti, poi `toHaveScreenshot` (zero pixel tollerati salvo soglia per file, animazioni e cursore spenti).
- `tests/visual/invariants.ts`: cinque regole misurate su tutto il DOM, senza testid: niente scroll orizzontale, bersagli ≥44px al tocco, nessun bersaglio coperto, niente nella safe area, angoli concentrici al vetro.
- `.github/workflows/visual.yml`: gira nell'immagine Playwright 1.59.1. Rosso = diff prima/dopo/diff in un commento della PR. Label `aggiorna-screenshot` o `bun run test:visual:update` = baseline rigenerate e committate sul ramo, poi riconfronto.
- Migrazione: le spec che fissavano la geometria a mano perdono quei test.

## Barra
- Cambio voluto (icona spostata): si chiude con `bun run test:visual:update`, zero righe di test toccate.
- Cambio non voluto (8px di margine): `visual` rosso, diff nel commento della PR.
- Diff netto delle spec migrate negativo; tempo CI dei test migrati prima→dopo nel resoconto della PR.
- Ciò che è verde resta verde: e2e della PR, typecheck:e2e.

## Fuori
- Nessun servizio esterno a pagamento. Nessuna baseline generata sul Mac.
- I test di comportamento (gesti, tap, swipe, stato) restano: si migra solo la geometria.
