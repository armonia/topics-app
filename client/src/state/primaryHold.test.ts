/**
 * @covers MACHINE-07
 *
 * The pure decisions of the primary-hold banner: which payload is a hold, how
 * the missing nodes are named, and what the release answer means.
 */
import { describe, expect, it } from 'bun:test';
import { missingNamesLine, readHold, releaseOutcome } from './primaryHold';

describe('readHold', () => {
  it('reads a full hold', () => {
    const hold = readHold({
      active: true,
      epoch: 7,
      confirmed: [{ id: 'a', name: 'Mac mini' }],
      missing: [{ id: 'b', name: 'PC' }],
    });
    expect(hold).toEqual({
      active: true,
      epoch: 7,
      confirmed: [{ id: 'a', name: 'Mac mini' }],
      missing: [{ id: 'b', name: 'PC' }],
    });
  });

  it('fills absent lists instead of failing, since the wire only promises `active`', () => {
    expect(readHold({ active: false })).toEqual({ active: false, epoch: 0, confirmed: [], missing: [] });
  });

  it('rejects what is not a hold', () => {
    expect(readHold(null)).toBeNull();
    expect(readHold({ epoch: 3 })).toBeNull();
    expect(readHold({ active: 'yes' })).toBeNull();
  });

  it('drops nodes without an id', () => {
    expect(readHold({ active: true, missing: [{ name: 'ghost' }, { id: 'b' }] })?.missing).toEqual([{ id: 'b', name: '' }]);
  });
});

describe('a server that stopped without an order', () => {
  it('is read with the computer it takes for the primary', () => {
    const held = { active: false, epoch: 1, confirmed: [], missing: [] };
    expect(readHold({ ...held, stoppedBy: { id: 'm1', name: 'Mac mini' } })?.stoppedBy).toEqual({ id: 'm1', name: 'Mac mini' });
    expect(readHold(held)).toEqual(held);
  });
});

describe('missingNamesLine', () => {
  const hold = (missing: { id: string; name: string }[]) => ({ active: true, epoch: 1, confirmed: [], missing });

  it('joins the names with a comma', () => {
    expect(missingNamesLine(hold([{ id: 'a', name: 'Mac mini' }, { id: 'b', name: 'PC' }]))).toBe('Mac mini, PC');
  });

  it('falls back to the id for a node without a name', () => {
    expect(missingNamesLine(hold([{ id: 'node-3', name: '  ' }]))).toBe('node-3');
  });

  it('is empty when nobody is missing', () => {
    expect(missingNamesLine(hold([]))).toBe('');
  });
});

describe('releaseOutcome', () => {
  it('maps every documented answer', () => {
    expect(releaseOutcome(200, { ok: true, hold: { active: false } })).toBe('released');
    expect(releaseOutcome(409, { code: 'not_waiting' })).toBe('notWaiting');
    expect(releaseOutcome(403, { code: 'local_session_required', error: 'x' })).toBe('localOnly');
    expect(releaseOutcome(403, { code: 'person_only', error: 'x' })).toBe('personOnly');
  });

  it('treats anything else as a failure', () => {
    expect(releaseOutcome(200, null)).toBe('failed');
    expect(releaseOutcome(500, { code: 'boom' })).toBe('failed');
    expect(releaseOutcome(403, { code: 'forbidden' })).toBe('failed');
  });
});
