# token-frugality

## Perché
Ultimi 7 giorni (DB in sola lettura): 297 tentativi su 181 card, 56 card con più tentativi consumano 11,3M dei 19,4M token delle card. Il giro tipico non è una sovrapposizione ma un ripartire da zero: l'agente committa, dichiara un'attesa (pre-review rosso per carico), la card torna in `todo` e il lancio dopo apre un worktree nuovo da main e rifà lo stesso commit (una card: 10 tentativi, 10 rami). Le finestre dei tentativi nel DB non si sovrappongono (0 coppie): l'unico segno di doppio lancio sono 5 righe «sostituito da un nuovo lancio» in 7 giorni. In più i figli `spawn_agent` meccanici (scout) ereditano Opus.

## Cosa cambia
1. `task-dispatcher-carryover.ts`: un nuovo tentativo riprende il worktree del precedente, o un worktree nato dal suo ramo; il kickoff dice all'agente di continuare da `git log main..HEAD`.
2. Guardia: se un tentativo `running` ha la sessione ancora occupata, il lancio torna in coda (niente doppioni).
3. `subagent-launch.ts`: agent_type meccanici (scout, explore, research, reader, search) senza modello esplicito partono su sonnet; oracle, verifier e il resto restano su inherit.
4. Fuori repo (`~/.claude/jarvis`, commit a parte): placement con attesa crescente e Codex leggero a Mac carico.

## Barra
`bun test server/services/task-dispatcher-carryover.test.ts server/lib/subagent-launch.test.ts server/services/task-dispatcher*.test.ts` exit 0 · `~/.claude/jarvis/scripts/topics-gates-ci <dir>` exit 0.

## Fuori
Soglia di compattazione del contesto, modello delle risposte sui canali (decide Attilio). Fan-out (N tentativi paralleli voluti).

## Deciso da me
Modello economico = sonnet (mai haiku: la regola del catalogo lo vieta senza richiesta). Il nuovo tentativo usa una chat nuova sullo stesso ramo, non riprende la conversazione: il contesto vecchio pesa più di un `git log`.

## Non ancora specificato
Se il pre-review rosso per carico debba congelare la card invece di rimetterla in coda (causa a monte dei giri ripetuti).
