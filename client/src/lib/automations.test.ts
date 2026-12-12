/**
 * Automations as pure reads: the hub's cards by system with the hidden ones
 * left out, the workflows as read-only rows, the Jarvis jobs by their key, the
 * 24-hour strip, the verdict and the feedback rows the hub accepts.
 * Inputs are the services' own shapes, trimmed, with placeholder names.
 * @covers HUBBR-14
 * @covers HUBBR-15
 */
import { describe, expect, test } from 'bun:test';
import {
  cronJobId, dayStrip, feedbackBody, fixingKeys, isJarvisJobProvider, readAutomations, systemCounts, systemOf, systemRows, toDecide, toFixCount, verdictOf, workflowTitle,
} from './automations';
import { calendarDays, readCalendar } from './automationsCalendar';
import { readJobRuns } from './automationRuns';

const NOW = new Date(2026, 10, 5, 22, 26, 0).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;

function card(key: string, provider: string, level: string, extra: Record<string, unknown> = {}) {
  return {
    key, provider, level, title: key, reason: level === 'va' ? 'gira come deve' : 'ha fallito', since: null, when: 'ogni ora', next: null,
    last: { at: NOW - 10 * MIN, outcome: level === 'rotto' ? 'error' : 'ok' }, day: [], runsToday: 3,
    feedback: { vote: null, mute: null, open: 0, notes: [] }, fp: 'fp1', tech: { exit: level === 'rotto' ? 1 : 0 }, ...extra,
  };
}

const JUDGED = {
  needsYou: [card('cron:job-week', 'jarvis', 'te', { since: NOW - 3 * 24 * HOUR, title: 'Riepilogo settimanale' })],
  broken: [
    card('cron:job-docs', 'jarvis', 'rotto', { since: NOW - 70 * MIN, title: 'Indice dei documenti' }),
    card('launchd:com.example.backup', 'launchd', 'rotto', { since: NOW - 18 * HOUR, title: 'Backup del Mac' }),
  ],
  groups: [
    { id: 'avvisi', cards: [card('cron:job-mail', 'jarvis', 'va', { title: 'Avviso mail importanti', next: NOW + 5 * MIN })] },
    { id: 'macchine', cards: [
      card('launchd:com.example.memlog', 'launchd', 'va', { next: NOW + 2 * MIN, title: 'Memoria del Mac' }),
      card('launchd:com.example.off', 'launchd', 'nascosto'),
      card('gh:acme/acme-web/nightly.yml', 'github', 'va'),
      card('health:docs', 'health', 'va'),
      card('x:unknown', 'altro', 'va'),
    ] },
  ],
};

// The hub's `cards` is an index of everything, the computer's own apps and the
// tasks included; only the judged lists above make rows.
const OWN = card('launchd:com.example.darkroom', 'launchd', 'rotto', { own: true, purpose: { area: 'computer-app' } });
const TASK = card('cron:task-quote', 'jarvis', 'te', { kind: 'compito', title: 'Chiedere il preventivo a studio-x' });

const MODEL = {
  checkedAt: NOW - MIN,
  verdict: { needsYou: 1, broken: 2, runsToday: 412 },
  ...JUDGED,
  own: [OWN],
  tasks: [TASK],
  cards: Object.fromEntries([...JUDGED.needsYou, ...JUDGED.broken, ...JUDGED.groups.flatMap((g) => g.cards), OWN, TASK].map((c) => [c.key, c])),
  workflows: { byName: [{ name: 'audit-dipendenze', runs: [{ runId: 'wf_1', at: NOW - 2 * HOUR, outcome: 'ok', durationMs: 6 * MIN, agents: 2 }, { runId: 'wf_2', at: NOW - HOUR, outcome: 'error', durationMs: MIN, agents: 1 }] }] },
};

describe('readAutomations: the hub model as rows by system', () => {
  test('hidden and unknown cards stay out, the workflows come in read-only', () => {
    const m = readAutomations(MODEL)!;
    expect(m.rows.map((r) => r.key).sort()).toEqual([
      'cron:job-docs', 'cron:job-mail', 'cron:job-week', 'gh:acme/acme-web/nightly.yml', 'health:docs',
      'launchd:com.example.backup', 'launchd:com.example.memlog', 'workflow:audit-dipendenze',
    ]);
    const wf = m.rows.find((r) => r.system === 'workflow')!;
    expect(wf.title).toBe('Audit dipendenze');
    expect(wf.votable).toBe(false);
    expect(wf.last.outcome).toBe('error');
    expect(wf.workflowRuns.map((r) => r.runId)).toEqual(['wf_2', 'wf_1']);
    expect(m.runsToday).toBe(412);
  });

  test('the computer\'s own apps and the tasks stay out: «Decidi tu» counts what the sidebar counts', () => {
    const m = readAutomations(MODEL)!;
    expect(m.rows.some((r) => r.key === OWN.key || r.key === TASK.key)).toBe(false);
    // The apps are read apart, for «Computer e app»; the task never.
    expect(m.own.map((r) => r.key)).toEqual([OWN.key]);
    expect(verdictOf(m.rows, NOW).toFix).toBe(toFixCount(MODEL.verdict)!);
    expect(toDecide(m.rows)).toHaveLength(3);
  });

  test('a source the hub cannot read stays in, under its system, as the summary counts it', () => {
    const source = card('source:workflows', 'workflows', 'te', { title: 'Non riesco a leggere Workflow' });
    const m = readAutomations({ cards: { [source.key]: source }, needsYou: [source], broken: [], groups: [] })!;
    expect(m.rows.map((r) => [r.key, r.system])).toEqual([['source:workflows', 'workflow']]);
    expect(verdictOf(m.rows, NOW).toFix).toBe(toFixCount({ needsYou: 1, broken: 0 })!);
  });

  test('not the hub answer: null', () => {
    expect(readAutomations({ broken: [] })).toBeNull();
    expect(readAutomations(null)).toBeNull();
  });

  test('systems: the Jarvis jobs and their health findings are Jarvis, launchd and the desktop app are Mac', () => {
    expect(systemOf('jarvis')).toBe('jarvis');
    // the hub still sends the old source name: read as equal
    expect(systemOf('jarvis')).toBe('jarvis');
    expect(isJarvisJobProvider('jarvis')).toBe(true);
    expect(isJarvisJobProvider('launchd')).toBe(false);
    expect(systemOf('health')).toBe('jarvis');
    expect(systemOf('launchd')).toBe('mac');
    expect(systemOf('desktop')).toBe('mac');
    expect(systemOf('lobster')).toBe('workflow');
    expect(systemOf('workflows')).toBe('workflow');
    expect(systemOf('findings')).toBe('jarvis');
    expect(systemOf('board')).toBeNull();
  });
});

describe('the Jarvis jobs: read-only rows of the hub', () => {
  const rows = readAutomations(MODEL)!.rows;

  test('a job id only on a Jarvis key', () => {
    expect(cronJobId('cron:job-docs')).toBe('job-docs');
    expect(cronJobId('launchd:com.example.backup')).toBeNull();
    expect(rows.find((r) => r.key === 'cron:job-docs')!.jobId).toBe('job-docs');
    expect(rows.find((r) => r.key === 'health:docs')!.jobId).toBeNull();
  });

  test('in its system, what needs fixing first, then by title', () => {
    expect(systemRows(rows, 'jarvis').map((r) => r.key)).toEqual(['cron:job-docs', 'cron:job-week', 'cron:job-mail', 'health:docs']);
  });
});

describe('what needs fixing', () => {
  const rows = readAutomations(MODEL)!.rows;

  test('«Decidi tu» lists the broken and the ones waiting on you, oldest first', () => {
    expect(toDecide(rows).map((r) => r.key)).toEqual(['cron:job-week', 'launchd:com.example.backup', 'cron:job-docs']);
  });

  test('the verdict counts the same rows, and the next run is the soonest one ahead', () => {
    const v = verdictOf(rows, NOW);
    expect(v).toMatchObject({ toFix: 3, decide: 1, broken: 2, ok: 5, total: 8 });
    expect(v.next).toEqual({ title: 'Memoria del Mac', at: NOW + 2 * MIN });
  });

  test('per system, with what needs fixing', () => {
    expect(systemCounts(rows)).toEqual([
      { system: 'jarvis', total: 4, toFix: 2 },
      { system: 'mac', total: 2, toFix: 1 },
      { system: 'github', total: 1, toFix: 0 },
      { system: 'workflow', total: 1, toFix: 0 },
    ]);
  });

  test('the sidebar row counts the broken plus the ones to decide, never the «ok»', () => {
    expect(toFixCount({ needsYou: 1, broken: 2, ok: 81 })).toBe(3);
    expect(toFixCount({ needsYou: 0, broken: 0, ok: 81 })).toBe(0);
    expect(toFixCount({ error: 'down' })).toBeNull();
  });
});

describe('the last 24 hours', () => {
  test('22 hours behind, one cell each with the worst run, and 2 ahead with the next run', () => {
    const { cells, nowIndex, runs, failed } = dayStrip([
      { at: NOW - 10 * MIN, outcome: 'error' },
      { at: NOW - 20 * MIN, outcome: 'ok' },
      { at: NOW - 70 * MIN, outcome: 'ok' },
      { at: NOW - 30 * HOUR, outcome: 'error' },
    ], NOW, NOW + 80 * MIN);
    expect(cells).toHaveLength(24);
    expect(nowIndex).toBe(21);
    expect(cells[21]).toBe('error');
    expect(cells[20]).toBe('ok');
    expect(cells.slice(0, 20).every((c) => c === 'none')).toBe(true);
    // The next run, an hour and twenty minutes ahead, marks the second hour ahead.
    expect(cells.slice(22)).toEqual(['ahead', 'next']);
    // The words of the strip: three runs behind, one failed; the one 30 hours ago is out.
    expect({ runs, failed }).toEqual({ runs: 3, failed: 1 });
    expect(dayStrip([], NOW, NOW + 5 * HOUR).cells.slice(22)).toEqual(['ahead', 'ahead']);
  });
});

describe('votes, notes and silences: the rows the hub feedback log accepts (HUBBR-15)', () => {
  const row = { key: 'cron:job-docs', fp: 'fp1' };

  test('«Va bene» is a vote without words', () => {
    expect(feedbackBody('ok', row, '', NOW)).toEqual({ kind: 'vote', key: 'cron:job-docs', fp: 'fp1', v: 'ok' });
  });

  test('«Da cambiare», «Nota» and «Segnala» need words, as the hub does', () => {
    expect(feedbackBody('cambia', row, '  ', NOW)).toBeNull();
    expect(feedbackBody('cambia', row, 'il percorso è cambiato', NOW)).toEqual({ kind: 'vote', key: 'cron:job-docs', fp: 'fp1', v: 'cambia', note: 'il percorso è cambiato' });
    expect(feedbackBody('nota', row, 'serve alla ricerca', NOW)).toMatchObject({ kind: 'note', note: 'serve alla ricerca' });
    expect(feedbackBody('segnala', row, 'scrive due volte', NOW)).toMatchObject({ kind: 'complaint', note: 'scrive due volte' });
  });

  test('«Non avvisarmi più» for some days or for good, always with a why', () => {
    expect(feedbackBody('muta', row, '', NOW)).toBeNull();
    expect(feedbackBody('muta', row, 'rumore', NOW, 7)).toMatchObject({ kind: 'mute', why: 'rumore', until: new Date(NOW + 7 * 86_400_000).toISOString() });
    expect(feedbackBody('muta', row, 'rumore', NOW, null)).toMatchObject({ kind: 'mute', until: null });
  });

  test('the vote and the notes read back from the model', () => {
    const voted = card('cron:job-docs', 'jarvis', 'rotto', {
      feedback: { vote: { v: 'ok', at: '2026-10-21T10:00:00Z', fp: 'fp1' }, mute: { until: null, why: 'rumore' }, notes: [{ at: '2026-10-21T10:00:00Z', note: 'serve', kind: 'note' }, { at: null, note: '', kind: 'note' }] },
    });
    const m = readAutomations({ cards: { [voted.key]: voted }, broken: [voted] })!;
    expect(m.rows[0]!.feedback).toEqual({
      vote: { v: 'ok', at: '2026-10-21T10:00:00Z', note: null },
      changedSinceVote: false,
      mute: { until: null, why: 'rumore' },
      open: 0,
      notes: [{ at: '2026-10-21T10:00:00Z', note: 'serve', kind: 'note' }],
    });
  });
});

describe('runs, fixes and the calendar', () => {
  test('a run says its first line, the error when it failed', () => {
    expect(readJobRuns({ runs: [
      { at: NOW - 10 * MIN, ms: 400, outcome: 'error', error: 'cartella non trovata\nstack…', text: 'x' },
      { at: NOW - 70 * MIN, ms: 6100, outcome: 'ok', text: '412 schede, 3 nuove' },
    ] })!.map((r) => ({ at: r.at, ms: r.ms, outcome: r.outcome, text: r.text }))).toEqual([
      { at: NOW - 10 * MIN, ms: 400, outcome: 'error', text: 'cartella non trovata' },
      { at: NOW - 70 * MIN, ms: 6100, outcome: 'ok', text: '412 schede, 3 nuove' },
    ]);
    expect(readJobRuns({ ok: false })).toBeNull();
  });

  test('an agent already on a key, from the queue', () => {
    expect([...fixingKeys({ items: [{ ref: 'cron:job-docs', status: 'running' }, { ref: 'cron:job-mail', status: 'done' }, { status: 'queued' }] })]).toEqual(['cron:job-docs']);
  });

  test('the calendar by day, the past kept on its day, the prompt kept for its own fold', () => {
    const items = readCalendar({ items: [
      { key: 'cron:r1', kind: 'promemoria', title: 'Chiudere la PR di acme-api', next: NOW + HOUR, says: 'WhatsApp', prompt: 'Istruzioni per l agente', what: 'Ti ricorda la PR', means: 'con un messaggio breve' },
      { key: 'cron:r2', kind: 'promemoria', title: 'Passato', next: NOW - 24 * HOUR },
      { key: 'task:t1', kind: 'compito', title: 'Preventivo di studio-x', next: NOW + 4 * 24 * HOUR, when: 'ogni giorno alle 9' },
      { key: 'task:t2', kind: 'compito', title: 'Senza data', next: null },
    ] })!;
    expect(items[0]).toMatchObject({ what: 'Ti ricorda la PR', means: 'con un messaggio breve', prompt: 'Istruzioni per l agente' });
    expect(items[2]).toMatchObject({ when: 'ogni giorno alle 9', what: null, prompt: null });
    const days = calendarDays(items, NOW);
    // A reminder that did not fire stays, on yesterday, instead of vanishing.
    expect(days.map((d) => [d.offset, d.items.map((i) => i.key)])).toEqual([[-1, ['cron:r2']], [0, ['cron:r1']], [4, ['task:t1']], [null, ['task:t2']]]);
    expect(calendarDays(items, NOW, 'compito').flatMap((d) => d.items.map((i) => i.key))).toEqual(['task:t1', 'task:t2']);
  });

  test('who runs each dated reminder, from the hub model', () => {
    const m = readAutomations({ cards: {}, broken: [], reminders: [{ key: 'cron:r1', who: 'Muse' }, { key: 'cron:r2' }] })!;
    expect(m.calendarWho).toEqual({ 'cron:r1': 'Muse' });
  });

  test('a workflow slug reads as words', () => {
    expect(workflowTitle('revisione_di-acme')).toBe('Revisione di acme');
  });
});
