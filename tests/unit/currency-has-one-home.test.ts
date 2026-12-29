/**
 * THE CLIENT AND THE SERVER WRITE MONEY IN ONE PLACE.
 *
 * What a model's work consumed is a share of the plan, or tokens where there is
 * no quota history; money only on a metered API key. `usageAmount` decides, so
 * any other currency format is either a real bill listed here or the old dollars
 * coming back. The server counts too: a cap that stops a card, a paused project
 * and a stopped sub-agent are sentences a person reads.
 *
 * @covers CHAT-USAB-05
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../..");

/** Where currency is real, and why. An entry that no longer writes money must leave the list. */
const REAL_MONEY: Record<string, string> = {
  "shared/usage-amount.ts": "the one component: a metered API key",
  "client/src/lib/machineOverviewView.ts": "servers rented by the hour",
  "client/src/lib/accountInsights.ts": "prepaid API credits left on an account",
};

/** Icons that draw money: lucide's receipt carries a dollar. The quota's is `Gauge`. */
const MONEY_ICONS = /\b(\w*DollarSign|Receipt(Cent|Euro|Text)?|Banknote\w*|Coins|HandCoins|PiggyBank|Wallet\w*|\w*Euro|\w*Cent)\b/;
const moneyIcons = (source: string) =>
  [...source.matchAll(/import \{([^}]*)\} from ['"]lucide-react['"]/g)].flatMap((m) => m[1].split(",").map((n) => n.trim()).filter((n) => MONEY_ICONS.test(n)));

/** On the server and in `shared/` the exception is the LINE: these files also write sentences. */
const REAL_MONEY_LINES: Record<string, { line: RegExp; why: string }> = {
  "server/services/machine-providers.ts": { line: /currency: "EUR"/, why: "servers rented by the hour" },
  "server/mcp/view-tools.ts": { line: /description: "(ISO code|Unit shown)/, why: "a table the person fills with prices" },
  "shared/views-format.ts": { line: /formatPrice\(|style: 'currency'/, why: "the same table" },
  "shared/views-util.ts": { line: /return '(EUR|USD)'/, why: "the same table" },
  "server/lib/native-subagent-spend.ts": { line: /const suffix = /, why: "the name of an environment variable" },
  "server/providers/native/signal-guard.ts": { line: /awk .*substr\(\$0,2\)/, why: "an awk field in a shell script" },
  "server/lib/live-shell.ts": { line: /\$\$\{(p\.name|next)\}/, why: "a shell variable written back into a command" },
  "server/lib/decide-yourself.ts": { line: /\\b\(spesa\|/, why: "a regex that recognises talk of money" },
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
/** Cents turned into a bare amount: money without its sign. */
const CENTS_AS_AMOUNT = /\/ ?100\)?\.toFixed\(2\)/;
/** In a shell script or a regex `$1` is an argument: on the server a literal amount has decimals or two digits. */
const SERVER_LITERAL = /\$\d+(?:[.,]\d|\d)/;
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
    if (!path.startsWith("client/")) {
      const real = REAL_MONEY_LINES[path]?.line.test(code) || path in REAL_MONEY;
      const money = MONEY.some((re) => re.test(code)) || CENTS_AS_AMOUNT.test(code) || SERVER_LITERAL.test(code);
      return money && !text.startsWith("--") && !real ? [`${path}:${i + 1} ${text.slice(0, 120)}`] : [];
    }
    const hit = MONEY.some((re) => re.test(code)) || (LITERAL_DOLLARS.test(code) && !code.includes("replace(")) || (catalogue && CATALOGUE_MONEY.test(code));
    return hit && !(catalogue && keyOf(code) in REAL_MONEY_KEYS) ? [`${path}:${i + 1} ${text.slice(0, 120)}`] : [];
  });
}

const files = [...new Bun.Glob("client/src/**/*.{ts,tsx}").scanSync(ROOT)].map((f) => f.replaceAll("\\", "/")).sort()
  .filter((f) => !/\.test\.tsx?$/.test(f) && !/^client\/src\/(ui|ui-gallery|demo|test)\//.test(f));
const found = new Map(files.map((f) => [f, moneyLines(f, readFileSync(join(ROOT, f), "utf8"))]));

const serverFiles = [...new Bun.Glob("{server,shared}/**/*.ts").scanSync(ROOT)].map((f) => f.replaceAll("\\", "/")).sort()
  .filter((f) => !/\.(test|harness)\.ts$/.test(f));

describe("currency in the sentences the server writes", () => {
  test("no sentence formats money outside the declared lines", () => {
    expect(serverFiles.length).toBeGreaterThan(500);
    expect(serverFiles.flatMap((f) => moneyLines(f, readFileSync(join(ROOT, f), "utf8")))).toEqual([]);
  });
  test("every declared line is still there", () => {
    expect(Object.entries(REAL_MONEY_LINES).filter(([f, { line }]) => !readFileSync(join(ROOT, f), "utf8").split("\n").some((l) => line.test(l))).map(([f]) => f)).toEqual([]);
  });
  test("the scan catches the forms the server used before", () => {
    const old = [
      "  return `${(cents / 100).toFixed(2)} USD`;", "const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;",
      'return unit === "currency" ? (n / 100).toFixed(2) : `${n.toFixed(1)}%`;', "unit === \"currency\" ? `$${Number(n.toFixed(2))}` : x", 'const s = "tetto di $40";',
    ];
    for (const line of old) expect(moneyLines("server/a.ts", line), line).toHaveLength(1);
    expect(moneyLines("server/a.ts", 'sh -c "$1"; s.replace(/x/, "$1$2");')).toEqual([]);
  });
});

describe("currency in the client", () => {
  test("no surface formats money outside the declared places", () => {
    expect([...found].filter(([f]) => !(f in REAL_MONEY)).flatMap(([, lines]) => lines)).toEqual([]);
  });
  test("no surface draws money", () => {
    expect(files.flatMap((f) => moneyIcons(readFileSync(join(ROOT, f), "utf8")).map((n) => `${f} ${n}`))).toEqual([]);
    expect(moneyIcons("import {\n  Clock, Coins, Receipt,\n  DollarSign as Price, CreditCard, Gauge,\n} from 'lucide-react';")).toEqual(["Coins", "Receipt", "DollarSign as Price"]);
  });
  test("every declared place still writes money", () => {
    const writes = (f: string) => MONEY.some((re) => re.test(readFileSync(join(ROOT, f), "utf8")));
    expect(Object.keys(REAL_MONEY).filter((f) => !(found.get(f)?.length || (f.startsWith("shared/") && writes(f))))).toEqual([]);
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
