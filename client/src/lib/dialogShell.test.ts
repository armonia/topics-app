/**
 * THE RAIL OF DIALOG-01: a dialog is drawn by `components/Shared/Dialog`, takes
 * its width from `DIALOG_WIDTH`, and a choice is the house's `Select`.
 *
 * Read on the SOURCE. The two lists are ratchets: a new entry fails, and so does
 * one nobody needs any more.
 *
 * @covers DIALOG-01
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MENU_WIDTH, dialogWidthCss } from './popoverStyles';

const SRC = join(import.meta.dir, '..');
const SHELL = 'components/Shared/Dialog.tsx';

/** Modal surfaces that are not a dialog with a title and answers, or are not ours to move yet. */
const OUTSIDE_THE_SHELL: Record<string, string> = {
  'components/Board/EvidenceViewer.tsx': 'full-screen viewer of images and videos',
  'components/Shared/ImageLightbox.tsx': 'full-screen viewer of one image',
  'components/FirstRun/FirstRunHost.tsx': 'the welcome page: no close, no Escape, two steps',
  'components/Shared/DoorSheet.tsx': 'the bottom bar\'s sheet, drawn for `Menu` and the palette',
  'components/Shared/CommandPalette.tsx': 'a palette: a search field in place of the title, a page on the phone',
  'components/Shared/PaneAddMenu.tsx': 'the same palette, for ⌘N',
  'components/Project/FileSearch.tsx': 'the same palette, for files',
  'components/Sidebar/TopicTree.tsx': 'DEBT: the project share panel, to move when the sidebar work lands',
};

/** Native `<select>`s still in the app, with how many: all DEBT, each to become `Select`. */
const NATIVE_SELECTS: Record<string, number> = {
  'components/Auth/PairingApproval.tsx': 1,
  'components/Board/IntakePlanPanel.tsx': 2,
  'components/Board/ProjectFamilySettings.tsx': 1,
  'components/Share/ShareControl.tsx': 1,
};

const MODAL = /\baria-modal\b|\b(?:MODAL_PANEL|MODAL_OVERLAY|MODAL_BACKDROP|MODAL_VEIL)\b|role=["{']+alertdialog|ui\/primitives\/Dialog/;

function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

function outsideTheShell(files: Array<{ file: string; code: string }>): string[] {
  return files.filter(({ file, code }) => file !== SHELL && MODAL.test(stripComments(code))).map(({ file }) => file).sort();
}

function nativeSelects(files: Array<{ file: string; code: string }>): Record<string, number> {
  const found: Record<string, number> = {};
  for (const { file, code } of files) {
    const n = stripComments(code).match(/<select(?=[\s>])/g)?.length ?? 0;
    if (n > 0) found[file] = n;
  }
  return found;
}

// `ui/` and `ui-gallery/` are the preview kit, props-only, with a drawing of its own.
const files = (readdirSync(SRC, { recursive: true }) as string[])
  .map((f) => f.replaceAll('\\', '/'))
  .filter((f) => f.endsWith('.tsx') && !f.includes('.test.') && !/^ui(-gallery)?\//.test(f))
  .map((file) => ({ file, code: readFileSync(join(SRC, file), 'utf8') }));

describe('DIALOG-01: one shell for every dialog', () => {
  test('no dialog in the app is drawn outside the shell', () => {
    expect(files.length).toBeGreaterThan(200);
    expect(outsideTheShell(files)).toEqual(Object.keys(OUTSIDE_THE_SHELL).sort());
  });

  test('no native select beyond the declared ones', () => {
    expect(nativeSelects(files)).toEqual(NATIVE_SELECTS);
  });

  test('the rail sees each way of drawing one', () => {
    const planted = [
      { file: 'a.tsx', code: '<div role="dialog" aria-modal="true" />' },
      { file: 'b.tsx', code: '<div className={`${MODAL_PANEL} w-90`} />' },
      { file: 'c.tsx', code: "import { Dialog } from '@/ui/primitives/Dialog';" },
      { file: 'd.tsx', code: '// aria-modal, MODAL_PANEL\n<Dialog title="x" />' },
    ];
    expect(outsideTheShell(planted)).toEqual(['a.tsx', 'b.tsx', 'c.tsx']);
    expect(nativeSelects([{ file: 'e.tsx', code: '<select\n value="a"><option /></select>' }, { file: 'f.tsx', code: '/* <select> */ <Select />' }])).toEqual({ 'e.tsx': 1 });
  });

  test('a question is as wide as a menu panel, and the window is the ceiling', () => {
    expect(dialogWidthCss('ask')).toBe(`min(${MENU_WIDTH.panel}px, calc(100vw - 32px))`);
  });
});
