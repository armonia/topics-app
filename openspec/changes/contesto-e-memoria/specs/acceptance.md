# Accettazione: contesto e memoria

## Barra eseguibile
```
bun test server/context/startup.test.ts                    # T1: strati, totale esatto, somma = totale, una riga per server e per file
bun test server/routes/harness-startup.test.ts             # T1: l'interruttore scrive solo deny/skillOverrides, con copia e scrittura atomica
bun test client/src/components/System/startupView.test.ts  # T1: gruppi, percentuali, stati delle skill
bunx playwright test tests/e2e/system-startup.spec.ts      # T1: video in videos/system/STARTUP-01..02.webm
bun test server/memory/roles.test.ts server/memory/handoff.test.ts server/memory/index-budget.test.ts   # T2
bun test server/context/startup-harnesses.test.ts          # T3
bun test server/context/tool-usage.test.ts server/routes/tool-sources.test.ts   # T4: uso misurato incrementale, una riga per fonte, leve
bun run check:comment-language && bun run check:deadcode && bun run check:bloat
```
Mutazioni che devono fare rosso:
- T1: togliere il riscalamento → il test «la somma degli strati è il totale della prima risposta» fallisce.
- T1: scrivere tutto l'oggetto delle impostazioni invece della sola chiave → il test «ogni altra chiave identica byte per byte» fallisce.
- T2: consegnare il passaggio per cartella → lo scenario delle sei sessioni lo consegna a più di una.
- T4: ricontare tutti i transcript a ogni richiesta → il test «la seconda lettura non riapre i file invariati» fallisce.
- T2: alzare la soglia dell'indice al 90% → il test dell'indice all'82% non trova il problema.

## Scenario: vedere da cosa parte una sessione (STARTUP-01)
Dato un transcript di Claude Code con la richiesta registrata
Quando apro Sistema › Harness
Allora la sezione «Avvio delle sessioni» mostra il totale esatto, la sessione e l'ora da cui viene
E una barra divisa per gruppo (prompt dell'harness, strumenti, istruzioni, memoria, elenchi, hook, stile)
E sotto, per gruppo, le righe con i token, dalla più pesante
E a 375 px la barra e le righe stanno in una colonna senza scorrimento orizzontale

## Scenario: spegnere un server e accorciare una skill (STARTUP-02)
Dato un server MCP di strumenti sempre caricati e una skill intera
Quando spengo il server e metto la skill «solo nome»
Allora la riga del server dice «spento, dalla prossima sessione» e la skill mostra «solo nome»
E ricaricando la pagina restano così
E il file delle impostazioni ha solo quelle due chiavi cambiate e una copia di sicurezza accanto

## Scenario: un passaggio di consegne che va alla sessione giusta (MEM-01)
Dato un passaggio indirizzato a una card e sei sessioni aperte nel suo repo
Quando ognuna inizia un turno
Allora solo quella della card lo riceve, e Sistema › Memorie lo mostra consegnato con l'ora

## Prova
- Il numero prima e dopo il taglio su una sessione nuova, letto dalla stessa sezione.
- I video degli scenari e gli screenshot a 375, 768, 1440 px nel task di Topics.
