# Peso vivo per card: l'ammissione sulla misura, i check pesanti fuori dal Mac

## Perché
- L'ammissione prezzava ogni card in volo a una cifra: la mediana della board o, a listino vuoto, 4 GB. Letto il 17/12/2026 su questo host (32 GB, 16 core): due card CLI tenevano 0,42 e 0,34 GB di processi propri (0,59 e 0,52 con la quota del server) e l'ammissione ne riservava 4 per ciascuna. Con 23 GB disponibili e il pavimento a 6, la memoria fermava la coda a ~4 card mentre il Mac ne reggeva molte di più.
- I picchi veri sono dei check pre-review (p50 1,5, p90 4,0, max 4,8 GB su 22 giri), non dell'agente: è lì che serve spostare il carico, non nel prezzo.
- Il peso di una card in volo si vedeva solo nel drawer; dalla board nessun numero.

## Cosa cambia
- **Peso vivo per card** (`server/lib/card-live-weight.ts`): sul battito da 10 s del dispatcher, dalla stessa tabella dei processi che il battito già legge, memoria e CPU della sessione di ogni card (agente, MCP, shell, quota del server) e il disco dai contatori per pid. Ora e picco. Il costo della misura si cronometra a ogni lettura e si espone.
- **Ammissione sulla misura** (`dispatch-card-price.ts`): una card letta riserva max(picco − ora, burst dei suoi check locali misurato). Ciò che tiene ora è già fuori dalla memoria disponibile del kernel. Una card mai letta (il primo battito) tiene il prezzo di prima. Il voto del metro per board usa anche il picco vivo, così il prezzo della card nuova scende a misura.
- **Coda dei check pesanti** (`heavy-check-queue.ts`): con `TOPICS_HEAVY_CHECK_QUEUE` impostata (vuota di default: tutto come prima) ogni check gira lì, tranne quelli misurati qui sotto la riga leggera (512 MB e 60 s, regolabili). Un check mai misurato va in coda.
- **Board**: chip «587 MB · 2,3% CPU» sulla riga di ogni card in corso (picco e disco nel tooltip), e nei dettagli del carico la somma delle card in volo con il costo della misura.

## Barra
- `openspec validate peso-vivo-per-card --strict` esce 0.
- Test di ammissione sulla somma misurata, rosso con il prezzo fisso (mutazione).
- Sonda: un check pesante parte sulla coda e nessun `bun` nasce sul Mac (ps prima e durante), con il controllo senza coda.
- Costo del campionamento sotto l'1% della CPU, misurato.

## Fuori
- Il server MCP per card servito via HTTP dal server principale (−45 MB per card): change a parte, card di seguito.
- La rete per card: non campionata, il perché è nel design.
- Riavviare il server di produzione per leggere i numeri dal vivo: serve l'ok di Attilio.
