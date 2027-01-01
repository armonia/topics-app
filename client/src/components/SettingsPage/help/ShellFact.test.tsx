/**
 * "Locally I think it is not in development and it brings me a new version 211
 * but I have 211."
 *
 * On screen 2.2.214, the installed shell 2.2.179, the server on `package.json`:
 * three numbers, all true, and only one of them used to be visible. The verdict
 * is tested next door (`shellGap.test.ts`); here the proof is that it REACHES
 * the screen, that is, that the line is mounted and that the page feeds it both
 * facts.
 *
 * @covers STATUSLINE-03c
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { ShellFact } from './ShellFact';

describe('the installed app, beside the version on screen', () => {
  test('it names the shell version, which is what the updater replaces, and says why there are two', () => {
    const html = renderToStaticMarkup(<ShellFact version="2.2.214" shellVersion="2.2.179" desktop />);
    expect(html).toContain('data-testid="settings-version-shell"');
    expect(html).toContain('v2.2.179');
    expect(html).toContain('v2.2.214');
  });

  test('an installed app in agreement says nothing', () => {
    expect(renderToStaticMarkup(<ShellFact version="2.2.214" shellVersion="2.2.214" desktop />)).toBe('');
  });

  test('in the browser there is no shell, so no divergence is invented', () => {
    expect(renderToStaticMarkup(<ShellFact version="2.2.214" shellVersion="2.2.179" desktop={false} />)).toBe('');
  });

  test('an unreachable shell version is a missing fact, not a divergence', () => {
    expect(renderToStaticMarkup(<ShellFact version="2.2.214" shellVersion="" desktop />)).toBe('');
  });
});

describe('the page really feeds it both facts', () => {
  // Source level, and on purpose: a line that can say it while nobody hands it
  // the shell version is a line that says nothing.
  const PAGE = readFileSync(join(import.meta.dir, 'VersionBlock.tsx'), 'utf8');
  const HOOK = readFileSync(join(import.meta.dir, '../../../hooks/useAppVersion.ts'), 'utf8');

  test('the shell version read through the bridge reaches the line', () => {
    expect(PAGE).toContain('shellVersion={shellVersion}');
    expect(HOOK).toContain('getVersion()');
  });

  test('the development state comes from the server, not from import.meta.env alone', () => {
    // `import.meta.env.DEV` is false in the desktop app, which runs the built
    // bundle: on the machine that builds Topics only `devReload` is true.
    expect(PAGE).toContain('useAppVersion(devReload)');
    expect(PAGE).toContain('devReload = system?.server?.devReload');
    expect(PAGE).toContain('settings-version-dev');
    expect(HOOK).toContain('devInstall: isDev || !!devReload');
  });

  test('a bundle older than the repo is said in words', () => {
    expect(PAGE).toContain("drift && warning('settings-version-drift'");
  });
});
