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
  'components/Browser/PhonePageView.tsx': 'full-screen viewer of the page a chat points at, on a phone',
  'components/FirstRun/FirstRunHost.tsx': 'the welcome page: no close, no Escape, two steps; its width comes from the scale',
  'components/Shared/DoorSheet.tsx': 'the bottom bar\'s sheet, drawn for `Menu` and the field',
  'components/Shared/FieldOver.tsx': 'the field of the new tab over the page: a search field in place of the title, a sheet on the phone',
  'components/Project/FileSearch.tsx': 'a palette: a search field in place of the title, a page on the phone',
};

/** Hand-drawn `role="dialog"` boxes that are not modal: panels hung from a trigger. */
const ANCHORED_DIALOGS: Record<string, string> = {
  'components/Sidebar/PresencePopover.tsx': "the profile menu: hung from the footer, width from the menus' scale",
  'components/Shared/TabSheetBody.tsx': 'the tab opened as a sheet: one surface with its tab',
  'components/Project/GitChanges.tsx': 'DEBT: the history popover, moved to `Menu` by #5291',
};

/** Floating surfaces whose width is not on the scale, line by line, each with its reason. */
const OWN_WIDTH: Record<string, { lines: number; why: string }> = {
  'components/Auth/PairingApproval.tsx': { lines: 1, why: 'a notice in the corner, 320 like the other two' },
  'components/Notifications/PushEnrollPrompt.tsx': { lines: 1, why: 'a notice in the corner' },
  'components/Notifications/InAppBanners.tsx': { lines: 1, why: 'the stack of notices in the corner' },
  'components/Layout/PrimaryHoldBanner.tsx': { lines: 1, why: 'a banner across the top, not a window' },
  'components/Shared/SidebarUpdateBanner.tsx': { lines: 1, why: 'a hint beside its button' },
  'components/Shared/Toast.tsx': { lines: 1, why: 'a passing notice' },
  'components/Shared/TabSheetBody.tsx': { lines: 2, why: 'as wide as the tab it continues, between 288 and 460' },
  'components/Shared/FieldOver.tsx': { lines: 1, why: 'the field of the new tab over the page: as wide as in its tab' },
  'components/Shared/TooltipDelegate.tsx': { lines: 1, why: 'the same tooltip' },
  'components/Project/ProjectSidebar.tsx': { lines: 1, why: "the project's column, as a drawer" },
  'components/Project/GitChanges.tsx': { lines: 3, why: 'DEBT: branches and history, moved to `Menu` by #5291' },
};

/** Native `<select>`s still in the app, with how many: all DEBT, each to become `Select`. */
const NATIVE_SELECTS: Record<string, number> = {
  'components/Auth/PairingApproval.tsx': 1,
  'components/Board/IntakePlanPanel.tsx': 2,
  'components/Board/ProjectFamilySettings.tsx': 1,
  'components/Share/ShareControl.tsx': 1,
};

const MODAL = /\baria-modal\b|\b(?:MODAL_PANEL|MODAL_OVERLAY|MODAL_BACKDROP|MODAL_VEIL)\b|role=["{']+alertdialog|ui\/primitives\/Dialog/;

/** `role="dialog"` on a plain element. On `<Menu role="dialog">` it is the kit's own. */
const RAW_DIALOG = /<[a-z]+\b(?:[^<>]|=>)*?\brole=["{']+dialog\b/;
const FLOATS = /[\s"'`]fixed\s|\$\{(?:MODAL_PANEL|POPOVER_PANEL|POPOVER_SURFACE)\}/;
const WIDTH_CLASS = /[\s"'`](?:[a-z]+:)?(?:min-|max-)?w-(?:\d{2,}|\[|\d?x[sl]\b|sm\b|md\b|lg\b)/;
const WIDTH_NUMBER = /\b(?:minWidth|maxWidth|width):\s*\d{3}\b/;

/** Lines that draw a floating surface and write its width by hand. */
function ownWidths(code: string): number {
  const lines = stripComments(code).split('\n');
  const byClass = lines.filter((l) => FLOATS.test(l) && WIDTH_CLASS.test(l)).length;
  // An inline width sits a few lines below the class that makes the box float.
  const byStyle = lines.filter((l, i) => WIDTH_NUMBER.test(l) && lines.slice(Math.max(0, i - 10), i + 1).some((x) => FLOATS.test(x))).length;
  const byConstant = FLOATS.test(code) ? lines.filter((l) => /\bconst \w*WIDTH\w* = \d{3}\b/.test(l)).length : 0;
  return byClass + byStyle + byConstant;
}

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

  test('a hand-drawn panel that calls itself a dialog is declared', () => {
    const raw = files.filter(({ file, code }) => file !== SHELL && RAW_DIALOG.test(stripComments(code))).map(({ file }) => file);
    expect(raw.filter((f) => !(f in OUTSIDE_THE_SHELL)).sort()).toEqual(Object.keys(ANCHORED_DIALOGS).sort());
  });

  test('no floating surface writes its own width', () => {
    const found = Object.fromEntries(files.map(({ file, code }) => [file, ownWidths(code)] as const).filter(([, n]) => n > 0));
    expect(found).toEqual(Object.fromEntries(Object.entries(OWN_WIDTH).map(([file, { lines }]) => [file, lines])));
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
    expect(RAW_DIALOG.test('<div\n ref={x}\n onClick={() => close()}\n role="dialog">')).toBe(true);
    expect(RAW_DIALOG.test('<Menu open={open} role="dialog" width="panel">')).toBe(false);
    expect(ownWidths('<div className={`${MODAL_PANEL} max-w-4xl`} />')).toBe(1);
    expect(ownWidths('<div className="fixed w-90 p-3" />')).toBe(1);
    expect(ownWidths('<div\n className={`fixed ${POPOVER_PANEL}`}\n style={{ top: 0,\n width: 380 }} />')).toBe(1);
    expect(ownWidths('const CARD_WIDTH = 384;\n<div className={`fixed ${POPOVER_PANEL}`} />')).toBe(1);
    expect(ownWidths("<div className={`${MODAL_PANEL} p-3`} style={{ width: dialogWidthCss('ask') }} />")).toBe(0);
    expect(outsideTheShell(planted)).toEqual(['a.tsx', 'b.tsx', 'c.tsx']);
    expect(nativeSelects([{ file: 'e.tsx', code: '<select\n value="a"><option /></select>' }, { file: 'f.tsx', code: '/* <select> */ <Select />' }])).toEqual({ 'e.tsx': 1 });
  });

  test('a question is as wide as a menu panel, and the window is the ceiling', () => {
    expect(dialogWidthCss('ask')).toBe(`min(${MENU_WIDTH.panel}px, calc(100vw - 32px))`);
  });
});
