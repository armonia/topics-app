/**
 * The turn-end hook entry point: a "you can close it" report that names an open item is refused.
 * @covers HOOKS-02
 */
import { describe, expect, test } from "bun:test";

function hook(text: string, extra: Record<string, unknown> = {}) {
  const p = Bun.spawnSync(["bun", "scripts/close-claim-guard-hook.ts"], {
    stdin: new TextEncoder().encode(JSON.stringify({ last_assistant_message: text, ...extra })),
  });
  return { code: p.exitCode, err: p.stderr.toString() };
}

describe("close-claim-guard-hook", () => {
  test("refuses «puoi chiuderla» with a named wait", () => {
    const r = hook("Fix pronto. 88b4acf6 non atterrata, 66b985fb in attesa dell'ok a vista.\nPuoi chiuderla.");
    expect(r.code).toBe(2);
    expect(r.err).toContain("non atterrat");
  });
  test("refuses the English form", () => {
    expect(hook("Done. Not yet tested on the PC. You can close it.").code).toBe(2);
  });
  test("lets a clean report and an explicit «non chiuderla» pass", () => {
    expect(hook("Fatto, test exit 0. Puoi chiuderla.").code).toBe(0);
    expect(hook("88b4acf6 in attesa. Non chiuderla: aspetta l'ok.").code).toBe(0);
  });
  test("lets the second round through", () => {
    expect(hook("In attesa. Puoi chiuderla.", { stop_hook_active: true }).code).toBe(0);
  });
});
