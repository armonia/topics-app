# Change: usability-polish-chat-sidebar

> **Stato (2026-12-17):** Aperta, solo specifica. Nessun requisito è costruito: questo change
> raccoglie le segnalazioni e i difetti, con la prova di oggi, perché ogni sottocard li chiuda con
> la sua prova prima/dopo. Card madre: bc16fce8.

## Why

Attilio, la notte del 17/12/2026: «tutti questi dettagli che lo renderebbero un software perfetto.
mi aspetto grosse cose, con cui definire un criterio grosso di usabilità da parte dei nostri
software». Ha elencato 13 punti su chat e sidebar. Il 13° (margine, bordo e conteggio della tab
parent) è già nella card 165d3ac3 e resta lì. I primi 12 sono qui, ognuno con almeno un requisito. Poco dopo, tramite la regia, ha aggiunto un 14° punto: i numeri per stato sulla
tab della board di un progetto (LAYOUT-USAB-10).

Il filo comune è uno: l'interfaccia non dice abbastanza di **cosa è successo, chi l'ha fatto, quanto
è durato e cosa puoi farne**. Una testata del turno che elenca i tipi di strumento ma non l'agente,
il modello e la durata. Un comando nascosto dietro la sua descrizione. Un «1 file» che non dice
rispetto a cosa. Un titolo di tab tagliato con mezza barra vuota.

Una passata sull'app vera (build di `main` a `a9e7fda`, server di test isolato, topic seminato
con un turno di Claude Code realistico: ragionamento, Bash, Read, Edit, sotto-agente Explore,
TodoWrite, worktree di progetto, sotto-argomento), fatta a 1440 e a 375 px, ha trovato altri 14
difetti dello stesso tipo. Il più grave: **il primo clic su «N azioni» va perso**, perché la bolla
si rimonta e il riepilogo aperto viene sostituito da uno nuovo chiuso. Gli altri: lingua mista
(«TODAY», «Thinking (227 chars)», «38m ago»), due durate diverse per lo stesso turno, la toolbar
del messaggio che copre la testata, gruppi annidati, sovrapposizioni e tagli a 375.
Una seconda passata sulla board di progetto, fatta per il punto 14, ne ha trovati altri 2: una
colonna che dice «0» sotto il filtro «Per te» senza dire che è filtrata (D16) e un filtro tagliato
a 375 (D17).

## What changes

Requisiti nuovi, uno per punto e uno per difetto. La colonna «riquadro» rimanda alla tavola
(`tavola-1440.png`, `tavola-375.png`, foto dell'app vera con il difetto cerchiato).

| Origine | Requisito | Cosa | Riquadro |
|---|---|---|---|
| P1 | CHAT-USAB-01 | Testata del turno: agente, modello, cosa, durata, esito | P1 (1440, 375) |
| P2 | CHAT-USAB-02 | Comando di shell in cima, spiegazione tipo IntelliSense all'hover | P2 |
| P2 | CHAT-USAB-03 | Percorso di file: anteprima, «Apri», «Vai alla cartella» | P2 |
| P3 | CHAT-USAB-04 | Ragionamento subito, aperto, al suo posto; «Originale» solo all'hover | P3 |
| P4 | CHAT-USAB-05 | Barra «4m ago · …» solo all'hover | P4 |
| P5 | LAYOUT-USAB-01 | Stima rivista come prima → dopo, con il progresso | (da codice: `workLine.ts`, `etaText.ts`) |
| P6 | CHAT-USAB-07 | Sotto-agente: tipo, modello, durata, token, la sua linea di azioni | P6 |
| P7 | CHAT-USAB-08 | File modificati: rispetto a cosa, e cosa farne | P7 (1440, 375) |
| P8 | LAYOUT-USAB-02 | Titolo della tab che usa lo spazio | P8 (1440, 375) |
| P9 | LAYOUT-USAB-03 | Breadcrumb interattivo dei sotto-livelli, come il file explorer | P9 |
| P10 | FILES-USAB-01 | Aprire un file apre una tab, da ogni punto | (da codice: `useProjectFileOpen.ts`) |
| P11 | LAYOUT-USAB-04 | Git, processi, file e budget sulle tab quando c'è spazio | (da codice: `TabSlot.tsx`, `ProjectQuotaMeter`) |
| P12 | LAYOUT-USAB-05 | Tre pulsanti in cima alla sidebar, uguali e allineati | P12 (1440, 375) |
| P14 | LAYOUT-USAB-10 | Numeri per stato sulla tab della board di un progetto, in barra e in sidebar | P14 (1440, 375) |
| D1 | CHAT-USAB-09 | Il primo clic su «N azioni» lo apre | D1 |
| D2 | CHAT-USAB-10 | Una lingua sola in chat | D2 |
| D3 | CHAT-USAB-11 | Una durata sola per turno | D3 |
| D4 | CHAT-USAB-12 | La toolbar del messaggio non copre il turno | D4 |
| D5 | CHAT-USAB-13 | Azioni su un livello solo, in ordine | D5 |
| D6 | CHAT-USAB-14 | Il riepilogo dei file si apre verso il basso | D6 |
| D7 | CHAT-USAB-15 | A 375 durate e costi non escono dal bordo | D7 (375) |
| D8 | CHAT-USAB-16 | «Vai in fondo» non copre il testo | D8 (375) |
| D9 | CHAT-USAB-17 | A 375 il composer non va a capo | D9 (375) |
| D10 | CHAT-USAB-18 | I numeri dicono cosa misurano | D10 |
| D11 | LAYOUT-USAB-06 | A 375 il titolo non va sotto il pulsante della sidebar | D11 (375) |
| D12 | LAYOUT-USAB-07 | La testata dice sempre in quale topic sei | D12 |
| D14 | LAYOUT-USAB-08 | Nella sidebar l'ora sta sulla riga del titolo | D14 |
| D15 | LAYOUT-USAB-09 | Il sotto-argomento sta sotto il genitore nella sidebar | D15 |
| D16 | LAYOUT-USAB-11 | Il conteggio di una colonna filtrata dice che è filtrato | D16 |
| D17 | LAYOUT-USAB-12 | A 375 i filtri della board non sono tagliati | D17 |

(D13 della passata era lo stesso difetto di P8, il titolo compresso nella testata, ed è stato unito
lì. CHAT-USAB-06 non esiste: il punto P5 vive nelle tab e sulla board, quindi è LAYOUT-USAB-01.)

Le segnalazioni stanno anche in `usability-reports.json`, il registro che la proposta di criterio
per spec-flow (D24, regola U12: `spec-flow-D24-usability.md`) chiede di tenere: ogni
segnalazione ha un id, il testo, il requisito che la chiude e la prova.

## Prova di oggi

Ogni riga della tabella sopra rimanda al suo riquadro della tavola; le foto intere a 1440 e 375 stanno in `evidence/`. Dove la frase «Oggi …» entra nel limite di lunghezza di openspec, il requisito la tiene anche nel testo.

## Sottocard

Una per area, figlie di bc16fce8, ognuna con la prova prima (riquadri della tavola) e la prova dopo
da allegare alla consegna, a 375 e 1440: vedi `subcards.json` (chat: turno e azioni; chat: numeri,
lingua e 375; tab e testata; sidebar; file).

## Out of scope

- Il punto 13 (tab parent): card 165d3ac3.
- Il codice: questo change specifica, non costruisce.
- La rilettura dei messaggi di Attilio degli ultimi 7 giorni in `data/topics.db`: il database vive sul
  Mac di Attilio e non è in questo checkout né raggiungibile da questa sessione. Le segnalazioni
  grafiche non fatte che uscissero da quella rilettura vanno aggiunte qui, con un requisito ciascuna,
  da una sessione che vede il DB (query: `SELECT created_at, content FROM messages WHERE role='user'
  AND created_at >= datetime('now','-7 days') ORDER BY created_at`).

## Risks

- **Testata più ricca, più rumore.** Cinque informazioni su una riga possono diventare un'altra riga
  piena. Mitigazione: l'ordine di caduta è nel requisito, e lo scenario a 375 lo misura.
- **Hover che non arriva al touch.** Spiegazioni e anteprime solo all'hover lascerebbero fuori il
  telefono. Ogni requisito che parla di hover nomina anche il tap.
- **Tab vere al posto delle anteprime.** Aprire ogni file in una tab vera può riempire la barra.
  Mitigazione: LAYOUT-USAB-02 e LAYOUT-USAB-04 fissano la riduzione ordinata; l'anteprima resta come
  scelta esplicita.

## Impact

- Specs (delta): `chat/` (ADDED CHAT-USAB-01…05, 07…18), `layout/` (ADDED LAYOUT-USAB-01…12),
  `files/` (ADDED FILES-USAB-01).
- Codice toccato dalle sottocard: `client/src/components/Chat/` (MessageBubble, ToolCallRow,
  toolDetail, ReasoningRow, TaskWorkAccordion, ChangedFilesStrip, ToolCards, MessageMetaFooter),
  `client/src/components/Layout/` (PaneTabBar, TabSlot, tabDensity, BoardTabCounts), `client/src/components/Sidebar/`
  (TopicTree, selectionStyles NAV_ROW/NAV_TILE), `client/src/components/Editor/BreadcrumbNav.tsx`,
  `client/src/components/Layout/hooks/useProjectFileOpen.ts`, `client/src/lib/i18n-*.ts`.
