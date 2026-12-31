/**
 * MACHINE-20: machines declare what they have, work declares what it needs.
 * Each case enters through the real entry point: the dispatcher's tick (the
 * overflow harness), the schedule engine's tick, the jobs service, the
 * pre-switch route, and the migration file run against a synthetic DB.
 *
 * @covers MACHINE-20
 */
import { describe, expect, it, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { harness, PC, settleTwoRounds } from "./task-dispatcher-overflow.harness";
import { capabilitiesFromWire, capabilityWaitReason, hasPlaywrightBrowsers, localCapabilities, parseRequires, presentSecretNames, type MachineCapabilities } from "./machine-capabilities";

const LINUX: MachineCapabilities = { os: "linux", tools: ["git"], secrets: [] };
const MACOS: MachineCapabilities = { os: "macos", tools: ["git", "launchctl"], secrets: ["GH_TOKEN"] };
const WINDOWS: MachineCapabilities = { os: "windows", tools: ["git"], secrets: [] };

/** A card's text and its declared needs, written through the service like the API does. */
function card(h: ReturnType<typeof harness>, id: string, text: string, requires?: string[] | null) {
  h.seed(id);
  h.db.run("UPDATE tasks SET text = ?, description = NULL WHERE id = ?", [text, id]);
  if (requires !== undefined) h.svc.update({ taskId: id, actor: "human", by: "owner", patch: { requires } });
}

describe("a card that needs macOS on a Linux primary", () => {
  it("waits with «serve macOS: aspetta il Mac» while the Mac is off, and starts there when it comes back", async () => {
    const opts = { floor: false, localCaps: LINUX, pcCaps: MACOS, pcOnline: false };
    const h = harness(opts);
    card(h, "needs-mac", "rinnova il plist dell'agente", ["os:macos"]);
    await settleTwoRounds(h);

    expect(h.task("needs-mac").status).toBe("todo");
    expect(h.task("needs-mac").dispatchError).toBe("serve macOS: aspetta il Mac");
    expect(h.turns).toEqual([]);
    expect(h.created).toEqual([]);

    // The Mac is back as a node: the card goes there, never to the cloud (Linux).
    opts.pcOnline = true;
    await settleTwoRounds(h);
    expect(h.created.map((c) => c.originTaskId)).toEqual(["needs-mac"]);
    expect(h.task("needs-mac").machineId).toBe(PC);
    expect(h.turns).toEqual([]);
  });

  it("an undeclared card on the same server starts here as before", async () => {
    const h = harness({ floor: false, localCaps: LINUX, pcCaps: MACOS, pcOnline: false, cloudOnline: false });
    card(h, "free", "aggiorna il README");
    await settleTwoRounds(h);
    expect(h.turns.length).toBe(1);
  });
});

describe("a tool outside the closed list, declared by the machine", () => {
  // A launchd-style PATH that finds none of the tools: the declaration alone has to carry them.
  const noPath = () => null;
  const needs = ["os:macos", "tool:example-cli", "tool:other-cli"];

  it("TOPICS_DECLARED_TOOLS naming it: the card that requires it starts on this machine", async () => {
    const localCaps = localCapabilities({ platform: "darwin", which: noPath, declared: "example-cli, other-cli" });
    expect(localCaps.tools).toEqual(["example-cli", "other-cli"]);
    const h = harness({ floor: false, localCaps, pcCaps: WINDOWS, cloudOnline: false });
    card(h, "custom-tools", "usa gli strumenti dichiarati", needs);
    await settleTwoRounds(h);
    expect(h.task("custom-tools").dispatchError ?? null).toBeNull();
    expect(h.turns.length).toBe(1);
  });

  it("without the declaration: the card waits, and the reason names the tools", async () => {
    const localCaps = localCapabilities({ platform: "darwin", which: noPath, declared: undefined });
    const h = harness({ floor: false, localCaps, pcCaps: WINDOWS, cloudOnline: false });
    card(h, "custom-tools", "usa gli strumenti dichiarati", needs);
    await settleTwoRounds(h);
    expect(h.turns).toEqual([]);
    expect(h.task("custom-tools").status).toBe("todo");
    expect(h.task("custom-tools").dispatchError).toContain("lo strumento example-cli, lo strumento other-cli");
  });

  it("an invalid name in the declaration is ignored, a valid one kept", () => {
    expect(localCapabilities({ platform: "linux", which: noPath, declared: "Bad Name,../x,example-cli" }).tools).toEqual(["example-cli"]);
  });

  it("a node reports the declared tool on the wire and the report keeps it", () => {
    const caps = localCapabilities({ platform: "linux", which: noPath, declared: "example-cli" });
    expect(capabilitiesFromWire(JSON.parse(JSON.stringify(caps)))?.tools).toEqual(["example-cli"]);
  });
});

describe("the card bar: a declared list replaces the text rule", () => {
  it("a card citing two folders as an example, declared, takes the node's free seat", async () => {
    const h = harness({ floor: false, localCaps: MACOS, pcCaps: WINDOWS, cloudOnline: false });
    card(h, "two-folders", "come esempio, cartelle come ~/Documents e /Users/someone/Downloads nel testo dell'help", []);
    await settleTwoRounds(h);
    expect(h.created.map((c) => c.originTaskId)).toEqual(["two-folders"]);
    expect(h.turns).toEqual([]);
  });

  it("an UNDECLARED card citing two folders as an example is judged by the classifier and takes the node's free seat", async () => {
    const h = harness({ localCaps: MACOS, pcCaps: WINDOWS, cloudOnline: false, localFilesVerdict: () => false });
    card(h, "two-folders-undeclared", "bug: lo spostamento di una cartella, esempio ~/Documents e /Users/someone/Downloads");
    await settleTwoRounds(h);
    await settleTwoRounds(h);
    expect(h.created.map((c) => c.originTaskId)).toEqual(["two-folders-undeclared"]);
    expect(h.svc.get("two-folders-undeclared")!.task.requires).toEqual([]);
  });

  it("an undeclared card the classifier says must touch this machine's files stays here, pinned, with one line", async () => {
    const h = harness({ localCaps: MACOS, pcCaps: WINDOWS, cloudOnline: false, localFilesVerdict: () => true });
    card(h, "env-file", "aggiorna ~/.config/server/env con il nuovo token");
    await settleTwoRounds(h);
    await settleTwoRounds(h);
    expect(h.created).toEqual([]);
    expect(h.svc.get("env-file")!.task.requires).toEqual(["os:macos"]);
    const lines = h.svc.get("env-file")!.comments.filter((c) => c.content.startsWith("Resta su questa macchina"));
    expect(lines.length).toBe(1);
    expect(lines[0]!.content).toContain("classificatore");
  });

  it("when the classifier does not answer, the text rule holds the card with its line", async () => {
    const h = harness({ localCaps: MACOS, pcCaps: WINDOWS, cloudOnline: false, localFilesVerdict: () => null });
    card(h, "no-verdict", "esempio ~/Documents e /Users/someone/Downloads");
    await settleTwoRounds(h);
    await settleTwoRounds(h);
    expect(h.created).toEqual([]);
    expect(h.svc.get("no-verdict")!.comments.filter((c) => c.content.startsWith("Resta su questa macchina")).length).toBe(1);
  });

  it("a card that must change a LaunchAgents plist stays on the Mac, and no node lacking macOS takes it", async () => {
    const h = harness({ floor: false, localCaps: MACOS, pcCaps: WINDOWS });
    card(h, "plist", "modifica ~/Library/LaunchAgents/com.example.agent.plist", ["os:macos"]);
    await settleTwoRounds(h);
    expect(h.created).toEqual([]);
    expect(h.turns.length).toBe(1);
  });

  it("an undeclared card naming channels.sqlite stays on the Mac and no node takes it", async () => {
    const h = harness({ floor: false, localCaps: MACOS, pcCaps: WINDOWS });
    card(h, "channels-data", "misura i turni senza risposta in channels.sqlite");
    await settleTwoRounds(h);
    expect(h.created).toEqual([]);
    expect(h.turns.length).toBe(1);
  });

  it("an undeclared card naming a LaunchAgents path stays here, with ONE line saying why and how to free it", async () => {
    const h = harness({ floor: false, localCaps: MACOS, pcCaps: WINDOWS, cloudOnline: false });
    card(h, "undeclared-plist", "modifica ~/Library/LaunchAgents/com.example.agent.plist");
    await settleTwoRounds(h);
    await h.tick();
    expect(h.created).toEqual([]);
    const lines = h.svc.get("undeclared-plist")!.comments.filter((c) => c.content.startsWith("Resta su questa macchina"));
    expect(lines.length).toBe(1);
    expect(lines[0]!.content).toContain("~/Library/LaunchAgents/com.example.agent.plist");
    expect(lines[0]!.content).toContain("requires");
  });

  it("a path inside the card's own project repo never holds it", async () => {
    const h = harness({ floor: false, localCaps: MACOS, pcCaps: WINDOWS, cloudOnline: false, repoPath: join(homedir(), "repos", "alpha") });
    card(h, "repo-path", "correggi ~/repos/alpha/server/index.ts e " + join(homedir(), "repos", "alpha", "README.md"));
    await settleTwoRounds(h);
    expect(h.created.map((c) => c.originTaskId)).toEqual(["repo-path"]);
    expect(h.svc.get("repo-path")!.comments.some((c) => c.content.startsWith("Resta su questa macchina"))).toBe(false);
  });
});

describe("requires on the wire", () => {
  test("parseRequires keeps valid tokens sorted and refuses the rest", () => {
    expect(parseRequires(["tool:git", "os:macos", "tool:git"])).toEqual({ ok: true, value: ["os:macos", "tool:git"] });
    expect(parseRequires(null)).toEqual({ ok: true, value: null });
    expect(parseRequires([]).ok).toBe(true);
    expect(parseRequires("os:macos").ok).toBe(false);
    expect(parseRequires(["os:amiga"]).ok).toBe(false);
    expect(parseRequires(["secret:"]).ok).toBe(false);
  });

  test("a capability report from a node drops what is malformed", () => {
    expect(capabilitiesFromWire({ os: "darwin", tools: ["git", "rm -rf /", 3], secrets: ["GH_TOKEN", "bad name"] }))
      .toEqual({ os: "macos", tools: ["git"], secrets: ["GH_TOKEN"] });
    expect(capabilitiesFromWire("nope")).toBeNull();
  });

  test("secret names on macOS are looked up without -w: a value is never read", async () => {
    const calls: string[][] = [];
    const dir = join(import.meta.dir, "__no_state__");
    const names = await presentSecretNames({ stateDir: dir, platform: "darwin", run: async (argv) => { calls.push(argv); return 0; } });
    for (const argv of calls) expect(argv).not.toContain("-w");
    expect(Array.isArray(names)).toBe(true);
  });

  test("the reason names the machine that has it, except for macOS alone", () => {
    expect(capabilityWaitReason(["os:macos"], "Studio")).toBe("serve macOS: aspetta il Mac");
    expect(capabilityWaitReason(["secret:GH_TOKEN"], "Studio")).toBe("serve il segreto GH_TOKEN: aspetta Studio");
  });
});

describe("the tasks.requires migration", () => {
  test("adds a nullable requires column to a tasks table that has data", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, text TEXT NOT NULL)");
    db.run("INSERT INTO tasks (id, text) VALUES ('t1', 'old card')");
    db.run(readFileSync(join(import.meta.dir, "../../runtime/db/migrations/20261204152558-task-requires.sql"), "utf8"));
    const cols = db.query("PRAGMA table_info(tasks)").all() as { name: string; notnull: number; dflt_value: unknown }[];
    const requires = cols.find((c) => c.name === "requires");
    expect(requires).toBeDefined();
    expect(requires!.notnull).toBe(0);
    expect(requires!.dflt_value).toBeNull();
    expect(db.query("SELECT requires FROM tasks WHERE id = 't1'").get()).toEqual({ requires: null });
  });
});

describe("a card whose bar calls gh is not given to a node without it", () => {
  function ghCard(h: ReturnType<typeof harness>, id: string) {
    h.seed(id);
    h.db.run("UPDATE tasks SET text = ?, description = NULL, bar = ? WHERE id = ?", ["report the CI runs", "bun run ci-queue-report --bar && gh run list", id]);
  }

  it("the node lacking tool:gh is skipped, the card stays on this machine", async () => {
    const h = harness({ floor: false, localCaps: MACOS, pcCaps: WINDOWS, cloudOnline: false });
    ghCard(h, "gh-bar");
    await settleTwoRounds(h);
    expect(h.created).toEqual([]);
  });

  it("the same card goes to a node that reports tool:gh", async () => {
    const h = harness({ floor: false, localCaps: MACOS, pcCaps: { ...WINDOWS, tools: ["git", "gh"] }, cloudOnline: false });
    ghCard(h, "gh-bar-ok");
    await settleTwoRounds(h);
    expect(h.created.map((c) => c.originTaskId)).toEqual(["gh-bar-ok"]);
  });
});

describe("Playwright's own browsers, off the PATH", () => {
  it("are reported when the cache holds a Chromium and a WebKit, not one of them", () => {
    const cache = mkdtempSync(join(tmpdir(), "ms-playwright-"));
    const env = { PLAYWRIGHT_BROWSERS_PATH: cache };
    try {
      mkdirSync(join(cache, "chromium_headless_shell-1200"));
      expect(hasPlaywrightBrowsers({ env })).toBe(false);
      mkdirSync(join(cache, "webkit-2200"));
      expect(hasPlaywrightBrowsers({ env })).toBe(true);
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
    expect(localCapabilities({ which: () => null, declared: "", playwrightBrowsers: () => true }).tools).toEqual(["playwright-browsers"]);
  });
});
