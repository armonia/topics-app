/**
 * `PUT /api/app-settings` — la validazione del patch.
 *
 * Il caso che conta è `aiProvider`. Prima l'allow-set era una lista di cinque
 * nomi scritta a mano, e sbagliava in tutti e due i versi: accettava un
 * provider NON registrato (la riga finiva in DB e `recomputeDefault()` la
 * ignorava, perché senza il nome nel registro non entra nel ramo esplicito e
 * ripiega sull'ordine di preferenza — scelta scritta e disattesa insieme), e
 * rifiutava gli agenti ACP, che `PUT /api/providers/default` invece accetta e
 * scrive nella STESSA colonna. Adesso l'insieme ammesso è il registro dei
 * provider vivi, quindi le due rotte non possono più contraddirsi.
 *
 * Qui il registro è VUOTO (nessun provider avviato in un test), che è
 * esattamente il caso limite: nessun nome è accettabile, e il messaggio deve
 * dirlo invece di elencare un insieme vuoto.
 *
 * @covers APPSET-01, BROWSER-STORE-REAP-02, BROWSER-STORE-REAP-03, BROWSER-STORE-REAP-05, BROWSER-STORE-REAP-08, WORKTREE-STD-15
 */

import { describe, expect, test, beforeAll, afterAll, beforeEach, afterEach, spyOn } from "bun:test";
import { clearTestKey, enrollTestKey, INTERFACE_MARK, personRequest } from "../lib/person-signature-test-support";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "fs";
import { homedir, tmpdir } from "os";
import { dirname, join } from "path";
import { Database } from "bun:sqlite";
import { initDatabase, closeDatabase, getDatabase } from "../db";
import { getAppSettings, updateAppSettings } from "../services/app-settings";
import { createAppSettingsRouter } from "./app-settings";
import { createProvidersRouter } from "./providers";
import { removeProvider } from "../providers";
import { getSnapshotManager } from "../providers/snapshot-manager";
import { getAgenda, resetCalendarCache } from "../services/calendar-feed";
import type { AppContext } from "../types";

let tmpRoot: string;
let router: ReturnType<typeof createAppSettingsRouter>;

/** Il minimo di AppContext che questa rotta tocca: `json` e il broadcast. */
function fakeCtx(): AppContext {
  return {
    json: (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    broadcastToAll: () => {},
  } as unknown as AppContext;
}

/**
 * The machine the root check judges against, named here: the runner's HOME and
 * temp folder (a temp HOME, a checkout cloned into `mktemp`) must not decide.
 */
const HOST = { home: "/data/home", osTmp: "/data/os-tmp" };

async function put(body: unknown): Promise<{ status: number; body: any }> {
  const req = new Request("http://localhost/api/app-settings", {
    method: "PUT",
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const res = await router(req, new URL(req.url), "/api/app-settings", "PUT");
  if (!res) throw new Error("la rotta non ha risposto");
  return { status: res.status, body: await res.json() };
}

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "app-settings-route-test-"));
  const migDir = join(tmpRoot, "server", "db", "migrations");
  mkdirSync(migDir, { recursive: true });
  const realMigDir = join(import.meta.dir, "..", "db", "migrations");
  for (const f of readdirSync(realMigDir)) {
    if (!f.endsWith(".sql")) continue;
    writeFileSync(join(migDir, f), readFileSync(join(realMigDir, f), "utf-8"));
  }
    initDatabase(tmpRoot);
  router = createAppSettingsRouter(fakeCtx(), HOST);
});

afterAll(() => {
  try { closeDatabase(); } catch { /* test teardown: DB may already be closed */ }
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* test teardown: temp dir may already be gone */ }
});

beforeEach(() => {
  updateAppSettings({
    aiProvider: null, claudeModel: null, claudeMaxTokens: null, claudeEffort: null,
    openaiModel: null, openaiMaxTokens: null, codexModel: null, codexReasoningEffort: null,
    claudeCodePermissionMode: null, codexApprovalMode: null, claudeCodeEnabled: null,
    outputLanguage: null,
  });
});

describe("GET", () => {
  test("torna la riga singleton", async () => {
    const req = new Request("http://localhost/api/app-settings");
    const res = await router(req, new URL(req.url), "/api/app-settings", "GET");
    expect(res?.status).toBe(200);
    expect((await res!.json()).settings.aiProvider).toBeNull();
  });
});

describe("il modello di default è scrivibile — è il campo che la card del provider salva", () => {
  test("un modello per provider, e ognuno nella sua colonna", async () => {
    const r = await put({ claudeModel: "claude-opus-5[1m]", openaiModel: "gpt-5", codexModel: "gpt-5-codex" });
    expect(r.status).toBe(200);
    const s = getAppSettings();
    expect(s.claudeModel).toBe("claude-opus-5[1m]");
    expect(s.openaiModel).toBe("gpt-5");
    expect(s.codexModel).toBe("gpt-5-codex");
  });

  test("`null` è «Auto»: cancella la scelta e restituisce l'ultima parola all'env", async () => {
    await put({ claudeModel: "claude-opus-5[1m]" });
    const r = await put({ claudeModel: null });
    expect(r.status).toBe(200);
    expect(getAppSettings().claudeModel).toBeNull();
  });
});

describe("aiProvider — l'insieme ammesso è il registro, non una lista scritta a mano", () => {
  test("un provider non registrato è un 400, non una riga scritta e poi ignorata", async () => {
    const r = await put({ aiProvider: "openai" });
    expect(r.status).toBe(400);
    expect(r.body.errors[0].field).toBe("aiProvider");
    expect(getAppSettings().aiProvider).toBeNull();
  });

  test("con registro vuoto il messaggio lo DICE, invece di elencare il nulla", async () => {
    const r = await put({ aiProvider: "gemini" });
    expect(r.status).toBe(400);
    expect(r.body.errors[0].message).not.toContain("expected one of: ");
  });

  test("`null` passa sempre: è «scegli tu», ed è l'unico modo di togliere il default dalla UI", async () => {
    updateAppSettings({ aiProvider: "claude-code" });
    const r = await put({ aiProvider: null });
    expect(r.status).toBe(200);
    expect(getAppSettings().aiProvider).toBeNull();
  });
});

describe("outputLanguage — la lingua in cui il modello risponde (migration 087)", () => {
  test("i tre valori ammessi passano e si rileggono", async () => {
    for (const v of ["auto", "it", "en"]) {
      const r = await put({ outputLanguage: v });
      expect(r.status).toBe(200);
      expect(getAppSettings().outputLanguage).toBe(v);
    }
  });

  test("una lingua non prevista è un 400, non una riga scritta e mai onorata", async () => {
    // `resolveOutputLanguage` ripiegherebbe comunque su 'auto', ma scrivere
    // 'fr' e poi ignorarlo è il difetto che questa scheda ha già avuto una
    // volta con `aiProvider`: la scelta salvata e disattesa insieme.
    const r = await put({ outputLanguage: "fr" });
    expect(r.status).toBe(400);
    expect(r.body.errors[0].field).toBe("outputLanguage");
    expect(getAppSettings().outputLanguage).toBeNull();
  });

  test("`null` azzera la scelta — è lo stesso stato di «auto»", async () => {
    await put({ outputLanguage: "it" });
    const r = await put({ outputLanguage: null });
    expect(r.status).toBe(200);
    expect(getAppSettings().outputLanguage).toBeNull();
  });
});

describe("il resto della validazione non si è mosso", () => {
  test("un effort fuori scala è un 400", async () => {
    const r = await put({ claudeEffort: "turbo" });
    expect(r.status).toBe(400);
    expect(r.body.errors[0].message).toContain("expected one of");
  });

  test("una modalità di approvazione inventata è un 400", async () => {
    const r = await put({ codexApprovalMode: "full_access" });
    expect(r.status).toBe(400);
    expect(getAppSettings().codexApprovalMode).toBeNull();
  });

  test("il flag di claude-code vuole un booleano, non la stringa 'true'", async () => {
    expect((await put({ claudeCodeEnabled: "true" })).status).toBe(400);
    expect((await put({ claudeCodeEnabled: true })).status).toBe(200);
    expect(getAppSettings().claudeCodeEnabled).toBe(true);
  });

  test("un body che non è un oggetto è un 400, non un patch vuoto", async () => {
    // Nota: un ARRAY passa (è `typeof "object"`) e si comporta come un patch
    // senza chiavi note — 200 e nessuna scrittura. Non è la stessa cosa di uno
    // scalare, che qui viene respinto.
    expect((await put("7")).status).toBe(400);
    expect((await put("null")).status).toBe(400);
  });

  test("le chiavi sconosciute si ignorano, il resto del patch passa", async () => {
    const r = await put({ nonEsiste: "x", claudeEffort: "medium" });
    expect(r.status).toBe(200);
    expect(getAppSettings().claudeEffort).toBe("medium");
  });
});

describe("the cleanup of closed browsers' data: a setting, clamped when saved", () => {
  // Two levels (`shared/browser-store-reap.ts`): level 1 empties the cache
  // (`browserStoreCacheReapEnabled`, NULL = on), level 2 removes the whole store,
  // which cannot be undone (`browserStoreReapEnabled`, NULL = off). The days are
  // shared. The reaper only runs on a setting it has read.
  beforeEach(() => {
    updateAppSettings({ browserStoreCacheReapEnabled: null, browserStoreReapEnabled: null, browserStoreReapAfterDays: null });
  });

  test("never touched: the three columns are NULL, the defaults are the code's", async () => {
    const req = new Request("http://localhost/api/app-settings");
    const res = await router(req, new URL(req.url), "/api/app-settings", "GET");
    const { settings } = await res!.json();
    expect(settings.browserStoreCacheReapEnabled).toBeNull();
    expect(settings.browserStoreReapEnabled).toBeNull();
    expect(settings.browserStoreReapAfterDays).toBeNull();
  });

  test("both switches round-trip, true and false, each on its own", async () => {
    // Level 1 and level 2 are two columns: pressing one must never move the
    // other, in either direction, and both values must come back from the PUT
    // answer (what the panel draws) and from the GET (what the reaper reads).
    for (const [field, column] of [
      ["browserStoreCacheReapEnabled", "browser_store_cache_reap_enabled"],
      ["browserStoreReapEnabled", "browser_store_reap_enabled"],
    ] as const) {
      const other = field === "browserStoreCacheReapEnabled" ? "browserStoreReapEnabled" : "browserStoreCacheReapEnabled";
      for (const value of [true, false]) {
        updateAppSettings({ browserStoreCacheReapEnabled: null, browserStoreReapEnabled: null });
        const r = await put({ [field]: value });
        expect({ field, value, status: r.status, answered: r.body.settings[field], untouched: r.body.settings[other] })
          .toEqual({ field, value, status: 200, answered: value, untouched: null });
        const stored = getDatabase().query(`SELECT ${column} AS v FROM app_settings LIMIT 1`).get() as { v: number | null };
        expect(stored.v).toBe(value ? 1 : 0);

        const req = new Request("http://localhost/api/app-settings");
        const res = await router(req, new URL(req.url), "/api/app-settings", "GET");
        const got = (await res!.json()).settings;
        expect({ field, value, read: got[field], untouched: got[other] }).toEqual({ field, value, read: value, untouched: null });
      }
    }
  });

  test("level 1 wants a boolean too, and level 2 stays NULL (= off) when it is refused", async () => {
    const r = await put({ browserStoreCacheReapEnabled: "false" });
    expect(r.status).toBe(400);
    expect(r.body.errors[0].field).toBe("browserStoreCacheReapEnabled");
    expect(getAppSettings().browserStoreCacheReapEnabled).toBeNull();
    expect(getAppSettings().browserStoreReapEnabled).toBeNull();
  });

  test("the switch is stored and read back, and null clears it", async () => {
    const off = await put({ browserStoreReapEnabled: false });
    expect(off.status).toBe(200);
    expect(off.body.settings.browserStoreReapEnabled).toBe(false);
    expect(getAppSettings().browserStoreReapEnabled).toBe(false);

    expect((await put({ browserStoreReapEnabled: null })).status).toBe(200);
    expect(getAppSettings().browserStoreReapEnabled).toBeNull();
  });

  test("switched back on: true is stored as 1 and every reader gets true back", async () => {
    // Off, then on again. The way back is what a person does after switching
    // the cleanup off by mistake, and it has to reach the reaper: the PUT
    // answer is what the switch draws, the GET is what the reaper reads.
    expect((await put({ browserStoreReapEnabled: false })).status).toBe(200);
    const on = await put({ browserStoreReapEnabled: true });
    expect(on.status).toBe(200);
    expect(on.body.settings.browserStoreReapEnabled).toBe(true);

    const column = getDatabase()
      .query("SELECT browser_store_reap_enabled AS v FROM app_settings LIMIT 1")
      .get() as { v: number | null };
    expect(column.v).toBe(1);
    expect(getAppSettings().browserStoreReapEnabled).toBe(true);

    const req = new Request("http://localhost/api/app-settings");
    const res = await router(req, new URL(req.url), "/api/app-settings", "GET");
    expect((await res!.json()).settings.browserStoreReapEnabled).toBe(true);
  });

  test("the switch wants a boolean, not the string 'false'", async () => {
    const r = await put({ browserStoreReapEnabled: "false" });
    expect(r.status).toBe(400);
    expect(r.body.errors[0].field).toBe("browserStoreReapEnabled");
    expect(getAppSettings().browserStoreReapEnabled).toBeNull();
  });

  test("days inside 7..365 are stored as they are", async () => {
    for (const days of [7, 30, 90, 365]) {
      expect((await put({ browserStoreReapAfterDays: days })).status).toBe(200);
      expect(getAppSettings().browserStoreReapAfterDays).toBe(days);
    }
  });

  test("days outside 7..365 are brought back to the nearest limit, not refused", async () => {
    const cases: Array<[number, number]> = [[3, 7], [0, 7], [-10, 7], [366, 365], [1000, 365]];
    for (const [written, kept] of cases) {
      const r = await put({ browserStoreReapAfterDays: written });
      expect(r.status).toBe(200);
      expect(r.body.settings.browserStoreReapAfterDays).toBe(kept);
      expect(getAppSettings().browserStoreReapAfterDays).toBe(kept);
    }
  });

  test("days written as a string are read as a number and brought into 7..365 the same way", async () => {
    // A form field sends text. "3" stored as 3 would be the fastest deletion
    // the setting can give; the reaper clamps again, but the panel would show 3.
    const cases: Array<[string, number]> = [["3", 7], ["400", 365], ["30", 30], [" 90 ", 90]];
    for (const [written, kept] of cases) {
      const r = await put({ browserStoreReapAfterDays: written });
      expect({ written, status: r.status, answered: r.body.settings?.browserStoreReapAfterDays }).toEqual({ written, status: 200, answered: kept });
      expect(getAppSettings().browserStoreReapAfterDays).toBe(kept);
    }
  });

  test("a fraction of a day is rounded to a whole day: Tauri takes an unsigned integer", async () => {
    // `browser_reap_data_stores(max_age_days: u64)`: a 14.4 stored here would
    // reach Tauri as 14.4, the invoke would be refused, and the cleanup would
    // quietly never run while the switch says on.
    const cases: Array<[number, number]> = [[14.4, 14], [7.4, 7], [30.6, 31], [200.5, 201]];
    for (const [written, kept] of cases) {
      const r = await put({ browserStoreReapAfterDays: written });
      expect(r.status).toBe(200);
      expect(r.body.settings.browserStoreReapAfterDays).toBe(kept);
      expect(getAppSettings().browserStoreReapAfterDays).toBe(kept);
    }
  });

  test("a value that is not a number is a 400, and nothing is written", async () => {
    // An empty or blank string included: `Number("")` is 0, which the clamp
    // would turn into 7, the shortest wait, on a deletion that cannot be undone.
    await put({ browserStoreReapAfterDays: 90 });
    for (const written of ["many", "", "   "]) {
      const r = await put({ browserStoreReapAfterDays: written });
      expect({ written, status: r.status, field: r.body.errors?.[0]?.field }).toEqual({
        written,
        status: 400,
        field: "browserStoreReapAfterDays",
      });
      expect(getAppSettings().browserStoreReapAfterDays).toBe(90);
    }
  });
});

describe("worktree settings (worktree-standard T1)", () => {
  beforeEach(() => {
    updateAppSettings({
      worktreeRoot: null, worktreeMaxPerProject: null, worktreeDiskFloorGb: null,
      cargoTargetMode: null, gcForeign: null, worktreeGcMode: null, worktreeAbandonDays: null, worktreeQuarantineDays: null,
    });
  });

  test("a valid root is stored absolute, and ~ is expanded", async () => {
    const r = await put({ worktreeRoot: "/data/trees/" });
    expect(r.status).toBe(200);
    expect(r.body.settings.worktreeRoot).toBe("/data/trees");
    const home = await put({ worktreeRoot: "~/trees" });
    expect(home.status).toBe(200);
    expect(home.body.settings.worktreeRoot).toBe(join(HOST.home, "trees"));
  });

  test("a relative root and a /tmp root are refused, and the stored value does not move", async () => {
    await put({ worktreeRoot: "/data/keep" });
    for (const bad of ["trees", "/tmp/trees", "/private/tmp/x"]) {
      const r = await put({ worktreeRoot: bad });
      expect({ bad, status: r.status, field: r.body.errors?.[0]?.field }).toEqual({ bad, status: 400, field: "worktreeRoot" });
    }
    expect(getAppSettings().worktreeRoot).toBe("/data/keep");
  });

  test("a root inside a project's repository is refused: checkouts nested in a repo are the failure the standard prevents", async () => {
    const withProjects = createAppSettingsRouter({ ...fakeCtx(), projectStore: { list: () => [{ path: "/data/repo" }] } } as unknown as AppContext, HOST);
    await put({ worktreeRoot: "/data/keep" });
    for (const bad of ["/data/repo", "/data/repo/.worktrees"]) {
      const req = new Request("http://localhost/api/app-settings", { method: "PUT", body: JSON.stringify({ worktreeRoot: bad }) });
      const res = (await withProjects(req, new URL(req.url), "/api/app-settings", "PUT"))!;
      const body = await res.json() as any;
      expect({ bad, status: res.status, field: body.errors?.[0]?.field }).toEqual({ bad, status: 400, field: "worktreeRoot" });
    }
    expect(getAppSettings().worktreeRoot).toBe("/data/keep");
    // A sibling of the repository is fine.
    const req = new Request("http://localhost/api/app-settings", { method: "PUT", body: JSON.stringify({ worktreeRoot: "/data/repo-trees" }) });
    expect((await withProjects(req, new URL(req.url), "/api/app-settings", "PUT"))!.status).toBe(200);
  });

  test("a root that would hold more than Topics' worktrees is refused, with the reason the form shows", async () => {
    // A folder that already holds files and no Topics sentinel, named rather than read off the
    // runner's disk: any real folder a test can make sits in a temp area, refused for that first.
    const full = "/data/full-of-things";
    const router = createAppSettingsRouter(
      { ...fakeCtx(), projectStore: { list: () => [{ path: "/data/projects/app" }] } } as unknown as AppContext,
      { ...HOST, nonEmpty: (abs) => abs === full },
    );
    const send = async (worktreeRoot: string) => {
      const req = new Request("http://localhost/api/app-settings", { method: "PUT", body: JSON.stringify({ worktreeRoot }) });
      const res = (await router(req, new URL(req.url), "/api/app-settings", "PUT"))!;
      const body = await res.json() as { errors?: Array<{ field: string; code?: string }> };
      return { status: res.status, code: body.errors?.find((e) => e.field === "worktreeRoot")?.code };
    };
    await put({ worktreeRoot: "/data/keep" });
    expect(await send(HOST.home)).toEqual({ status: 400, code: "home" });
    expect(await send(join(HOST.home, ".."))).toEqual({ status: 400, code: "home-ancestor" });
    expect(await send("/")).toEqual({ status: 400, code: "filesystem-root" });
    expect(await send("/data/projects")).toEqual({ status: 400, code: "contains-project" });
    expect(await send(join(HOST.osTmp, "trees"))).toEqual({ status: 400, code: "temp" });
    expect(await send(full)).toEqual({ status: 400, code: "not-empty" });
    expect(getAppSettings().worktreeRoot).toBe("/data/keep");
  });

  test("null clears the root back to the default", async () => {
    await put({ worktreeRoot: "/data/keep" });
    expect((await put({ worktreeRoot: null })).status).toBe(200);
    expect(getAppSettings().worktreeRoot).toBeNull();
  });

  test("the three dials are clamped into their range, not refused", async () => {
    const r = await put({ worktreeMaxPerProject: 5000, worktreeDiskFloorGb: 0, worktreeAbandonDays: 9999 });
    expect(r.status).toBe(200);
    expect(r.body.settings).toMatchObject({ worktreeMaxPerProject: 200, worktreeDiskFloorGb: 1, worktreeAbandonDays: 365 });
  });

  test("the two enums accept their values and refuse the rest", async () => {
    expect((await put({ cargoTargetMode: "per-worktree", gcForeign: "merged" })).status).toBe(200);
    expect(getAppSettings()).toMatchObject({ cargoTargetMode: "per-worktree", gcForeign: "merged" });
    const bad = await put({ cargoTargetMode: "linked" });
    expect(bad.status).toBe(400);
    expect(bad.body.errors[0].field).toBe("cargoTargetMode");
    expect((await put({ gcForeign: "all" })).status).toBe(400);
  });

  test("worktree_gc_mode: list or remove, nothing else", async () => {
    expect((await put({ worktreeGcMode: "list" })).status).toBe(200);
    expect(getAppSettings().worktreeGcMode).toBe("list");
    // A valid value, but the person's to set: 403 and not 400 (signed: see the agent guard suite below).
    expect((await put({ worktreeGcMode: "remove" })).status).toBe(403);
    expect((await put({ worktreeGcMode: "delete" })).status).toBe(400);
  });

  test("claude_worktree_hooks: off or topics, nothing else (WORKTREE-STD-13)", async () => {
    expect((await put({ claudeWorktreeHooks: "off" })).status).toBe(200);
    expect(getAppSettings().claudeWorktreeHooks).toBe("off");
    expect((await put({ claudeWorktreeHooks: "all" })).status).toBe(400);
    expect((await put({ claudeWorktreeHooks: null })).status).toBe(200);
    expect(getAppSettings().claudeWorktreeHooks).toBeNull();
  });
});

describe("a read that failed is never answered as 'never touched'", () => {
  // The reaper reads NULL as never touched, which is ON at 60 days. So a GET
  // that swallowed a failed read and answered 200 with every field NULL would
  // turn a stored OFF into a permission to delete, on a deletion that cannot
  // be undone. A read that failed has to look like a failure on the wire.
  const GET_SQL = "FROM app_settings WHERE id = 1";

  async function get(): Promise<{ status: number; body: any }> {
    const req = new Request("http://localhost/api/app-settings");
    const res = await router(req, new URL(req.url), "/api/app-settings", "GET");
    if (!res) throw new Error("la rotta non ha risposto");
    return { status: res.status, body: await res.json() };
  }

  /** Makes the SELECT of the settings row throw, the way a busy or failing
   *  SQLite does, and leaves every other query alone. */
  function failTheSettingsRead(): () => void {
    const db = getDatabase() as unknown as { query: (sql: string) => unknown };
    const realQuery = db.query.bind(db);
    db.query = (sql: string) => {
      if (sql.includes("SELECT") && sql.includes(GET_SQL)) {
        throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
      }
      return realQuery(sql);
    };
    return () => { db.query = realQuery; };
  }

  beforeEach(() => {
    updateAppSettings({ browserStoreReapEnabled: false, browserStoreReapAfterDays: 30 });
  });

  test("the stored values come back as they are when the read works", async () => {
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.body.settings.browserStoreReapEnabled).toBe(false);
    expect(r.body.settings.browserStoreReapAfterDays).toBe(30);
  });

  test("the SELECT throws: a 503 with no settings, not a 200 with every field NULL", async () => {
    const restore = failTheSettingsRead();
    let r: { status: number; body: any };
    try {
      r = await get();
    } finally {
      restore();
    }
    expect(r.status).toBe(503);
    expect(r.body.settings).toBeUndefined();
  });

  test("the database is not open: a 503 as well", async () => {
    closeDatabase();
    let r: { status: number; body: any };
    try {
      r = await get();
    } finally {
      initDatabase(tmpRoot);
    }
    expect(r.status).toBe(503);
    expect(r.body.settings).toBeUndefined();
    // The row was not lost, it was only unreadable for a moment.
    expect((await get()).body.settings.browserStoreReapEnabled).toBe(false);
  });

  test("PUT: the write lands and the re-read fails: a 503, not a 200 with every field NULL", async () => {
    // The switch draws the PUT answer. An all-NULL answer draws ON at 60 days
    // while the disk holds OFF, and hides a stored 30 behind a displayed 60.
    updateAppSettings({ browserStoreReapEnabled: true, browserStoreReapAfterDays: 30 });
    const restore = failTheSettingsRead();
    let r: { status: number; body: any };
    try {
      r = await put({ browserStoreReapEnabled: false });
    } finally {
      restore();
    }
    expect(r.status).toBe(503);
    expect(r.body.settings).toBeUndefined();
    // The write itself went through: only the answer could not say so.
    expect(getAppSettings().browserStoreReapEnabled).toBe(false);
    expect(getAppSettings().browserStoreReapAfterDays).toBe(30);
  });

  test("PUT: the hooks of the write run before the 503, not after it", async () => {
    // Only the answer fails. The write has landed, so the composers' snapshots
    // and the cached agenda have to follow it as on any other save.
    // Each hook reads the row the write left: the model is the new one when the
    // composers' snapshots are dropped, not the old one.
    // The agenda hook is seen through the agenda itself, not a spy on the
    // module: spying needs the module namespace, and a namespace passed as a
    // value makes knip count every export of calendar-feed as used.
    // A first read fills the cache from a stubbed feed; the read after the save
    // fetches again only if the save dropped that cache.
    updateAppSettings({ calendarEnabled: true, calendarFeedUrl: "https://calendar.example.com/basic.ics", calendarHorizonDays: 7 });
    resetCalendarCache();
    const realFetch = globalThis.fetch;
    let fetches = 0;
    // `as unknown as`: the stub answers the one overload fetchFeed uses.
    globalThis.fetch = (async () => {
      fetches++;
      return new Response("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n");
    }) as unknown as typeof fetch;
    const storedAtInvalidate: unknown[] = [];
    const invalidate = spyOn(getSnapshotManager(), "invalidate").mockImplementation(() => {
      storedAtInvalidate.push((getDatabase().query("SELECT claude_model AS m FROM app_settings LIMIT 1").get() as { m: unknown }).m);
    });
    let r: { status: number; body: any };
    let invalidated: unknown[][];
    let fetchesBeforeTheSave: number;
    try {
      await getAgenda();
      fetchesBeforeTheSave = fetches;
      const restore = failTheSettingsRead();
      try {
        r = await put({ claudeModel: "model-after-the-save", calendarHorizonDays: 30 });
      } finally {
        restore();
      }
      await getAgenda();
    } finally {
      globalThis.fetch = realFetch;
      invalidated = invalidate.mock.calls.map((call) => [...call]);
      invalidate.mockRestore();
      resetCalendarCache();
      updateAppSettings({ calendarEnabled: null, calendarFeedUrl: null, calendarHorizonDays: null });
    }
    expect(r.status).toBe(503);
    // Every engine that inherits the Claude default redraws it.
    expect(invalidated).toEqual([["claude"], ["claude-code"], ["topics"]]);
    expect(storedAtInvalidate).toEqual(Array(3).fill("model-after-the-save"));
    expect(fetchesBeforeTheSave).toBe(1);
    expect(fetches).toBe(2);
    expect(getAppSettings().claudeModel).toBe("model-after-the-save");
  });

  test("the server's own readers keep their fallback: getAppSettings still answers all-null", () => {
    // Thirty-odd resolvers read `setting ?? env ?? default` through it, and
    // for them NULL is the safe answer (env, then the built-in default). Only
    // the wire stops pretending.
    const restore = failTheSettingsRead();
    try {
      expect(getAppSettings().browserStoreReapEnabled).toBeNull();
    } finally {
      restore();
    }
  });
});

describe("the migration: an existing row gains three NULLs, never a default", () => {
  // NULL is "never touched": level 1 on, level 2 off, 60 days. A DEFAULT in
  // the migration would write its own number into the row every user already
  // has (SQLite fills an added column with it), and the reaper would hand that
  // number to Tauri: a DEFAULT 7 deletes stores 53 days sooner than decided.
  // The file itself runs here, the way the runner in server/db.ts runs it
  // (`db.exec` in a transaction), on a settings row that already has values.
  test("applied to a settings row with values: every value kept, the three new columns NULL", () => {
    const sql = readFileSync(join(import.meta.dir, "..", "db", "migrations", "20261024120001-browser-store-reap.sql"), "utf-8");
    const db = new Database(":memory:");
    try {
      db.run("CREATE TABLE app_settings (id INTEGER PRIMARY KEY CHECK (id = 1), claude_model TEXT, calendar_horizon_days INTEGER)");
      db.run("INSERT INTO app_settings (id, claude_model, calendar_horizon_days) VALUES (1, 'model-before', 14)");
      db.transaction(() => { db.exec(sql); })();
      expect(db.query("SELECT * FROM app_settings").all()).toEqual([{
        id: 1,
        claude_model: "model-before",
        calendar_horizon_days: 14,
        browser_store_cache_reap_enabled: null,
        browser_store_reap_enabled: null,
        browser_store_reap_after_days: null,
      }]);
    } finally {
      db.close();
    }
  });
});

describe("time zone setting", () => {
  beforeEach(() => { updateAppSettings({ timeZone: null }); });

  test("is null until somebody picks one, and comes back on the GET", async () => {
    const r = await put({});
    expect(r.body.settings.timeZone).toBeNull();
  });

  test("a valid IANA name is stored in its canonical spelling", async () => {
    const r = await put({ timeZone: "america/new_york" });
    expect(r.status).toBe(200);
    expect(r.body.settings.timeZone).toBe("America/New_York");
    expect(getAppSettings().timeZone).toBe("America/New_York");
  });

  test("a name the runtime does not know is refused and nothing is written", async () => {
    const r = await put({ timeZone: "Mars/Olympus_Mons" });
    expect(r.status).toBe(400);
    expect(r.body.errors?.[0]?.field).toBe("timeZone");
    expect(getAppSettings().timeZone).toBeNull();
  });

  test("null puts the setting back to the device", async () => {
    await put({ timeZone: "Europe/Rome" });
    const r = await put({ timeZone: null });
    expect(r.status).toBe(200);
    expect(getAppSettings().timeZone).toBeNull();
  });
});

/** @covers PERSON-SIG-08 */
describe("loosening an agent guard is the person's (card 8a595bf8)", () => {
  let key: import("node:crypto").KeyObject;
  beforeEach(async () => { key = (await enrollTestKey()).privateKey; });
  afterEach(() => { clearTestKey(); });

  /** One PUT as the front door hands it over: interface mark, signed only when `signed`. */
  async function gated(body: unknown, signed = false): Promise<number> {
    const req = await personRequest("PUT", "/api/app-settings", { body, headers: INTERFACE_MARK, ...(signed ? { key } : {}) });
    return (await router(req, new URL(req.url), "/api/app-settings", "PUT"))!.status;
  }

  test("claudeCodePermissionMode: loosening unsigned is 403 and keeps the value, signed passes, tightening is free", async () => {
    updateAppSettings({ claudeCodePermissionMode: "plan" });
    expect(await gated({ claudeCodePermissionMode: "bypassPermissions" })).toBe(403);
    expect(getAppSettings().claudeCodePermissionMode).toBe("plan");
    expect(await gated({ claudeCodePermissionMode: "bypassPermissions" }, true)).toBe(200);
    expect(getAppSettings().claudeCodePermissionMode).toBe("bypassPermissions");
    expect(await gated({ claudeCodePermissionMode: "plan" })).toBe(200);
    expect(getAppSettings().claudeCodePermissionMode).toBe("plan");
  });

  test("codexApprovalMode: loosening unsigned is 403 and keeps the value, signed passes, tightening is free", async () => {
    updateAppSettings({ codexApprovalMode: "auto" });
    expect(await gated({ codexApprovalMode: "full-access" })).toBe(403);
    expect(getAppSettings().codexApprovalMode).toBe("auto");
    expect(await gated({ codexApprovalMode: "full-access" }, true)).toBe(200);
    expect(await gated({ codexApprovalMode: "auto" })).toBe(200);
    expect(getAppSettings().codexApprovalMode).toBe("auto");
  });

  test("clearing an override that falls back to a looser default is a loosening", async () => {
    updateAppSettings({ claudeCodePermissionMode: "plan" });
    expect(await gated({ claudeCodePermissionMode: null })).toBe(403);
    expect(getAppSettings().claudeCodePermissionMode).toBe("plan");
  });

  test("worktreeGcMode: remove unsigned is 403 and keeps list, signed passes, back to list is free", async () => {
    updateAppSettings({ worktreeGcMode: null });
    expect(await gated({ worktreeGcMode: "remove" })).toBe(403);
    expect(getAppSettings().worktreeGcMode).toBeNull();
    expect(await gated({ worktreeGcMode: "remove" }, true)).toBe(200);
    expect(await gated({ worktreeGcMode: "list" })).toBe(200);
    expect(getAppSettings().worktreeGcMode).toBe("list");
  });

  test("a single step looser (default to acceptEdits) is still a loosening", async () => {
    updateAppSettings({ claudeCodePermissionMode: "default" });
    expect(await gated({ claudeCodePermissionMode: "acceptEdits" })).toBe(403);
    expect(getAppSettings().claudeCodePermissionMode).toBe("default");
  });

  test("claude-code configure: a looser permissionMode needs the person, a stricter one does not", async () => {
    const providers = createProvidersRouter(fakeCtx());
    const call = async (permissionMode: string, signed: boolean) => {
      const req = await personRequest("POST", "/api/providers/claude-code/configure", {
        body: { model: "sonnet", permissionMode }, headers: INTERFACE_MARK, ...(signed ? { key } : {}),
      });
      return (await providers(req, new URL(req.url), "/api/providers/claude-code/configure", "POST"))!.status;
    };
    try {
      updateAppSettings({ claudeCodePermissionMode: "plan" });
      expect(await call("bypassPermissions", false)).toBe(403);
      expect(await call("bypassPermissions", true)).toBe(200);
      expect(await call("plan", false)).toBe(200);
    } finally {
      removeProvider("claude-code");
    }
  });

  test("a neutral setting stays free", async () => {
    expect(await gated({ claudeModel: "claude-opus-5" })).toBe(200);
    expect(await gated({ dockCount: "needs-you" })).toBe(200);
    expect(getAppSettings().dockCount).toBe("needs-you");
  });

  test("a neutral key riding along a loosening is refused with it", async () => {
    updateAppSettings({ claudeCodePermissionMode: "plan", dockCount: "lit" });
    expect(await gated({ dockCount: "needs-you", claudeCodePermissionMode: "bypassPermissions" })).toBe(403);
    expect(getAppSettings().dockCount).toBe("lit");
    expect(getAppSettings().claudeCodePermissionMode).toBe("plan");
  });
});

/** @covers PERSON-SIG-10 */
describe("the folders agents may delete are the person's (card 047a51be)", () => {
  let key: import("node:crypto").KeyObject;
  beforeEach(async () => { key = (await enrollTestKey()).privateKey; });
  afterEach(() => { clearTestKey(); });

  async function gated(body: unknown, signed = false): Promise<number> {
    const req = await personRequest("PUT", "/api/app-settings", { body, headers: INTERFACE_MARK, ...(signed ? { key } : {}) });
    return (await router(req, new URL(req.url), "/api/app-settings", "PUT"))!.status;
  }

  test("adding a folder unsigned is 403 and keeps the list, signed passes, narrowing and clearing are free", async () => {
    expect(await gated({ agentDeletableFolders: "/mnt/scratch" })).toBe(403);
    expect(getAppSettings().agentDeletableFolders).toBeNull();
    expect(await gated({ agentDeletableFolders: "/mnt/scratch\n/var/tmp/x" }, true)).toBe(200);
    expect(getAppSettings().agentDeletableFolders).toBe("/mnt/scratch\n/var/tmp/x");
    expect(await gated({ agentDeletableFolders: "/mnt/scratch" })).toBe(200);
    expect(await gated({ agentDeletableFolders: null })).toBe(200);
    expect(getAppSettings().agentDeletableFolders).toBeNull();
  });

  test("entries that would swallow too much are refused at save, signed or not", async () => {
    for (const bad of ["/", homedir(), dirname(homedir()), "srv/offload", "/srv/a/../..", "/srv/ok\n/"]) {
      expect(await gated({ agentDeletableFolders: bad }, true)).toBe(400);
    }
    expect(getAppSettings().agentDeletableFolders).toBeNull();
  });
});

/** @covers PERSON-SIG-13 */
describe("letting agents start their own jobs is the person's", () => {
  let key: import("node:crypto").KeyObject;
  beforeEach(async () => { key = (await enrollTestKey()).privateKey; updateAppSettings({ scheduledDelivery: null }); });
  afterEach(() => { clearTestKey(); updateAppSettings({ scheduledDelivery: null }); });

  async function gated(scheduledDelivery: string | null, signed = false): Promise<number> {
    const req = await personRequest("PUT", "/api/app-settings", { body: { scheduledDelivery }, headers: INTERFACE_MARK, ...(signed ? { key } : {}) });
    return (await router(req, new URL(req.url), "/api/app-settings", "PUT"))!.status;
  }
  const stored = () => getAppSettings().scheduledDelivery;
  const OWNER = { owner: { channel: "c", chat: "room", thread: "" } };
  const AUTO = JSON.stringify({ ...OWNER, agentJobs: "auto" });

  test("ask to auto unsigned is 403 and keeps the setting, from nothing, from ask and hidden among other changes; signed passes", async () => {
    for (const before of [null, JSON.stringify(OWNER), JSON.stringify({ ...OWNER, agentJobs: "ask" }), "not json"]) {
      updateAppSettings({ scheduledDelivery: before });
      // The last one repeats the key: the parser takes the second, and so does the guard.
      for (const after of [AUTO, '{"agentJobs":"auto"}', '{"agentJobs":"ask","agentJobs":"auto"}']) expect(await gated(after)).toBe(403);
      expect(stored()).toBe(before);
    }
    expect(await gated(AUTO, true)).toBe(200);
    expect(stored()).toBe(AUTO);
  });

  test("a text SQLite would read back as `auto` is 400: byte-swapped behind U+FFFE, or a lone surrogate", async () => {
    const reversed = "\uFFFE" + Array.from('{"agentJobs":"auto"}', (c) => String.fromCharCode(c.charCodeAt(0) << 8)).join("");
    for (const hidden of [reversed, '{"agentJobs":"auto","x":"\ud800""}']) expect([await gated(hidden), stored()]).toEqual([400, null]);
  });

  test("what is stored is the JSON that was judged: anything but an object is 400", async () => {
    for (const bad of ["not json", "[1]", '"auto"', "7"]) expect(await gated(bad)).toBe(400);
    expect(await gated('{ "agentJobs": "ask", "agentJobs": "ask" }')).toBe(200);
    expect(stored()).toBe('{"agentJobs":"ask"}');
  });

  test("auto to ask, clearing, and every other change of the JSON stay open", async () => {
    expect(await gated(JSON.stringify(OWNER))).toBe(200);
    expect(await gated(JSON.stringify({ ...OWNER, agentJobs: "ask", digest: { hours: [9] } }))).toBe(200);
    for (const after of [JSON.stringify({ ...OWNER, agentJobs: "ask" }), JSON.stringify(OWNER), null]) {
      updateAppSettings({ scheduledDelivery: AUTO });
      expect(await gated(JSON.stringify({ agentJobs: "auto", digest: { hours: [9] } }))).toBe(200);
      expect(await gated(after)).toBe(200);
      expect(stored()).toBe(after);
    }
  });
});

