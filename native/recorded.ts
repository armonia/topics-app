/**
 * The answers of the Bun server, recorded as data, for the tests of the Rust
 * crates: the same inputs go into Rust and the result is held to what Bun
 * answered. The cases sit next to the test, in `<test>.cases.json`.
 *
 *   const cases = recordedCases(import.meta.path, { root });
 *   expect(got).toEqual(cases.take("escape <a>"));
 *
 * A key taken several times replays its answers in the order they were recorded,
 * so a test keeps its cases when it is run whole. `roots` names the folders born
 * at run time: they are stored by name and come back as this run's folders. A
 * recorded value must not move with the clock or with a counter of the process.
 *
 * `take(key, compute)` under `TOPICS_CASES_RECORD=1` stores what `compute`
 * answers: that is how a case is born, from whatever is the reference then.
 */
import { afterAll } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const RECORD = process.env.TOPICS_CASES_RECORD === "1";

export function recordedCases(testFile: string, roots: Record<string, string> = {}) {
  const file = testFile.replace(/(\.test)?\.ts$/, ".cases.json");
  const stored: Record<string, unknown[]> = !RECORD && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const taken: Record<string, number> = {};
  // Longest folder first: one root may sit inside another.
  const places = () => Object.entries(roots).sort((a, b) => b[1].length - a[1].length);
  const inside = (folder: string) => JSON.stringify(folder).slice(1, -1);
  const swap = (text: string, pairs: Array<[string, string]>) => pairs.reduce((out, [from, to]) => out.replaceAll(from, to), text);
  const hide = (value: unknown): unknown => JSON.parse(swap(JSON.stringify(value ?? null), places().map(([name, folder]) => [inside(folder), `{{${name}}}`])));
  const show = (value: unknown): unknown => JSON.parse(swap(JSON.stringify(value), places().map(([name, folder]) => [`{{${name}}}`, inside(folder)])));

  if (RECORD) {
    afterAll(() => {
      const lines = Object.entries(stored).map(([key, values]) => `${JSON.stringify(key)}:${JSON.stringify(values)}`);
      writeFileSync(file, `{\n${lines.join(",\n")}\n}\n`);
    });
  }

  return {
    recording: RECORD,
    /** The recorded answer for `key`. It is what JSON keeps: `undefined` reads back as `null`. */
    take<T = any>(key: string, compute?: () => T): T {
      if (RECORD) {
        if (!compute) throw new Error(`no reference to record ${key} from`);
        const answer = compute();
        if (answer instanceof Promise) throw new Error(`await the answer of ${key} before taking it`);
        const value = hide(answer);
        (stored[key] ??= []).push(value);
        return show(value) as T;
      }
      const at = taken[key] ?? 0;
      const values = stored[key];
      if (!values || at >= values.length) throw new Error(`no recorded case ${JSON.stringify(key)} (#${at + 1}) in ${file}`);
      taken[key] = at + 1;
      return show(values[at]) as T;
    },
  };
}
