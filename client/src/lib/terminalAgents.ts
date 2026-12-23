/**
 * terminalAgents — ONE place that knows which interactive agents can run in a
 * terminal pane and how to spawn them.
 *
 * The add-menu offers six pty flavours: a plain shell (labelled «Terminale»),
 * Claude Code (default agent), Codex (OpenAI's CLI), opencode, Kimi Code
 * (Moonshot AI's CLI) and Muse (Meta's CLI). Before this module the
 * `subType → session-create body` dance was copy-pasted at three call sites
 * (usePanelLifecycle.handleQuickCreateTerminal, useProjectLayout's
 * handleAddPaneToGroup + handleAddPaneWhenEmpty) with hardcoded
 * `'claude-code' ? … : 'shell'` ternaries — which is exactly the kind of
 * drift that made adding Codex require N edits. Now: normalize the requested
 * type here, build the POST /api/terminal/sessions body here, read the
 * display name here.
 *
 * Server counterpart: server/routes/terminal.ts accepts `type` verbatim and
 * spawns `claude` / `codex` / $SHELL accordingly. Absent or unknown type =
 * shell on the wire too, so old clients stay compatible.
 */

// La lista dei tipi vive in `shared/terminal-session-types.ts`: la conosce anche
// il server, e il CHECK di SQLite le e' legato da un test. Qui si ri-esporta il
// SOLO tipo, perche' e' l'unica cosa che qualcuno prende da questo modulo: la
// costante la si importa da `shared/`, che e' dove e' dichiarata.
export type { TerminalAgentType } from '../../../shared/terminal-session-types';
import { TERMINAL_AGENT_TYPES, type TerminalAgentType } from '../../../shared/terminal-session-types';

/** Display name → also the default session/pane title. */
export const TERMINAL_AGENT_LABELS: Record<TerminalAgentType, string> = {
  // «Terminale», non «Shell»: e' la cosa che apre, detta come la chiamerebbe
  // chi la usa. L'ID resta `shell` — e' legato al CHECK di SQLite e al testid
  // `pane-add-menu-shell` (contratto E2E), e sono due cose diverse: l'id e' la
  // chiave, questa e' la parola. Cambiando QUESTA riga cambiano insieme il menu
  // «+», ⌘K, il titolo di default della pane e il `name` della sessione.
  shell: 'Terminale',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'opencode',
  'kimi-code': 'Kimi Code',
  muse: 'Muse',
};

/**
 * Normalize a free-form pane `subType` (threaded through onAddPane handlers)
 * to a spawnable agent type. Unknown / absent values fall back to 'shell' —
 * the same default the server applies, so client and server always agree.
 */
export function normalizeTerminalAgent(subType?: string): TerminalAgentType {
  return (TERMINAL_AGENT_TYPES as readonly string[]).includes(subType ?? '')
    ? (subType as TerminalAgentType)
    : 'shell';
}

const LAST_AGENT_KEY = 'topics:last-terminal-agent:v1';

/** The agent started last from any menu, or undefined. */
export function lastTerminalAgent(): TerminalAgentType | undefined {
  try {
    const kept = normalizeTerminalAgent(localStorage.getItem(LAST_AGENT_KEY) ?? undefined);
    return kept === 'shell' ? undefined : kept;
  } catch { return undefined; }
}

export function noteTerminalAgent(type: string | undefined): void {
  const agent = normalizeTerminalAgent(type);
  if (agent === 'shell') return;
  try { localStorage.setItem(LAST_AGENT_KEY, agent); } catch { /* storage denied: the menu keeps its own order */ }
}

/**
 * Build the POST /api/terminal/sessions JSON body for an agent type.
 * `skipPermissions` is a Claude-only flag (--dangerously-skip-permissions);
 * it is deliberately NOT sent for shell/codex so the body stays minimal and
 * the server's `skipPermissions !== false` default isn't poked needlessly.
 */
export function buildTerminalSessionBody(
  agent: TerminalAgentType,
  opts: { cwd?: string; skipPermissions?: boolean } = {},
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    type: agent,
    name: TERMINAL_AGENT_LABELS[agent],
  };
  if (opts.cwd) body.cwd = opts.cwd;
  if (agent === 'claude-code' && opts.skipPermissions !== undefined) {
    body.skipPermissions = opts.skipPermissions;
  }
  return body;
}
