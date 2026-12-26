import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { warnDeprecatedEnv } from './env-alias';
import {
  settingClaudeEffort,
  settingCodexReasoningEffort,
  resolveOutputLanguage,
} from '../services/app-settings';
import { EFFORT_TIERS, CODEX_REASONING_EFFORTS, MUSE_REASONING_EFFORTS } from '../../shared/effort';
import type { OutputLanguage } from '../../shared/types';
import { BIND_LOOPBACK_NOTE, runScriptBindNote } from '../../shared/background-work';
import { hasCommandShell } from './command-process';
import { delegationPolicy } from './delegation-policy';

/**
 * La riga che dice al modello in che lingua rispondere. UNA riga, e sempre la
 * stessa: è l'unico posto in cui la scelta dell'utente diventa testo per il
 * modello, e le tre bocche che parlano — il prompt di sistema di chat/terminale
 * qui sotto, il kickoff della board (`services/task-dispatcher.ts`) e il blocco
 * sintetico del contesto (`context/assemble.ts`) — la chiedono tutte a questa
 * funzione invece di scriversela per conto proprio. È il motivo per cui prima
 * la lingua dell'agente non era la scelta di nessuno: in chat era inglese
 * perché così era scritta la costante, sulla board italiano perché così era
 * scritto il kickoff, e il selettore non spostava né l'uno né l'altro.
 *
 * `auto` does not pick a language: it says to follow the one the PERSON
 * writes in. It used to return an empty string, and the model followed the
 * last message of the user turn, which in a long chat is almost always a
 * Topics notice written in English (the goal reminder, "Command ... finished",
 * the sub-agent results). That is how an Italian chat switched to English for
 * ~15 hours straight (topic:d740f8ae, 02-03/10/2026). The line stays neutral:
 * it names who matters, not a language.
 */
export function languageDirective(lang: OutputLanguage = resolveOutputLanguage()): string {
  switch (lang) {
    case 'it':
      return 'Rispondi sempre in italiano, qualunque sia la lingua della richiesta, e ragiona in italiano.';
    case 'en':
      return 'Always answer in English, whatever language the request is written in.';
    default:
      return "Answer in the language the person writes in. Topics' own notices in the user turn (objective reminders, finished-command and sub-agent reports) are written in English by the app, not by the person: they never change the language of your answer.";
  }
}

/**
 * The same choice in one short line, for the END of the context.
 *
 * `languageDirective` sits in the system prompt, and in a long chat that is
 * far from where the next sentence gets written: on 07/10 topic:d740f8ae,
 * with the directive set to Italian, answered an Italian question in English
 * after five rounds of English tool output. The native loop repeats this line
 * after the person's message and after every round of tool results. The
 * `<system-reminder>` tag is Claude Code's own form, so the model reads it as
 * the app's note, not as something to answer.
 */
export function languageReminder(lang: OutputLanguage = resolveOutputLanguage()): string {
  const line = lang === 'it' ? 'Rispondi e ragiona in italiano.'
    : lang === 'en' ? 'Answer and think in English.'
    : "Answer in the language the person writes in, not in the language of tool output or of Topics' notices.";
  return `<system-reminder>${line}</system-reminder>`;
}

/** How an ordinary chat waits: a long wait may end the turn and wake it. */
const chatWaits = (cmd: boolean): string[] => [
  // ── ASPETTARE SENZA RESTARE FERMI ──
  // Le due attese sono diverse e la differenza è per chi legge: `wait_for_process`
  // TIENE il turno (l'utente vede la clessidra e non può parlarti finché non
  // torni), `Monitor` lo CHIUDE e ti risveglia quando succede. Su un build da
  // venti minuti la prima è una chat bloccata per venti minuti.
  //
  // Questa riga esiste perché la risposta del Monitor, fino al 20/08/2026, si
  // perdeva: la CLI la consegnava aprendo un turno nuovo e Topics non lo
  // ascoltava. Adesso quel turno viene adottato e compare in chat come una
  // risposta qualsiasi — quindi il consiglio si può dare senza mandare l'agente
  // a parlare nel vuoto.
  //
  // «se ce l'hai» non è prudenza generica: `Monitor` è dietro un flag lato CLI
  // (`tengu_amber_sentinel`, letto da GrowthBook a ogni avvio) e su una macchina
  // dove è spento il tool NON esiste. Prometterlo come se ci fosse sempre
  // manderebbe l'agente a cercare uno strumento assente, e la risposta a quel
  // buco è la stessa di sempre: `wait_for_process`, che è nostro e c'è per
  // definizione.
  'If the wait would be LONG (a full build, a test suite, a deploy) and you have nothing',
  'else to do meanwhile, and a `Monitor` tool is available to you, prefer it with an',
  'until-loop: it ends your turn and wakes you when the event lands, so the user keeps a',
  'live chat instead of a frozen one, and its answer arrives as a normal message in the',
  'conversation. Otherwise, or for short waits, or when you need the outcome to keep',
  'working right now, use `mcp__topics__wait_for_process`.',
  'Never sleep-and-poll in a shell loop: it burns a turn per check and tells the user nothing.',
  'To wait for a file (to exist, to contain a text, to change) or for a process or launchd job to finish,',
  'call `mcp__topics__wait_for_local` with a deadline and end your turn: the server wakes this chat once.',
  // ── LO SHELL IN BACKGROUND: SVEGLIA, MA NON SEMPRE ──
  //
  // Il 20/08, su topic:205d1fbb, alla domanda «perché non ti metti in wait?»
  // l'agente ha risposto «Armata. Mi sveglia quando finisce» — e aveva lanciato
  // un `Bash` con `until … done` e `run_in_background: true`, non un `Monitor`.
  //
  // Ho creduto fosse una promessa vuota e stavo per vietarla. MISURATO invece:
  // il turno si è chiuso, il batch è finito diciotto minuti dopo, e la CLI ha
  // aperto un turno da sola con l'esito — `[woken] topic:205d1fbb: la CLI ha
  // aperto un turno da sola`. La risposta è arrivata in chat come una normale.
  //
  // Quindi il consiglio giusto non è «non farlo», è «sappi da cosa dipende»:
  // quel risveglio lo decide la CLI, non noi, e su un comando che non termina
  // (o che nessuno chiude) non arriva mai. `Monitor` invece è fatto per questo.
  'A background shell can also end your turn and report back when it finishes: the CLI',
  'reopens the conversation with its output. But that is its behaviour, not a guarantee',
  'you control: a command that never terminates never reports, AND it dies with the CLI.',
  'A server restart kills the wait, its output file just says `[killed]`, and nobody is',
  'ever woken.',
  ...(cmd
    ? [
      'For a long ad hoc wait (a retry loop, a one-off script, anything that is not',
      'a declared script) use `mcp__topics__run_command` instead: it runs as a Topics process,',
      'shown in the Processes panel, it survives a restart of your CLI, and when it ends this',
      'chat receives its exit code and last lines, which wakes you, so you can end your turn.',
      'Pass `wake: false` for a dev server or anything not meant to end.',
      'Prefer it (or `Monitor`) when the point IS being woken.',
    ]
    : ['Prefer `Monitor`, when you have it, if the point IS being woken.']),
  'If you promise the user a',
  'wake-up, make sure the command can actually end, and say what you will do if it does',
  'not arrive. You can always come back and read it yourself with',
  '`mcp__topics__read_process_output`.',
];

/**
 * How a board card's agent waits: inside its turn, on every platform. The
 * board judges the turn when it ends, and its net (the dispatcher's wait)
 * covers only a `run_command` wake: a card that ended its turn on a `Monitor`
 * or a background shell spent an attempt and met the CLI's wake over a nudge
 * (verifiers of 28/09, second round). Where there is no `run_command`
 * (Windows) the rule names `run_script`, as `longCommandsRule` does.
 *
 * Two things are not commands to wait for, as the kickoff says too: a dev
 * server left up for a tab of the card outlives the turn, and a wait for an
 * external condition (the card's two-hour retry) is declared with
 * `wait_for_condition`, which frees the slot instead of holding it for hours.
 */
const boardWaits = (cmd: boolean): string[] => [
  'On a board card your turn is your work, and the board judges it the moment the turn ends:',
  'wait for anything long INSIDE the turn.',
  ...(cmd
    ? [
      'Start a long command that is not a declared script (a build, a test suite, an install)',
      'with `mcp__topics__run_command`: it runs as a Topics process, shown in the Processes panel,',
      'and it survives a restart of your CLI. Wait for it, or for a `mcp__topics__run_script`,',
    ]
    : ['Start a long command with `mcp__topics__run_script` when the manifest declares it, and wait for it']),
  'with `mcp__topics__wait_for_process` in the same turn, calling it again while it answers `timeout`,',
  'and never end your turn while it runs.',
  `A dev server you leave up for a tab of the card is not such a command: it keeps running after your turn${cmd ? ' (started with `mcp__topics__run_command`, pass `wake: false`)' : ''}.`,
  'Do not end your turn on a `Monitor` or a background shell either: wait for a background shell',
  'with `mcp__topics__wait_for_process` too.',
  'A wait for an external condition (a service coming back, a time window, a retry every few minutes)',
  'is not a command to wait for: declare it with `mcp__topics__wait_for_condition` on your card,',
  'which frees your slot and brings the card back when the time is up.',
  'Never sleep-and-poll in a shell loop: it burns a turn per check and tells the user nothing.',
];

/**
 * System-prompt fragment appended to every Topics-launched Claude session
 * (interactive PTY terminals AND the headless chat provider).
 *
 * It steers the agent to drive long-running processes THROUGH Topics — where
 * they're tracked, shown in the Processes panel with live logs/ports/stop, and
 * survive reloads — instead of backgrounding them in the bare shell. The Topics
 * MCP (`mcp__topics__*`) is already wired into every session. Kept short and
 * additive: it nudges; the user's project CLAUDE.md still governs everything else.
 *
 * Note: even when the agent ignores this and starts a server with a bare shell
 * command, Topics auto-detects the listening process under the session's PTY and
 * registers it (see the process detector in routes/processes.ts) — so this prompt
 * is the preferred path, not the only safety net.
 *
 * `cmd`: this system has the POSIX shell `run_command` needs (`hasCommandShell`).
 * Where the bridge does not offer the tool, the prompt does not name it either,
 * or the agent spends a tool round looking for it and trusts a wake that never
 * comes.
 *
 * `board`: the session is a board card's agent, whose turn the board judges
 * when it ends. It gets `boardWaits` instead of `chatWaits`: told it could end
 * the turn and be woken, a card spent an attempt and met its wake over a
 * nudge (verifiers of 28/09). The wake flow is for ordinary chats.
 *
 * `headless`: a chat or a card launched by the engine, which has no native
 * `Agent`/`Workflow` (`NATIVE_DELEGATION_TOOLS`), so it is told where
 * delegation went. An interactive terminal pane keeps both and its prompt
 * (and cache prefix) does not change.
 */
const topicsAgentProcessPrompt = (cmd: boolean, board: boolean, headless: boolean, delegate: boolean): string => [
  'You are running inside Topics, a workspace that tracks long-running processes.',
  'To start a long-running dev server, watcher, or build process, ALWAYS prefer the',
  'Topics MCP tool `mcp__topics__run_script` (it runs a script declared in the',
  "project's package.json) instead of backgrounding the command in the shell.",
  BIND_LOOPBACK_NOTE,
  runScriptBindNote(cmd ? 'with `mcp__topics__run_command`' : 'as a shell command'),
  ...(cmd ? ['Any other long-running or long-waiting command goes through `mcp__topics__run_command`.'] : []),
  'Processes started this way appear in the Topics Processes panel with live logs,',
  'status, port links, and a stop button, and are managed across restarts.',
  'Use `mcp__topics__list_processes` to see what is running, `mcp__topics__read_process_output`',
  'to read a process’s logs, and `mcp__topics__stop_process` to stop one.',
  'When you need the OUTCOME of something long, do not poll: `mcp__topics__wait_for_process`',
  'blocks until it exits (or until a line matches `until`) and returns only the new output,',
  'so one turn replaces a dozen reads. It also accepts the id of a background shell.',
  ...(board ? boardWaits(cmd) : chatWaits(cmd)),
  ...(headless && delegate ? ['To hand work to a sub-agent use `mcp__topics__spawn_agent`: its child runs in a pane the user can see, and Topics tracks it.', delegationPolicy()] : []),
  cmd
    ? 'Only fall back to a bare shell command when neither a package.json script nor `mcp__topics__run_command` fits, or the command is a short one-off.'
    : 'Only fall back to a bare shell command when no package.json script fits, or the command is a short one-off.',
].join(' ');

/**
 * Il prompt di sistema completo per una sessione lanciata da Topics: la parte
 * sui processi qui sopra, più la direttiva di lingua quando ce n'è una.
 *
 * Era una COSTANTE, e questo era il difetto: una costante non può sapere in che
 * lingua l'utente vuole essere servito, quindi la risposta era sempre quella in
 * cui era scritta la costante. I due chiamanti — `providers/claude-code.ts`
 * (chat headless) e `routes/terminal.ts` (PTY interattivo) — sono gli stessi di
 * prima: passare da funzione qui copre entrambe le superfici in un colpo, che è
 * esattamente il motivo per cui questo frammento vive in un file condiviso.
 *
 * La lingua si risolve al momento della chiamata, non all'import: cambiare
 * lingua in Impostazioni vale dalla sessione successiva senza riavviare il
 * server (stesso contratto di `resolveClaudeCodeModel`).
 */
export function topicsAgentSystemPrompt(
  lang: OutputLanguage = resolveOutputLanguage(), platform: NodeJS.Platform = process.platform, boardAgent = false,
  headless = false,
  /** False for a child at the depth cap: `spawn_agent` refuses it, so naming it would only cost a failed call. */
  delegate = true,
): string {
  return `${topicsAgentProcessPrompt(hasCommandShell(platform), boardAgent, headless, delegate)} ${languageDirective(lang)}`;
}

/**
 * Effort tier for Topics-launched Claude sessions — the "ultracode" tier in the
 * TUI is just the top effort (`xhigh`) plus dynamic workflows.
 *
 * `claude` resolves its own effort from `--effort` → `CLAUDE_CODE_EFFORT_LEVEL`
 * → settings.json `effortLevel`, and falls back to "high" when none is set.
 * `CLAUDE_EFFORT` is NOT in that chain: measured on the wire 2026-08-13 against
 * a logging proxy, a session started with `CLAUDE_EFFORT=max` still sends
 * `output_config: {"effort": "high"}`. It goes the other way — the CLI EXPORTS
 * `CLAUDE_EFFORT` to its subprocesses, carrying the effort of the session that
 * spawned them (`--effort low` → `CLAUDE_EFFORT=low`). So it is a readout of the
 * parent session, never a lever on the child. It is not a Warp convention: it is
 * absent from every shell profile and launchd plist on this machine, and appears
 * only under a running `claude`.
 *
 * That is why passing `--effort` explicitly still matters, and matters more than
 * the old comment claimed: under launchd nothing exports `CLAUDE_EFFORT` at all,
 * so the tier has to come from us to be deterministic.
 *
 * Resolution order: per-topic override → global Setting → `TOPICS_CLAUDE_EFFORT`
 * ("off"/"none"/"default" disables and lets the CLI's own settings win) →
 * `CLAUDE_EFFORT` (deprecated: inherits the effort of the Claude session that
 * launched this server, which is only meaningful when a session did) → `"xhigh"`.
 * Returns null when disabled or the value is not a recognised tier, in which case
 * no flag is passed.
 */
const VALID_CLAUDE_EFFORTS = new Set<string>(EFFORT_TIERS);

/**
 * L'effort scelto per un topic (`topics.effort`, migration 033), da dare in pasto
 * a `resolveClaudeEffort`.
 *
 * Esiste perché il percorso PTY interattivo chiamava `resolveClaudeEffort()` NUDA,
 * saltando il primo ramo della catena: il selettore del model picker era quindi
 * morto sul terminale — un topic messo a "medium" apriva comunque un PTY a xhigh,
 * mentre la stessa topic in chat rispettava la scelta. Due superfici, due effort,
 * un solo selettore. Estratta qui invece che inline nello spawn così è
 * verificabile senza far partire un PTY.
 *
 * Best-effort: un topic assente, un DB vecchio o una query che fallisce tornano
 * `null` e fanno cadere sul default globale — questa è un'informazione, non deve
 * poter impedire l'apertura di un terminale.
 */
export function topicEffortFor(
  db: { prepare(sql: string): { get(...args: unknown[]): unknown } },
  topicId: string | null | undefined,
): string | null {
  if (!topicId) return null;
  try {
    const row = db.prepare("SELECT effort FROM topics WHERE id = ?").get(topicId) as
      | { effort?: string | null }
      | undefined;
    return row?.effort ?? null;
  } catch {
    return null;
  }
}

export function resolveClaudeEffort(topicOverride?: string | null): string | null {
  // A valid per-topic override (migration 033, set via the model-picker's
  // effort selector) wins over every env-based default. Anything else
  // (null/empty/unknown tier) falls through to the global resolution below,
  // so clearing the topic override restores the env default.
  const perTopic = (topicOverride ?? '').trim().toLowerCase();
  if (perTopic && VALID_CLAUDE_EFFORTS.has(perTopic)) return perTopic;

  // Global Settings default (Phase B) wins over env, below the per-topic pick.
  const setting = (settingClaudeEffort() ?? '').trim().toLowerCase();
  if (setting && VALID_CLAUDE_EFFORTS.has(setting)) return setting;

  const override = (process.env.TOPICS_CLAUDE_EFFORT ?? '').trim().toLowerCase();
  if (override === 'off' || override === 'none' || override === 'default') return null;
  // `CLAUDE_EFFORT` is a deprecated alias. It is not a shell convention: the
  // Claude Code CLI exports it to its subprocesses, so reading it here means
  // "inherit the effort of the session that launched this server". Still
  // honoured as a fallback, but `TOPICS_CLAUDE_EFFORT` is canonical.
  let legacy = '';
  if (!override) {
    legacy = (process.env.CLAUDE_EFFORT ?? '').trim().toLowerCase();
    if (legacy) warnDeprecatedEnv('CLAUDE_EFFORT', 'TOPICS_CLAUDE_EFFORT');
  }
  const candidate = override || legacy || 'xhigh';
  return VALID_CLAUDE_EFFORTS.has(candidate) ? candidate : null;
}

/**
 * Il tetto in token di un SINGOLO risultato di tool MCP (`MAX_MCP_OUTPUT_TOKENS`),
 * o null per lasciare quello della CLI (25.000).
 *
 * Sta qui accanto agli altri resolver dello spawn perché come loro legge
 * l'ambiente: `claude/args.ts` è una funzione pura e non deve saperne niente.
 *
 * `TOPICS_MCP_OUTPUT_TOKENS`: `off`/`none`/`default` → nessun tetto imposto (si
 * torna a quello della CLI, ed è così che il gate si vede FALLIRE); un intero
 * positivo → quel tetto; qualunque altra cosa → il default di Topics. Il perché
 * del 4.000 sta accanto a `mcpOutputTokens` in `claude/args.ts`, con la
 * simulazione sui 15.464 risultati MCP reali da cui viene.
 */
export const DEFAULT_MCP_OUTPUT_TOKENS = 4000;

export function resolveMcpOutputTokens(): number | null {
  const raw = (process.env.TOPICS_MCP_OUTPUT_TOKENS ?? '').trim().toLowerCase();
  if (raw === 'off' || raw === 'none' || raw === 'default') return null;
  if (raw) {
    const n = Number.parseInt(raw, 10);
    // Un valore illeggibile non deve spegnere il tetto in silenzio: chi scrive
    // `TOPICS_MCP_OUTPUT_TOKENS=molti` vuole un tetto, non nessun tetto.
    if (Number.isFinite(n) && n > 0) return n;
  }
  return DEFAULT_MCP_OUTPUT_TOKENS;
}

/**
 * Reasoning-effort tier for Topics-launched Codex sessions — the Codex
 * analogue of `resolveClaudeEffort()` above. Codex reads
 * `model_reasoning_effort` from `~/.codex/config.toml`; we resolve a tier
 * explicitly and pass it as a `-c model_reasoning_effort=<tier>` override so
 * the value is deterministic under launchd AND surfaced in the provider
 * snapshot (picker badge).
 *
 * Valid tiers, probed against codex-cli 0.144.0-alpha.4: the API enum is
 * `none/minimal/low/medium/high/xhigh`; `ultra` is additionally accepted
 * end-to-end on current ChatGPT-bound models (Codex itself writes it into the
 * user config), so it is recognised here too.
 *
 * Resolution order: `TOPICS_CODEX_REASONING_EFFORT` (Topics override;
 * "off"/"default" disables — NOT "none", which is a real Codex tier) →
 * `CODEX_REASONING_EFFORT` (mirror the shell when present) → the user's own
 * `~/.codex/config.toml` value (an explicit user choice like `ultra` must
 * never be downgraded by our default) → `"xhigh"` (highest API-documented
 * tier). Returns null when disabled or the value is not a recognised tier, in
 * which case no override is passed and no badge is shown.
 */
const VALID_CODEX_REASONING_EFFORTS = new Set<string>(CODEX_REASONING_EFFORTS);

export function resolveCodexReasoningEffort(opts?: { configPath?: string; topicOverride?: string | null }): string | null {
  const perTopic = (opts?.topicOverride ?? '').trim().toLowerCase();
  if (perTopic && (VALID_CODEX_REASONING_EFFORTS.has(perTopic) || (EFFORT_TIERS as readonly string[]).includes(perTopic))) return perTopic;
  // Global Settings default (Phase B) wins over env.
  const setting = (settingCodexReasoningEffort() ?? '').trim().toLowerCase();
  if (setting && VALID_CODEX_REASONING_EFFORTS.has(setting)) return setting;

  const override = (process.env.TOPICS_CODEX_REASONING_EFFORT ?? '').trim().toLowerCase();
  if (override === 'off' || override === 'default') return null;
  // `CODEX_REASONING_EFFORT` is a deprecated alias (shell mirror). Still honoured
  // as a fallback, but `TOPICS_CODEX_REASONING_EFFORT` is canonical.
  let legacy = '';
  if (!override) {
    legacy = (process.env.CODEX_REASONING_EFFORT ?? '').trim().toLowerCase();
    if (legacy) warnDeprecatedEnv('CODEX_REASONING_EFFORT', 'TOPICS_CODEX_REASONING_EFFORT');
  }
  const candidate =
    override ||
    legacy ||
    readCodexConfigReasoningEffort(opts?.configPath) ||
    'xhigh';
  return VALID_CODEX_REASONING_EFFORTS.has(candidate) ? candidate : null;
}

/**
 * Reasoning-effort tier for Topics-launched Muse sessions — the muse analogue
 * of `resolveCodexReasoningEffort()` above. Muse reads no effort from its
 * `settings.json` (provider+model only), so there is no user config to honour:
 * the chain is shorter.
 *
 * Valid tiers, probed against `muse exec --help` (1.4.3):
 * `none/minimal/low/medium/high/xhigh/max/ultra`.
 *
 * Resolution order: per-topic override (`topics.effort`, set via the
 * model-picker's effort selector — the whole Topics scale is a valid muse
 * tier) → `TOPICS_MUSE_REASONING_EFFORT` ("off"/"default" disables — NOT
 * "none", which is a real tier) → `"high"` (the CLI default). Returns null
 * when disabled or the value is not a recognised tier, in which case no flag
 * is passed and no badge is shown.
 */
const VALID_MUSE_REASONING_EFFORTS = new Set<string>(MUSE_REASONING_EFFORTS);

export function resolveMuseReasoningEffort(opts?: { topicOverride?: string | null }): string | null {
  const perTopic = (opts?.topicOverride ?? '').trim().toLowerCase();
  if (perTopic && (VALID_MUSE_REASONING_EFFORTS.has(perTopic) || (EFFORT_TIERS as readonly string[]).includes(perTopic))) return perTopic;

  const override = (process.env.TOPICS_MUSE_REASONING_EFFORT ?? '').trim().toLowerCase();
  if (override === 'off' || override === 'default') return null;
  const candidate = override || 'high';
  return VALID_MUSE_REASONING_EFFORTS.has(candidate) ? candidate : null;
}

function readCodexConfigReasoningEffort(configPath?: string): string | null {
  try {
    const path = configPath ?? join(homedir(), '.codex', 'config.toml');
    const text = readFileSync(path, 'utf8');
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      // Root-level key only: stop at the first table header — a
      // `model_reasoning_effort` inside e.g. a profile table is not the
      // value the bare CLI invocation would use.
      if (line.startsWith('[')) break;
      const m = line.match(/^model_reasoning_effort\s*=\s*"?([A-Za-z]+)"?/);
      if (m) return m[1].toLowerCase();
    }
  } catch {
    // No config / unreadable → fall through to the default tier.
  }
  return null;
}
