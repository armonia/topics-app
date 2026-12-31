/**
 * IL RESIDUO: le modifiche non committate di un worktree, messe al sicuro sul
 * suo branch prima che la cartella venga liberata.
 *
 * ── Il guasto che lo fa nascere ─────────────────────────────────────────────
 * `worktree-gc.ts` ha una regola giusta e assoluta: non si distrugge una
 * cartella che contiene lavoro non committato, perché quella cartella ne è
 * l'unica copia. Misurato il 19/08/2026 su questa macchina: **191 worktree,
 * 0 raccolti**, e il motivo era uno solo per 137 di loro — «modifiche non
 * committate (junk escluso)». Ogni cartella pesa ~46 MB già sgonfiata (niente
 * `node_modules`, ci pensa `worktree-slim`), quindi la regola da sola teneva
 * fermi ~6 GB di sorgenti duplicati, per sempre, su task CHIUSI.
 *
 * ── Perché la regola non va indebolita ─────────────────────────────────────
 * «Unica copia» è una CONDIZIONE, non un destino. Lo dice già lo stesso file,
 * venti righe più sotto, per i commit non landati: *«se un branch li raggiunge
 * ancora, il checkout è una copia in più e può andarsene senza che nessuno
 * perda niente»*. Qui si rende vera la stessa frase per la sporcizia: la si
 * committa sul branch del task, e da quel momento la cartella non è più
 * l'unico appiglio. Nessuna riga di codice sparisce; cambia solo DOVE vive.
 *
 * ── Cosa NON fa, e sono i casi in cui tacere è la risposta ──────────────────
 *  · un albero in mezzo a un `merge` o a un `rebase`: committare lì
 *    sigillerebbe uno stato che una persona stava ancora decidendo;
 *  · un albero con percorsi in conflitto (`UU`, `AA`, `DD`): git stesso
 *    rifiuterebbe, e sigillare i marcatori `<<<<<<<` sarebbe peggio;
 *  · un albero senza niente da salvare: non si fabbrica un commit vuoto.
 * In tutti e tre torna `ok: false` con la ragione scritta, e il chiamante
 * ripiega sulla vecchia risposta — tenere la cartella.
 *
 * Il commit NON è una consegna: non passa dai cancelli, non lo ha rivisto
 * nessuno, e il messaggio lo dice a chiare lettere a chi lo troverà.
 */

/**
 * Il messaggio del commit di residuo.
 *
 * È lungo apposta: chi lo trova fra sei mesi in `git log` sta guardando un
 * commit che nessuno ha chiesto, su un ramo che credeva chiuso. Deve capire
 * in tre righe da dove viene e quanto valga.
 */
export const RESIDUE_SUBJECT = "Residuo non committato, messo al sicuro dalla potatura";

