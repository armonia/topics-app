/**
 * THE CLIENT WRITES MONEY IN ONE PLACE.
 *
 * What a model's work consumed is a share of the plan, or tokens where there is
 * no quota history; money only on a metered API key. `usageAmount` decides, so
 * any other currency format in the client is either a real bill listed here or
 * the old dollars coming back.
 *
 * @covers CHAT-USAB-05
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");

/** Where currency is real, and why. An entry that no longer writes money must leave the list. */
const REAL_MONEY: Record<string, string> = {
  "client/src/lib/usageAmount.ts": "the one component: a metered API key",
  "client/src/lib/machineOverviewView.ts": "servers rented by the hour",
  "client/src/lib/accountInsights.ts": "prepaid API credits left on an account",
};

/** The same in the catalogues, by key: a file is too wide an exception there. */
const REAL_MONEY_KEYS: Record<string, string> = {
  "devices.hubSpend": "servers rented by the hour",
  "accounts.bonus.left": "prepaid API credits left on an account",
};
const keyOf = (line: string) => line.match(/'([\w.]+)':/)?.[1] ?? "";

const MONEY = [
  /style:\s*['"]currency['"]/, // Intl
  /\$\$\{/, // `$${amount}`
  /['"`>]\$['"`]\s*\+/, // '$' + amount
  /\bUSD\b|\bEUR\b/,
  /\d\s?€|€\s?\d|\}\s?€|€\s?\$?\{/,
];
/** «$12»; in a `replace` the same form is a capture group. */
const LITERAL_DOLLARS = /['"`>(\s]\$(?=\d)/;
/** In a catalogue the dollar sits right before a placeholder: «${v}». */
const CATALOGUE_MONEY = /(['"]).*\$\{\w+\}.*\1,?\s*$/;

export function moneyLines(path: string, source: string): string[] {
  const catalogue = /\/i18n[\w-]*\.ts$/.test(path);
  let inBlock = false;
  return source.split("\n").flatMap((line, i) => {
    const text = line.trim();
    if (inBlock) { inBlock = !text.includes("*/"); return []; }
    if (/^\{?\/\*/.test(text)) { inBlock = !text.includes("*/"); return []; }
    if (text.startsWith("//") || text.startsWith("*")) return [];
    const code = line.replace(/\s\/\/ .*$/, "");
    const hit = MONEY.some((re) => re.test(code)) || (LITERAL_DOLLARS.test(code) && !code.includes("replace(")) || (catalogue && CATALOGUE_MONEY.test(code));
    return hit && !(catalogue && keyOf(code) in REAL_MONEY_KEYS) ? [`${path}:${i + 1} ${text.slice(0, 120)}`] : [];
  });
}

const files = [...new Bun.Glob("client/src/**/*.{ts,tsx}").scanSync(ROOT)].map((f) => f.replaceAll("\\", "/")).sort()
  .filter((f) => !/\.test\.tsx?$/.test(f) && !/^client\/src\/(ui|ui-gallery|demo|test)\//.test(f));
const found = new Map(files.map((f) => [f, moneyLines(f, readFileSync(join(ROOT, f), "utf8"))]));

describe("currency in the client", () => {
  test("no surface formats money outside the declared places", () => {
    expect([...found].filter(([f]) => !(f in REAL_MONEY)).flatMap(([, lines]) => lines)).toEqual([]);
  });
  test("every declared place still writes money", () => {
    expect(Object.keys(REAL_MONEY).filter((f) => !found.get(f)?.length)).toEqual([]);
    const catalogues = files.filter((f) => /\/i18n[\w-]*\.ts$/.test(f)).map((f) => readFileSync(join(ROOT, f), "utf8")).join("\n");
    expect(Object.keys(REAL_MONEY_KEYS).filter((k) => !new RegExp(`'${k}': .*[$€]`).test(catalogues))).toEqual([]);
  });
  test("the scan catches the forms the client used before", () => {
    const old = [
      "return `$${v.toFixed(2)}`;", "new Intl.NumberFormat(l, { style: 'currency', currency: 'USD' })",
      "const label = '$' + cents / 100;", "  'x': 'Cap per card (USD)',", "<span>$0.42</span>",
    ];
    for (const line of old) expect(moneyLines("client/src/a.tsx", line), line).toHaveLength(1);
    expect(moneyLines("client/src/lib/i18n-x-it.ts", "  'profile.spend': 'Speso: ${v}',")).toHaveLength(1);
    expect(moneyLines("client/src/a.ts", "const id = `${a}-${b}`; s.replace(/x/, '$1');")).toEqual([]);
  });
});
