/**
 * A module of `shared/` as the Bun server used it. What this tree still exports
 * runs live. What left with the server answers from cases recorded next to the
 * test (`<test>.shared.cases.json`), so the comparison with Rust stays.
 *
 *   const wait = bunShared(import.meta.path, "agent-wait-cap");
 *
 * A case is keyed by the export and by its arguments. To record again, point at
 * a checkout that still has the Bun server:
 *
 *   TOPICS_SHARED_RECORD=1 TOPICS_REFERENCE_ROOT=<checkout> bun test <test>
 */
import { afterAll } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RECORD = process.env.TOPICS_SHARED_RECORD === "1";
const SHARED = join(import.meta.dir, "../shared");
/** A folder born at run time has another name every run. */
const TMP = new RegExp(`(/private)?${tmpdir()}/[\\w.-]+`, "g");

type Stored = Record<string, unknown>;
const files = new Map<string, Stored>();

/** What JSON would drop or change keeps a tag of its own. */
function encode(value: unknown): string {
  return JSON.stringify(value, function (this: any, key, v) {
    const raw = this[key];
    if (raw === undefined) return { $: "undefined" };
    if (typeof raw === "number" && !Number.isFinite(raw)) return { $: "number", v: String(raw) };
    if (raw instanceof Set) return { $: "set", v: [...raw] };
    if (raw instanceof Map) return { $: "map", v: [...raw] };
    if (raw instanceof RegExp) return { $: "regexp", v: [raw.source, raw.flags] };
    return v;
  });
}

function decode(value: any): any {
  if (Array.isArray(value)) return value.map(decode);
  if (!value || typeof value !== "object") return value;
  if (value.$ === "undefined") return undefined;
  if (value.$ === "number") return Number(value.v);
  if (value.$ === "set") return new Set(value.v.map(decode));
  if (value.$ === "map") return new Map(value.v.map(decode));
  if (value.$ === "regexp") return new RegExp(value.v[0], value.v[1]);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decode(v)]).filter(([, v]) => v !== undefined));
}

function storedFor(file: string): Stored {
  let stored = files.get(file);
  if (stored) return stored;
  stored = !RECORD && existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Stored) : {};
  files.set(file, stored);
  if (RECORD) {
    afterAll(() => {
      const lines = Object.entries(stored!).map(([key, v]) => `${JSON.stringify(key)}:${JSON.stringify(v)}`);
      if (lines.length) writeFileSync(file, `{\n${lines.join(",\n")}\n}\n`);
    });
  }
  return stored;
}

export function bunShared(testFile: string, mod: string): any {
  const file = testFile.replace(/(\.test)?\.ts$/, ".shared.cases.json");
  const stored = storedFor(file);
  const live: Record<string, unknown> = existsSync(join(SHARED, `${mod}.ts`)) ? require(join(SHARED, mod)) : {};

  const reference = (name: string): any => {
    const root = process.env.TOPICS_REFERENCE_ROOT;
    if (!root) throw new Error(`recording ${mod}.${name} needs TOPICS_REFERENCE_ROOT`);
    return require(join(root, "shared", mod))[name];
  };
  const missing = (key: string) => new Error(`no recorded case ${JSON.stringify(key)} in ${file}`);

  return new Proxy(live, {
    get(_, name) {
      if (typeof name !== "string") return undefined;
      if (name in live) return live[name];
      const constant = `${mod}.${name}`;
      if (RECORD) {
        const real = reference(name);
        if (typeof real !== "function") {
          stored[constant] = JSON.parse(encode(real));
          return real;
        }
      } else if (constant in stored) return decode(stored[constant]);
      return (...args: unknown[]) => {
        const hash = createHash("sha256").update((encode(args) ?? "").replace(TMP, "<tmp>")).digest("hex").slice(0, 16);
        const key = `${constant} ${hash}`;
        if (RECORD) {
          try {
            const answer = reference(name)(...args);
            if (answer instanceof Promise) throw new Error(`${constant} is asynchronous: record it in its test`);
            stored[key] = { ok: JSON.parse(encode(answer)) };
          } catch (error) {
            stored[key] = { threw: error instanceof Error ? error.message : String(error) };
          }
        } else if (!(key in stored)) throw missing(key);
        const answer = stored[key] as { ok?: unknown; threw?: string };
        if (answer.threw !== undefined) throw new Error(answer.threw);
        return decode(answer.ok);
      };
    },
  });
}
