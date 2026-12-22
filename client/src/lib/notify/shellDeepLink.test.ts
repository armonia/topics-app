/**
 * The shell and the client share the token format: what `deep_link.rs` builds is
 * what `decodeNotifyTarget` reads.
 *
 * @covers OSLINK-01
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeNotifyTarget } from './notifyTarget';

const shell = readFileSync(join(import.meta.dir, '../../../../desktop-tauri/src-tauri/src/deep_link.rs'), 'utf8');

describe('Topics links from the shell', () => {
  test('the topic prefix the shell writes decodes to a topic, a bare id to a task', () => {
    const prefix = /const TOPIC_PREFIX: &str = "([^"]+)";/.exec(shell)?.[1];
    expect(decodeNotifyTarget(`${prefix}abc-123`)).toEqual({ kind: 'topic', id: 'abc-123' });
    expect(decodeNotifyTarget('abc-123')).toEqual({ kind: 'task', id: 'abc-123' });
  });
});
