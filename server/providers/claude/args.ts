/**
 * L'argv con cui si lancia la CLI di Claude — come FUNZIONE PURA.
 *
 * ── Perché esiste questo file ───────────────────────────────────────────────
 * Lo spawn di `claude-code.ts` passava una quindicina di flag scritte a mano in
 * mezzo alla funzione che monta il processo. Era il punto che si rompe a ogni
 * release della CLI — e l'unico senza una riga di test: nessun `*.test.ts` del
 * repo nominava `--include-partial-messages` o `--setting-sources`. Il giorno
 * che Anthropic rinomina una di quelle flag, ogni turno muore allo spawn, in
 * produzione, senza che la suite sia diventata rossa prima.
 *
 * Qui dentro non si legge l'ambiente e non si tocca il disco: tutto entra dai
 * parametri. È quello che rende l'elenco fotografabile da uno snapshot test —
 * cioè trasforma «quali flag passiamo» da abitudine a CONTRATTO, che si rompe
 * in CI invece che in prod.
 *
 * ── Cosa NON è ──────────────────────────────────────────────────────────────
 * Non è un posto dove decidere. Il modello, la modalità di permessi, il tier di
 * effort, il file MCP: li risolve chi chiama, con le sue regole (override del
 * topic, config del provider, default). Qui si mette solo in fila ciò che è già
 * stato deciso.
 */

import { mergeHooks, topicsHooksSettings, topicsWorktreeHooksSettings, type HooksBlock } from "../../lib/topics-hooks";
import { LIVE_CHECKOUT_GUARD_SETTINGS } from "../../lib/live-checkout-branch-guard";
import { TOPICS_SECRET_CLI_RULE } from "../../lib/topics-secret-path";

/** Ciò che serve per montare l'argv di una sessione di chat persistente. */
export interface ClaudeSpawnArgsOptions {
  /** Modalità di permessi già risolta (autonomia del topic → config → default). */
  permissionMode: string;
  /** Id del modello già risolto (override del topic → config → default). */
  model: string;
  /**
   * Tier di effort già risolto, o null/undefined per non passare la flag.
   * Risolverlo qui vorrebbe dire leggere impostazioni: è deciso a monte.
   */
  effort?: string | null;
  /** Percorso del file di config MCP scritto per questa sessione. */
  mcpConfigPath: string;
  /** Il file MCP è l'INSIEME COMPLETO: la CLI non deve aggiungerci il fleet globale. */
  mcpStrict: boolean;
  /** Il nome del tool che fa da canale di permesso (`--permission-prompt-tool`). */
  permissionPromptTool: string;
  /** Il prompt di sistema che Topics appende. */
  appendSystemPrompt: string;
  /** L'uuid della sessione CLI (nostro se nuova, suo se ripresa). */
  claudeSessionId: string;
  /** Sessione mai vista: si CONIA con `--session-id`; altrimenti si RIPRENDE. */
  isNewSession: boolean;
  /**
   * The first start of a forked chat (CHAT-FORK-02): the parent's session and
   * the uuid of the answer the fork was taken at. Null/absent for every other
   * spawn. The spawn decides it (`forkStartFor`, lib/chat-fork.ts).
   */
  forkFrom?: { sessionId: string; atUuid: string } | null;
  /**
   * Il valore di `ENABLE_TOOL_SEARCH` da IMPORRE alla sessione, o null per non
   * imporne nessuno (la CLI usa allora i suoi settings files).
   *
   * Serve una flag e non una variabile d'ambiente perché l'ambiente di processo
   * PERDE: `--setting-sources user,…` fa leggere `~/.claude/settings.json`, e
   * il suo blocco `env` vince su quello che passiamo allo spawn. Misurato:
   * forzare `ENABLE_TOOL_SEARCH=1` nell'ambiente ha prodotto un prefisso
   * byte-identico (cache_read pieno). `--settings` invece scavalca.
   */
  toolSearch?: string | null;
  /**
   * The auto-compact threshold to FORCE on the session, in tokens
   * (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`), or null to keep the CLI's own.
   *
   * AUTONOMOUS sessions only (card agents, fan-out attempts, spawn_agent
   * children): the caller decides. Measured over 7 days: 80% of Claude input
   * came from turns with context above 200k, 33 sessions went past 300k,
   * because on `opus[1m]` the CLI compacts near 1M.
   *
   * Why this variable and not `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`: both exist in
   * CLI 2.1.332, but the latter is a PERCENTAGE of the model window (20 = 200k
   * on 1M, 40k on a 200k model), so the right value would depend on the
   * topic's model. This one is absolute ("Auto-compact runs as the context
   * nears this size, or your model's maximum context window if that is
   * smaller", minimum 100k): 200000 means 200k on every model. It rides the
   * `--settings` env block for the same reason as `toolSearch`.
   */
  autoCompactWindow?: number | null;
  /**
   * Vieta a QUESTA sessione di tirare immagini e video dentro il contesto con
   * `Read` (hook `PreToolUse`, exit 2 = rifiuto con la ragione al modello).
   *
   * Non è igiene, è la voce di spesa più grossa che abbiamo. Misurato il
   * 10/08 sui transcript degli agenti dispacciati: il 95% del volume sono
   * `tool_result`, di quelli il 97% è `Read`, e i `Read` grossi non sono
   * sorgenti — sono SCREENSHOT, ~132 kB l'uno. Su 12 task grossi, 7 colpiti,
   * il 25% del volume totale. E un'immagine letta non si paga una volta: sta
   * nel prefisso, che ogni turno successivo rilegge.
   *
   * Il giro che la produce è il nostro: il protocollo chiede uno screenshot
   * come prova di review, l'agente lo fa e poi lo RILEGGE per controllarlo.
   * Ma per consegnare la prova basta il path — non serve averla aperta.
   *
   * Vive qui e non nel prompt perché il prompt lo dice GIÀ (per il browser) e
   * gli agenti lo fanno lo stesso: un consiglio in mezzo a venti regole non è
   * un cancello. `--settings` scavalca i settings file, quindi non c'è modo di
   * disattivarlo dal disco per sbaglio.
   */
  blockImageReads?: boolean;
  /**
   * Refuse `git checkout`/`switch` that moves HEAD in a live (main working
   * tree) checkout. Dispatched sessions only; see `lib/live-checkout-branch-guard.ts`.
   */
  guardLiveCheckout?: boolean;
  /**
   * Start the session with Claude's commit/PR attribution EMPTY (`attribution`
   * in `--settings`), so no `Co-Authored-By` line is ever added to a commit.
   * Dispatched sessions only; the land refuses a branch that has one anyway
   * (LAND-13).
   */
  noAttribution?: boolean;
  /**
   * The path of Topics' hook script (`lib/topics-hook-script.ts`). Set, the
   * session gets the hooks that drive its phase, its live tool label and the
   * swap freezer's foreground list (`lib/topics-hooks.ts`), inside the ONE
   * `--settings`. They used to come from the user's global
   * `~/.claude/settings.json`, which made them fire in every Claude session of
   * the machine; now only the sessions Topics launches carry them. The spawn
   * always passes it; absent (the benches under `scripts/`) means no hooks.
   */
  hooksScriptPath?: string | null;
  /**
   * The delegation nudge script (`lib/delegation-policy.ts`), as a SYNC
   * `PostToolUse` hook: the only event that can hand text back to the model.
   * Headless sessions only, where `Agent` is off and `spawn_agent` is the way
   * out; a terminal pane the person drives keeps its native sub-agents.
   */
  delegationHookPath?: string | null;
  /**
   * The worktree hook (`lib/topics-hook-script.ts` `worktreeHookPath`), as the
   * synchronous WorktreeCreate / WorktreeRemove pair (`topicsWorktreeHooksSettings`):
   * a worktree this session makes lands under Topics' worktree root, marked and
   * registered. Null when `claude_worktree_hooks` is `off`.
   */
  worktreeHooksScriptPath?: string | null;
  /**
   * The rule on protected folders and credentials, as a `PreToolUse` hook
   * (`lib/shell-guard-hook.ts`). The chat engine always passes it.
   */
  shellGuard?: HooksBlock;
  /**
   * Manda il CATALOGO delle skill al modello coi soli NOMI, senza descrizioni
   * (`skillListingMaxDescChars: 1` → `- nome: …`).
   *
   * Le skill dell'utente arrivano da `--setting-sources user,project,local`, che
   * sta lì per altro — il blocco `env` di `~/.claude/settings.json`, dove vive
   * fra le altre cose l'URL del provider: toglierlo per alleggerire il prefisso
   * porterebbe via la configurazione, non solo l'elenco.
   *
   * Quindi si toglie il CATALOGO, non la capacità: i nomi restano, `Skill` resta
   * chiamabile, e il testo della skill si carica quando parte — la stessa forma
   * del deferral degli schemi MCP qui sotto.
   *
   * Misurato il 10/08/2026 (CLI 2.1.226, opus-5[1m], stessa cwd e stesso config
   * MCP, prompt che non chiama tool), argv del dispatch vero:
   *     catalogo intero .......  37.867 token di prefisso   (elenco 14.067 B)
   *     soli nomi .............  33.657 token   (−4.210)    (elenco  2.130 B)
   * È prefisso: un task da ~40 turni lo ripaga ogni volta.
   *
   * Vale per i soli agenti del board: una chat è guidata da una persona che le
   * skill le sceglie leggendo cosa fanno, un agente dispacciato ha già il suo
   * compito scritto nel task.
   */
  slimSkillListing?: boolean;
  /**
   * Toglie dal registro gli schemi dei tool integrati che un agente del board
   * non può usare — e che il differimento NON tocca, perché la CLI li tiene
   * inline (`--disallowed-tools`).
   *
   * ── Perché è LA voce, e non il catalogo delle skill ─────────────────────────
   * Il prefisso, decomposto per ablazione appaiata il 2026-08-11
   * (`scripts/mcp-cap-bench/prefix-ladder.ts`, CLI 2.1.227, HOME reale, rumore
   * di fondo fra due corse della base: 0-4 token). Su **haiku-4.5**, base
   * 32.126 token:
   *
   *     Workflow ................  6.024 token   18,8%
   *     Artifact ................  3.171          9,9%
   *     Task (sotto-agenti) .....  3.128          9,7%   ← NON si tocca
   *     CLAUDE.md dell'utente ...  2.229          6,9%   ← NON si tocca
   *     catalogo skill ..........  1.683          5,2%   ← già tolto (slimSkillListing)
   *     ReportFindings ..........    608          1,9%
   *     ListAgents ..............    257          0,8%
   *     elenco degli agenti .....      0                 (`--agents {}` non morde)
   *     prompt di Topics ........     71          0,2%
   *
   * Cioè il pezzo più grosso del prefisso è la DESCRIZIONE DI UN TOOL SOLO. Il
   * catalogo delle skill, che era la leva conosciuta, ne vale un settimo.
   *
   * ── E il modello cambia il numero, non il verso ────────────────────────────
   * Le stesse ablazioni su **opus-5[1m]**, cioè il modello con cui gli agenti
   * del board girano davvero (base 34.845 token): `Workflow` 7.856 (22,5%), e
   * il taglio intero −17.457, **il 50,1% del prefisso**. La CLI manda ai
   * modelli piccoli descrizioni più corte, quindi una misura fatta su haiku
   * SOTTOSTIMA il risparmio di ~un terzo. Il banco, girato su opus, ha letto
   * 17.416 token per richiesta: 41 token di scarto dalla previsione della
   * scala, su 13 richieste di un turno vero.
   *
   * ── Perché questi quattro e non altri ──────────────────────────────────────
   * Il criterio non è «pesa tanto», è «l'agente non lo può usare comunque»:
   *  • `Workflow` — la sua stessa descrizione dice di NON chiamarlo senza un
   *    consenso esplicito dell'umano nel prompt («ultracode», o la richiesta a
   *    parole di orchestrare). Un agente dispacciato riceve un task, non una
   *    conversazione: quel consenso non può arrivargli. 6.024 token per un tool
   *    vietato per costruzione.
   *  • `Artifact` — Topics non rende gli artefatti da nessuna parte (nessun
   *    riferimento nel client né nel server): la consegna di un agente sono le
   *    sue TAB e i suoi FILE.
   *  • `ReportFindings` — serve solo alla code review ospitata dalla UI di
   *    Claude Code, che qui non c'è; senza, i findings tornano testo.
   *  • `ListAgents` — elenca i destinatari di `SendMessage`, che è già differito.
   * Restano `Task` e `CLAUDE.md`, che pesano quanto Artifact e sono esattamente
   * ciò che rende capace l'agente: tagliarli sposta il costo sui turni sprecati
   * invece di toglierlo.
   *
   * ── E perché la chat ne taglia TRE, non quattro ────────────────────────────
   * Lo stesso criterio, applicato a una chat, dà una risposta diversa su una
   * sola voce. `Artifact`, `ReportFindings` e `ListAgents` restano inusabili
   * anche lì: Topics non rende artefatti, non ospita la UI di code review, e
   * `SendMessage` è differito comunque. Quelle tre valgono ~9.600 token per
   * richiesta su opus, e a spegnerle non si perde niente.
   *
   * `Workflow` no. Il motivo per cui si taglia a un agente è che il consenso
   * esplicito dell'umano non può raggiungerlo; ma in una chat l'umano c'è, e
   * quel consenso lo può dare nel messaggio. Tagliarlo lì non sarebbe un
   * risparmio, sarebbe togliere all'utente una leva che la sua stessa
   * descrizione gli dice come usare. Vale 7.856 token su opus: la voce più cara
   * delle quattro, e l'unica che si paga per una ragione.
   *
   * Su haiku, misurato insieme a `slimSkillListing`: 32.123 → 20.383 token di
   * prefisso, −11.742 a ogni richiesta, e i pezzi sommano (6.024 + 3.171 + 608
   * + 257 + 1.683 = 11.743): l'ablazione è additiva, non c'è doppio conteggio.
   * Su opus, 34.845 → 17.388: **−17.457 a OGNI richiesta, −50,1%**.
   *
   * Un solo argomento separato da virgole, non un variadico: `--disallowed-tools
   * A B C` in mezzo all'argv si mangerebbe la flag successiva.
   *
   * `"chat"` taglia le tre voci irraggiungibili ovunque, `"dispatched"` ci
   * aggiunge `Workflow`. `null`/assente non taglia niente (la via d'uscita è
   * `TOPICS_TOOL_TRIM=off`).
    *
   * Since 04/10 `Workflow` is off in a chat as well, for a different reason
   * than the trim: it launches native sub-agents Topics cannot see, see
   * `NATIVE_DELEGATION_TOOLS`. The two trim lists keep their own criterion.
   */
  toolTrim?: ToolTrim | null;
  /**
   * Il TETTO in token di un singolo risultato di tool MCP, o null per lasciare
   * quello della CLI (`MAX_MCP_OUTPUT_TOKENS`, default **25.000**).
   *
   * Sopra la soglia la CLI non tronca alla cieca: scrive il risultato intero in
   * un file e in contesto lascia il puntatore («Output has been saved to …»,
   * con le istruzioni per rileggerlo a fette o con jq). Cioè fa GIÀ «estratto +
   * riferimento» — il difetto non è il meccanismo, è che 25.000 token sono
   * ~100 kB a chiamata, cioè una soglia che nella pratica non scatta mai.
   *
   * E un risultato di tool non si paga una volta: resta nella finestra e ogni
   * chiamata successiva lo rispedisce. Misurato su una chat reale (48 messaggi,
   * 29,5M token di prompt, $23,86): il 65% del payload dei tool erano 20
   * chiamate a un tool di ricerca web MCP, 21,3 kB l'una. Nessuna di esse
   * toccava il tetto da 25.000.
   *
   * Il numero viene da una simulazione sui 15.464 risultati MCP dei transcript
   * reali (138,5 MB in tutto):
   *     tetto 25.000 token (~100 kB) ....  −27,8% di byte,  2,8% su file
   *     tetto  8.000 token (~ 32 kB) ....  −60,6% di byte,  6,0% su file
   *     tetto  4.000 token (~ 16 kB) ....  −73,6% di byte,  9,2% su file
   *     tetto  2.500 token (~ 10 kB) ....  −80,5% di byte, 11,4% su file
   * 4.000 è il ginocchio: prende i tre quarti del volume toccando una chiamata
   * su undici, e quella che tocca non la perde — la sposta su disco.
   *
   * Perché non è un cancello come `blockImageReads`: qui il caso legittimo
   * («l'utente CHIEDE il contenuto della pagina») non va rotto. Il taglio non
   * cade su ciò che il turno corrente sta leggendo, cade su ciò che resterebbe
   * in contesto DOPO essere stato usato — e resta rileggibile.
   */
  mcpOutputTokens?: number | null;
}

/**
 * Il comando dell'hook. `bun` c'è per definizione (ci gira il server). Niente
 * apostrofi nel messaggio: la stringa viaggia dentro apici singoli di shell.
 */
const IMAGE_READ_GUARD_CMD =
  'bun -e \'const d=JSON.parse(await Bun.stdin.text());'
  + 'const p=String(d?.tool_input?.file_path??"");'
  + 'if(/\\.(png|jpe?g|gif|webp|bmp|tiff?|heic|mp4|webm|mov|avi)$/i.test(p)){'
  + 'console.error("Rifiutato: non tirare immagini o video dentro il contesto. '
  + 'Pesano ~mezzo mega ognuna e restano nel prefisso, che OGNI turno successivo '
  + 'rilegge (misurato: il 25% del contesto dei task dispacciati). '
  + 'Per la prova di review basta il PATH, non serve averla aperta: '
  + 'update_task(preview_image=<path>) oppure comment_task(media=[<path>]). '
  + 'Se devi sapere COSA mostra, usa uno strumento che risponde in testo.");'
  + 'process.exit(2)}\'';

/** Il blocco `hooks` da passare a `--settings` quando il cancello e attivo. */
export const IMAGE_READ_GUARD_SETTINGS: { hooks: HooksBlock } = {
  hooks: {
    PreToolUse: [
      { matcher: "Read", hooks: [{ type: "command", command: IMAGE_READ_GUARD_CMD }] },
    ],
  },
};

/**
 * The delegation nudge as a `PostToolUse` hook. Synchronous on purpose: an
 * async hook's output never reaches the model. The script costs a few ms
 * (sh, two tiny files) and exits 0 on any error, so it never holds a tool.
 */
export function delegationHookSettings(scriptPath: string): { hooks: HooksBlock } {
  return {
    hooks: {
      // Only the tools the counter reads: the CLI does not even start the
      // script on an Edit, and the wildcard matcher stays Topics' own.
      PostToolUse: [{ matcher: DELEGATION_HOOK_MATCHER, hooks: [{ type: "command", command: `"${scriptPath}"`, timeout: 3 }] }],
    },
  };
}

/** Inline work plus the delegation tools, as one CLI matcher (a regex on the tool name). */
export const DELEGATION_HOOK_MATCHER = "Bash|Read|Grep|Glob|Agent|Task|mcp__topics__run_command|mcp__topics__read_process_output|mcp__topics__wait_for_process|mcp__topics__browser_eval|mcp__topics__spawn_agent";

/** Quale dei due tagli applicare. Il perché sta accanto a `toolTrim`. */
export type ToolTrim = "chat" | "dispatched";

/**
 * I tool integrati che `toolTrim` toglie dal registro. Stanno qui e non dentro
 * la funzione perché sono le LISTE che il banco deve poter confrontare col
 * registro dei due bracci: un taglio che la CLI ignorasse in silenzio darebbe
 * un risparmio di zero travestito da configurazione corretta.
 *
 * `CHAT` è il sottoinsieme che nessuna sessione di Topics può usare, chi la
 * guida non cambia niente. `DISPATCHED` aggiunge `Workflow`, che a un agente è
 * vietato per costruzione e a una persona no.
 */
export const TRIMMED_TOOLS_CHAT = ["Artifact", "ReportFindings", "ListAgents"] as const;
export const TRIMMED_TOOLS_DISPATCHED = ["Workflow", ...TRIMMED_TOOLS_CHAT] as const;

/**
 * Built-in tools a headless Topics session must NEVER see, whatever the trim.
 *
 * `AskUserQuestion`: the CLI registers it under `--print` too (measured on CLI
 * 2.1.285, 29/09, contrary to what the comments here used to say), and there
 * it cannot work. It goes through the permission channel, and the moment the
 * permission is granted (a free session grants it on its own) the CLI closes it
 * with "The user did not answer the questions.": 9 built-in questions out of 9
 * died that way between 08/08 and 29/09, and the model then wrote "you did not
 * answer, I stop". Without it the model uses `mcp__topics__ask_user_question`,
 * the bridge that waits for the person and survives a restart. Not part of
 * `toolTrim`: that is a token saving with an off switch, this is correctness.
 */
export const HEADLESS_DISALLOWED_TOOLS = ["AskUserQuestion"] as const;

/**
 * The CLI's native sub-agent tool, removed from every session the Topics engine
 * launches (chat and board card), whatever the trim.
 *
 * Not "a tool no session can use" (the trim's criterion): it is a delegation,
 * and in Topics delegation goes through `mcp__topics__spawn_agent`, which gives
 * the child a pane the user sees, `list_agents`/`read_agent`, the per-machine
 * cap and a wake of the parent. A native `Agent` child has none of that: topic
 * d740f8ae (pop-demo) made 11 native `Agent` calls between 02/10 and 03/10,
 * plus `SendMessage` to their native ids, and Topics saw none of them.
 *
 * Measured on CLI 2.1.289 (04/10): `system/init` lists this tool under its
 * legacy name `Task`, and `--disallowed-tools Agent` removes it (29 tools to
 * 28), as `Task` does. `SendMessage` and `TaskStop` stay: the first also
 * messages other sessions, the second stops background shells; `TaskOutput`
 * is not registered at all. Interactive terminal panes keep it.
 *
 * `Workflow` goes too, chat included, overriding the trim's reason to keep it
 * there (the person can give the consent its description asks for): a workflow
 * script's `agent()` calls are native sub-agents as well. Measured on CLI
 * 2.1.289 with a chat's list minus `Workflow`: one `Workflow` call started a
 * `local_workflow` task whose child answered, and Topics saw none of it. In a
 * card it is already in `TRIMMED_TOOLS_DISPATCHED`; `buildClaudeArgs` drops
 * the duplicate.
 */
export const NATIVE_DELEGATION_TOOLS = ["Agent", "Workflow"] as const;

/** La lista che corrisponde a un taglio. */
export function trimmedTools(trim: ToolTrim): readonly string[] {
  return trim === "dispatched" ? TRIMMED_TOOLS_DISPATCHED : TRIMMED_TOOLS_CHAT;
}

/**
 * Quale taglio spetta a una sessione, e la via d'uscita per spegnerlo.
 *
 * Vive qui, accanto alle due liste e al ragionamento che le separa, e non inline
 * nello spawn: inline era una ternaria dentro un metodo privato che prende solo
 * un `sessionKey`, cioè irraggiungibile da un test. Il braccio «dispacciato» si
 * poteva controllare guardando l'argv di un agente vivo; quello della CHAT no,
 * perché richiede che una chat stia girando proprio in quel momento — provato,
 * e in venti minuti non ne è partita nessuna. Una decisione che si può
 * verificare solo con un colpo di fortuna non è verificata.
 */
export function resolveToolTrim(args: {
  dispatched: boolean;
  /** Iniettabile nei test; di default l'ambiente del processo. */
  env?: { TOPICS_TOOL_TRIM?: string | undefined };
}): ToolTrim | null {
  const env = args.env ?? process.env;
  if (env.TOPICS_TOOL_TRIM === "off") return null;
  return args.dispatched ? "dispatched" : "chat";
}

/** Ciò che serve per un completamento usa-e-getta (auto-titolo, digest, SSE). */
export interface ClaudeOneshotArgsOptions {
  permissionMode: string;
  model: string;
  effort?: string;
  /**
   * Config MCP vuoto da fissare, o null quando la scrittura del file è fallita
   * (si ripiega sul comportamento storico: nessuno scoping).
   */
  emptyMcpConfigPath?: string | null;
  /**
   * The answer is a chat reply the user reads (message edit / regenerate, the
   * SSE fallback), so it keeps the user's CLAUDE.md, output style and hooks.
   * Every other one-shot is an internal job and runs without them.
   */
  userFacing?: boolean;
}

/**
 * L'argv di una sessione di chat.
 *
 * Ogni flag porta con sé il motivo per cui c'è: senza, la prima che sembra
 * ridondante viene tolta da qualcuno che non sa cosa spegne.
 */
export function buildClaudeArgs(opts: ClaudeSpawnArgsOptions): string[] {
  return [
    "--print",
    "--permission-mode", opts.permissionMode,
    "--verbose",
    "--model", opts.model,
    // Tier di effort: lo decide il topic (migration 033) o il default di Topics.
    // Assente = non si passa la flag, e la CLI usa il suo.
    ...(opts.effort ? ["--effort", opts.effort] : []),
    "--setting-sources", "user,project,local",
    "--mcp-config", opts.mcpConfigPath,
    // Il config sopra è l'insieme COMPLETO: senza questo la CLI ci aggiunge il
    // fleet globale dell'utente (incluso chrome-devtools, ~1.2 GB di Chrome).
    ...(opts.mcpStrict ? ["--strict-mcp-config"] : []),
    // IL CANALE DI PERMESSO. Ogni modalità che non sia `bypassPermissions` si
    // ferma a chiedere, e in `--print` non c'è nessun prompt interattivo a cui
    // chiedere: senza questa flag la richiesta diventa un NO MUTO. Si passa
    // SEMPRE (vedi `lib/autonomy-mode.ts` — un flag solo non può
    // desincronizzarsi da sé stesso).
    "--permission-prompt-tool", opts.permissionPromptTool,
    // Gli schemi dei tool integrati che il differimento NON tocca. Un solo
    // argomento a virgole, e non `A B C`: la flag è variadica e in mezzo
    // all'argv si porterebbe via quella dopo. Verificato che le due forme
    // danno lo stesso taglio (−11.742 contro −11.743): la virgola non è
    // ignorata in silenzio. Il perché dei quattro nomi sta accanto a
    // `toolTrim` in `ClaudeSpawnArgsOptions`.
    "--disallowed-tools", [...new Set([
      ...(opts.toolTrim ? trimmedTools(opts.toolTrim) : []),
      ...HEADLESS_DISALLOWED_TOOLS,
      ...NATIVE_DELEGATION_TOOLS,
      TOPICS_SECRET_CLI_RULE,
    ])].join(","),
    // Gli schemi dei tool MCP viaggiano nel PREFISSO, cioè nella parte di prompt
    // che ogni richiesta del turno ripaga: un turno da 4 round-trip li paga 4
    // volte. Con il deferral la CLI manda i soli NOMI e carica lo schema quando
    // serve, via ToolSearch — nessuno strumento sparisce, cambia solo quando ne
    // arriva la descrizione.
    //
    // Misurato l'8/08/2026, stessa cwd, stesso config MCP (topics + exa +
    // context7 + gateway, 161 tool), CLI 2.1.226, prompt che non chiama tool:
    //     settings.json = "auto" ......  127.073 token di prefisso
    //     forzato a "1" ...............   36.167 token   (−90.906, −71,5%)
    // «auto» non deferiva NIENTE. E va imposto da qui, non dall'ambiente: vedi
    // `toolSearch` in `ClaudeSpawnArgsOptions` per il perché.
    // Un solo `--settings`: la CLI prende l'ULTIMO, quindi passarlo due volte
    // farebbe sparire in silenzio il primo dei due (il deferral degli schemi
    // vale −71,5% di prefisso: perderlo per l'elenco delle skill sarebbe uno
    // scambio in perdita). Chi aggiunge una leva la aggiunge QUI DENTRO.
    ...(opts.toolSearch || opts.autoCompactWindow || opts.slimSkillListing || opts.mcpOutputTokens || opts.blockImageReads || opts.guardLiveCheckout || opts.hooksScriptPath || opts.delegationHookPath || opts.worktreeHooksScriptPath || opts.shellGuard || opts.noAttribution
      ? ["--settings", JSON.stringify({
          // The two `hooks` blocks MERGED event by event: the guard and ours
          // both sit on `PreToolUse`, and a spread would keep only one.
          ...(opts.blockImageReads || opts.guardLiveCheckout || opts.hooksScriptPath || opts.delegationHookPath || opts.worktreeHooksScriptPath || opts.shellGuard
            ? {
                hooks: mergeHooks(opts.shellGuard, mergeHooks(
                  mergeHooks(
                    opts.hooksScriptPath ? topicsHooksSettings(opts.hooksScriptPath).hooks : undefined,
                    opts.worktreeHooksScriptPath ? topicsWorktreeHooksSettings(opts.worktreeHooksScriptPath).hooks : undefined,
                  ),
                  mergeHooks(
                    mergeHooks(
                      opts.blockImageReads ? IMAGE_READ_GUARD_SETTINGS.hooks : undefined,
                      opts.guardLiveCheckout ? LIVE_CHECKOUT_GUARD_SETTINGS.hooks : undefined,
                    ),
                    opts.delegationHookPath ? delegationHookSettings(opts.delegationHookPath).hooks : undefined,
                  ),
                )),
              }
            : {}),
          ...(opts.toolSearch || opts.mcpOutputTokens || opts.autoCompactWindow
            ? {
                env: {
                  ...(opts.toolSearch ? { ENABLE_TOOL_SEARCH: opts.toolSearch } : {}),
                  // Il tetto per singolo risultato MCP. Sta nel blocco `env` e
                  // non nell'ambiente del processo per la stessa ragione di
                  // `ENABLE_TOOL_SEARCH`: `--setting-sources user` fa vincere
                  // il blocco `env` di `~/.claude/settings.json` su ciò che
                  // passiamo allo spawn. La CLI vuole una stringa.
                  ...(opts.mcpOutputTokens
                    ? { MAX_MCP_OUTPUT_TOKENS: String(opts.mcpOutputTokens) }
                    : {}),
                  ...(opts.autoCompactWindow
                    ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(opts.autoCompactWindow) }
                    : {}),
                },
              }
            : {}),
          // 1 e non 0: lo zero non è un valore che la CLI accetta come «nessuna
          // descrizione» (misurato — l'elenco resta intero), 1 tronca a `…`.
          ...(opts.slimSkillListing ? { skillListingMaxDescChars: 1 } : {}),
          ...(opts.noAttribution ? { attribution: { commit: "", pr: "" } } : {}),
        })]
      : []),
    "--append-system-prompt", opts.appendSystemPrompt,
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    // Emette i `stream_event` (content_block_start/delta/stop) oltre agli
    // snapshot cumulativi: senza, un tool viene annunciato solo DOPO che il
    // modello ha finito di scriverne l'input, e la fase più lunga (10-30 s per
    // un Edit grosso) resta invisibile.
    "--include-partial-messages",
    // Prima volta: si CONIA l'uuid. Tutte le altre: si RIPRENDE, ed è quello
    // che restituisce al modello la memoria dei turni precedenti.
    //
    // A FORKED chat's first start takes the parent's memory without touching
    // it. Measured on CLI 2.1.283/2.1.284 with haiku on 28/09:
    //  - `--fork-session` copies the parent into a new session, and the
    //    parent's transcript stays byte-identical after two turns of the branch;
    //  - `--session-id` next to `--resume` is accepted ONLY with
    //    `--fork-session`, and it makes the branch's uuid ours, the one the
    //    route already wrote in `claude_code_sessions`;
    //  - `--resume-session-at <uuid>` (not in `--help`) pins the point: a
    //    branch taken at answer «LIVE-ONE» did not know the «LIVE-TWO» turn the
    //    parent made afterwards. Without it the branch would copy the parent as
    //    it is at the branch's FIRST START, not as it was at the click.
    ...(opts.forkFrom
      ? ["--resume", opts.forkFrom.sessionId, "--resume-session-at", opts.forkFrom.atUuid,
         "--fork-session", "--session-id", opts.claudeSessionId]
      : opts.isNewSession ? ["--session-id", opts.claudeSessionId] : ["--resume", opts.claudeSessionId]),
  ];
}

/**
 * L'argv di un completamento usa-e-getta.
 *
 * Diverge dallo spawn di chat in tre punti, tutti misurati:
 *  • niente `--verbose`: con `--output-format json` sposterebbe stdout
 *    sull'ARRAY di eventi e l'oggetto risultato sparirebbe;
 *  • config MCP VUOTO + `--strict-mcp-config`: altrimenti la CLI carica il
 *    fleet globale dell'utente per una riga di testo;
 *  • `--tools ""`: spenti i server esterni restavano gli schemi di tutti i tool
 *    integrati in testa al prompt — 40.566 → 9.292 token di prefisso (-77%) su
 *    CLI 2.1.220, stessa risposta. È variadico e si mangerebbe un prompt
 *    posizionale, ma qui il prompt entra da stdin.
 *
 * Auto memory is OFF for one-shots. The CLI picks it from the cwd, and a
 * one-shot runs in $HOME (`defaultWorkspace || HOME` in `complete()`), so every
 * task title, goal stop-judge and model pick loaded the user's personal
 * MEMORY.md index plus the instructions for writing it: noise for a one-line
 * job. Measured 29/09 on CLI 2.1.284, sonnet-5-5, this argv, cwd $HOME:
 * 22,488 -> 11,821 prefix tokens, same answer. Chat keeps it: a chat runs in
 * its project folder, and that memory is useful there.
 *
 * An internal one-shot also drops the user's CLAUDE.md files, output style and
 * hooks. The CLI caches only up to the end of the prompt, which changes on
 * every call, so those blocks were written to the 1h cache (2x input price) on
 * every title and never read back. Measured 14/10 on CLI 2.1.299, sonnet-5-5,
 * cwd $HOME: 14,879 -> 1,722 prefix tokens, $0.0596 -> $0.0069 per call, same
 * answer; CLAUDE.md alone was ~10.6k of them. The user settings stay loaded on
 * purpose: their `env` block can route the CLI (ANTHROPIC_BASE_URL), and a
 * one-shot must go where a chat goes.
 */
export function buildClaudeOneshotArgs(opts: ClaudeOneshotArgsOptions): string[] {
  const settings = opts.userFacing
    ? { env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } }
    : {
        env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" },
        outputStyle: "default",
        disableAllHooks: true,
      };
  return [
    "--print",
    "--permission-mode", opts.permissionMode,
    "--model", opts.model,
    ...(opts.effort ? ["--effort", opts.effort] : []),
    "--setting-sources", "user,project,local",
    // In the `--settings` env block, not the process env, for the same reason
    // as `ENABLE_TOOL_SEARCH` above: `--setting-sources user` lets the `env`
    // block of `~/.claude/settings.json` win over what the spawn passes.
    "--settings", JSON.stringify(settings),
    ...(opts.emptyMcpConfigPath ? ["--mcp-config", opts.emptyMcpConfigPath, "--strict-mcp-config"] : []),
    "--tools", "",
    "--output-format", "json",
  ];
}

/** The compact threshold of autonomous sessions (see `autoCompactWindow`). */
export const AUTONOMOUS_COMPACT_WINDOW = 200_000;

/**
 * The threshold to force on a session: 200k if autonomous, null (CLI default)
 * for a live chat or when `TOPICS_AUTONOMOUS_COMPACT=off`.
 */
export function autonomousCompactWindow(
  autonomous: boolean,
  env: Record<string, string | undefined> = process.env,
): number | null {
  if (!autonomous || env.TOPICS_AUTONOMOUS_COMPACT === "off") return null;
  return AUTONOMOUS_COMPACT_WINDOW;
}
