/**
 * @covers SYSTEM-PAGE-01, CTX-LAYERS-01
 */
import { describe, expect, test } from 'bun:test';
import { harnessChatFromHash, healthTarget, systemSectionFromHash } from './systemNav';

describe('systemNav', () => {
  test('a hash names a section, anything else names none', () => {
    expect(systemSectionFromHash('#sistema/memory')).toBe('memory');
    expect(systemSectionFromHash('#sistema/nope')).toBeNull();
    expect(systemSectionFromHash('#agenti')).toBeNull();
  });

  test('Harness can name one chat; the other sections and the plain view name none', () => {
    expect(systemSectionFromHash('#sistema/harness/chat%201')).toBe('harness');
    expect(harnessChatFromHash('#sistema/harness/chat%201')).toBe('chat 1');
    expect(harnessChatFromHash('#sistema/harness')).toBeNull();
    expect(harnessChatFromHash('#sistema/memory/chat-1')).toBeNull();
  });

  test('a problem of an agent opens that agent, one without goes to the section about it', () => {
    expect(healthTarget({ section: 'memory', agentId: 'main' })).toEqual({ kind: 'agent', agentId: 'main', section: 'memory' });
    expect(healthTarget({ section: 'memory' })).toEqual({ kind: 'system', section: 'memory' });
    expect(healthTarget({ section: 'jobs' })).toEqual({ kind: 'automations' });
    expect(healthTarget({ section: 'rules' })).toEqual({ kind: 'system', section: 'harness' });
  });
});
