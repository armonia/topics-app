/**
 * The `preview` group of the Rust server against what the Bun files it was
 * translated from did on the same scripted host: every call made to it (notes,
 * processes, card, log lines) must be the same, in the same order. Recorded in
 * `preview.cases.json`, the traces as hashes.
 *
 *   cargo build --no-default-features --features preview   (in native/server-review)
 *   bun test ./native/server-review/parity/preview.test.ts
 *
 * No browser, no preview server: every one of them is scripted.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDriver } from "./preview-driver";
import { recordedCases } from "../../recorded";

let driver: ReturnType<typeof startDriver>;
const root = realpathSync(mkdtempSync(join(tmpdir(), "preview-parity-")));
const recorded = recordedCases(import.meta.path, { root, tmp: tmpdir() });
/** A trace is kept as its hash, with this run's folder by name. */
const hash = (value: unknown) => String(Bun.hash(JSON.stringify(value).replaceAll(root, "{{root}}").replaceAll(tmpdir(), "{{tmp}}")));
beforeAll(() => { driver = startDriver(); });
afterAll(() => { driver?.stop(); rmSync(root, { recursive: true, force: true }); });

async function same(ask: string, inputs: unknown[]): Promise<void> {
  const want = recorded.take<unknown[]>(ask);
  expect(want.length).toBe(inputs.length);
  for (const [i, input] of inputs.entries()) expect({ input, out: await driver.ask(ask, input) }).toEqual({ input, out: want[i] });
}

function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
  return { next, pick, chance: (p: number) => next() < p };
}

const WT = { id: "wt1", absPath: "/w/one", branchName: "topics/x", projectId: "p1", mode: "branch" };
const DEV = { cmd: ["bun", "run", "dev"], deepLinkPath: "/" };
const CONTRACT = { cmd: ["bun", "run", "preview:worktree", "{port}/{port}"], deepLinkPath: "/", deepLinkFile: "/t/{port}.link", readyTimeoutMs: 3000 };
const OWN = "/m/task-shots/mine.png";
const AUTO = "/m/task-previews/abc.png";
const GOOD: Record<string, unknown[]> = {
  worktreeOf: [WT], worktreeOfTopic: [WT], touchesInterface: [true], resolveCommand: [DEV], admitChatPreview: [null],
  spawn: [{ pid: 11 }], runStep: [{ ok: true, tail: "" }], killTree: [null], listenerPid: [11], processCwd: ["/w/one"],
  knownWorktreePaths: [["/w/one"]], protectedPids: [[]], probe: [true], fetchPage: [{ status: 200, body: "<html>app</html>" }],
  readDeepLink: ["/?topic=1"], screenshot: [true], screenshotFailure: [null], blankShot: [false], emptyAppShell: [false],
  currentOutputUrl: [null], currentPreviewImage: [null], needsVisualProof: [false], writeVisualProof: [null], portFree: [true],
};
const CONFIG = { mediaDir: "/m/task-previews", portRange: [3400, 3403] };
const REAL_PATHS = { "/w/link": "/w/one", "/w/one": "/w/one", "/w/two": "/w/two/" };

function scenario(steps: unknown[], answers: Record<string, unknown[]> = {}, more: Record<string, unknown> = {}) {
  return { config: CONFIG, realPaths: REAL_PATHS, ownEvidence: [OWN], load: 0, steps, ...more, answers: { ...GOOD, ...answers } };
}

const bySize = (trace: unknown[]) => trace.map((e) => JSON.stringify(e)).sort();

async function sameRun(setup: any): Promise<any[]> {
  const rust = await driver.ask("manager", setup);
  // Work started beside the run (the kill of an abort, two runs at once, the end
  // of a turn): the calls are the same, their interleaving is not promised.
  const got = setup.abortOn || setup.beside ? bySize(rust) : rust;
  expect({ setup, trace: got, hash: hash(got) }).toEqual({ setup, trace: got, hash: recorded.take(`manager ${hash(setup)}`) });
  return rust;
}
const names = (trace: any[]) => trace.map((e) => e[0]);
const notes = (trace: any[]) => trace.filter((e) => e[0] === "addReviewNote").map((e) => e[1][1] as string);
const said = (trace: any[]) => trace.filter((e) => e[0] === "postChatMessage").map((e) => e[1][1] as string);
const firstRun = (trace: any[]) => trace.slice(0, trace.findIndex((e) => e[0] === "done"));

describe("pure functions", () => {
  test("constants", async () => {
    expect(await driver.ask("constants", null)).toEqual(recorded.take("constants"));
  });

  test("the view of a diff", async () => {
    const files = [
      "client/src/components/Sidebar/A.tsx", "client/src/app/AppSidebar.tsx", "client/src/app/SidebarHeader.css", "client/src/hooks/useSidebarX.ts",
      "client/src/components/Layout/BoardTab.tsx", "client/src/components/Layout/PaneTabBar.tsx", "client/src/components/Layout/titleTab.ts",
      "client/src/ui/shell/TabBar.tsx", "client/src/components/Board/Card.tsx", "client/src/lib/openTaskLink.ts", "client/src/components/Chat/A.tsx",
      "client/src/components/Chat/A.test.tsx", "client/src/components/Board/A.spec.mts", "tests/e2e/a.ts", "README.md", "server/a.ts", "",
      "client/src/components/Board/x.md", "xclient/src/components/Board/x.tsx",
    ];
    const r = random(7);
    const sets = Array.from({ length: 400 }, () => Array.from({ length: Math.floor(r.next() * 7) }, () => r.pick(files)));
    await same("view", [...files.map((f) => [f]), ...sets]);
  });

  test("the kind of a file", async () => {
    await same("kind", [
      "a.png", "a.JPG", "x/y.jpeg", "a.gif", "a.webp", "a.avif", "a.bmp", "a.ico", "a.svg", "a.md", "a.MarkDown", "a.pdf", ".png", "x/.png", "png",
      "a.", "a.b/c", "a.tar.png", "", "/", "a.png/", "è.png", "è.PNG", "a.png?x", "a\\b.png",
    ]);
  });

  test("interface files", async () => {
    await same("interface", [
      "a.tsx", "a.CSS", "client/src/a.ts", "client\\src\\a.ts", "web/a.json", "x/ui/logo.JPEG", "server/a.ts", "a.html", "docs/a.html", "e2e/a.tsx", "test/a.css",
      "a.test.tsx", "a.spec.js", "client/README.md", "", "  ", " a.vue ", "\ufeffa.vue", "public/a.ſvg", "landing/x.webp", "node_modules/x/a.css", "Client/a.TS", "a.tsx\n",
      "client/x.txt", "ui.ts", "tests.css", "xtests/a.css",
    ]);
  });

  test("addresses", async () => {
    await same("url", [
      "http://localhost:3400/", "http://127.0.0.1:3400", "http://0.0.0.0:80", "http://foo.localhost/x", "https://demoapp.example.com/", "http://example.com", "not a url", "",
      "http://[::1]:3400/", "HTTP://LOCALHOST", "http://localhost.", "http://localhost/?", "http://localhost/#", "http://localhost/?a", "http://localhost/#a", "http://127.1/",
      "http://localhost/a/..", "mailto:a@localhost", "file:///", "http://user:p@localhost/", " http://localhost ", "localhost:3400", "http://notlocalhost", "http://.localhost/",
    ]);
  });

  test("placeholder pages", async () => {
    const bodies = [
      "", "  \n", "\ufeff", "\u0085", "Bundle NOT built yet", "run cd client && bun run build", "Cannot GET /x", "cannot find /", "cannot find it", "ERR_CONNECTION_REFUSED",
      "xERR_CONNECTION_REFUSED", "èERR_CONNECTION_REFUSED", "This site can't be reached", "this site can’t be reached", "thiſ site can't be reached", "<html>app</html>",
    ];
    await same("page", [200, 399, 400, 503].flatMap((status) => bodies.map((body) => ({ status, body }))));
  });

  test("the port pool", async () => {
    await same("range", [null, "", "3000-3100", " 3000-3100 ", "3100-3000", "0-10", "1-65535", "1-65536", "a-b", "1-2-3", "-1-2", "5-5", "+5-9", "99999999999-999999999999", "03000-3001", "3000 - 3100"]);
  });

  test("the dry run of the installer", async () => {
    const block = (dir: string) => `WebKit 26.4 (playwright webkit v2272)\n  Install location:    ${dir}\n  Download url:        https://a/x.zip\n  Download fallback 1: https://b/x.zip\n`;
    const other = "FFmpeg (v1)\n  Install location:    /nope\n  Download url:        https://a/f.zip\n";
    await same("dryRun", [
      "", block("/c/webkit-1"), `${other}\n${block("/c/a b ")}`, `${block("/c")} \n\n${other}`, `${other}${block("/c")}`, block("/c").replaceAll("\n", "\r\n"), `\n\n  ${block("/x")}`,
      "WebKit\nInstall location: /x", "WebKit\nDownload url: https://a", "WebKitty\nInstall location: /x\nDownload url: u", block(""),
    ]);
  });
});

describe("the command of a worktree", () => {
  const pkg = (value: unknown) => ({ "package.json": JSON.stringify(value) });
  const cases: Array<{ name: string; files: Record<string, string | null> }> = [
    { name: "empty", files: {} },
    ...["preview:worktree", "preview", "dev", "start", "build"].map((script) => ({ name: script.replace(":", "-"), files: pkg({ scripts: { start: "y", [script]: "x" } }) })),
    { name: "no-candidate", files: pkg({ scripts: { build: "x" } }) },
    { name: "deps", files: pkg({ scripts: { "preview:worktree": "x" }, dependencies: { a: "1" } }) },
    { name: "devdeps-npm", files: { ...pkg({ scripts: { dev: "x" }, devDependencies: { a: "1" } }), "package-lock.json": "{}" } },
    { name: "deps-yarn", files: { ...pkg({ scripts: { dev: "x" }, devDependencies: { a: "1" } }), "yarn.lock": "" } },
    { name: "installed", files: { ...pkg({ scripts: { dev: "x" }, dependencies: { a: "1" } }), node_modules: null } },
    { name: "it's quoted", files: pkg({ scripts: { "preview:worktree": "x" }, dependencies: { a: "1" } }) },
    { name: "blank-script", files: pkg({ scripts: { dev: "  ", start: 3 } }) },
    { name: "odd-shapes", files: pkg({ scripts: { dev: "x" }, dependencies: "ab", devDependencies: [] }) },
    { name: "scripts-text", files: pkg({ scripts: "dev" }) },
    { name: "null", files: { "package.json": "null" } },
    { name: "broken", files: { "package.json": "{" } },
    { name: "bom", files: { "package.json": `\ufeff${JSON.stringify({ scripts: { dev: "x" } })}` } },
  ];
  const envs: Array<Record<string, string>> = [
    {}, { TOPICS_PREVIEW_LOCAL: "1" }, { TOPICS_PREVIEW_LOCAL: "0" }, { TOPICS_PREVIEW_CMD: "  make  serve\t{port} " },
    { TOPICS_PREVIEW_CMD: "x", TOPICS_PREVIEW_PATH: " /a?b " }, { TOPICS_PREVIEW_CMD: " ", TOPICS_PREVIEW_PATH: " " },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const worktree = join(root, "commands", c.name);
      mkdirSync(worktree, { recursive: true });
      for (const [file, text] of Object.entries(c.files)) text === null ? mkdirSync(join(worktree, file)) : writeFileSync(join(worktree, file), text);
      for (const env of envs) {
        for (const runner of [null, "/opt/it's/devremote"]) {
          // What the crate is told about the package manager of the folder, and what Bun answered with it.
          const tools = recorded.take<Record<string, unknown>>(`tools ${c.name}`);
          const rust = await driver.ask("command", { worktree, env, which: { "devremote": runner }, ...tools });
          const expected = recorded.take(`command ${c.name}`);
          expect({ env, runner, out: rust }).toEqual({ env, runner, out: expected });
        }
      }
    });
  }
});

describe("the delivery of a card", () => {
  test("a good shot goes on the card", async () => {
    const trace = await sameRun(scenario([["prepare", "0123456789"], ["prepare", "0123456789"], ["teardown", "0123456789"], ["teardown", "0123456789"]]));
    expect(notes(trace)[0]).toBe("Anteprima: viva e pronta su http://localhost:3400/");
    expect(names(trace).filter((n) => n === "spawn").length).toBe(1);
  });

  const outcomes: Array<[string, Record<string, unknown[]>, RegExp | null]> = [
    ["no worktree", { worktreeOf: [null] }, null],
    ["not a branch", { worktreeOf: [{ ...WT, mode: "reuse" }] }, null],
    ["no command", { resolveCommand: [null] }, null],
    ["an empty command", { resolveCommand: [{ cmd: [], deepLinkPath: "/" }] }, null],
    ["a public address with no preview", { currentOutputUrl: ["https://demo.example.com/x"], resolveCommand: [null] }, /^⚠️ output_url rimosso: puntava a/],
    ["the pool is exhausted", { portFree: [false] }, /nessuna porta libera nel pool 3400-3403/],
    ["the second port", { portFree: [false, true] }, /3401/],
    ["never ready", { probe: [false], spawn: [{ pid: 11, tail: "\u001b[31mred\u001b[0m\n a \n\nb\nc\nd\n" }] }, /non ha risposto su :3400 entro 40s: a ⏎ b ⏎ c ⏎ d/],
    ["dead before it answers", { probe: [false], spawn: [{ pid: 11, diesAt: 1000, tail: "x".repeat(500) }] }, /è uscito prima di rispondere su :3400: …x{400}\./],
    ["somebody else answers", { listenerPid: [99], processCwd: ["/w/two"] }, /risponde un processo che non è di questo worktree/],
    ["a descendant answers", { listenerPid: [99], processCwd: ["/w/link/"] }, /viva e pronta/],
    ["nobody knows who answers", { listenerPid: [{ throw: "lsof" }] }, /viva e pronta/],
    ["the folder is unknown", { listenerPid: [99], processCwd: [{ throw: "lsof" }] }, /non è di questo worktree/],
    ["a server that is not started", { spawn: [{ throw: "ENOENT" }] }, /avvio fallito: `bun run dev` non è partito/],
    ["no media folder", { ensureMediaDir: [{ throw: "EACCES" }] }, /avvio fallito/],
    ["a failed step", { resolveCommand: [{ ...DEV, prepare: [["i", "{port}"], ["never"]], env: { A: "1", PORT: "9" } }], runStep: [{ ok: false, tail: "boom" }] }, /il passo `i 3400` non è riuscito: boom/],
    ["a step that throws", { resolveCommand: [{ ...DEV, prepare: [["i"]], prepareTimeoutMs: 5 }], runStep: [{ throw: "x" }] }, /avvio fallito/],
    ["an announced page", { resolveCommand: [CONTRACT], readDeepLink: [null, "nope", { throw: "x" }, "/?topic=9"] }, /3400\/\?topic=9/],
    ["no relevant page", { resolveCommand: [CONTRACT], readDeepLink: ["!none"] }, /nessuna foto pertinente/],
    ["a page never announced", { resolveCommand: [CONTRACT], readDeepLink: [null] }, /non ha mai annunciato la pagina da fotografare entro 120s/],
    ["never announced, with a page of its own", { resolveCommand: [{ ...CONTRACT, deepLinkPath: "/own" }], readDeepLink: [null] }, /3400\/own/],
    ["a path that is not one", { resolveCommand: [{ ...DEV, deepLinkPath: "own" }] }, /3400\/$/],
    ["a local address of ours", { currentOutputUrl: ["http://localhost:4000/x"], listenerPid: [99] }, /localhost:4000\/x/],
    ["a local address of others", { currentOutputUrl: ["http://localhost:4000/x"], listenerPid: [99], processCwd: ["/w/two"], resolveCommand: [null] }, /^⚠️ output_url rimosso: su/],
    ["a dead local address", { currentOutputUrl: ["http://localhost:4000/x"], probe: [false, true] }, /3400/],
    ["an address that names no page", { currentOutputUrl: ["http://localhost:4000/"], resolveCommand: [CONTRACT] }, /topic=1/],
    ["a placeholder of ours", { fetchPage: [{ status: 503, body: "Bundle not built" }] }, /non allegata\. .* ha risposto 503/],
    ["a placeholder of a person", { currentOutputUrl: ["http://localhost:4000/x"], fetchPage: [{ status: 200, body: "" }] }, /⚠️ nessuna evidenza allegata/],
    ["a retirement that fails", { fetchPage: [{ status: 500, body: "x" }], retirePreview: [{ throw: "db" }] }, /non allegata/],
    ["an unreadable page", { fetchPage: [{ throw: "x" }] }, /viva e pronta/],
    ["no photo", { screenshot: [false] }, /screenshot non catturato\.$/],
    ["no photo, with a reason", { screenshot: [{ throw: "x" }], screenshotFailure: ["no browser"] }, /Motivo: no browser\.$/],
    ["a blank photo", { blankShot: [true] }, /pagina bianca/],
    ["a photo of the empty app", { emptyAppShell: [true] }, /schermata vuota/],
    ["own evidence", { currentPreviewImage: [OWN] }, null],
    ["an older automatic photo", { currentPreviewImage: [AUTO] }, /viva e pronta/],
    ["a picture that cannot be written", { setPreviewImage: [{ throw: "db" }] }, /viva e pronta/],
    ["a card that cannot be read", { currentOutputUrl: [{ throw: "db" }] }, null],
    ["a note that cannot be written", { addReviewNote: [{ throw: "db" }] }, /viva e pronta/],
    ["a kill that fails", { probe: [false], killTree: [{ throw: "x" }], spawn: [{ pid: 11, killThrows: "y" }] }, /entro 40s/],
    ["a process with no pid", { probe: [false], spawn: [{ pid: null }] }, /entro 40s/],
  ];
  for (const [name, answers, expected] of outcomes) {
    test(name, async () => {
      for (const needs of [false, true]) {
        const trace = await sameRun(scenario([["prepare", "task-one-x"], ["prepare", "task-one-x", { explain: true }], ["teardownAll"]], { ...answers, needsVisualProof: [needs] }));
        const first = notes(firstRun(trace));
        if (!needs) expected ? expect(first.join("\n")).toMatch(expected) : expect(first).toEqual([]);
      }
    });
  }

  test("a tail cut inside a surrogate pair reads the same once written out", async () => {
    const setup = scenario([["prepare", "t"]], { probe: [false], spawn: [{ pid: 11, diesAt: 1000, tail: `${"😀".repeat(250)}x` }] });
    expect(notes(await driver.ask("manager", setup))).toEqual(recorded.take("surrogate notes"));
  });

  test("the proof: a reason, a failure, an error, own evidence", async () => {
    const need = { needsVisualProof: [true] };
    expect(notes(await sameRun(scenario([["prepare", "t"]], { ...need, writeVisualProof: [{ failure: "no shot" }] })))[0]).toBe("Prova visiva D20: non scritta. no shot.");
    await sameRun(scenario([["prepare", "t"]], { ...need, writeVisualProof: [{ throw: "disk" }] }));
    await sameRun(scenario([["prepare", "t"]], { ...need, currentPreviewImage: [OWN] }));
    await sameRun(scenario([["prepare", "t"]], { needsVisualProof: [{ throw: "git" }] }));
  });

  /** @covers KANBAN-129: the proof is committed, and the agent's own server can show real data. */
  test("the server of the agent feeds the photo on the card, never the proof", async () => {
    const theirs = "http://localhost:4000/x", ours = "http://localhost:3400/";
    const run = async (answers: Record<string, unknown[]>, times = 1) => {
      const trace: any[] = await driver.ask("manager", scenario(Array.from({ length: times }, () => ["prepare", "t"]), { needsVisualProof: [true], currentOutputUrl: [theirs], listenerPid: [99], ...answers }));
      const asked = (name: string) => trace.filter((e) => e[0] === name).map((e) => e[1]);
      return { proofs: asked("writeVisualProof").map((a) => a[2]), photos: asked("screenshot").map((a) => a[0]), links: asked("setOutputUrl").length, onCard: asked("setPreviewImage").length, spawned: asked("spawn").length };
    };
    const card = { photos: [theirs], links: 0, onCard: 1 };
    expect(await run({})).toEqual({ ...card, proofs: [ours], spawned: 1 });
    expect(await run({ needsVisualProof: [false] })).toEqual({ ...card, proofs: [], spawned: 0 });
    // No preview of ours to photograph: no proof, and the card keeps its photo.
    expect(await run({ resolveCommand: [null] })).toEqual({ ...card, proofs: [null], spawned: 0 });
    expect(await run({ emptyAppShell: [true, false] })).toEqual({ ...card, proofs: [null], spawned: 1 });
    // The card already points at our live preview: that one is used, and nothing else starts.
    const own = await run({ currentOutputUrl: [null, ours] }, 2);
    expect([own.proofs, own.spawned]).toEqual([[ours, ours], 1]);
  });

  test("the wait for the page follows the load of the machine", async () => {
    for (const load of [0.5, 1.337, 3, 9]) await sameRun(scenario([["prepare", "t"]], { resolveCommand: [CONTRACT], readDeepLink: [null] }, { load }));
  });

  test("two boots at once: the defects of Bun, kept", async () => {
    const two = { listenerPid: [null] };
    // Two cards pick the same port, because the used ports are read before the probe.
    const cards = await sameRun(scenario([["both", ["prepare", "t1"], ["prepare", "t2"]]], two, { beside: true }));
    expect(cards.filter((e) => e[0] === "spawn").map((e) => e[1][2].PORT)).toEqual(["3400", "3400"]);
    // One card starts two servers, and closing it closes only the last.
    const card = await sameRun(scenario([["both", ["prepare", "t1"], ["prepare", "t1"]], ["teardownAll"]], two, { beside: true }));
    expect(names(card).filter((n) => n === "spawn").length).toBe(2);
    expect(names(card).filter((n) => n === "killTree").length).toBe(1);
  });

  test("a dead server is replaced", async () => {
    const trace = await sameRun(scenario([["prepare", "t"], ["advance", 100], ["prepare", "t"]], { spawn: [{ pid: 11, diesAt: 50 }, { pid: 12 }], listenerPid: [11, 12] }));
    expect(names(trace).filter((n) => n === "spawn").length).toBe(2);
  });

  for (const on of [["runStep", 1], ["spawn", 1], ["probe", 2], ["listenerPid", 1], ["readDeepLink", 2], ["fetchPage", 1], ["screenshot", 1], ["portFree", 1], ["currentOutputUrl", 1]]) {
    test(`an abort at ${on.join(" ")} kills the server of its run`, async () => {
      const trace = await sameRun(scenario([["prepare", "t", { signal: true }], ["settled"], ["prepare", "t"]], {
        resolveCommand: [{ ...CONTRACT, prepare: [["i"]] }], probe: [false, false, true], readDeepLink: [null, null, "/x"], needsVisualProof: [true],
      }, { abortOn: on }));
      const until = names(trace.slice(0, trace.findIndex((e) => e[0] === "done" && e[1][0] === "settled")));
      expect(until.filter((n) => n === "killTree").length).toBe(until.filter((n) => n === "spawn").length);
      expect(until).not.toContain("writeVisualProof");
    });
  }
});

describe("the preview of a chat", () => {
  const outcomes: Array<[string, Record<string, unknown[]>, RegExp | null, RegExp | null]> = [
    ["a good one", {}, /viva su http:\/\/localhost:3400\/$/, /viva su/],
    ["no worktree", { worktreeOfTopic: [null] }, /non disponibile/, null],
    ["no interface files", { touchesInterface: [false] }, /viva su/, null],
    ["the diff cannot be read", { touchesInterface: [{ throw: "git" }] }, /viva su/, null],
    ["no command", { resolveCommand: [null] }, /nessun comando/, null],
    ["not a branch", { worktreeOfTopic: [{ ...WT, mode: "reuse" }] }, /modalità/, null],
    ["never ready", { probe: [false] }, /non ha risposto/, /non ha risposto/],
    ["denied", { admitChatPreview: ["Memoria piena."] }, /non avviata: Memoria piena\.$/, /resta disponibile\.$/],
    ["a placeholder", { fetchPage: [{ status: 404, body: "x" }] }, /ha risposto 404/, /ha risposto 404/],
    ["an empty page", { fetchPage: [{ status: 200, body: " " }] }, /placeholder/, /placeholder/],
    ["no photo", { screenshot: [{ throw: "x" }] }, /non catturato/, /non catturato/],
    ["a blank photo", { blankShot: [true] }, /non catturato/, /non catturato/],
    ["the empty app", { emptyAppShell: [true] }, /non catturato/, /non catturato/],
    ["a chat that cannot be written", { postChatMessage: [{ throw: "db" }] }, /viva su/, /viva su/],
    ["a worktree that cannot be read", { worktreeOfTopic: [{ throw: "db" }] }, null, null],
  ];
  for (const [name, answers, button, auto] of outcomes) {
    test(name, async () => {
      for (const [opts, expected] of [[{}, button], [{ auto: true }, auto]] as const) {
        const trace = await sameRun(scenario([["chat", "c-1_2.345678901234567", opts], ["chat", "c-1_2.345678901234567", opts]], answers));
        const first = said(firstRun(trace));
        expected ? expect(first.join("\n")).toMatch(expected) : expect(first).toEqual([]);
      }
    });
  }

  test("the cap: a turn waits, the button closes the oldest", async () => {
    const auto = { auto: true };
    const trace = await sameRun(scenario([["chat", "a", auto], ["chat", "b", auto], ["chat", "c", auto], ["chat", "c"], ["prepare", "t"], ["chat", "d"], ["sweep"], ["teardownAll"]], { listenerPid: [null] }));
    expect(trace.filter((e) => e[0] === "done")[3][3].map((c: string[]) => c[0])).toEqual(["b", "c"]);
  });

  test("a refusal is told once per reason", async () => {
    const auto = { auto: true };
    // The server is dead at once, so every turn asks for admission again.
    const trace = await sameRun(scenario(Array(5).fill(["chat", "a", auto]), { admitChatPreview: ["one", "one", "two", "two", "one"] }));
    expect(said(trace).length).toBe(3);
  });

  test("the idle clock, restarted by a turn and stopped by a teardown", async () => {
    const config = { ...CONFIG, chatIdleMs: 300 };
    const trace = await sameRun(scenario([["chat", "a"], ["wait", 180], ["turn", "a"], ["turn", "zz"], ["wait", 180], ["wait", 300]], {}, { config }));
    expect(trace.filter((e) => e[0] === "done").map((e) => e[3].length)).toEqual([1, 1, 1, 1, 1, 0]);
    await sameRun(scenario([["chat", "a"], ["teardown", recorded.take("chatSourceId a")], ["wait", 400]], {}, { config }));
  });

  test("the wiring of the routes, before and after the manager is born", async () => {
    const steps = [["button", "a"], ["turnEnd", "a", false], ["turnEnd", "b", true], ["wait", 50]];
    expect((await sameRun(scenario(steps, {}, { beside: true }))).at(-1)[3].length).toBe(2);
    expect(names(await sameRun(scenario(steps, {}, { lateManager: true })))).toEqual(["done", "done", "done", "done"]);
    // Bun reaches the process table of the server here, so only the Rust side runs.
    const trace = await driver.ask("manager", scenario([["button", "a"], ["button", "b"], ["stopPreview", "a"], ["wait", 5], ["stopTopic", "b"], ["wait", 5]]));
    expect(trace.filter((e: any[]) => e[0] === "stopTopicCommandProcesses")).toEqual([["stopTopicCommandProcesses", ["b"]]]);
    expect(trace.at(-1)[3]).toEqual([]);
  });
});

describe("the sweep at boot", () => {
  const cases: Array<[string, Record<string, unknown[]>, number[]]> = [
    ["orphans only", { listenerPid: [null, 5, 6, 7], processCwd: ["/w/link", "/elsewhere", "/w/one/"] }, [3401, 3403]],
    ["claimed pids", { listenerPid: [5, 6, 7, 8], protectedPids: [[5, 7]] }, [3401, 3403]],
    ["the registry fails", { protectedPids: [{ throw: "x" }], listenerPid: [5, null] }, [3400]],
    ["no worktree", { knownWorktreePaths: [[]] }, []],
    ["worktrees unknown", { knownWorktreePaths: [{ throw: "x" }] }, []],
    ["errors on the way", { listenerPid: [{ throw: "x" }, 0, 5, 6], processCwd: [{ throw: "x" }, "/w/one"], killTree: [{ throw: "x" }] }, []],
  ];
  for (const [name, answers, freed] of cases) {
    test(name, async () => {
      expect((await sameRun(scenario([["sweep"]], answers))).at(-1)[2]).toEqual(freed);
    });
  }
  test("a live preview is not an orphan", async () => {
    expect((await sameRun(scenario([["prepare", "t"], ["sweep"]]))).at(-1)[2]).toEqual([3401, 3402, 3403]);
  });
});

test("4000 random runs", async () => {
  const wrong = { throw: "random" };
  const pools: Record<string, unknown[]> = {
    worktreeOf: [WT, WT, WT, WT, WT, null, { ...WT, mode: "reuse" }, { ...WT, absPath: "/w/two" }, { ...WT, absPath: "" }, wrong],
    worktreeOfTopic: [WT, WT, WT, { ...WT, absPath: "/w/link/" }, null, wrong],
    touchesInterface: [true, true, true, false, wrong],
    resolveCommand: [DEV, DEV, CONTRACT, CONTRACT, { ...DEV, prepare: [["a", "{port}"], ["b"]], env: { HOST: "h" } }, { ...DEV, deepLinkPath: "/own" }, { ...CONTRACT, deepLinkPath: "" }, { ...DEV, readyTimeoutMs: 1499 }, null, wrong],
    admitChatPreview: [null, null, null, "", "full", wrong],
    spawn: [{ pid: 11 }, { pid: 11 }, { pid: 12, tail: "a\nb" }, { pid: 11, diesAt: 700 }, { pid: 11, diesAt: 9000, tail: " " }, { pid: null }, { pid: 0, killThrows: "k" }, wrong],
    runStep: [{ ok: true, tail: "" }, { ok: true, tail: "" }, { ok: false, tail: "bad\u001b[0m" }, wrong],
    killTree: [null, null, null, wrong], listenerPid: [11, 11, 12, null, 99, 0, wrong], processCwd: ["/w/one", "/w/link", "/w/two", "/", "", null, wrong],
    knownWorktreePaths: [["/w/one", "/w/two"], ["/w/link/"], [], wrong], protectedPids: [[], [11], [99, 12], wrong],
    probe: [true, true, true, false, wrong], fetchPage: [{ status: 200, body: "ok" }, { status: 200, body: "ok" }, { status: 503, body: "x" }, { status: 200, body: "cannot get /" }, null, wrong],
    readDeepLink: ["/?t=1", "/?t=1", null, "x", "!none", "", wrong], screenshot: [true, true, true, false, wrong], screenshotFailure: [null, "", "why"],
    blankShot: [false, false, false, true, wrong], emptyAppShell: [false, false, false, true, wrong],
    currentOutputUrl: [null, null, "", "http://localhost:3400/", "http://localhost:3400/?t=1", "http://localhost:4000/a", "https://localhost/", "https://x.example.com/", "junk", wrong],
    currentPreviewImage: [null, null, AUTO, OWN, "", wrong], needsVisualProof: [false, true, wrong], writeVisualProof: [null, { failure: "f" }, wrong], portFree: [true, true, false],
    setOutputUrl: [null, null, null, null, wrong], setPreviewImage: [null, null, wrong], retirePreview: [null, null, wrong], addReviewNote: [null, null, null, null, wrong],
    registerProcess: [null, wrong], unregisterProcess: [null, wrong], postChatMessage: [null, null, wrong], ensureMediaDir: [null, null, null, null, null, wrong],
  };
  const r = random(20261224);
  const seen = new Set<string>();
  for (let i = 0; i < 4000; i++) {
    const answers = Object.fromEntries(Object.entries(pools).map(([name, pool]) => [name, Array.from({ length: 1 + Math.floor(r.next() * 4) }, () => (r.chance(0.5) ? pool[0] : r.pick(pool)))]));
    const steps = Array.from({ length: 1 + Math.floor(r.next() * 5) }, () => r.pick<() => unknown[]>([
      () => ["prepare", r.pick(["task-aaaa-1", "t2"]), { explain: r.chance(0.2) }], () => ["prepare", "task-aaaa-1", {}],
      () => ["chat", r.pick(["c1", "c2", "c3"]), { auto: r.chance(0.5) }], () => ["teardown", r.pick(["t2", "chat:c1", "nobody"])],
      () => ["sweep"], () => ["advance", r.pick([600, 10_000])], () => ["teardownAll"], () => ["turn", "c1"],
    ])());
    const trace = await sameRun(scenario(steps, answers, { load: r.pick([0, 0, 1.7]) }));
    for (const e of trace) if (["addReviewNote", "postChatMessage", "log"].includes(e[0])) seen.add(String(e[0] === "log" ? e[1] : e[1][1]).replace(/\d+/g, "N").slice(0, 60));
  }
  // The runs reach most of what the code can say, not one corner of it.
  expect(seen.size).toBeGreaterThan(60);
}, 240_000);

describe("the capture browser", () => {
  const run = async (steps: unknown[], answers: Record<string, unknown[]> = {}, more: Record<string, unknown> = {}) => {
    const setup = { steps, answers, ...more };
    const rust = await driver.ask("browser", setup);
    expect({ setup, trace: rust, hash: hash(rust) }).toEqual({ setup, trace: rust, hash: recorded.take(`browser ${hash(setup)}`) });
    return rust as any[];
  };
  const SHOT = ["shot", "http://localhost:3400/", "/o.png", 1440];
  test("one WebKit for the captures of a delivery, closed once idle", async () => {
    const trace = await run([SHOT, ["shell", "http://localhost:3400/"], ["wait", 200], SHOT, ["close"]], { innerText: ["x Welcome to Topics y"] }, { idleMs: 100 });
    expect(names(trace).filter((n) => n === "launch").length).toBe(2);
    expect(names(trace).filter((n) => n === "close").length).toBe(2);
  });
  test("jpeg, and addresses that are not http", async () => {
    await run([[...SHOT, 70], [...SHOT, 41], ["shot", "file:///etc/hosts", "/o", 5], ["shot", "nope", "/o", 5], ["shell", "about:blank"], SHOT]);
  });
  test("failures leave one line, and the context is closed", async () => {
    for (const name of ["load", "launch", "newContext", "newPage", "goto", "screenshot"]) {
      const trace = await run([SHOT, SHOT, ["shell", "http://localhost/"]], { [name]: [{ throw: `first ${"é".repeat(400)}\nsecond` }, null] });
      expect(trace.find((e) => e[0] === "done")[2]).toBe(false);
    }
    await run([SHOT, ["close"]], { closeContext: [{ throw: "x" }], close: [{ throw: "y" }] });
    await run([["shell", "http://localhost/"]], { innerText: [{ throw: "x" }] });
  });
  test("a missing browser is downloaded once", async () => {
    const gone = { throw: "Executable doesn't exist at /x\nplaywright install" };
    expect(names(await run([SHOT, SHOT], { launch: [gone, null], install: [0] })).filter((n) => n === "install").length).toBe(1);
    await run([SHOT, SHOT, SHOT], { launch: [gone], install: [0] });
    await run([SHOT, SHOT], { launch: [gone], install: [7] });
    await run([SHOT, SHOT], { launch: [gone], install: [{ throw: "disk full" }] });
    await run([SHOT, SHOT], { load: [{ throw: "playwright install" }, null] });
    await run([SHOT, SHOT], { launch: [{ throw: "other" }, gone, null], install: [0] });
  });
  test("a browser that crashed is launched again, and never closed twice", async () => {
    await run([SHOT, ["crash", 1], SHOT, ["crash", 2], ["wait", 150], ["close"]], {}, { idleMs: 60 });
  });
  test("two captures at once share the launch", async () => {
    const setup = { steps: [["both", SHOT, SHOT], ["close"]], answers: {} };
    const rust = await driver.ask("browser", setup);
    expect(hash(bySize(rust))).toBe(recorded.take("two captures"));
    expect(names(rust).filter((n) => n === "launch").length).toBe(1);
  });
});

describe("the installer", () => {
  const dir = join(root, "engine", "webkit-1");
  const dry = { code: 0, out: `WebKit 1\n  Install location: ${dir}\n  Download url: https://a/x.zip\n  Download fallback 1: https://b/x.zip\n` };
  const cases: Array<[string, unknown[], number]> = [
    ["the stock one works", [{ code: 0 }], 0],
    ["it hangs", [{ code: 124, timedOut: true }, dry, { code: 0 }, { code: 0 }], 0],
    ["the first address fails", [{ code: 1 }, dry, { code: 22 }, { code: 0 }, { code: 0 }], 0],
    ["no address works", [{ code: 1 }, dry, { code: 22 }], 1],
    ["no plan", [{ code: 3 }, { code: 0, out: "x" }], 1],
    ["the zip does not open", [{ code: 1 }, dry, { code: 0 }, { code: 9 }], 9],
  ];
  const settle = (trace: any[]) => JSON.parse(JSON.stringify(trace).replaceAll(/"[^"]*pw-webkit-[^"/\\]+/g, '"<scratch>'));
  for (const [name, run, code] of cases) {
    test(name, async () => {
      // `out` and `timedOut` are always there in Bun.
      const setup = { playwright: ["npx", "-y", "playwright@1"], answers: { run: run.map((r) => ({ out: "", timedOut: false, ...(r as object) })) } };
      rmSync(join(root, "engine"), { recursive: true, force: true });
      mkdirSync(join(dir, "__dirlock"), { recursive: true });
      writeFileSync(join(dir, "old"), "");
      const trace: any[] = settle(await driver.ask("install", setup));
      const left = ["__dirlock", "old", "INSTALLATION_COMPLETE"].map((f) => existsSync(join(dir, f)));
      expect({ trace, hash: hash(trace), left }).toEqual({ trace, ...recorded.take<{ hash: string; left: boolean[] }>(`install ${name}`) });
      expect(trace.at(-1)![1]).toBe(code);
    });
  }
  test("a folder that cannot be written is an error", async () => {
    writeFileSync(join(root, "file"), "");
    const out = `WebKit 1\nInstall location: ${join(root, "file", "x")}\nDownload url: https://a\n`;
    const setup = { playwright: ["npx"], answers: { run: [{ code: 1, out: "" }, { code: 0, out }, { code: 0, out: "" }] } };
    expect(hash(settle(await driver.ask("install", setup)))).toBe(recorded.take("install unwritable"));
  });

  test.skipIf(process.platform === "win32")("real processes with a deadline", async () => {
    for (const argv of [["echo", "hi"], ["sh", "-c", "seq 1 50000"], ["sh", "-c", "echo x; echo e >&2; exit 3"], ["no-such-tool-here"], ["sh", "-c", "kill -9 $$"], ["sh", "-c", "sleep 5 & sleep 5"], ["sh", "-c", "echo x; sleep 1 & exit 0"]]) {
      expect({ argv, out: await driver.ask("bounded", { argv, timeoutMs: 400 }) }).toEqual({ argv, out: recorded.take(`bounded ${argv.join(" ")}`) });
    }
  }, 20_000);
});

test("the files a worktree changed", async () => {
  const repo = join(root, "repo");
  mkdirSync(join(repo, "client"), { recursive: true });
  const git = (...args: string[]) => {
    const done = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { env: { ...process.env }, cwd: repo });
    if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  };
  const check = async (cwd = repo, mainRef = "main") => {
    const want = recorded.take<unknown[]>(`changed ${cwd.slice(root.length)} ${mainRef}`);
    expect(await driver.ask("changed", { cwd, mainRef })).toEqual(want);
    return want[0] as string[];
  };
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.ts"), "1");
  git("add", ".");
  git("commit", "-qm", "one");
  expect(await check()).toEqual([]);
  git("checkout", "-qb", "work");
  writeFileSync(join(repo, "a.ts"), "2");
  git("commit", "-qam", "two");
  await check();
  writeFileSync(join(repo, "client", "è b.css"), "");
  writeFileSync(join(repo, "staged.tsx"), "");
  git("add", "staged.tsx");
  expect((await check()).length).toBe(3);
  await check(repo, "no-such-branch");
  await check(root);
});
