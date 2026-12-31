/**
 * @covers SESSDEF-01
 * @covers SESSDEF-02
 * @covers SESSDEF-03
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applySessionDefaultsToNewTopic,
  parseSessionDefaultsPatch,
  projectSessionDefaults,
  projectSessionDefaultsForPath,
  writeProjectSessionDefaults,
} from "./session-defaults";
import { EMPTY_SESSION_DEFAULTS, resolveSessionDefaults } from "../../shared/session-defaults";

const NOTHING = { provider: null, model: null, effort: null, fast: null };
const PROFILE = { ...EMPTY_SESSION_DEFAULTS, provider: "claude-code", model: "opus", effort: "high", fast: true };

describe("a new topic born from the default profile", () => {
  test("a request that names nothing takes the whole profile", () => {
    expect(applySessionDefaultsToNewTopic(NOTHING, PROFILE)).toEqual({ provider: "claude-code", model: "opus", effort: "high", fast: true });
  });

  test("what the request names wins, field by field", () => {
    expect(applySessionDefaultsToNewTopic({ ...NOTHING, model: "sonnet", effort: "low" }, PROFILE))
      .toEqual({ provider: "claude-code", model: "sonnet", effort: "low", fast: true });
  });

  test("another engine named by the request does not get the profile's model", () => {
    expect(applySessionDefaultsToNewTopic({ ...NOTHING, provider: "codex" }, PROFILE))
      .toEqual({ provider: "codex", model: null, effort: null, fast: null });
  });

  test("an effort outside the topic scale is not applied", () => {
    expect(applySessionDefaultsToNewTopic(NOTHING, { ...PROFILE, effort: "ultra" }).effort).toBeNull();
  });

  test("an empty profile changes nothing", () => {
    expect(applySessionDefaultsToNewTopic(NOTHING, EMPTY_SESSION_DEFAULTS)).toEqual(NOTHING);
  });
});

describe("the project layer", () => {
  function db(): Database {
    const d = new Database(":memory:");
    d.run("CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT, archived INTEGER NOT NULL DEFAULT 0)");
    d.run("CREATE TABLE app_settings (id INTEGER PRIMARY KEY)");
    d.run(readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261221030825-session-defaults.sql"), "utf8"));
    d.run("INSERT INTO projects (id, path) VALUES ('p1', '/repo')");
    return d;
  }

  test("a project nobody configured says nothing, so the global layer decides", () => {
    const d = db();
    const project = projectSessionDefaults(d, "p1");
    expect(project).toEqual(EMPTY_SESSION_DEFAULTS);
    expect(resolveSessionDefaults(project, PROFILE)).toEqual(PROFILE);
  });

  test("an override is written, read back by id and by path, and wins over the global one", () => {
    const d = db();
    expect(writeProjectSessionDefaults(d, "p1", { model: "sonnet", fast: false, subagentModel: "opus" })).toBe(true);
    const project = projectSessionDefaultsForPath(d, "/repo");
    expect(project).toEqual({ ...EMPTY_SESSION_DEFAULTS, model: "sonnet", fast: false, subagentModel: "opus" });
    expect(resolveSessionDefaults(project, PROFILE)).toEqual({ provider: "claude-code", model: "sonnet", effort: "high", fast: false, subagentModel: "opus" });
    writeProjectSessionDefaults(d, "p1", { model: null });
    expect(projectSessionDefaults(d, "p1")?.model).toBeNull();
    expect(projectSessionDefaults(d, "p1")?.subagentModel).toBe("opus");
  });

  test("the sub-agent model follows the project, else the global one", () => {
    const d = db();
    expect(resolveSessionDefaults(projectSessionDefaults(d, "p1"), { subagentModel: "sonnet" }).subagentModel).toBe("sonnet");
    writeProjectSessionDefaults(d, "p1", { subagentModel: "opus" });
    expect(resolveSessionDefaults(projectSessionDefaults(d, "p1"), { subagentModel: "sonnet" }).subagentModel).toBe("opus");
  });

  test("an unknown project is not written", () => {
    expect(writeProjectSessionDefaults(db(), "nope", { model: "x" })).toBe(false);
  });
});

describe("a PATCH of the project layer", () => {
  const providers = new Set(["claude-code", "codex"]);

  test("valid values pass, empty and null clear", () => {
    expect(parseSessionDefaultsPatch({ provider: "codex", effort: "HIGH", model: "", subagentModel: null, fast: true }, providers))
      .toEqual({ ok: true, patch: { provider: "codex", effort: "high", model: null, subagentModel: null, fast: true } });
  });

  test("values outside the closed sets are refused", () => {
    const r = parseSessionDefaultsPatch({ provider: "gemini", effort: "ultra", subagentModel: "gpt", fast: "yes" }, providers);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.split("; ")).toHaveLength(4);
  });
});
