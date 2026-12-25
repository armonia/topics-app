/**
 * How the board's engines are paid for is READ from the credentials each one
 * would use, never guessed from a missing quota history: a subscriber who has
 * just installed Topics has none either, and must not be shown dollars.
 *
 * @covers KANBAN-07
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enginePayment, machinePayment, type EngineView } from "./machine-payment";

const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

function home(files: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "machine-payment-"));
  homes.push(dir);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), JSON.stringify(body));
  }
  return dir;
}

const PLAN_LOGIN = { ".codex/auth.json": { auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { account_id: "a" } } };
const CODEX_KEY = { ".codex/auth.json": { auth_mode: "apikey", OPENAI_API_KEY: "k" } };
const engine = (name: string, over: Partial<EngineView> = {}): EngineView => ({ name, connected: true, capabilities: new Set(["coding-tasks"]), ...over });
const world = (env: Record<string, string>, claudeLogin = false) => ({ env, claudeLogin: () => claudeLogin });

describe("how one engine is paid for", () => {
  test("Codex: the login's own mode, a key in the environment wins over it", () => {
    expect(enginePayment("codex", world({ HOME: home(PLAN_LOGIN) }))).toBe("plan");
    expect(enginePayment("codex", world({ HOME: home(CODEX_KEY) }))).toBe("metered");
    expect(enginePayment("codex", world({ HOME: home(PLAN_LOGIN), CODEX_API_KEY: "k" }))).toBe("metered");
    expect(enginePayment("codex", world({ HOME: home() }))).toBeNull();
  });

  test("Claude Code: the API key wins over the login, unless an address of someone else answers for it", () => {
    expect(enginePayment("claude-code", world({ HOME: home() }, true))).toBe("plan");
    expect(enginePayment("claude-code", world({ HOME: home(), ANTHROPIC_API_KEY: "k" }, true))).toBe("metered");
    expect(enginePayment("claude-code", world({ HOME: home(), ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: "http://127.0.0.1:1" }, true))).toBeNull();
    expect(enginePayment("claude-code", world({ HOME: home() }))).toBeNull();
  });

  test("the native engine only knows the Claude login; an engine nobody can read stays unknown", () => {
    expect(enginePayment("topics", world({ HOME: home(), ANTHROPIC_API_KEY: "k" }, true))).toBe("plan");
    expect(enginePayment("jcode", world({ HOME: home() }, true))).toBeNull();
  });
});

describe("how the machine is paid for", () => {
  test("a subscription", () => {
    expect(machinePayment([engine("topics"), engine("codex")], world({ HOME: home(PLAN_LOGIN) }, true))).toBe("plan");
  });
  test("pay per use", () => {
    expect(machinePayment([engine("codex")], world({ HOME: home(CODEX_KEY) }))).toBe("metered");
  });
  test("both", () => {
    expect(machinePayment([engine("topics"), engine("codex")], world({ HOME: home(CODEX_KEY) }, true))).toBe("mixed");
  });
  test("a metered engine that cannot run a card, or is off, brings no dollars", () => {
    const env = { HOME: home(CODEX_KEY) };
    expect(machinePayment([engine("topics"), engine("codex", { connected: false })], world(env, true))).toBe("plan");
    expect(machinePayment([engine("topics"), engine("codex", { capabilities: new Set() })], world(env, true))).toBe("plan");
  });
  test("nothing readable is unknown, never pay per use", () => {
    expect(machinePayment([], world({ HOME: home() }))).toBe("unknown");
    expect(machinePayment([engine("jcode"), engine("codex")], world({ HOME: home() }))).toBe("unknown");
  });
});
