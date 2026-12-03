# T4 Strumenti governati da Topics

Requisito: CTX-TOOLS-01. Barra: `bun test server/context/tool-usage.test.ts server/routes/tool-sources.test.ts` + la mutazione T4 di `../specs/acceptance.md`.

## Da dove si parte
- Sistema › Strumenti (`client/src/components/System/SystemTools.tsx`) mostra il catalogo degli agenti di Topics (`/api/mcp/fleet`, `/api/agent-tools`) col peso sempre acceso / a richiesta e il filtro per agente.
- T1 porta in Sistema › Harness gli strati di avvio di Claude Code, con l'interruttore per server e per strumento (`permissions.deny`) e lo stato delle skill (`skillOverrides`).
- Manca: l'uso reale accanto al peso, i figli di un gateway MCP (montati o parcheggiati) e i connettori della app come fonti con la loro leva, il catalogo degli strumenti di casa letto a richiesta.

## Cosa si fa
1. **Uso misurato** (`server/context/tool-usage.ts`): scansione incrementale dei registri di sessione (Claude Code: le righe `tool_use` dei transcript; il nome dà la fonte: `mcp__<server>__`, `mcp__<gateway>__<figlio>__`, strumento di base, `Skill` con il nome della skill; comandi `/nome` dai messaggi utente). Cache per file (percorso, dimensione, mtime) con l'insieme dei nomi usati; una richiesta legge la cache, la scansione gira in background con priorità bassa e un tetto di file per giro. Risultato: per fonte, sessioni che l'hanno usata sugli ultimi 30 giorni, separate per tipo di sessione (app desktop, terminale, card).
2. **Fonti e leve** (`GET /api/tool-sources`): una riga per fonte con peso all'avvio (da T1), uso, stato e leva. Leve: negato/consentito (impostazioni di Claude Code, come T1), parcheggiato/montato per i figli di un gateway che espone un'interfaccia di gestione (configurabile: l'URL e i nomi delle sue operazioni, nessun gateway cablato), stato della skill. I connettori che solo l'utente può spegnere nella app dicono dove si spegne.
3. **Catalogo a richiesta**: il file del catalogo degli strumenti di casa (percorso da configurazione) mostrato in Strumenti con il peso che avrebbe se caricato sempre, e il segno «letto a richiesta» quando non è importato.
4. **Una riga, due viste**: il componente di riga (peso, uso, leva) è lo stesso in Harness e in Strumenti; l'interruttore scrive una volta sola.

## Fuori
- Spegnere da Topics i connettori che la app riserva all'utente (browser, computer use): si dice dove, non si aggira.
