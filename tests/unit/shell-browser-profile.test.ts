/**
 * What ties the two halves of the browser profiles together. How they behave is
 * checked on real windows and real WebKit stores by `cargo run --example
 * pane_profile`; what that cannot see is a client that names its tabs otherwise,
 * a second way to a store, or the check no longer running.
 *
 * @covers BROWSER-PROFILE-01, BROWSER-PROFILE-02, BROWSER-PROFILE-03, BROWSER-PROFILE-04
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPersonBrowserContext, newBrowserContextId } from '../../client/src/state/pane/adapters/paneConfig';

const root = join(import.meta.dir, '../..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const shell = (file: string) => read(`desktop-tauri/src-tauri/src/${file}`);
const body = (source: string, name: string) => {
  const from = source.indexOf(`fn ${name}(`);
  expect(from, name).toBeGreaterThan(-1);
  return source.slice(from, source.indexOf('\n}\n', from));
};

describe('browser profiles', () => {
  test('the shell knows the person\'s tabs by the name the client gives them', () => {
    const prefix = /pane_id\.starts_with\("([^"]+)"\)/.exec(shell('browser_profile.rs'))?.[1];
    expect(prefix).toBeTruthy();
    expect(newBrowserContextId().startsWith(prefix!)).toBe(true);
    expect(isPersonBrowserContext(newBrowserContextId())).toBe(true);
    for (const agents of ['3f6c-a-topic', 'term-3', 'task-1234-page']) expect(isPersonBrowserContext(agents)).toBe(false);
  });

  test('a pane is built on the store its profile names, on every engine', () => {
    const open = body(shell('browser_panes.rs'), 'browser_open_inner');
    expect(open.match(/pane_profile\(&app, &id\)\.store_name\(&id\)/g)).toHaveLength(2);
    expect(open).not.toMatch(/data_store_uuid_for\(&id\)|pane_store_dir\(&app, &id\)/);
  });

  test('no cookie leaves but through the open site', () => {
    // Every file of the panes: a second reader could sit in any of them.
    const parts = readdirSync(join(root, 'desktop-tauri/src-tauri/src/browser_panes')).map((f) => `browser_panes/${f}`);
    const panes = ['browser_panes.rs', ...parts].map(shell).join('\n');
    expect(body(panes, 'browser_pane_get_cookies')).toContain('jar.retain(|c| belongs_to(');
    // The whole jar is read by one function, and only the shell calls it.
    expect(panes.match(/[^_]cookies_get_blocking\(&wv\)/g)).toHaveLength(3);
  });

  test('the commands are registered, the import runs at launch, the check runs in CI', () => {
    const lib = shell('lib.rs');
    for (const name of ['browser_agent_may_open', 'browser_keep_separate']) expect(lib).toContain(`browser_panes::data_stores::${name},`);
    expect(lib).toContain('browser_panes::import_sign_ins(app.handle())');
    expect(read('.github/workflows/tauri-macos-check.yml')).toContain('cargo run --example pane_profile');
  });
});
