/**
 * A `human_ask` takes a CLASS, and an install that reserves classes refuses an ask without one.
 *
 * Driven through the real entry points: the MCP tool handler (`callUpdateTask`,
 * what an agent calls) over the real tasks router, with the real settings
 * store behind `reservedAskClasses`. The answer is the route's 400, not a
 * helper's return value.
 * @covers HOLD-30
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase, initDatabase } from "../db";
import { updateAppSettings } from "../services/app-settings";
import { validateSettingsPatch } from "../routes/app-settings";
import { createTasksRouter } from "../routes/tasks";
import { call, freshDb, makeCtx } from "../routes/tasks-test-support";
import { callUpdateTask, toolsForProfile } from "./topics-mcp-server";

let home = "";
beforeAll(() => { home = mkdtempSync(join(tmpdir(), "human-ask-class-")); initDatabase(home); });
afterAll(() => { closeDatabase(); rmSync(home, { recursive: true, force: true }); });

describe("human_ask class", () => {
  let db: Database;
  let router: ReturnType<typeof createTasksRouter>;
  let taskId = "";

  beforeEach(async () => {
    updateAppSettings({ reservedAskClasses: null });
    db = freshDb();
    router = createTasksRouter(makeCtx(db, []));
    const task = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "una card" }))!.json();
    db.prepare("UPDATE tasks SET status = 'in_progress' WHERE id = ?").run(task.id);
    taskId = task.id;
  });

  /** The tool as an agent calls it: its HTTP goes into the real router. */
  const viaTool = (toolArgs: Record<string, unknown>) => callUpdateTask(
    { baseUrl: "http://topics.test", sessionKey: "s1" },
    { task_id: taskId, ...toolArgs },
    (async (url: string, init: RequestInit) => (await call(router, String(init.method), new URL(url).pathname, JSON.parse(String(init.body))))!) as unknown as typeof fetch,
  );
  const stored = () => db.query("SELECT human_ask, human_ask_class FROM tasks WHERE id = ?").get(taskId) as { human_ask: string | null; human_ask_class: string | null };

  test("the tool declares the class, with the closed set of values", () => {
    const tool = toolsForProfile("agent").find((t) => t.name === "update_task");
    const prop = (tool?.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties.human_ask_class;
    expect(prop?.enum).toContain("money");
    expect(prop?.enum).toContain("system");
  });

  test("with no reserved class an ask needs no class, as it always did", async () => {
    await viaTool({ human_ask: "Va bene così?" });
    expect(stored()).toEqual({ human_ask: "Va bene così?", human_ask_class: null });
  });

  test("with reserved classes an ask with no class is refused with a 400 and nothing is written", async () => {
    updateAppSettings({ reservedAskClasses: JSON.stringify(["money"]) });
    await expect(viaTool({ human_ask: "Va bene così?" })).rejects.toThrow(/human_ask_class/);
    expect(stored().human_ask).toBeNull();
    const direct = (await call(router, "PATCH", `/api/sessions/s1/tasks/${taskId}`, { human_ask: "Va bene così?" }))!;
    expect(direct.status).toBe(400);
    expect((await direct.json()).fields).toContain("human_ask_class");
  });

  test("an unknown class is refused whether or not classes are reserved", async () => {
    await expect(viaTool({ human_ask: "Va bene?", human_ask_class: "whatever" })).rejects.toThrow(/human_ask_class/);
    updateAppSettings({ reservedAskClasses: JSON.stringify(["money"]) });
    await expect(viaTool({ human_ask: "Va bene?", human_ask_class: "whatever" })).rejects.toThrow(/human_ask_class/);
    expect(stored().human_ask).toBeNull();
  });

  test("with reserved classes an ask with a valid class goes through and the class is stored with it", async () => {
    updateAppSettings({ reservedAskClasses: JSON.stringify(["money"]) });
    await viaTool({ human_ask: "Il piano costa 20 euro: lo attivo?", human_ask_class: "money", human_ask_options: ["Sì", "No"], human_ask_short: "Attivo il piano da 20 euro?", human_ask_yes: "Il piano parte da oggi." });
    expect(stored()).toEqual({ human_ask: "Il piano costa 20 euro: lo attivo?", human_ask_class: "money" });
  });

  test("a patch with no question needs no class even with reserved classes", async () => {
    updateAppSettings({ reservedAskClasses: JSON.stringify(["money"]) });
    await viaTool({ description: "Una descrizione nuova" });
    expect(stored().human_ask).toBeNull();
  });

  test("a question the server writes carries the class `system`", async () => {
    const { createTaskService } = await import("../services/tasks");
    const svc = createTaskService(db, {});
    svc.update({ taskId, actor: "human", by: "system", projectId: (db.query("SELECT project_id FROM tasks WHERE id = ?").get(taskId) as { project_id: string }).project_id, patch: { humanAsk: "Fase CI ferma: guarda il log." } });
    expect(stored()).toEqual({ human_ask: "Fase CI ferma: guarda il log.", human_ask_class: "system" });
  });
});

describe("the two settings, as the settings route validates them", () => {
  test("reservedAskClasses and ownerNames are stored as clean JSON lists, and a list that cleans down to nothing is refused", () => {
    const ok = validateSettingsPatch({ reservedAskClasses: "money, nope, public", ownerNames: '["Dora"," dora ","Marta"]' }, []);
    expect(ok.errors).toEqual([]);
    expect(ok.patch.reservedAskClasses).toBe('["money","public"]');
    expect(ok.patch.ownerNames).toBe('["Dora","Marta"]');
    const bad = validateSettingsPatch({ reservedAskClasses: "nope", ownerNames: " , " }, []);
    expect(bad.errors.map((e) => e.field).sort()).toEqual(["ownerNames", "reservedAskClasses"]);
    const clear = validateSettingsPatch({ reservedAskClasses: null, ownerNames: null }, []);
    expect(clear.patch).toEqual({ reservedAskClasses: null, ownerNames: null });
  });

  test("the store keeps the lists and the resolvers read them", async () => {
    const { resolveOwnerNames, resolveReservedAskClasses } = await import("../services/app-settings");
    updateAppSettings({ ownerNames: '["Dora"]', reservedAskClasses: '["money","bogus"]' });
    expect(resolveOwnerNames()).toEqual(["Dora"]);
    expect(resolveReservedAskClasses()).toEqual(["money"]);
    updateAppSettings({ ownerNames: null, reservedAskClasses: null });
    expect(resolveOwnerNames()).toEqual([]);
    expect(resolveReservedAskClasses()).toEqual([]);
  });
});
