/**
 * How the shell wires `browser_identity.rs` into the panes it creates. What the
 * module does is checked on a real WebKit page by
 * `cargo run --example pane_identity`; what that check cannot see is whether
 * `browser_open` still goes through it.
 *
 * @covers BROWSER-SIGNATURE-01
 * @covers BROWSER-GROUND-01
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(import.meta.dir, '..', '..', 'desktop-tauri', 'src-tauri', 'src');
const code = (file: string) => readFileSync(join(SRC, file), 'utf8').replace(/^\s*\/\/.*$/gm, '');
const panes = ['browser_panes.rs', 'browser_panes/popups.rs'].map(code).join('\n');
const body = (name: string) => {
  const from = panes.indexOf(`fn ${name}(`);
  expect(from, `${name} is gone`).toBeGreaterThan(-1);
  return panes.slice(from, panes.indexOf('\n}\n', from));
};

describe('a pane is built with the identity of the Mac it runs on', () => {
  const open = body('browser_open_inner');

  test('the pane is built on the signed configuration', () => {
    expect(open).toContain('browser_identity::pane_configuration(store)');
    expect(open).toContain('with_webview_configuration(config)');
  });

  test('the ground goes off as soon as the view exists, and on when a page arrives', () => {
    const created = open.indexOf('.add_child(');
    expect(open.indexOf('set_ground(&wv, false)')).toBeGreaterThan(created);
    expect(open).toMatch(/PageLoadEvent::Started\)\)?\s*\{\s*crate::browser_identity::set_ground\(&_webview, true\)/);
  });

  test('a popup takes the configuration of its opener and signs nothing of its own', () => {
    const popup = body('open_page_popup');
    expect(popup).toContain('.window_features(features)');
    expect(popup).not.toContain('.user_agent(');
  });

  test('no version of Safari is written in the code', () => {
    const module = code('browser_identity.rs').split('#[cfg(test)]')[0]!;
    expect(module).not.toMatch(/Version\/\d/);
  });
});
