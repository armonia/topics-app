/**
 * The names a person reads on hover or hears go through `tr()`.
 *
 * @covers I18N-NAMES-01
 */
import { describe, expect, it } from "bun:test";
import { checkNames, hasNames, scanNames } from "./ui-names-scan";

const FILE = "client/src/View.tsx";
const texts = (src: string) => scanNames(FILE, src).map((h) => h.text);

describe("scanNames", () => {
  it("sees one word, a template and either side of a ternary", () => {
    expect(texts('<b title="Search" />')).toEqual(["Search"]);
    expect(texts("<b title={`New (${keys('N')})`} />")).toEqual(["New ({})"]);
    expect(texts("<b aria-label={open ? 'Chiudi' : tr('x.open')} />")).toEqual(["Chiudi"]);
  });

  it("follows a constant, a fallback and a joined list", () => {
    expect(texts("const tip = busy ? tr('x.busy') : 'Terminal is busy'; <b title={title ?? tip} />")).toEqual(["Terminal is busy"]);
    expect(texts("<b title={[name, on && 'closed'].filter(Boolean).join(' and ')} />")).toEqual(["closed"]);
    expect(texts("const V = ({ title = 'Toggle sidebar' }) => <b title={title} />")).toEqual(["Toggle sidebar"]);
    expect(texts('<Door triggerTitle="Add pane" />')).toEqual(["Add pane"]);
  });

  it("leaves alone keys, conditions, values and punctuation", () => {
    expect(texts("<b title={tr('git.stage')} />")).toEqual([]);
    expect(texts("<b title={kind === 'chat' ? name : `${a} · ${b}`} />")).toEqual([]);
    expect(texts('<b className="flex" data-testid="row" />')).toEqual([]);
  });

  it("reads the app, not its tests nor the gallery", () => {
    expect(hasNames(FILE)).toBe(true);
    expect(hasNames("client/src/View.test.tsx")).toBe(false);
    expect(hasNames("client/src/ui-gallery/View.tsx")).toBe(false);
  });
});

describe("checkNames", () => {
  const hit = { file: FILE, line: 1, attribute: "title", text: "Topics" };
  const exception = { file: FILE, text: "Topics", why: "a product" };
  it("lets an explained name through and drops an exception with nothing left to explain", () => {
    expect(checkNames([hit], [exception])).toEqual({ unexplained: [], stale: [] });
    expect(checkNames([hit], [])).toEqual({ unexplained: [hit], stale: [] });
    expect(checkNames([], [exception])).toEqual({ unexplained: [], stale: [exception] });
  });
});
