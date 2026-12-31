/**
 * THE DIVERGENCE HAS TO BE VISIBLE WITHOUT OPENING ANYTHING.
 *
 * The state measured on the machine that builds Topics: installed shell
 * 2.2.179, repo (served by `/api/version`) 2.2.214. The chip showed 2.2.214 and
 * nothing else, so the updater toast announcing a new version read as a bug in
 * the toast. The toast was right. The number was the incomplete fact.
 *
 * These tests MOUNT the chip, because "the chip stopped saying it" is a
 * one-line change and a source-reading assertion would not catch a badge
 * rendered under a condition that is never true. `SidebarStatusBar` itself does
 * not mount here (perf metrics, system status, shell bridge, a dozen stores),
 * which is exactly why the chip is its own component.
 *
 * (jsdom/happy-dom are not dependencies of this project, as `ThreadRuns.test.tsx`
 * says: the mounting is `renderToStaticMarkup`.)
 *
 * @covers STATUSLINE-03c
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { VersionChip } from './VersionChip';

describe('the version chip on a development machine', () => {
  const html = renderToStaticMarkup(
    <VersionChip
      appVersion="2.2.214"
      shellVersion="2.2.179"
      devInstall
      desktop
    />,
  );

  test('it keeps showing the client number, which is the "deploy landed" signal', () => {
    expect(html).toContain('v2.2.214');
  });

  test('and it names the shell version, which is what the updater replaces', () => {
    expect(html).toContain('2.2.179');
  });

  test('the two facts stand side by side at the head of the level', () => {
    expect(html).toContain('data-testid="version-install-badge"');
    expect(html).toContain('dev');
  });
});

describe('the chip stays one number wide when there is nothing to say', () => {
  test('an installed app in agreement carries no badge', () => {
    const html = renderToStaticMarkup(
      <VersionChip appVersion="2.2.214" shellVersion="2.2.214" desktop />,
    );
    expect(html).toContain('v2.2.214');
    expect(html).not.toContain('version-install-badge');
  });

  test('in the browser there is no shell, so no divergence is invented', () => {
    const html = renderToStaticMarkup(
      <VersionChip appVersion="2.2.214" shellVersion="2.2.179" desktop={false} />,
    );
    expect(html).not.toContain('version-install-badge');
  });

  test('an unreachable shell version is a missing fact, not a divergence', () => {
    const html = renderToStaticMarkup(
      <VersionChip appVersion="2.2.214" shellVersion="" desktop />,
    );
    expect(html).not.toContain('version-install-badge');
  });
});

describe('whoever hosts the chip really feeds it both facts', () => {
  // Source level, and on purpose: the host does not mount here, and a chip that
  // can say it while nobody hands it the shell version is a chip that says
  // nothing. This is the wire, checked where the wire is.
  //
  // THE HOST IS THE MENU NOW. It used to be the strip at the foot of the
  // column; the strip is gone and the version is a row of the «Topics» menu, on
  // every screen. Reading the old file would have left two assertions that
  // cannot fail, on a file with no chip in it.
  const HOST = readFileSync(join(import.meta.dir, 'SidebarSystemMenu.tsx'), 'utf8');
  const PANEL = readFileSync(join(import.meta.dir, 'VersionPanel.tsx'), 'utf8');
  // The version facts are read in one hook, shared with the Settings page.
  const HOOK = readFileSync(join(import.meta.dir, '../../hooks/useAppVersion.ts'), 'utf8');

  test('the shell version read through the bridge reaches the chip', () => {
    expect(HOST).toContain('shellVersion={shellVersion}');
    expect(PANEL).toContain('shellVersion={shellVersion}');
    expect(HOOK).toContain('getVersion()');
  });

  test('the development state comes from the server, not from import.meta.env alone', () => {
    // `import.meta.env.DEV` is false in the desktop app, which runs the built
    // bundle: on the machine that builds Topics only `devReload` is true.
    expect(HOST).toContain('devInstall={devInstall}');
    expect(HOST).toContain('useAppVersion(status?.server?.devReload)');
    expect(HOOK).toContain('devInstall: isDev || !!devReload');
    expect(PANEL).toContain('devInstall={devInstall}');
  });
});

describe('the stale bundle mark is still there', () => {
  test('a bundle older than the repo keeps its dot', () => {
    const html = renderToStaticMarkup(
      <VersionChip
        appVersion="2.2.214"
        drift={{ bundle: '2.2.211', repo: '2.2.214' }}
        desktop
      />,
    );
    expect(html).toContain('data-testid="version-drift-dot"');
  });
});
