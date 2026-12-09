// @covers CTX-MEM-01
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { collectHealth } from "../system/health";
import { recall } from "./recall";
import { retireSystem } from "./retire";
import { injectingNonSources, readRolesConfig, roleOf } from "./roles";
import type { MemoryStore } from "./stores";

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "roles-"));
  dirs.push(d);
  return d;
};

function makeStore(id: string, kind: MemoryStore["kind"], word: string): MemoryStore {
  const path = tmp();
  writeFileSync(join(path, "c.md"), `---\nname: c\n---\nthe ${word} fact\n`);
  return { id, kind, ownerAgentId: null, path, index: null, cards: [{ file: "c.md", name: "c", description: "", type: "note" }], receivedBy: [], readableBy: [] };
}

describe("roles", () => {
  test("defaults: Topics' own stores are sources; configuration overrides", () => {
    const home = tmp();
    writeFileSync(join(home, "memory-stores.json"), JSON.stringify({ roles: { "project:old": "retired", "project:bad": "wizard" } }));
    const config = readRolesConfig(home);
    expect(roleOf({ id: "agent:a", kind: "agent" }, config)).toBe("source");
    expect(roleOf({ id: "project:p", kind: "project" }, config)).toBe("source");
    expect(roleOf({ id: "project:old", kind: "project" }, config)).toBe("retired");
    expect(roleOf({ id: "project:bad", kind: "project" }, config)).toBe("source");
  });

  test("a missing or broken file is no configuration", () => {
    const home = tmp();
    expect(readRolesConfig(home)).toEqual({ roles: {}, outside: [] });
    writeFileSync(join(home, "memory-stores.json"), "{nope");
    expect(readRolesConfig(home)).toEqual({ roles: {}, outside: [] });
  });

  test("recall answers from source stores only, and respects the character cap", () => {
    const config = { roles: { "project:ext": "reader" as const }, outside: [] };
    const stores = [makeStore("project:mine", "project", "alpha"), makeStore("project:ext", "project", "alpha")];
    expect(recall(stores, config, "alpha").map((r) => r.storeId)).toEqual(["project:mine"]);
    expect(recall(stores, { roles: {}, outside: [] }, "alpha", 5)).toEqual([]);
  });

  test("an outside reader that still injects is a Health problem linking its store row", () => {
    const outside = [
      { id: "svc", label: "External service", role: "reader" as const, injects: true, storeId: "project:ext" },
      { id: "idx", label: "Search index", role: "index" as const, injects: false },
      { id: "ok", label: "Own", role: "source" as const, injects: true },
    ];
    expect(injectingNonSources({ roles: {}, outside }).map((o) => o.id)).toEqual(["svc"]);
    const health = collectHealth({ agents: [], stores: [], outsideSystems: outside, jobs: [], chats: [], contradictions: [], tools: [], sharedRulesPresent: true, consistency: { projectIssues: [], notificationIssues: { ghostTopics: [], staleReviews: [] }, rework: null } });
    expect(health.map((h) => h.type)).toEqual(["memory-injects-without-source"]);
    expect(health[0]!.destination).toBeTruthy();
  });
});

describe("retire", () => {
  test("moves the data folder to a dated archive, removes only its hooks after a copy, deletes nothing", () => {
    const root = tmp();
    const data = join(root, "extmem");
    mkdirSync(data);
    writeFileSync(join(data, "db"), "x");
    const settings = join(root, "settings.json");
    const original = {
      hooks: {
        Stop: [{ hooks: [{ command: "extmem capture" }, { command: "keep-me" }] }],
        PromptSubmit: [{ hooks: [{ command: "extmem recall" }] }],
      },
      other: 1,
    };
    writeFileSync(settings, JSON.stringify(original));
    const res = retireSystem({ dataDir: data, archiveRoot: join(root, "archive"), settingsFile: settings, hookMarker: "extmem", now: new Date("2026-12-02T10:00:00Z") });
    expect(res.hooksRemoved).toBe(2);
    expect(existsSync(data)).toBe(false);
    expect(readFileSync(join(res.archivedTo!, "db"), "utf8")).toBe("x");
    expect(res.archivedTo!.endsWith("2026-12-02-extmem")).toBe(true);
    expect(JSON.parse(readFileSync(res.settingsBackup!, "utf8"))).toEqual(original);
    const after = JSON.parse(readFileSync(settings, "utf8"));
    expect(after.other).toBe(1);
    expect(after.hooks).toEqual({ Stop: [{ hooks: [{ command: "keep-me" }] }] });
  });
});

describe("retire door", () => {
  test("only a system declared retired can be archived, through the route", async () => {
    const { createMemoryStoresRouter } = await import("../routes/memory-stores");
    const home = tmp();
    const data = join(tmp(), "ext");
    mkdirSync(data);
    writeFileSync(join(data, "f"), "1");
    writeFileSync(join(home, "memory-stores.json"), JSON.stringify({ outside: [
      { id: "live", role: "reader", injects: false, dataDir: data },
      { id: "old", role: "retired", injects: false, dataDir: data },
    ] }));
    const router = createMemoryStoresRouter({ json: (d: unknown, status = 200) => Response.json(d, { status }), db: null } as never, { engineHome: () => home, expand: (p) => p });
    const post = async (system: string) => {
      const url = new URL("http://x/api/memory-stores/retire");
      const res = await router(new Request(url, { method: "POST", body: JSON.stringify({ system }) }), url, url.pathname, "POST");
      return res!;
    };
    expect((await post("live")).status).toBe(409);
    expect(existsSync(data)).toBe(true);
    const ok = await post("old");
    expect(ok.status).toBe(200);
    expect(existsSync(data)).toBe(false);
    expect(existsSync(((await ok.json()) as { archivedTo: string }).archivedTo)).toBe(true);
  });
});
