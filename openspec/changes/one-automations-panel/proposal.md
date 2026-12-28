# Automazioni in un pannello unico

## Deciso da Attilio (28/12)
«Le terrei a parte le automazioni»: disegno B, un pannello solo. La colonna «Ricorrenti» nella board non si fa.

## Cosa cambia
1. Il pannello Automazioni ha tre sezioni: «Da guardare», «Prossime», «Spente». Dentro ci sono i lavori programmati, le card ricorrenti e le righe di hub, Mac, PC e GitHub (come prima, coi loro comandi). Le altre viste (per progetto, agente, scopo, sistema) restano nel menu «Raggruppa».
2. Un solo «Nuova automazione»: quando parte, e che cosa fa: un agente, uno script o un workflow.
3. Un workflow è un'automazione a passi, con l'ok della persona dove serve.
4. Ciò che aspetta la persona (ok di un passo, accensione, giro fallito) compare nella campanella e in «Adesso», e il clic apre quel dettaglio.
5. Si tolgono «Card a calendario» dalla board e la conversione «agent → card» (bottone, rotta, codice).

## Le ricorrenze che esistono
Le «Card a calendario» sono già righe di `scheduled_jobs` con azione `card` (migrazione 20261121105631): diventano automazioni senza riscriverle. Stesso orario, stesso testo, stesso acceso/spento; a ogni giro creano la card sulla loro board come prima. Si modificano ora dal pannello.

## Fuori
La board non cambia (a parte il menu tolto). Il calendario coi promemoria resta in «Adesso».
