/**
 * THE READING BEHIND THE RING. Three states have to be told apart without a
 * browser: under the ceiling, at it, past it. Plus the two that are not a load
 * at all — the probe has not answered, and there is no ceiling — because both
 * would otherwise be drawn as "empty ring, all good", which is a lie in the
 * first case.
 *
 * @covers KANBAN-79
 */
import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import enWords from '../../lib/i18n-en';
import itWords from '../../lib/i18n-card-it';
import { admissionVerdictText, dispatchLoadReading, nodeStatusLine, gateCoreNumbers, limitDerivation, loadAdvice, loadToneClass, loadWordKey, removedFoldersSize, verdictSentence } from './dispatchLoad';
import { t } from '../../lib/i18n';
import type { GlobalDispatchCapState } from '../../state/globalDispatchCap';
import type { DispatchAdmission, DispatchCapacity } from '../../lib/board';
import { admissionVerdict } from '../../../../shared/machine-budget';
import { CHECKS_MEM_FLOOR_DEFAULT_GB } from '../../../../shared/checks-memory-floor';

const machine = (over: Partial<DispatchCapacity> = {}): DispatchCapacity => ({
  recommended: 4,
  cores: 12,
  totalMemGB: 32,
  availableMemGB: 20,
  load1: 2.5,
  oursCores: 1.5,
  budgetCores: 6,
  budgetShare: 0.8,
  budgetCoreUnits: 9.6,
  agentCostMemGB: 1.5,
  freeQuotaMemGB: 16,
  usableCoreUnits: 9.6,
  usedCoreUnits: 2.4,
  usedMemGB: 4,
  otherCoreUnits: 1,
  frozen: 0,
  reason: '12 cores, base 4',
  running: 2,
  ...over,
});

const stateWith = (running: number, over: Partial<GlobalDispatchCapState> = {}): GlobalDispatchCapState => ({
  cap: { auto: true, max: 3, mode: 'count', budgetShare: 0.8 },
  checksFloorGB: CHECKS_MEM_FLOOR_DEFAULT_GB,
  defaults: null,
  capacity: machine({ running }),
  saving: false,
  spend: null,
  ...over,
});

describe('dispatchLoadReading', () => {
  test('under the ceiling: partial ring, neutral, one plain word', () => {
    const r = dispatchLoadReading(stateWith(2));
    expect(r).toMatchObject({ running: 2, limit: 4, fill: 0.5, tone: 'idle', loading: false });
    expect(loadWordKey(r)).toBe('board.gauge.light');
    expect(loadToneClass(r)).toContain('text-app-text-secondary');
  });

  test('at the ceiling: the ring is full and the word changes with it', () => {
    const r = dispatchLoadReading(stateWith(4));
    expect(r.fill).toBe(1);
    expect(r.tone).toBe('full');
    expect(loadWordKey(r)).toBe('board.gauge.full');
    expect(loadToneClass(r)).toContain('amber');
  });

  test('past the ceiling: the ring cannot overflow, the tone says it', () => {
    const r = dispatchLoadReading(stateWith(5));
    expect(r.fill).toBe(1);
    expect(r.tone).toBe('over');
    expect(loadWordKey(r)).toBe('board.gauge.over');
    expect(loadToneClass(r)).toContain('rose');
  });

  test('no probe yet in auto: nothing is drawn as full, and nothing is invented', () => {
    const r = dispatchLoadReading({ cap: { auto: true, max: 3, mode: 'count', budgetShare: 0.8 }, capacity: null, saving: false, spend: null, checksFloorGB: CHECKS_MEM_FLOOR_DEFAULT_GB, defaults: null });
    expect(r.loading).toBe(true);
    expect(r.fill).toBe(0);
    expect(loadWordKey(r)).toBe('board.gauge.reading');
  });

  test('cap switched off: empty ring, and the word says there is no ceiling', () => {
    const r = dispatchLoadReading(stateWith(7, { cap: { auto: false, max: 0, mode: 'count', budgetShare: 0.8 } }));
    expect(r.unbounded).toBe(true);
    expect(r.fill).toBe(0);
    expect(r.running).toBe(7);
    expect(loadWordKey(r)).toBe('board.gauge.noLimit');
  });

  test('braking on the budget: the ring fills with use over budget, not with agents', () => {
    const r = dispatchLoadReading(stateWith(3, { cap: { auto: false, max: 5, mode: 'resources', budgetShare: 0.8 } }));
    expect(r.byResources).toBe(true);
    expect(r.limit).toBe(null);
    // 2.4 core-units of a 9.6 budget: a quarter of the ring, and 20% of a
    // twelve-core machine.
    expect(r.fill).toBeCloseTo(0.25, 5);
    expect(r.usedShare).toBeCloseTo(0.2, 5);
    expect(r.budgetShare).toBe(0.8);
    expect(loadWordKey(r)).toBe('board.gauge.byResources');
  });

  test('a spend stop names itself, not the cap mode: "a budget" answers nothing while every card is actually held for spend', () => {
    const r = dispatchLoadReading(stateWith(3, { cap: { auto: false, max: 5, mode: 'resources', budgetShare: 0.8 } }));
    expect(loadWordKey(r, true)).toBe('board.gauge.wait.spend');
    expect(loadWordKey(r, false)).toBe('board.gauge.byResources');
    expect(loadWordKey(r)).toBe('board.gauge.byResources');
  });

  test('at and over the budget the tone says so: the ring cannot overflow', () => {
    const at = dispatchLoadReading(stateWith(3, {
      cap: { auto: false, max: 5, mode: 'resources', budgetShare: 0.8 },
      capacity: machine({ usedCoreUnits: 9.6 }),
    }));
    expect(at.fill).toBe(1);
    expect(at.tone).toBe('full');
    const over = dispatchLoadReading(stateWith(3, {
      cap: { auto: false, max: 5, mode: 'resources', budgetShare: 0.8 },
      capacity: machine({ usedCoreUnits: 14 }),
    }));
    expect(over.fill).toBe(1);
    expect(over.tone).toBe('over');
    expect(loadToneClass(over)).toContain('rose');
  });

  test('the ring fills against what is usable, not against the whole budget', () => {
    // Other processes hold most of the machine: 3 of the 9.6 core-units are
    // usable, and 2.4 of them are ours. The gate is close to "wait", so the
    // ring must be too.
    const r = dispatchLoadReading(stateWith(3, {
      cap: { auto: false, max: 5, mode: 'resources', budgetShare: 0.8 },
      capacity: machine({ usableCoreUnits: 3, usedCoreUnits: 2.4 }),
    }));
    expect(r.fill).toBeCloseTo(0.8, 5);
    const at = dispatchLoadReading(stateWith(3, {
      cap: { auto: false, max: 5, mode: 'resources', budgetShare: 0.8 },
      capacity: machine({ usableCoreUnits: 3, usedCoreUnits: 3.5 }),
    }));
    expect(at.tone).toBe('over');
    // A measured zero is a ceiling too: the ring is full and past it, not
    // drawn against the whole budget.
    const none = dispatchLoadReading(stateWith(3, {
      cap: { auto: false, max: 5, mode: 'resources', budgetShare: 0.8 },
      capacity: machine({ usableCoreUnits: 0, usedCoreUnits: 1.2 }),
    }));
    expect(none.fill).toBe(1);
    expect(none.tone).toBe('over');
  });

  test('braking on the budget with nothing measured yet: empty ring, nothing invented', () => {
    const r = dispatchLoadReading(stateWith(3, {
      cap: { auto: false, max: 5, mode: 'resources', budgetShare: 0.8 },
      capacity: machine({ usedCoreUnits: null }),
    }));
    expect(r.fill).toBe(0);
    expect(r.usedShare).toBe(null);
  });

  test('frozen check runs travel with the reading: the popover has a line for them', () => {
    const r = dispatchLoadReading(stateWith(3, {
      cap: { auto: false, max: 5, mode: 'resources', budgetShare: 0.8 },
      capacity: machine({ frozen: 2 }),
    }));
    expect(r.frozen).toBe(2);
  });

  test('a fixed number is the ceiling, not the recommendation', () => {
    const r = dispatchLoadReading(stateWith(2, { cap: { auto: false, max: 2, mode: 'count', budgetShare: 0.8 } }));
    expect(r.limit).toBe(2);
    expect(r.tone).toBe('full');
  });
});

/**
 * THE GATE HOLDS, AND THE RING SAYS SO. The reading used to fill with the CPU
 * alone and to say "a budget" whatever the gate answered: memory holding the
 * queue drew a neutral ring at 61%, and the 6 GB floor under a count cap drew
 * "3 of 4", which reads as a free slot.
 */
describe('the gate holds', () => {
  const resources = { auto: false, max: 5, mode: 'resources' as const, budgetShare: 0.6 };
  const wait = (blockedBy: 'cpu' | 'memory' | 'floor' | 'drain', over: Partial<DispatchAdmission> = {}): DispatchAdmission =>
    ({ admit: false, blockedBy, firstAgentExempt: false, costCoreUnits: 0.5, ...over });

  test('memory holds on the budget brake: full ring, the word names memory', () => {
    const r = dispatchLoadReading(stateWith(16, {
      cap: resources,
      capacity: machine({ running: 16, usedCoreUnits: 4, usableCoreUnits: 6.6, admission: wait('memory') }),
    }));
    expect(r.heldBy).toBe('memory');
    expect(r.fill).toBe(1);
    expect(r.tone).toBe('full');
    expect(loadWordKey(r)).toBe('board.gauge.wait.memory');
    expect(loadToneClass(r)).toContain('amber');
  });

  test('the floor holds by count: "3 of 4" is not a free slot', () => {
    const r = dispatchLoadReading(stateWith(3, {
      capacity: machine({ running: 3, admission: wait('floor', { costCoreUnits: 0, reason: 'Memoria quasi finita: 5.5 GB disponibili.' }) }),
    }));
    expect(r.limit).toBe(4);
    expect(r.fill).toBe(1);
    expect(r.tone).toBe('over');
    expect(loadWordKey(r)).toBe('board.gauge.wait.floor');
    expect(loadToneClass(r)).toContain('rose');
    // A pass is not a hold: the exemption keeps the ordinary reading.
    const exempt = dispatchLoadReading(stateWith(0, {
      cap: resources,
      capacity: machine({ running: 0, usedCoreUnits: 1, usableCoreUnits: 6.6, admission: { admit: true, blockedBy: 'cpu', firstAgentExempt: true, costCoreUnits: 0.5 } }),
    }));
    expect(exempt.heldBy).toBe(null);
    expect(loadWordKey(exempt)).toBe('board.gauge.byResources');
  });

  test('the ring fills with the gate\'s use, reservation included, not the bare probe', () => {
    const r = dispatchLoadReading(stateWith(4, {
      cap: resources,
      capacity: machine({ running: 4, usedCoreUnits: 2, usableCoreUnits: 6.6,
        admission: { admit: true, blockedBy: null, firstAgentExempt: false, costCoreUnits: 1, usedCoreUnits: 3.3, usableCoreUnits: 6.6, pendingAdmissions: 1 } }),
    }));
    expect(r.fill).toBeCloseTo(0.5, 5);
    expect(gateCoreNumbers(machine({ usedCoreUnits: 2, usableCoreUnits: 6.6 }))).toEqual({ used: 2, usable: 6.6, pending: 0 });
  });

  test('the floor holds but a node has a free seat: the word says so, never "floor"', () => {
    const r = dispatchLoadReading(stateWith(3, {
      capacity: machine({ running: 3, admission: wait('floor', { costCoreUnits: 0, reason: 'Memoria quasi finita: 5.5 GB disponibili.' }) }),
      nodes: [{ id: 'pc', name: 'PC', kind: 'node', online: true, slots: 2, used: 1 }],
    }));
    expect(loadWordKey(r)).toBe('board.gauge.wait.floorElsewhere');
    expect(loadWordKey(r)).not.toBe('board.gauge.wait.floor');
  });

  test('no node has a free seat: the word still says "floor", unchanged', () => {
    const r = dispatchLoadReading(stateWith(3, {
      capacity: machine({ running: 3, admission: wait('floor', { costCoreUnits: 0, reason: 'Memoria quasi finita: 5.5 GB disponibili.' }) }),
      nodes: [{ id: 'pc', name: 'PC', kind: 'node', online: true, slots: 2, used: 2 }],
    }));
    expect(loadWordKey(r)).toBe('board.gauge.wait.floor');
  });

  test('no `nodes` at all (older server, or no node paired): unchanged', () => {
    const r = dispatchLoadReading(stateWith(3, {
      capacity: machine({ running: 3, admission: wait('floor', { costCoreUnits: 0, reason: 'Memoria quasi finita: 5.5 GB disponibili.' }) }),
    }));
    expect(loadWordKey(r)).toBe('board.gauge.wait.floor');
  });

  test('a drain (planned restart) holds, a node has a free seat: still "drain", never "floorElsewhere"', () => {
    const r = dispatchLoadReading(stateWith(3, {
      capacity: machine({ running: 3, admission: wait('drain', { costCoreUnits: 0, reason: 'Riavvio pianificato.' }) }),
      nodes: [{ id: 'pc', name: 'PC', kind: 'node', online: true, slots: 2, used: 1 }],
    }));
    expect(loadWordKey(r)).toBe('board.gauge.wait.drain');
  });

  test('a frozen check run holds, a node has a free seat: still "frozen", not swallowed by the free-elsewhere word', () => {
    const r = dispatchLoadReading(stateWith(3, {
      capacity: machine({ running: 3, admission: { admit: false, firstAgentExempt: false, costCoreUnits: 0, blockedBy: 'frozen' as const, reason: 'Un controllo è congelato per il carico.' } }),
      nodes: [{ id: 'pc', name: 'PC', kind: 'node', online: true, slots: 2, used: 1 }],
    }));
    expect(loadWordKey(r)).toBe('board.gauge.wait.frozen');
  });

  // THE REAL INCIDENT (13/11): the first card right after a restart, origin
  // cache still cold, so `heldBy` on that very first read is not `'floor'`
  // yet (the admission wire has not caught up), but a node ALREADY has a
  // free seat. The gauge must not invent a "no room" word out of a
  // momentarily unset `heldBy` while a node sits free.
  test('cold origin cache, no hold yet, a node already has a free seat: no "wait" word at all', () => {
    const r = dispatchLoadReading(stateWith(3, {
      capacity: machine({ running: 3 }),
      nodes: [{ id: 'cloud', name: 'Cloud', kind: 'cloud', online: true, slots: 2, used: 1 }],
    }));
    expect(r.heldBy).toBe(null);
    expect(loadWordKey(r)).not.toContain('wait');
  });
});

describe('admissionVerdictText: the wait said in the one number', () => {
  const base = { admit: false, firstAgentExempt: false, costCoreUnits: 0.5 };
  // CPU 92% of the Mac, memory 38% (1 - 20/32): the one number is 92, made by the CPU.
  const cpuBound = machine({ machineCpuPct: 92, machineMemPct: 38 });
  const itText = (v: ReturnType<typeof admissionVerdictText>) => verdictSentence(v, (k, vars) => t(k, 'it', vars), 'it');

  /**
   * NO RESUME POINT, on any axis. The gate decides on TOPICS' share and the
   * number is the WHOLE Mac: "starts by itself under 78%" was the number minus
   * the drop the gate needs, which only holds if everything else on the Mac
   * stays still. Checked against the real gate by the verifier of card
   * 07909147: promised "under 52%", the Mac reached 50% and the gate still
   * held, because the drop had come from another app and not from Topics.
   */
  test('CPU holds and makes the number: the number, and no promise of where it restarts', () => {
    const v = admissionVerdictText({ ...base, blockedBy: 'cpu', usedCoreUnits: 6.5, usableCoreUnits: 6.6 }, cpuBound);
    expect(v).toMatchObject({ key: 'board.dispatch.verdictWaitBusy', params: { pct: 92 }, tone: 'wait' });
    expect(itText(v)).toBe('In attesa: il Mac è occupato al 92%');
  });

  test('memory holds but the CPU makes the number: no resume point, it would not be true', () => {
    const v = admissionVerdictText({ ...base, blockedBy: 'memory', memClause: 'footprint', ourMemGB: 22, usableMemGB: 20.4 }, cpuBound);
    expect(v).toMatchObject({ key: 'board.dispatch.verdictWaitBusy', params: { pct: 92 } });
  });

  test('memory footprint holds and makes the number: the number, and no promise either', () => {
    const v = admissionVerdictText({ ...base, blockedBy: 'memory', memClause: 'footprint', ourMemGB: 22, usableMemGB: 20.4 },
      machine({ totalMemGB: 34, machineCpuPct: 30, machineMemPct: 79 }));
    expect(v).toMatchObject({ key: 'board.dispatch.verdictWaitBusy', params: { pct: 79 } });
    expect(itText(v)).not.toContain('parte da solo');
  });

  test('memory quota holds: no single resume line exists, none is printed', () => {
    const v = admissionVerdictText({ ...base, blockedBy: 'memory', memClause: 'quota', costMemGB: 4, freeQuotaMemGB: 3.3 },
      machine({ machineCpuPct: 10, machineMemPct: 90 }));
    expect(v).toMatchObject({ key: 'board.dispatch.verdictWaitBusy', params: { pct: 90 } });
  });

  test('frozen checks hold the queue: the verdict and the ring word name them, not a busy Mac', () => {
    const v = admissionVerdictText({ ...base, blockedBy: 'frozen' }, cpuBound);
    expect(v).toMatchObject({ key: 'board.dispatch.verdictWaitFrozen', tone: 'wait' });
    expect(itText(v)).toContain('check congelati');
    expect(t('board.gauge.wait.frozen', 'it')).toBe('aspetta: check congelati');
  });

  test('no gate numbers (an old server): the number, and no invented point', () => {
    expect(admissionVerdictText({ ...base, blockedBy: 'cpu' }, cpuBound).key).toBe('board.dispatch.verdictWaitBusy');
  });

  test('nothing measured: the wait is said without a number', () => {
    expect(admissionVerdictText({ ...base, blockedBy: 'cpu' }, machine({ availableMemGB: null })).key).toBe('board.dispatch.verdictWaitBusyUnknown');
    expect(admissionVerdictText({ ...base, blockedBy: 'memory' }, null).key).toBe('board.dispatch.verdictWaitBusyUnknown');
  });

  test('the floor and the drain keep plain words, the server sentence one hover away', () => {
    const reason = 'Memoria quasi finita: 5.5 GB disponibili, sotto il pavimento di 6 GB.';
    const v = admissionVerdictText({ ...base, blockedBy: 'floor', reason }, cpuBound);
    expect(v).toMatchObject({ key: 'board.dispatch.verdictWaitFloor', title: reason });
    expect(itText(v)).not.toMatch(/GB|core|CPU|memoria/);
    expect(admissionVerdictText({ ...base, blockedBy: 'drain' }, cpuBound).key).toBe('board.dispatch.verdictWaitDrain');
  });

  test('passes stay as they were', () => {
    expect(admissionVerdictText({ admit: true, blockedBy: null, firstAgentExempt: false, costCoreUnits: 0.5 }, cpuBound))
      .toMatchObject({ key: 'board.dispatch.verdictGo', tone: 'go' });
    expect(admissionVerdictText({ admit: true, blockedBy: null, firstAgentExempt: true, costCoreUnits: 0.5 }, cpuBound))
      .toMatchObject({ key: 'board.dispatch.verdictFirst', tone: 'first' });
  });

  test('why no point on the number is printed: the Mac falls, the real gate still holds', () => {
    // The gate reads Topics' share. Here another app frees 4 cores (the whole
    // Mac drops by a third) while Topics does not move: the number falls well
    // under any "starts under X%" the old clause printed, and the gate, which
    // is unchanged, still holds. The sentence therefore promises nothing.
    const sample = (otherCoreUnits: number) => ({ cores: 12, totalMemGB: 32, ourCoreUnits: 3.5, otherCoreUnits, ourMemGB: 4, availableMemGB: 20, running: 2 });
    const cost = { coreUnits: 1, memGB: 1.5 };
    const busy = admissionVerdict(sample(5), 0.5, cost, 'holding');
    const calmer = admissionVerdict(sample(1), 0.5, cost, 'holding');
    expect(busy).toMatchObject({ admit: false, blockedBy: 'cpu' });
    expect(calmer).toMatchObject({ admit: false, blockedBy: 'cpu' });
    const v = admissionVerdictText({ ...base, blockedBy: 'cpu', costCoreUnits: busy.costCoreUnits,
      usedCoreUnits: busy.usedCoreUnits, usableCoreUnits: busy.usableCoreUnits }, machine({ machineCpuPct: 71, machineMemPct: 38 }));
    expect(v).toMatchObject({ key: 'board.dispatch.verdictWaitBusy', params: { pct: 71 } });
    expect(v.params).not.toHaveProperty('resume');
  });
});

describe('loadAdvice', () => {
  test('by count, over the recommendation: stop the difference', () => {
    expect(loadAdvice(stateWith(16, { capacity: machine({ running: 16, recommended: 4 }) }))).toEqual({ over: 12, severe: true });
    expect(loadAdvice(stateWith(3, { capacity: machine({ running: 3, recommended: 4 }) }))).toBe(null);
  });

  test('by resources, and with the mode unread, it says nothing', () => {
    expect(loadAdvice(stateWith(16, {
      cap: { auto: false, max: 5, mode: 'resources', budgetShare: 0.6 },
      capacity: machine({ running: 16, recommended: 4 }),
    }))).toBe(null);
    expect(loadAdvice(stateWith(16, { cap: null, capacity: machine({ running: 16, recommended: 4 }) }))).toBe(null);
  });

  test('the chip draws what loadAdvice says, not its own arithmetic', () => {
    const src = readFileSync(join(import.meta.dir, 'BoardToolbarControls.tsx'), 'utf8');
    const chip = src.slice(src.indexOf('function LoadAdviceChip'), src.indexOf('function MissionsMenu'));
    expect(chip).toContain('loadAdvice(');
    expect(chip).not.toMatch(/-\s*cap\.recommended/);
  });
});

describe('limitDerivation', () => {
  test('in auto the machine derived it, so the popover may say how', () => {
    expect(limitDerivation(stateWith(2))).toEqual({ cores: 12, limit: 4 });
  });

  test('a typed number explains itself: no cores claimed next to it', () => {
    expect(limitDerivation(stateWith(2, { cap: { auto: false, max: 2, mode: 'count', budgetShare: 0.8 } }))).toBe(null);
  });

  test('braking on resources: the ceiling is not a number, nothing to derive', () => {
    expect(limitDerivation(stateWith(2, { cap: { auto: true, max: 3, mode: 'resources', budgetShare: 0.8 } }))).toBe(null);
  });

  test('no ceiling, nothing to derive', () => {
    expect(limitDerivation(stateWith(2, { cap: { auto: false, max: 0, mode: 'count', budgetShare: 0.8 } }))).toBe(null);
  });
});

describe('nodeStatusLine notes', () => {
  // Echoes the key and its values, so the test sees which words the client picked and with what figures.
  const tr = (k: string, v?: Record<string, string | number>) => (v ? `${k}${JSON.stringify(v)}` : k);

  test('a node that reported no RAM says so on its line, in the client words', () => {
    expect(nodeStatusLine([{ name: 'PC', online: true, slots: 4, used: 1, ramUnreported: true }], tr)).toBe('board.gauge.nodeFree{"name":"PC","used":1,"slots":4} (board.gauge.ramUnreported)');
    expect(nodeStatusLine([{ name: 'PC', online: true, slots: 4, used: 1 }], tr)).toBe('board.gauge.nodeFree{"name":"PC","used":1,"slots":4}');
  });

  test('a node closed by its disk says why with its figures, next to the RAM note when both apply', () => {
    const disk = { freeGb: 5, floorGb: 12 };
    expect(nodeStatusLine([{ name: 'PC', online: true, slots: 0, used: 0, diskUnderFloor: disk }], tr)).toBe('board.gauge.nodeFull{"name":"PC"} (board.gauge.diskUnderFloor{"free":5,"floor":12})');
    expect(nodeStatusLine([{ name: 'PC', online: true, slots: 0, used: 0, ramUnreported: true, diskUnderFloor: disk }], tr)).toBe('board.gauge.nodeFull{"name":"PC"} (board.gauge.ramUnreported, board.gauge.diskUnderFloor{"free":5,"floor":12})');
  });

  test('both notes exist in both languages, with the figures in the words', () => {
    for (const dict of [enWords, itWords] as Record<string, string>[]) {
      expect(dict['board.gauge.ramUnreported']).toBeTruthy();
      expect(dict['board.gauge.diskUnderFloor']).toContain('{free}');
      expect(dict['board.gauge.diskUnderFloor']).toContain('{floor}');
    }
  });
});

/** @covers WORKTREE-FULL-DISK-01 */
describe('the door to the removed folders', () => {
  const held = (over: Partial<DispatchAdmission> = {}): DispatchAdmission =>
    ({ admit: false, blockedBy: 'floor', firstAgentExempt: false, costCoreUnits: 0, removedFoldersGB: 4.2, ...over });

  test('only a disk floor with something removed offers it, sized like the Settings section', () => {
    expect(removedFoldersSize(held())).toBe('4.2 GB');
    expect(removedFoldersSize(held({ removedFoldersGB: 0.25 }))).toBe('256 MB');
    expect(removedFoldersSize(held({ removedFoldersGB: undefined }))).toBeNull();
    expect(removedFoldersSize(held({ blockedBy: 'memory' }))).toBeNull();
    expect(removedFoldersSize(held({ admit: true, blockedBy: null }))).toBeNull();
    expect(removedFoldersSize(null)).toBeNull();
  });
});
