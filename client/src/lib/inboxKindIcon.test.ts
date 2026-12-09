/**
 * Every inbox kind has a row icon. A kind without one rendered an undefined
 * element type: a scheduled job waiting in the bell crashed the app on open.
 * @covers ATTN-09
 */
import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = (f: string) => readFileSync(join(import.meta.dir, f), 'utf8');

describe('inbox kind icons', () => {
  test('KIND_ICON covers every InboxKind', () => {
    const kinds = [...src('inboxModel.ts').match(/export type InboxKind = ([^;]+);/)![1].matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
    const map = src('../components/Sidebar/InboxPanel.tsx').match(/const KIND_ICON[^=]*= \{([^}]+)\}/)![1];
    expect(kinds.length).toBeGreaterThan(0);
    for (const k of kinds) expect(map).toMatch(new RegExp(`\\b${k}:`));
  });
});
