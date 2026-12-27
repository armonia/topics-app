/**
 * @covers LAYOUT-FOCUS-01
 *
 * What has the focus is drawn by one rule, in `index.css` («WHAT HAS THE FOCUS»):
 * no field or button draws a form of its own. This is what stops the seventeenth.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(import.meta.dir, '..');

/** Where a form of its own is still right, each with its reason. */
const EXEMPT: Record<string, string> = {
  'components/Chat/composerStyles.ts': 'the chat composer is being laid out again on its own',
  'components/Browser/RemoteBrowserPanel.tsx': 'the surface of a web page, not a control',
};

const FORM = /(?<![\w-])(?:focus|focus-visible|focus-within|has-\[[^\]]*focus[^\]]*\])(?:\/[\w-]+)?:(?:ring|outline|border|shadow)[\w/[\]().%-]*/g;
/** A field or a button that turns the common mark off by hand. */
const MUTED = /<(?:input|textarea|select|button)\b(?:[^>]|=>)*?className=(?:"[^"]*|\{`[^`]*)(?<![\w:-])outline-(?:none|hidden)/g;

/** The same on anything else the keyboard reaches: with the mark off, a Tab lands on nothing one can see. */
const REACHED = /<[a-z]+\b(?=(?:[^>]|=>)*?tabIndex=\{0\})(?:[^>]|=>)*?(?<![\w:-])outline-(?:none|hidden)/g;

const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) return files(path);
  return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
});
const formsIn = (source: string) => [...source.matchAll(FORM), ...source.matchAll(MUTED), ...source.matchAll(REACHED)].map((m) => m[0].slice(-60));

describe('one rule for what has the focus', () => {
  test('no component draws a form of its own', () => {
    const own = files(ROOT).flatMap((path) => {
      const name = relative(ROOT, path).replaceAll('\\', '/');
      return EXEMPT[name] ? [] : formsIn(readFileSync(path, 'utf8')).map((form) => `${name}: ${form}`);
    });
    // Take the class off: the rule draws it. A box that holds the field takes `focus-box`,
    // the only field of a surface that opens with the caret takes `data-sole-field`.
    expect(own).toEqual([]);
  });

  test('every exemption still means something', () => {
    for (const name of Object.keys(EXEMPT)) expect(formsIn(readFileSync(join(ROOT, name), 'utf8')), name).not.toEqual([]);
  });

  test('a new form is seen, and what only changes the ground is not', () => {
    expect(formsIn('className="focus:border-primary"')).toHaveLength(1);
    expect(formsIn('className="focus-within/row:ring-2"')).toHaveLength(1);
    expect(formsIn("'has-[:focus-visible]:ring-1'")).toHaveLength(1);
    expect(formsIn('<input onChange={(e) => go(e)} className="flex outline-none" />')).toHaveLength(1);
    expect(formsIn('<div role="log" tabIndex={0} className="p-2 outline-none">')).toHaveLength(1);
    expect(formsIn('className="focus-visible:bg-app-hover group-focus-visible:opacity-100"')).toEqual([]);
  });

  test('the rule is written once, with its two inks', () => {
    const css = readFileSync(join(ROOT, 'index.css'), 'utf8');
    expect(css.match(/WHAT HAS THE FOCUS: ONE RULE/g)).toHaveLength(1);
    expect(css).toContain(':root { --focus: #0066ff; }');
    expect(css).toContain('.dark { --focus: #4d94ff; }');
  });
});
