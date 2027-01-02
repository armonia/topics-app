/**
 * Client mirror of `deriveToolDetail` + display labels — parity check for the
 * background / harness tools that previously fell through to `unknown`
 * (Monitor, BashOutput, KillShell, NotebookEdit, Skill, SlashCommand, LSP).
 *
 * The server is the source of truth at the stream boundary; this mirror is the
 * defensive fallback for legacy rows / providers without server-built detail.
 * Both must agree, and a server-built detail must survive `resolveToolDetail`
 * (schema validation) instead of being dropped back to the generic view.
 *
 * @covers TOOL-PARITY-01, CHAT-BROWSER-03, PHONETEST-02
 */

import { describe, expect, test } from 'bun:test';
import { buildToolDisplayLabel, resolveToolDetail, subAgentBodyDescription } from './toolDetail';
import { deriveToolDetail } from '../../../../shared/tool-detail';
import type { ToolCall } from '../../types';
import { loadToolWords } from '../../lib/toolWords';

await loadToolWords();

describe('deriveToolDetail — background / harness tools', () => {
  test('background Bash carries the background flag + label', () => {
    const d = deriveToolDetail('Bash', { command: 'npm run dev', run_in_background: true });
    expect(d.type).toBe('shell');
    if (d.type === 'shell') expect(d.background).toBe(true);
    expect(buildToolDisplayLabel(d, 'Bash').name).toBe('Background');
  });

  test('Monitor', () => {
    const d = deriveToolDetail('Monitor', { description: 'errors', ws: { url: 'wss://x' }, persistent: true });
    expect(d.type).toBe('monitor');
    if (d.type === 'monitor') {
      expect(d.description).toBe('errors');
      expect(d.wsUrl).toBe('wss://x');
      expect(d.persistent).toBe(true);
    }
    expect(buildToolDisplayLabel(d).name).toBe('Monitor');
  });

  test('BashOutput / KillShell', () => {
    const bo = deriveToolDetail('BashOutput', { bash_id: 'sh_1', filter: 'ERR' }, 'line');
    expect(bo.type).toBe('bash_output');
    if (bo.type === 'bash_output') expect(bo.shellId).toBe('sh_1');
    const ks = deriveToolDetail('KillBash', { shell_id: 'sh_2' });
    expect(ks.type).toBe('kill_shell');
    if (ks.type === 'kill_shell') expect(ks.shellId).toBe('sh_2');
  });

  test('NotebookEdit / Skill / SlashCommand / LSP', () => {
    expect(deriveToolDetail('NotebookEdit', { notebook_path: '/a.ipynb' }).type).toBe('notebook_edit');
    expect(deriveToolDetail('Skill', { skill: 'deploy' }).type).toBe('skill');
    expect(deriveToolDetail('SlashCommand', { command: '/review' }).type).toBe('slash_command');
    expect(deriveToolDetail('LSP', { operation: 'hover' }).type).toBe('lsp');
  });

  test('wait_for_process: e\' un\'ATTESA, non un MCP generico', () => {
    const d = deriveToolDetail(
      'mcp__topics__wait_for_process',
      { process_id: 'p-42', until: 'ready', timeout_ms: 30000 },
      'still running',
    );
    expect(d.type).toBe('wait');
    if (d.type === 'wait') {
      expect(d.processId).toBe('p-42');
      expect(d.until).toBe('ready');
      expect(d.timeoutMs).toBe(30000);
      expect(d.result).toBe('still running');
    }
    const label = buildToolDisplayLabel(d);
    expect(label.name).toBe('Wait');
    expect(label.summary).toContain('p-42');
  });

  test('un MCP che non e\' l\'attesa resta un MCP', () => {
    expect(deriveToolDetail('mcp__topics__list_processes', {}).type).toBe('mcp');
  });

  // @covers CHAT-TOOL-08
  test('a Codex command, named after itself, is a shell call', () => {
    expect(deriveToolDetail('make -j4', { command: 'make -j4' })).toMatchObject({ type: 'shell', command: 'make -j4' });
    expect(deriveToolDetail('make', { command: 'make' }).type).toBe('shell');
    expect(deriveToolDetail('make', { target: 'make' }).type).toBe('unknown');
  });

  test('unknown tools still fall through', () => {
    expect(deriveToolDetail('WhoKnows', { x: 1 }).type).toBe('unknown');
  });
});

describe('resolveToolDetail — server-built detail survives validation', () => {
  test('a server monitor detail is not dropped to the client fallback', () => {
    const tc: ToolCall = {
      id: 't1',
      name: 'Monitor',
      args: { description: 'x' },
      status: 'running',
      detail: { type: 'monitor', description: 'errors in deploy.log', persistent: true },
    };
    const d = resolveToolDetail(tc);
    expect(d.type).toBe('monitor');
    if (d.type === 'monitor') expect(d.description).toBe('errors in deploy.log');
  });

  test('a question built by the server keeps its options in the renderer', () => {
    const tc: ToolCall = {
      id: 't2',
      name: 'ask_user_question',
      args: {},
      detail: {
        type: 'ask_user',
        questions: [{ question: 'Which port?', header: 'Port', options: ['3333', '4000'] }],
      },
    };
    const d = resolveToolDetail(tc);
    expect(d.type).toBe('ask_user');
    if (d.type === 'ask_user') {
      expect(d.questions[0]!.question).toBe('Which port?');
      expect(d.questions[0]!.options).toEqual(['3333', '4000']);
    }
  });

  test('a detail degraded to `unknown` still renders by name when the name is known', () => {
    // The server keeps a drifted detail as `unknown` rather than deleting it,
    // so nothing is lost on the wire. The row must not become a JSON blob for
    // it: what the tool NAME says wins, and the raw payload is the last resort.
    const tc: ToolCall = {
      id: 't3',
      name: 'Bash',
      args: { command: 'ls' },
      detail: { type: 'unknown', raw: { args: { type: 'shell_v2', command: 'ls' } } },
    };
    expect(resolveToolDetail(tc).type).toBe('shell');
  });

  test('a degraded detail on an unknown name keeps the raw payload', () => {
    const tc: ToolCall = {
      id: 't4',
      name: 'ToolShippedNextMonth',
      args: {},
      detail: { type: 'unknown', raw: { args: { type: 'someFutureType', keepMe: 1 } } },
    };
    const d = resolveToolDetail(tc);
    expect(d.type).toBe('unknown');
    if (d.type === 'unknown') expect(d.raw.args).toEqual({ type: 'someFutureType', keepMe: 1 });
  });
});

// ── TaskCreate / TaskUpdate (CLI 2.1.220) ──────────────────────────────────
//
// Il vecchio `TodoWrite` portava l'intera lista; questi due agiscono su un task
// per volta. Non riconoscerli faceva cadere la todo nella card generica — JSON
// grezzo a schermo.
describe('toolDetail — TaskCreate / TaskUpdate', () => {
  test('TaskCreate diventa una voce todo `pending`', () => {
    const d = deriveToolDetail('TaskCreate', { subject: 'Sistemare il parser', description: 'lungo…' });
    expect(d).toEqual({ type: 'todo', items: [{ content: 'Sistemare il parser', status: 'pending' }] });
  });

  test('TaskCreate porta activeForm quando c’è (è la riga dello spinner)', () => {
    const d = deriveToolDetail('TaskCreate', { subject: 'Girare i test', activeForm: 'Girando i test' });
    expect(d).toMatchObject({ type: 'todo', items: [{ activeForm: 'Girando i test' }] });
  });

  test('TaskUpdate con subject e status diventa la voce con QUELLO stato', () => {
    const d = deriveToolDetail('TaskUpdate', { taskId: '1', subject: 'Sistemare il parser', status: 'completed' });
    expect(d).toEqual({ type: 'todo', items: [{ content: 'Sistemare il parser', status: 'completed' }] });
  });

  test('TaskUpdate SENZA subject non finge una voce vuota', () => {
    // È il caso più comune (`{taskId, status}`): una riga di todo senza todo
    // sarebbe peggio della card generica.
    const d = deriveToolDetail('TaskUpdate', { taskId: '1', status: 'in_progress' });
    expect(d?.type).not.toBe('todo');
  });

  test('status "deleted" non si traveste da completato', () => {
    // Cancellare non è finire: mapparlo su `completed` direbbe una cosa falsa.
    const d = deriveToolDetail('TaskUpdate', { taskId: '1', subject: 'Roba', status: 'deleted' });
    expect(d?.type).not.toBe('todo');
  });

  test('il nome è riconosciuto senza badare a maiuscole e underscore', () => {
    for (const n of ['taskcreate', 'TASKCREATE', 'task_create', 'Task_Update']) {
      expect(deriveToolDetail(n, { subject: 'x' })?.type, n).toBe('todo');
    }
  });

  test('non ruba il caso `Task` (sub-agent), che è un tool diverso', () => {
    expect(deriveToolDetail('Task', { subagent_type: 'Explore', description: 'cerca' })?.type).toBe('sub_agent');
  });
});

describe('percorsi lunghi: si accorciano in MEZZO, non in coda', () => {
  test('il nome del file sopravvive', () => {
    const d = deriveToolDetail('Read', { file_path: '/Users/x/Projects/topics-app/client/src/components/Chat/MessageMetaFooter.tsx' });
    const { summary } = buildToolDisplayLabel(d);
    expect(summary).toContain('MessageMetaFooter.tsx');
    expect(summary).toContain('…');
    expect(summary!.length).toBeLessThan(45);
  });

  test('un percorso corto non viene toccato', () => {
    const d = deriveToolDetail('Read', { file_path: '/Users/x/Projects/topics-app/server.ts' });
    expect(buildToolDisplayLabel(d).summary).toBe('server.ts');
  });

  test('resta la cartella di testa, così si sa DOVE si è', () => {
    const d = deriveToolDetail('Edit', { file_path: '/Users/x/Projects/topics-app/client/src/state/pane/adapters/hooks/useProjectTabStatus.ts' });
    expect(buildToolDisplayLabel(d).summary).toMatch(/^client\/…\//);
  });

  test('senza abbastanza segmenti si lascia intero: un moncone sarebbe peggio', () => {
    const long = '/Users/x/' + 'a'.repeat(80) + '.ts';
    const d = deriveToolDetail('Read', { file_path: long });
    expect(buildToolDisplayLabel(d).summary).toBe('a'.repeat(80) + '.ts');
  });
});

describe('il piano scritto su file È un piano, non una scrittura', () => {
  // Da quando la CLI non espone più ExitPlanMode in plan mode (2.1.223,
  // verificato sul wire), il modello consegna il piano scrivendolo in
  // ~/.claude/plans/<slug>.md — e lì dentro spariva, come riga `Write` verso
  // una cartella che nessuno apre.
  test('una Write in .claude/plans/ diventa detail plan col testo del piano', () => {
    const d = deriveToolDetail('Write', {
      file_path: '/Users/utente/.claude/plans/context-you-are-working-deep-locket.md',
      content: '# Piano\n\n1. Prima cosa\n2. Seconda cosa',
    });
    expect(d.type).toBe('plan');
    if (d.type === 'plan') expect(d.text).toContain('1. Prima cosa');
    expect(buildToolDisplayLabel(d).name).toBe('Plan');
  });

  test('la riga chiusa mostra il piano SENZA la sintassi markdown', () => {
    // A card chiusa `# ` e `**` non strutturano niente: mangiano gli 80
    // caratteri che si leggono davvero.
    const d = deriveToolDetail('Write', {
      file_path: '/Users/utente/.claude/plans/roba.md',
      content: '# Piano\n\n1. **Primo passo** — leggere i file\n2. **Secondo passo** — scrivere',
    });
    const summary = buildToolDisplayLabel(d).summary!;
    expect(summary.startsWith('Piano 1. Primo passo — leggere i file')).toBe(true);
    expect(summary).not.toContain('#');
    expect(summary).not.toContain('**');
    expect(summary.length).toBeLessThanOrEqual(80);
  });

  test('una Write normale resta una Write', () => {
    const d = deriveToolDetail('Write', { file_path: '/Users/x/Projects/app/README.md', content: '# Ciao' });
    expect(d.type).toBe('write');
  });

  test('senza contenuto non si inventa un piano vuoto', () => {
    const d = deriveToolDetail('Write', { file_path: '/Users/x/.claude/plans/p.md' });
    expect(d.type).toBe('write');
  });
});

// Goal steps are a todo: same shape (content + status), same card. They used
// to fall into the generic MCP card, headed "topics · update_goal_steps" with
// no summary, because their only argument is an array. The server stores them
// as `mcp` (or `unknown` on old bare-name rows): the conversion happens at
// render time, so it covers the whole history.
describe('toolDetail — update_goal_steps / set_goal', () => {
  const steps = [
    { content: 'Mappare', status: 'completed' },
    { content: 'Pila di schede', status: 'in_progress' },
    { content: 'Marcare le schede', status: 'pending' },
  ];

  test('update_goal_steps, con e senza prefisso MCP, diventa una todo', () => {
    for (const name of ['mcp__topics__update_goal_steps', 'update_goal_steps']) {
      const d = deriveToolDetail(name, { steps });
      expect(d.type, name).toBe('todo');
      expect(buildToolDisplayLabel(d, name)).toEqual({ name: 'Goal steps', summary: '1/3 · Pila di schede' });
    }
  });

  test('una riga salvata come `mcp` dal server si disegna come todo', () => {
    // The real DB shape: an mcp detail, args emptied by the history trim.
    const tc: ToolCall = {
      id: 't1', name: 'mcp__topics__update_goal_steps', status: 'success', args: {},
      detail: { type: 'mcp', server: 'topics', tool: 'update_goal_steps', args: { steps } },
    };
    const d = resolveToolDetail(tc);
    expect(d.type).toBe('todo');
    if (d.type === 'todo') expect(d.items.map((i) => i.status)).toEqual(['completed', 'in_progress', 'pending']);
  });

  test('uno status sconosciuto non si traveste: resta la card generica', () => {
    const d = deriveToolDetail('update_goal_steps', { steps: [{ content: 'x', status: 'deleted' }] });
    expect(d.type).not.toBe('todo');
  });

  test('set_goal mostra la frase dell\'obiettivo, non «content: …»', () => {
    const d = deriveToolDetail('mcp__topics__set_goal', { content: 'Rendere leggibili le righe dei tool' });
    expect(buildToolDisplayLabel(d, 'mcp__topics__set_goal')).toEqual({ name: 'Goal', summary: 'Rendere leggibili le righe dei tool' });
  });
});

// The shell row header read "cd /Users/.../project && ..." and the real
// command fell past the ~80 characters that get read. The leading `cd` goes
// ONLY from the header: the open card shows the whole command.
describe('shell label: a leading `cd <dir> &&` is not the command', () => {
  const label = (command: string) => buildToolDisplayLabel({ type: 'shell', command }).summary;

  test('strips a plain, a quoted and a chained cd', () => {
    expect(label('cd /Users/me/Projects/app && bun test')).toBe('bun test');
    expect(label('cd "/Users/me/My Projects/app" && git status')).toBe('git status');
    expect(label("cd '/tmp/x y' && ls -la")).toBe('ls -la');
    expect(label('cd /a && cd b && make')).toBe('make');
  });

  test('leaves alone what is not a leading cd-and', () => {
    expect(label('bun test && cd /tmp')).toBe('bun test && cd /tmp');
    expect(label('cd /tmp')).toBe('cd /tmp');
    expect(label('cd /tmp; ls')).toBe('cd /tmp; ls');
    expect(label('cdk deploy && echo ok')).toBe('cdk deploy && echo ok');
  });

  test('the detail keeps the whole command for the open card', () => {
    const d = deriveToolDetail('Bash', { command: 'cd /repo && bun test' });
    if (d.type === 'shell') expect(d.command).toBe('cd /repo && bun test');
  });
});

// Claude Code writes a `description` on every Bash call ("Run unit tests"),
// and it reads better than the command in the closed row. The command stays
// reachable: as the tooltip of the header and in full in the open card.
describe('shell label: the model-written description beats the command', () => {
  const bash = (detail: Record<string, unknown>): ToolCall => ({
    id: 'b1',
    name: 'Bash',
    // What the history ships for a typed detail: args emptied.
    args: {},
    detail: detail as ToolCall['detail'],
  });

  test('a server detail with a description: the command is what stands beside the sentence', () => {
    const label = buildToolDisplayLabel(resolveToolDetail(
      bash({ type: 'shell', command: 'cd /x && bun test a.ts', description: 'Run unit tests' }),
    ));
    expect(label.summary).toBe('bun test a.ts');
  });

  test('without a description the header is the command, as before, with no tooltip', () => {
    const label = buildToolDisplayLabel(resolveToolDetail(bash({ type: 'shell', command: 'cd /x && bun test a.ts' })));
    expect(label.summary).toBe('bun test a.ts');
    expect(label.tooltip).toBeUndefined();
  });

  test('the client fallback derivation keeps the description too', () => {
    const d = deriveToolDetail('Bash', { command: 'ls', description: 'List files' });
    expect(d.type, 'without this line the assertions below are skipped in silence').toBe('shell');
    if (d.type === 'shell') expect(d.description).toBe('List files');
  });
});

describe('toolDetail — browser openings (CHAT-BROWSER-03)', () => {
  const row = (over: Partial<ToolCall>): ToolCall => ({ id: 'b1', name: 'mcp__topics__open_browser_pane', args: {}, status: 'success', ...over });

  test('a row stored as a generic MCP call is re-derived into a browser detail', () => {
    // History trims the top-level args: the url survives inside `detail.args`.
    const tc = row({
      detail: { type: 'mcp', server: 'topics', tool: 'open_browser_pane', args: { url: 'http://127.0.0.1:3535/p/profilo' } },
    });
    expect(resolveToolDetail(tc)).toEqual({ type: 'browser', url: 'http://127.0.0.1:3535/p/profilo' });
  });

  test('the title in an old result is kept, the context is absent', () => {
    const result = 'Opened browser pane at https://example.com/ (title: Example Domain)';
    const tc = row({ args: { url: 'https://example.com/' }, result, detail: { type: 'mcp', server: 'topics', tool: 'open_browser_pane', result } });
    expect(resolveToolDetail(tc)).toMatchObject({ type: 'browser', title: 'Example Domain', url: 'https://example.com/' });
    expect(resolveToolDetail(tc)).not.toHaveProperty('contextId');
  });

  test('a failed call is never a browser detail, whatever was stored', () => {
    const tc = row({
      status: 'error',
      args: { url: 'http://localhost:1/' },
      detail: { type: 'browser', url: 'http://localhost:1/' },
    });
    expect(resolveToolDetail(tc).type).toBe('mcp');
  });

  test('the label is the page, not the tool name', () => {
    const d = { type: 'browser', url: 'http://localhost:5173/x', title: 'Vite App' } as const;
    expect(buildToolDisplayLabel(d)).toEqual({ name: 'Browser', summary: 'Vite App', tooltip: 'http://localhost:5173/x' });
    expect(buildToolDisplayLabel({ type: 'browser', url: 'http://localhost:5173/x' }).summary).toBe('localhost:5173');
  });

  test('a sub-agent row does not repeat its type when the description is just the type', () => {
    const repeated = buildToolDisplayLabel({ type: 'sub_agent', via: 'task', subAgentType: 'general-purpose', description: 'general-purpose' } as never);
    // The type is the only thing it has to say: said once, as the line, never twice.
    expect(repeated.name).toBe('Sub-agent');
    expect(repeated.summary).toBe('general-purpose');
    expect(repeated.tooltip).toBe('general-purpose');
    const described = buildToolDisplayLabel({ type: 'sub_agent', via: 'task', subAgentType: 'Explore', description: 'cerca il bug' } as never);
    expect(described.summary).toBe('cerca il bug');
  });

  test('a long sub-agent description keeps its full text on the tooltip', () => {
    const long = 'Controlla in dettaglio ogni file del modulo di pagamento e riporta le differenze '.repeat(3).trim();
    const d = buildToolDisplayLabel({ type: 'sub_agent', via: 'task', subAgentType: 'Explore', description: long } as never);
    expect(d.summary).toBe(long);
    expect(d.tooltip).toBe(`Explore · ${long}`);
  });

  test('the open sub-agent card repeats the description only when the row really cuts it', () => {
    const long = 'Controlla in dettaglio ogni file del modulo di pagamento e riporta le differenze '.repeat(3).trim();
    const detail = { subAgentType: 'Explore', description: long };
    // Not cut on screen: the row already shows it whole, so no body.
    expect(subAgentBodyDescription(detail, false)).toBeUndefined();
    // Cut on screen: the body carries the whole text.
    expect(subAgentBodyDescription(detail, true)).toBe(long);
    // A description that only repeats the type is never printed, cut or not.
    const same = { subAgentType: 'general-purpose', description: 'general-purpose' };
    expect(subAgentBodyDescription(same, true)).toBeUndefined();
    expect(subAgentBodyDescription(same, false)).toBeUndefined();
  });
});

describe('a row is never without words, and says what kind of work it is', () => {
  test('a sub-agent call with nothing else to say is still the sub-agent', () => {
    for (const detail of [
      { type: 'sub_agent', actions: [] },
      { type: 'sub_agent', via: 'spawn_agent', actions: [] },
    ] as const) {
      const label = buildToolDisplayLabel(detail as never);
      expect(label.name).toBe('Sub-agent');
    }
  });

  test('a spawn_agent line is its name, else what it was asked, else its type', () => {
    const base = { type: 'sub_agent', via: 'spawn_agent', actions: [] } as const;
    expect(buildToolDisplayLabel({ ...base, name: 'foglio', description: 'Find it', subAgentType: 'scout' } as never).summary).toBe('foglio');
    expect(buildToolDisplayLabel({ ...base, description: 'Find it', subAgentType: 'scout' } as never).summary).toBe('Find it');
    expect(buildToolDisplayLabel({ ...base, subAgentType: 'scout' } as never).summary).toBe('scout');
  });

  test('run_command, run_script and a Bash in the background are all «Background»', () => {
    const shell = deriveToolDetail('run_command', { command: 'bun run dev' });
    expect(buildToolDisplayLabel(shell, 'run_command').name).toBe('Background');
    const script = deriveToolDetail('run_script', { script: 'dev' });
    expect(buildToolDisplayLabel(script, 'run_script').name).toBe('Background');
    expect(buildToolDisplayLabel(deriveToolDetail('mcp__topics__run_script', { script: 'dev' }), 'mcp__topics__run_script').name).toBe('Background');
    const plain = deriveToolDetail('Bash', { command: 'ls' });
    expect(buildToolDisplayLabel(plain, 'Bash').name).toBe('Shell');
  });
});

describe('phone_test', () => {
  test('a result with a picture and a page is a browser marker carrying the picture', () => {
    const d = deriveToolDetail('mcp__topics__phone_test', { action: 'screenshot' }, 'Screenshot taken.\nPage: http://x/a\n[media: /m/p.png]');
    expect(d).toMatchObject({ type: 'browser', url: 'http://x/a', media: '/m/p.png' });
  });
});
