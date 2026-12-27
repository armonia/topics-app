/**
 * Group g2 (tool rows, views, text helpers, slash commands, tab links): the same
 * inputs through Bun's functions and through the Rust driver, errors included.
 *
 *   bun test ./parity/g2.test.ts
 *
 * @covers RUSTSRV-01
 */
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { escapeHtml } from "../../../server/lib/escape-html";
import { gitEnv } from "../../../tests/setup/bun-test-preload";
import { redactDeep, redactSecrets } from "../../../server/lib/secret-redaction";
import * as slash from "../../../server/lib/slash-command-source";
import { readCliCommandList } from "../../../server/providers/claude/events";
import { readableErrorText } from "../../../shared/error-text";
import { VIEWS_EN } from "../../../shared/i18n-views-en";
import { VIEWS_IT } from "../../../shared/i18n-views-it";
import * as lean from "../../../shared/lean-tool-call";
import * as media from "../../../shared/media-kind";
import { batchEditUnifiedDiff } from "../../../shared/multi-edit-diff";
import { isPlanFile } from "../../../shared/plan-file";
import * as prompt from "../../../shared/prompt-number";
import { readShell } from "../../../shared/shell-reading";
import { isTranslatableSentence, splitSentences } from "../../../shared/reasoning-sentences";
import * as tab from "../../../shared/tab-link";
import { taskIdFromSegment } from "../../../shared/task-slug";
import { taskToolCall } from "../../../shared/task-tool";
import { knownDetailTypes, parseToolCallDetail } from "../../../shared/tool-call-detail";
import * as detail from "../../../shared/tool-detail";
import { toolResultText } from "../../../shared/tool-result-text";
import * as views from "../../../shared/views";
import * as format from "../../../shared/views-format";
import { rankColumns } from "../../../shared/views-table";
import { groupStepsByDay } from "../../../shared/views-timeline";
import * as util from "../../../shared/views-util";
import { bunSide, startDriver, type Answer } from "./harness";

let driver: ReturnType<typeof startDriver>;
const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-g2-")));

beforeAll(() => {
  driver = startDriver();
}, 600_000);
afterAll(() => {
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

/**
 * A string cut inside a surrogate pair: Rust holds U+FFFD, what UTF-8 makes of
 * the lone half. Inputs must be well formed too: serde refuses a lone surrogate.
 */
function wellFormed(v: unknown): unknown {
  if (typeof v === "string") return v.toWellFormed();
  if (Array.isArray(v)) return v.map(wellFormed);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, wellFormed(x)]));
  return v;
}

let compared = 0;
/** Both sides on the same input; `args` are what the driver receives. */
async function same(fn: string, args: unknown[], run: () => unknown) {
  const expected: Answer = wellFormed(bunSide(run)) as Answer;
  const got = await driver.call(fn, ...args);
  compared++;
  expect({ fn, args, answer: got }).toEqual({ fn, args, answer: expected });
}

/** A function that returns its input when there is nothing to do. */
const byRef = (fn: (v: any) => unknown, input: unknown) => () => {
  const value = fn(input);
  return { same: value === input, value };
};

// Deterministic random inputs.
let seed = 20261224;
const rnd = (n: number) => {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
  return Math.floor((seed / 4294967296) * n);
};
const pick = <T>(list: readonly T[]): T => list[rnd(list.length)]!;
const glue = (fragments: readonly string[], max: number) => Array.from({ length: 1 + rnd(max) }, () => pick(fragments)).join("");
const maybe = <T extends object>(o: T): Partial<T> => Object.fromEntries(Object.entries(o).filter(() => rnd(2))) as Partial<T>;

const ODD = ["", " ", "a", "é", "😀", "\u00a0", "\ufeff", "\u0085", "\u2028", "\n", "\t", "İ", "ß", "ſ", "K"];

describe("escape_html and secret_redaction", () => {
  test("escape", async () => {
    for (const s of ["", `<a href="x">&'y'</a>`, "&amp;", "città 😀 <>"]) await same("escape_html.escapeHtml", [s], () => escapeHtml(s));
  });

  const TOKENS = [
    "sshpass -p ", "sshpass  -p", "--password", "--pass", "--passwd", "=", " ", "'se cret'", '"x y"', "hunter2", "mysql", "mysqldump", "mariadb", " -p", " -u root", "|", ";", "\n",
    "Authorization", "authorization", "AUTHORIZATION", "Authorizatıon", ":", "Bearer ", "bearer ", "Baſic ", "ToKen ", "Digest ", '"', "'", "\\", "git log -p",
    "-----BEGIN RSA PRIVATE KEY-----", "-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----", "MIIEabc", "ghp_" + "a".repeat(36), "github_pat_" + "B".repeat(45), // allow-secret: made-up fragments fed to the redaction parity fuzz
    "sk-ant-" + "c".repeat(24), "sk-" + "d".repeat(40), "xoxb-1234567890-ab", "AKIA" + "Z".repeat(16), "AIza" + "e".repeat(35), "glpat-" + "f".repeat(20), "npm_" + "g".repeat(36), "è", "_", "-", "\u00a0", "\u0085", // allow-secret: made-up fragments fed to the redaction parity fuzz
  ];
  test("redactSecrets on the cases of the Bun test and on random lines", async () => {
    const fixed = ["sshpass -p 'S3gr3ta!' ssh u@h", "curl -H 'Authorization: Bearer abc.def' https://x", "mysql -u root -pSuperSecret db", "mysql -p", "git log -p", "grep -p foo"];
    for (const s of [...fixed, ...Array.from({ length: 4000 }, () => glue(TOKENS, 9))]) await same("secret_redaction.redactSecrets", [s], () => redactSecrets(s));
  }, 60_000);

  test("redactDeep keeps the reference, stops at depth 16, and masks an own `__proto__` key", async () => {
    let deep: unknown = "sshpass -p x";
    for (let i = 0; i < 18; i++) deep = [deep];
    let edge: unknown = "sshpass -p x";
    for (let i = 0; i < 16; i++) edge = { k: edge };
    const cases: unknown[] = [
      "plain", "sshpass -p x", `sshpass -p '[oscurato]'`, 5, null, true, [], {}, deep, edge,
      { a: "ok", b: [1, "--password=x", { c: "Authorization: Basic zzz" }] }, { a: { b: "nothing" } }, { "2": "--pass x", z: 1, "1": "y" },
      JSON.parse('{"__proto__":"--pass secret","a":1}'),
    ];
    for (const c of cases) await same("secret_redaction.redactDeep", [c], byRef(redactDeep, c));
  });
});

describe("slash_command_source", () => {
  const home = join(root, "home");
  const cwd = join(root, "cwd");
  const file = (path: string, body: string) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, body);
  };
  beforeAll(() => {
    file(join(home, ".claude/commands/recap.md"), "two lines");
    file(join(home, ".claude/commands/big.md"), "x".repeat(50) + "😀".repeat(50));
    file(join(home, ".claude/commands/.md"), "no name");
    file(join(home, ".claude/commands/note.txt"), "not a command");
    file(join(home, ".claude/skills/go/SKILL.md"), "---\nname: go\n---\n");
    file(join(home, ".claude/skills/recap/SKILL.md"), "shadowed");
    for (const s of ["off", "on", "zz", "aa", "mm", "b1", "b2"]) file(join(home, `.claude/skills/${s}/SKILL.md`), s);
    file(join(home, "jarvis/skills-marketplace/skills/market/SKILL.md"), "market");
    file(join(cwd, ".claude/commands/local.md"), "of the project");
    file(join(cwd, ".claude/skills/projskill/SKILL.md"), "project");
    file(join(home, ".claude/settings.json"), JSON.stringify({ skillOverrides: { off: "off", on: "on", b: "off" } }));
    file(join(cwd, ".claude/settings.json"), JSON.stringify({ skillOverrides: ["off", "x"] }));
    file(join(cwd, ".claude/settings.local.json"), JSON.stringify({ skillOverrides: { b: "on" } }));
    file(join(root, "secret.md"), "MUST NOT LEAVE");
    symlinkSync(join(root, "secret.md"), join(home, ".claude/commands/sly.md"));
    file(join(root, "real/retro/SKILL.md"), "linked skill");
    symlinkSync(join(root, "real/retro"), join(home, ".claude/skills/retro"));
    mkdirSync(join(root, "real/sneaky"), { recursive: true });
    symlinkSync(join(root, "secret.md"), join(root, "real/sneaky/SKILL.md"));
    symlinkSync(join(root, "real/sneaky"), join(home, ".claude/skills/sneaky"));
    symlinkSync(join(root, "real/retro"), join(home, ".claude/skills/disguised"));
    file(join(root, "hubhome/.agents/skills/hubbed/SKILL.md"), "hub");
    file(join(root, "hubhome/.claude/skills/ignored/SKILL.md"), "ignored");
    file(join(root, "badhome/.claude/settings.json"), "{ not json");
  });

  const NAMES = ["recap", "big", "go", "local", "projskill", "sly", "retro", "sneaky", "disguised", "market", "off", "on", "b", "nothing", "tmp", "opsx:propose", "a_b-c",
    "../etc/passwd", "a/b", "a\\b", "..", ".", "", "1digit", "a b", "a".repeat(128), "a".repeat(129), "é", "recap\n"];

  test("names, folders, sources, listing", async () => {
    for (const n of NAMES) await same("slash.isValidSlashCommandName", [n], () => slash.isValidSlashCommandName(n));
    for (const h of [home, join(root, "hubhome"), join(root, "badhome"), join(root, "none"), home + "/", "relative/../x"]) {
      for (const c of [cwd, root, "rel"]) {
        await same("slash.commandDirs", [h, c], () => slash.commandDirs(h, c));
        await same("slash.listSlashCommandFiles", [h, c], () => slash.listSlashCommandFiles({ home: h, cwd: c }));
        await same("slash.disabledSkillNames", [h, c], () => [...slash.disabledSkillNames(h, c)].sort());
      }
      await same("slash.skillDirs", [h], () => slash.skillDirs(h));
    }
    for (const n of [...NAMES, "hubbed", "ignored"]) {
      for (const h of [home, join(root, "hubhome")]) {
        await same("slash.readSlashCommandSource", [n, h, cwd, null], () => slash.readSlashCommandSource(n, { home: h, cwd }));
      }
    }
    // The limit counts UTF-16 units, the odd one in the middle of a pair.
    for (const max of [0, 10, 51, 52, 1000]) await same("slash.readSlashCommandSource", ["big", home, cwd, max], () => slash.readSlashCommandSource("big", { home, cwd, maxBytes: max }));
  });

  test("the lists of the engines, and whether a name is known", async () => {
    slash.resetCliSlashCommands();
    await driver.call("slash.resetCliSlashCommands");
    const ask = async () => {
      for (const s of ["s1", "s2", "", null]) for (const p of ["claude-code", "acp"]) for (const pr of ["/p", "/q", "", null]) {
        await same("slash.engineCommandsFor", [s, p, pr], () => slash.engineCommandsFor({ sessionKey: s, provider: p, projectPath: pr }));
      }
      for (const n of ["recap", "bundled", "other", "local", "projskill", "go", "off", "x:y", "tmp", "../x"]) {
        for (const c of [cwd, "", null]) for (const k of ["s1", "s9", "", null]) {
          await same("slash.isKnownSlashCommand", [n, home, c, k], () => slash.isKnownSlashCommand(n, { home, cwd: c, cliSessionKey: k }));
        }
      }
    };
    const lines: Array<[string, unknown]> = [
      ["s1", { type: "system", subtype: "commands_changed", cwd: "/p", commands: [{ name: "bundled", description: "d", argumentHint: "h", builtin: true, aliases: ["al", "a b"] }, { name: "exa:x (MCP)" }, { name: "_x" }] }],
      ["s1", { type: "system", subtype: "init", cwd: "/p", slash_commands: ["/bundled", "other", 3] }],
      ["s2", { type: "system", subtype: "init", cwd: "", slash_commands: ["other"] }],
      ["s2", { type: "system", subtype: "init", slash_commands: ["_only"] }],
      ["s2", { type: "assistant" }],
    ];
    await ask();
    for (const [key, line] of lines) {
      slash.recordCliSlashCommands(key, line);
      await driver.call("slash.recordCliSlashCommands", key, line, readCliCommandList(line));
      await ask();
    }
    const acp = [{ name: "plan", description: "" }, { name: "bad name" }];
    for (const [k, c, p, pr] of [["s2", acp, "acp", "/q"], ["s2", [{ name: "plan", description: "new" }], "acp", null], ["s2", [{ name: "plan", description: "" }], "acp", "/q"], ["s2", [], "acp", "/q"]] as const) {
      slash.recordEngineCommands(k, c, { provider: p, projectPath: pr });
      await driver.call("slash.recordEngineCommands", k, c, p, pr);
      await ask();
    }
  }, 60_000);
});

describe("text helpers", () => {
  test("readableErrorText", async () => {
    const parts = ["API ", "429", "401", "403", "500", "529", "418", "12", "4444", ":", " ", "{", "}", "⚠️", "⚠", "\n", "error", "\u00a0", "\ufeff", "\u0085", "١٢٣", "x"];
    const fixed = ['API 429: {"error":1}', "⚠️ API 500: {x}", "API 500: down", "the API 500: {", '  ⚠️   API 401: {"a":1}'];
    for (const s of [...fixed, ...Array.from({ length: 1500 }, () => glue(parts, 7))]) await same("error_text.readableErrorText", [s], () => readableErrorText(s));
  });

  test("the words of the views", async () => {
    await same("i18n.it", [], () => Object.entries(VIEWS_IT));
    await same("i18n.en", [], () => Object.entries(VIEWS_EN));
  });

  test("media kinds", async () => {
    const parts = [".", "png", "PNG", "jpeg", "jpg", "gif", "webp", "webm", "mp4", "MOV", "m4v", "svg", "ſvg", "avif", "pdf", "?", "#", "v=1", "/", "a", "task-sheets", "Task-Previews", "task-previews", " ", "\n", "é", "\ufeff"];
    const paths = [null, "", "  ", "/x/task-sheets/é.svg", "/x/task-previews/a.png?x", "a.png\n", ...Array.from({ length: 1500 }, () => glue(parts, 8))];
    for (const p of paths) {
      for (const fn of ["isVideoPath", "isImagePath", "isPreviewablePath", "isDeliverySheetPath", "isAutoCapturedPreview"] as const) {
        await same(`media_kind.${fn}`, [p], () => media[fn](p));
      }
    }
  }, 60_000);

  test("sentences are cut where ICU cuts them", async () => {
    const parts = ["Hello", "world", "I check the file", ". ", "! ", "? ", "...", "… ", "\n", "\n\n", "\r\n", " ", "e.g. ", "Dr. ", "U.S.A. ", "3.14", "v1.2", "file.ts", "(a). ", '"Yes." ', "“No.” ", "。", "！", "然后我们看看文件", "Η ερώτηση; ", ":", ";", ", ", "- ", "* ", "`code.run()` ", "😀", "1. ", "città", "e\u0301", "\t", "\u00a0", "\u2028", "؟ ", "। "];
    for (const s of ["", "  ", "One two three.Four", "ok.", ...Array.from({ length: 4000 }, () => glue(parts, 14))]) {
      await same("reasoning.splitSentences", [s], () => splitSentences(s));
      for (const part of splitSentences(s).slice(0, 2)) await same("reasoning.isTranslatableSentence", [part], () => isTranslatableSentence(part));
    }
  }, 60_000);

  test("prompt numbers", async () => {
    await same("prompt.machineRowSql", [], () => prompt.MACHINE_ROW_SQL);
    const block = () => pick([{ kind: pick(prompt.MACHINE_ROW_KINDS) }, { kind: "text" }, { kind: 1 }, {}, 7]);
    for (let i = 0; i < 300; i++) {
      const thread = Array.from({ length: rnd(8) }, (_, j) => ({
        id: `m${pick([j, 0])}`,
        role: pick(["user", "user", "assistant"]),
        ...maybe({ content: pick(["hi", prompt.CONTEXT_PREFIX + " x", "", null]), blocks: pick([null, [], [block()], [block(), block()]]) }),
      }));
      if (i % 50 === 0) thread.push({ id: "n", role: "user", blocks: [null] } as never);
      const machine = pick([null, ["m0"], ["m1", "m3"]]);
      await same("prompt.promptNumbers", [thread, machine], () => [...prompt.promptNumbers(thread as never, machine ? new Set(machine) : undefined)]);
      for (const m of thread.slice(-2)) await same("prompt.isPersonPrompt", [m, machine], () => prompt.isPersonPrompt(m as never, machine ? new Set(machine) : undefined));
      await same("prompt.hasMachineMark", [thread[0]?.blocks ?? null], () => prompt.hasMachineMark(thread[0]?.blocks as never));
    }
  }, 60_000);

  test("toolResultText", async () => {
    const block = () => pick<unknown>(["s", "", 3, null, [], { type: "text", text: "t" }, { type: "text", text: "" }, { type: "text" }, { type: "tool_reference", tool_name: "Read" }, { type: "tool_reference" }, { type: "image", source: "AAAA" }, { type: "new", text: "kept" }, { type: "new", text: "" }, { a: 1.5, "3": "x" }]);
    const cases: unknown[] = ["s", null, 5, true, {}, { type: "text", text: "x" }, { type: "text", text: 3 }, [], ...Array.from({ length: 400 }, () => Array.from({ length: rnd(4) }, block))];
    for (const c of cases) await same("result.toolResultText", [c], () => toolResultText(c));
  });
});

describe("lean tool calls", () => {
  const LONG = "x".repeat(600);
  const EMOJI = "a" + "😀".repeat(400);
  const value = (depth: number): unknown =>
    depth > 7 ? LONG : pick<() => unknown>([
      () => "out", () => "", () => LONG, () => EMOJI, () => "y".repeat(512), () => 3.5, () => null, () => true,
      () => [value(depth + 1), value(depth + 1)], () => ({ new_string: value(depth + 1), "2": value(depth + 1) }),
    ])();
  const CUT = `cd /w/app; ${"echo step; ".repeat(60)}git push origin topics/column`;
  const detailOf = () => pick<() => unknown>([
    () => ({ type: "shell", command: pick([CUT, LONG, "ls"]), ...maybe({ description: pick(["", "kept"]), output: LONG }) }),
    () => undefined, () => null, () => "text", () => ["out", LONG],
    () => ({ type: pick(["shell", "plan", "unknown", "read", 3]), ...maybe({ command: value(0), description: "kept", output: pick(["out", "", LONG]), content: pick(["out", ""]), result: "out", text: pick(["out", LONG]), raw: { result: "out", deep: { x: "out" } } }) }),
  ])();
  const callOf = () => ({
    id: pick(["a", "b", "c", 1]),
    name: "Bash",
    ...maybe({
      result: pick(["out", "", LONG, 4]),
      detail: detailOf(),
      args: pick([{ command: LONG, description: "label" }, { description: "label" }, { command: LONG }, {}, null, "s", value(0)]),
      movedOutput: pick([{ detail: { output: 700, content: 3 } }, { result: 5 }, {}, null]),
    }),
  });
  const blockOf = () => pick<() => unknown>([() => ({ kind: "text", text: "hi" }), () => ({ kind: "tool", toolCall: callOf() }), () => ({ toolCall: null }), () => null])();
  const messageOf = () => ({
    id: "m",
    ...maybe({ partial: pick([true, false, 0, 1]), blocks: pick([[], [blockOf()], [blockOf(), blockOf()]]), toolCalls: pick([[], [callOf()], [callOf(), callOf()]]) }),
  });
  const json = (v: unknown) => JSON.parse(JSON.stringify(v));

  test("one tool call", async () => {
    for (let i = 0; i < 700; i++) {
      const tc = json(callOf());
      for (const fn of ["leanToolCall", "stripDetailText", "stripArgsText", "leanToolCallForHistory"] as const) {
        await same(`lean.${fn}`, [tc], byRef(lean[fn] as never, tc));
      }
      await same("lean.toolCallResultText", [tc], () => lean.toolCallResultText(tc) ?? null);
      const needle = pick(["out", LONG]);
      await same("lean.containsSameString", [tc.detail ?? null, needle], () => lean.containsSameString(tc.detail ?? null, needle));
    }
    for (const odd of [null, 5, "s", []]) await same("lean.leanToolCall", [odd], byRef(lean.leanToolCall as never, odd));
  }, 60_000);

  test("lists and messages, wire and disk", async () => {
    for (let i = 0; i < 500; i++) {
      const calls = json(Array.from({ length: rnd(3) }, callOf));
      const blocks = json(rnd(2) ? Array.from({ length: rnd(3) }, blockOf) : calls.map((toolCall: unknown) => ({ toolCall })));
      const msgs = json(Array.from({ length: rnd(3) }, messageOf));
      await same("lean.leanToolCalls", [calls], byRef(lean.leanToolCalls, calls));
      await same("lean.leanBlocks", [blocks], byRef(lean.leanBlocks, blocks));
      await same("lean.leanMessagesForWire", [msgs], byRef(lean.leanMessagesForWire, msgs));
      await same("lean.leanMessagesForHistory", [msgs], byRef(lean.leanMessagesForHistory, msgs));
      if (msgs[0]) await same("lean.leanMessageForWire", [msgs[0]], byRef(lean.leanMessageForWire, msgs[0]));
      // The columns are text: they must match byte for byte.
      await same("lean.toolCallsForDisk", [calls], () => lean.toolCallsForDisk(calls));
      await same("lean.blocksForDisk", [blocks], () => lean.blocksForDisk(blocks));
      await same("lean.toolCallsColumnForRow", [calls, blocks], () => lean.toolCallsColumnForRow(calls, blocks));
    }
    for (const fn of ["toolCallsForDisk", "blocksForDisk"] as const) await same(`lean.${fn}`, [null], () => lean[fn](null));
  }, 60_000);
});

// ── Views ───────────────────────────────────────────────────────────────────

const TEXT = () => pick<unknown>(["Title", "  padded  ", "", "   ", "\ufeffbom\u00a0", "\u0085nel", "x".repeat(500), "😀".repeat(100), "a".repeat(39) + "😀", 5, null, true, ["l"]]);
const PRICE = () => pick<unknown>([184, 184.5, -3, "184 EUR", "184,50 €", "- 12,5", "$ 20", "£3", "free", "1.2.3", "-", "9".repeat(400), "١٢", { amount: "7,5", currency: "chf" }, { amount: 7, note: " n " }, { currency: "x" }, {}, [1], null]);
const LINK = () => pick<unknown>(["https://a.example/x", "HTTP://B.example", "ftp://x", "/rel", "httpſ://x", { url: "https://a.example", label: " L ".repeat(30) }, { url: "no" }, {}, 4, null]);
const IMAGE = () => pick<unknown>(["https://a.example/i.png", "file:///tmp/a%20b.png", "file://localhost/x.png", "file://%E2%82%AC", "file://%zz", "file://%ff", "/uploads/x", "rel.png", "", { src: "/a", caption: "c" }, { url: "/b", alt: "d" }, { src: null, url: "/c" }, ["/d"], null, 3]);
const list = <T>(item: () => T, max: number) => Array.from({ length: rnd(max + 1) }, item);
const METRIC = () => pick<unknown>([null, "x", { ...maybe({ label: pick(["walk", "cost", "Walk", 3]), value: pick([1, 2, 2, 0, "n/a", "", null]), unit: TEXT(), better: pick(["lower", "higher", "best"]) }) }]);
const OPTION = () => pick<unknown>([null, 3, {
  title: pick(["A", "B", "C", TEXT()]),
  ...maybe({ subtitle: TEXT(), price: PRICE(), currency: pick(["usd", "€", 3]), price_note: TEXT(), priceNote: "pn", images: rnd(2) ? list(IMAGE, 3) : list(() => "/i", 16), pros: list(TEXT, 10), cons: list(TEXT, 3), metrics: rnd(5) ? list(METRIC, 4) : list(METRIC, 12), link: LINK(), url: LINK(), recommended: pick([true, false, "yes"]) }),
}]);
const COLUMN = () => pick<unknown>(["Col", "", 3, null, { ...maybe({ label: TEXT(), unit: TEXT(), align: pick(["start", "end", "mid"]), better: pick(["lower", "higher", 1]), format: pick(["duration", "price", "x"]) }) }]);
const CELL = () => pick<unknown>([1, 2, 2, -0, 1.5, "v", "", null, true, "z".repeat(130), {}]);
const ROW = () => pick<unknown>([list(CELL, 4), null, "row", { ...maybe({ cells: list(CELL, 3), note: TEXT(), recommended: pick([true, 1]), link: LINK(), url: LINK() }) }]);
const STEP = () => pick<unknown>([null, "s", {
  title: pick(["go", TEXT()]),
  ...maybe({ day: pick(["Mon", "Tue", "", 2]), time: pick(["8:05", "08.05", "24:00", "7:60", "7h", "  9:30 ", 930, "", "١:٢٠", "1:2:3"]), mode: pick(["bus", "rocket", 3]), detail: TEXT(), duration: TEXT(), price: PRICE(), price_note: "n", deadline: pick([true, "true"]), link: LINK(), alternatives: rnd(2) ? list(() => pick<unknown>([null, { ...maybe({ title: TEXT(), mode: "taxi", detail: TEXT(), duration: TEXT(), price: PRICE(), priceNote: "p" }) }]), 5) : "none" }),
}]);
const SPEC = (): unknown => {
  const head = maybe({ title: TEXT(), subtitle: TEXT(), verdict: TEXT(), footnote: TEXT() });
  const title = rnd(4) ? { title: "T" } : {};
  return pick<() => unknown>([
    () => ({ ...head, ...title, ...(rnd(2) ? { view: "compare" } : {}), options: rnd(8) ? list(OPTION, 5) : "x" }),
    () => ({ ...head, ...title, view: "table", columns: list(COLUMN, pick([3, 3, 10])), rows: rnd(10) ? list(ROW, 4) : list(() => [1], 45) }),
    () => ({ ...head, ...title, view: "timeline", steps: rnd(10) ? list(STEP, 4) : list(() => ({ title: "s" }), 28) }),
    () => pick<unknown>([null, "x", [], {}, { view: "nope" }, { view: 3 }, { view: ["a", null, {}] }, { view: {} }, { view: null, title: "n" }]),
  ])();
};
/** A spec that normalizes, so ranking and parsing get real material. */
const GOOD = () => {
  const metric = () => ({ label: pick(["a", "b"]), value: pick<unknown>([1, 2, 3, "x"]), ...maybe({ better: pick(["lower", "higher"]) }) });
  return pick([
    { view: "compare", title: "t", options: Array.from({ length: 2 + rnd(3) }, () => ({ title: "o", metrics: list(metric, 4) })), extra: 1 },
    { view: "table", title: "t", columns: [{ label: "a", ...maybe({ better: "lower" }) }, { label: "b", better: "higher", z: 1 }], rows: Array.from({ length: 1 + rnd(4) }, () => ({ cells: [pick<unknown>([1, 2, "n", null]), pick([3, 4])] })) },
    { view: "timeline", title: "t", steps: list(() => ({ title: "s", ...maybe({ day: pick(["d1", "d2", ""]) }) }), 5) },
  ]);
};

/** Mostly acceptable specs, so the optional fields are compared on the success side too. */
const RICH = (): unknown => {
  const text = () => pick<unknown>(["ok", "  padded  ", "x".repeat(500), "a".repeat(39) + "😀", "", 5]);
  const head = { title: pick(["T", "t".repeat(200), " \ufeffT "]), ...maybe({ subtitle: text(), verdict: text(), footnote: text() }) };
  const extras = () => maybe({ price: PRICE(), price_note: text(), link: LINK(), url: LINK(), recommended: !rnd(4) });
  return pick<() => unknown>([
    () => ({ ...head, view: "compare", options: Array.from({ length: 2 + rnd(3) }, () => ({ title: pick(["A", "x".repeat(200)]), ...extras(), ...maybe({ subtitle: text(), currency: pick(["usd", "€", "£", "$"]), priceNote: "pn", images: list(IMAGE, rnd(4) ? 3 : 16), pros: list(text, 10), cons: list(text, 3), metrics: list(METRIC, rnd(4) ? 4 : 12) }) })) }),
    () => {
      const columns = Array.from({ length: 1 + rnd(4) }, () => pick<unknown>(["c", { label: text() || "l", ...maybe({ unit: text(), align: pick(["start", "end", "mid"]), better: pick(["lower", "higher", 1]), format: pick(["duration", "price", "x"]) }) }, { label: "n" }]));
      return { ...head, view: "table", columns, rows: Array.from({ length: 1 + rnd(5) }, () => { const cells = Array.from({ length: rnd(columns.length + 1) }, rnd(2) ? CELL : () => rnd(9)); return rnd(3) ? { cells, ...maybe({ note: text(), link: LINK(), recommended: !rnd(5) }) } : cells; }) };
    },
    () => ({ ...head, view: "timeline", steps: Array.from({ length: 1 + rnd(5) }, () => ({ title: "s", ...extras(), ...maybe({ day: pick(["Mon", "Tue", ""]), time: pick(["8:05", "23.59", "", 930]), mode: pick(["bus", "wait", "rocket"]), detail: text(), duration: text(), deadline: pick([true, false]), alternatives: list(() => ({ ...maybe({ title: text(), mode: "taxi", detail: text(), duration: text(), price: PRICE() }) }), 3) }) })) }),
  ])();
};

describe("views", () => {
  const json = (v: unknown) => JSON.parse(JSON.stringify(v ?? null));

  test("normalizeViewSpec: what comes out and what is refused", async () => {
    for (let i = 0; i < 7000; i++) {
      const input = json(i < 4000 ? SPEC() : RICH());
      await same("views.normalizeViewSpec", [input], () => views.normalizeViewSpec(input));
    }
  }, 60_000);

  test("parsing, ranking, grouping, summaries", async () => {
    for (let i = 0; i < 700; i++) {
      const raw = json(pick([GOOD, GOOD, RICH, SPEC])());
      await same("views.parseViewSpec", [raw], () => views.parseViewSpec(raw));
      let norm: views.NormalizeResult;
      try {
        norm = views.normalizeViewSpec(raw);
      } catch {
        continue;
      }
      if (!norm.ok) continue;
      const spec = wellFormed(json(norm.spec)) as any;
      await same("views.viewSummary", [spec], () => views.viewSummary(spec));
      if (spec.view === "compare") {
        await same("views.metricLabelsInOrder", [spec.options], () => views.metricLabelsInOrder(spec.options));
        await same("views.rankMetrics", [spec.options], () => views.rankMetrics(spec.options));
      } else if (spec.view === "table") {
        await same("views.rankColumns", [spec], () => rankColumns(spec));
      } else {
        await same("views.groupStepsByDay", [spec.steps], () => groupStepsByDay(spec.steps));
      }
    }
  }, 60_000);

  test("ids, paths and the small coercions", async () => {
    const id = "0123456789abcdef";
    for (const s of ["", `/v/${id}`, `see /v/${id}.`, `/v/${id}g`, `/v/${id}_`, `/v/${id}é`, `/v/${id}0 /v/${id}`, "/v/ABCDEF0123456789", "/v//v/" + id, "/v/123"]) {
      await same("views.viewIdFromResult", [s], () => views.viewIdFromResult(s));
      await same("views.isViewId", [s], () => views.VIEW_ID_RE.test(s));
    }
    await same("views.viewPath", [id], () => views.viewPath(id));
    for (let i = 0; i < 300; i++) {
      const [t, p, m] = [TEXT(), PRICE(), IMAGE()];
      await same("util.str", [t, 7], () => util.str(t, 7));
      await same("util.parseAmount", [p], () => util.parseAmount(p));
      await same("util.currencyOf", [t], () => util.currencyOf(t));
      await same("util.imageSrc", [m], () => util.imageSrc(m));
    }
  }, 60_000);

  test("every currency code reads as Intl writes it", async () => {
    const L = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    for (const a of L) for (const b of L) for (const c of L) {
      const code = a + b + c;
      for (const locale of ["it", "en"]) {
        await same("format.formatPrice", [1234.5, code, locale], () => format.formatPrice(1234.5, code, locale));
      }
    }
  }, 120_000);

  test("prices, numbers, minutes and cells", async () => {
    const AMOUNTS = [0, 1, -1, 5.5, 12.345, 1.005, 2.675, 0.005, -0.001, 0.0005, 1e-7, 999.995, 9999.999, 999, 1000, 9999, 10000, 123456.789, 1234567.5, 1e21, 1.5e22, 123456789012345680, -3, 59.5, 60, 199, 3600];
    const amounts = [...AMOUNTS, ...Array.from({ length: 300 }, () => (rnd(2_000_000) - 1_000_000) / pick([1, 10, 100, 1000, 8, 3]))];
    for (const n of amounts) {
      for (const locale of ["it", "en"]) {
        for (const code of ["EUR", "usd", "JPY", "BHD", "CLF", "CHF", "XCG", "XXX", "VND", "EU", "E1R", "", "EURO"]) {
          await same("format.formatPrice", [n, code, locale], () => format.formatPrice(n, code, locale));
        }
        for (const col of [{ label: "c" }, { label: "c", unit: "km" }, { label: "c", unit: "" }, { label: "c", format: "duration" }, { label: "c", format: "price" }, { label: "c", format: "price", unit: "GBP" }]) {
          await same("format.cellText", [n, col, locale], () => format.cellText(n, col as never, locale));
          await same("format.cellText", ["v", col, locale], () => format.cellText("v", col as never, locale));
        }
        const price = { amount: n, currency: "EUR", ...maybe({ note: pick(["a bordo", ""]) }) };
        await same("format.formatPriceNote", [price, locale], () => format.formatPriceNote(price, locale));
      }
      await same("format.formatMinutes", [n], () => format.formatMinutes(n));
    }
    await same("format.cellText", [null, { label: "c" }, "it"], () => format.cellText(null, { label: "c" }, "it"));
  }, 120_000);
});

// ── Tool detail ─────────────────────────────────────────────────────────────

describe("tool detail", () => {
  const NAMES = [
    ...detail.TOPICS_BRIDGE_TOOLS, ...detail.TOPICS_BROWSER_TOOLS,
    "Bash", " bash ", "exec_command", "Read", "view", "Edit", "MultiEdit", "str_replace", "Write", "create_file", "Grep", "Glob", "WebSearch", "search", "WebFetch", "TodoWrite", "TaskCreate", "TaskUpdate",
    "ExitPlanMode", "enter_plan_mode", "SendMessage", "ListAgents", "TaskOutput", "TaskStop", "Artifact", "show_view", "mcp__topics__show_view", "AskUserQuestion", "mcp__topics__ask_user_question", "ToolSearch",
    "Task", "Agent", "mcp__topics__spawn_agent", "Monitor", "BashOutput", "KillShell", "NotebookEdit", "Skill", "SlashCommand", "LSP", "wait_for_process", "mcp__x__wait_for_process",
    "mcp__topics__open_browser_pane", "mcp__topics__browser_open", "mcp__topics__phone_test", "mcp__topics__update_goal_steps", "mcp__topics__update_task", "mcp__server__tool__more", "mcp__", "mcp__only", "MCP__Up__Case", "board_review", "Mystery", "", "İ", "\ufeffBash\u00a0",
  ];
  const UUID = "0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0";
  const RESULTS = [
    undefined, "", "out", "{}", "null", "[1]", "not json",
    '{"url":"https://final.example/x","title":"T","contextId":"c1"}', '{"url":"https://a","error":null}', '{"url":""}',
    "Opened browser pane at https://a.example/x (title: A (b) page) \u2014 done [media: /tmp/a b.png]\n[contextId: c9]",
    "Browser context ready at https://a.example", "warning\nOpened browser pane at u [contextId: z]  ", "navigation failed: boom\nBrowser context ready at u",
    "Opened browser pane at u (title: x)\r\nmore", "Opened browser pane at u (title: a) trailing", "say Opened browser pane at u", "Opened browser pane at u (title: )",
    "HTTP 502", "Page: https://p.example\n[media: /m/v.mp4]", "[media: /m/v.mp4]", "Page: x y\n[media: q]",
    `started agentId=${UUID} · model=opus`, `agentId=${UUID} · model=default (no flag)`, `· model=haiku`, "saved at /v/0123456789abcdef ok",
    `created task ${UUID} [todo]: x`,
  ];
  const ARG = () => pick<unknown>(["x", "", "y".repeat(119) + "😀z", "p".repeat(130), 3, 0, null, true, false]);
  const args = () => {
    const keys = ["command", "cmd", "input", "description", "cwd", "run_in_background", "file_path", "filePath", "path", "offset", "limit", "old_string", "old", "new_string", "new", "unified_diff", "content", "pattern", "query", "q", "output_mode", "url", "prompt", "name", "subject", "status", "activeForm", "plan", "text", "to", "summary", "message", "task_id", "taskId", "shell_id", "bash_id", "id", "action", "title", "subagent_type", "model", "agent_type", "persistent", "filter", "notebook_path", "cell_id", "edit_mode", "cell_type", "skill", "args", "slash", "operation", "process_id", "until", "timeout_ms", "reason"];
    const out: Record<string, unknown> = {};
    for (let i = rnd(9); i > 0; i--) out[pick(keys)] = ARG();
    if (!rnd(6)) out.output_mode = pick(["content", "count", "other"]);
    if (!rnd(6)) out.status = pick(["pending", "in_progress", "completed", "deleted", "review"]);
    if (!rnd(5)) out.url = pick(["https://a.example", "https://b.example/p"]);
    if (!rnd(6)) out.edits = pick([[], [{ old_string: "a", new_string: "b\nc" }], [{ old: 1 }], [null], "no"]);
    if (!rnd(6)) out.todos = pick([[], [{ content: "c", status: "weird", activeForm: "doing" }, 4, {}], [null], "no"]);
    if (!rnd(6)) out.questions = pick([[], [{ question: "q?", header: "h", options: [{ label: "a" }, "b", null, 3, {}, ["x", null, 1]] }, {}], [null], [{ options: [null] }], "no"]);
    if (!rnd(6)) out.steps = pick([["one", { content: "two", status: "completed" }, {}], [{ content: "x", status: "blocked" }], [], "no", [null]]);
    if (!rnd(6)) out.ws = pick([{ url: "ws://x" }, {}, "no"]);
    if (!rnd(6)) Object.assign(out, pick([GOOD, RICH])());
    if (!rnd(10)) Object.assign(out, { view: "compare", title: "t", options: [{ title: "a", images: ["file://%zz"] }, { title: "b" }] });
    if (!rnd(6)) out.file_path = pick(["/h/.claude/plans/p.md", "/h/x.md", " C:\\u\\.claude\\plans\\a.MD "]);
    return out;
  };

  test("deriveToolDetail, then what the schema says of it", async () => {
    for (let i = 0; i < 9000; i++) {
      const name = NAMES[i % NAMES.length]!;
      const a = rnd(10) ? JSON.parse(JSON.stringify(args())) : pick([undefined, null, "s", [1], 0]);
      const result = pick(RESULTS);
      const failed = !rnd(8);
      // What belongs to other cards, asked of Bun's own functions.
      const record = a && typeof a === "object" && !Array.isArray(a) ? (a as Record<string, unknown>) : {};
      const deps: Record<string, unknown> = {
        plan: isPlanFile([record.file_path, record.filePath, record.path].find((p): p is string => typeof p === "string" && p !== "") ?? ""),
        card: taskToolCall(name, a ? record : undefined, result || undefined),
      };
      if (Array.isArray(record.edits)) {
        const diff = bunSide(() => batchEditUnifiedDiff(record.edits as never));
        Object.assign(deps, "error" in diff ? { diffError: diff.error } : { diff: diff.ok });
      }
      let made: unknown;
      await same("tool.deriveToolDetail", [deps, name, a, result, failed], () => (made = detail.deriveToolDetail(name, a as never, result, { failed })));
      if (made !== undefined) {
        const value = wellFormed(JSON.parse(JSON.stringify(made)));
        await same("detail.parseToolCallDetail", [value], () => parseToolCallDetail(value));
      }
      if (i % 20 === 0) {
        await same("tool.isGoalStepsTool", [name], () => detail.isGoalStepsTool(name));
        await same("tool.goalStepsAsTodo", [a], () => detail.goalStepsAsTodo(a));
      }
    }
  }, 120_000);

  test("the schema on broken values", async () => {
    await same("detail.knownDetailTypes", [], () => [...knownDetailTypes]);
    const bad = () => pick<unknown>(["s", "", 1, true, null, [], {}, [1], ["a"], { a: 1 }, "content", "spawn_agent", "created", "pending", "list", [{ content: "c", status: "pending" }], [{ index: 1, toolName: "t", status: "x" }], [{ question: "q", options: [1] }], { view: "table", title: "t", columns: [{ label: "l", align: "no" }], rows: [{ cells: [1, "a", null, {}], link: { url: 1 } }] }, { view: "timeline", title: 1, steps: [{ title: "s", mode: "x", alternatives: [{}], price: { amount: "1" } }] }, { args: [], result: 1, more: 1 }]);
    const keys = ["command", "description", "cwd", "output", "exitCode", "background", "filePath", "content", "offset", "limit", "oldString", "query", "toolName", "filePaths", "mode", "url", "items", "actions", "via", "text", "server", "tool", "args", "result", "action", "processId", "shellId", "notebookPath", "skill", "operation", "to", "op", "questions", "view", "viewId", "raw", "extra"];
    for (let i = 0; i < 3000; i++) {
      const value: Record<string, unknown> = { type: rnd(12) ? pick([...knownDetailTypes]) : pick(["new_kind", 3, null]) };
      for (let j = rnd(8); j > 0; j--) value[pick(keys)] = bad();
      await same("detail.parseToolCallDetail", [value], () => parseToolCallDetail(value));
    }
  }, 60_000);
});

// ── Tab links ───────────────────────────────────────────────────────────────

describe("tab links", () => {
  const UUID = "0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0";
  const KEYS = ["abc", UUID, "/Users/x/my.app", "città 😀", "a b+c&d=e%", "~x", "cron", "board", "profile", "nope", ".", "a".repeat(5), "\ufeffbom", "x_-"];
  const SEGMENTS = () => pick([...KEYS.map(tab.encodeTabSegment), "~", "~!!", "~a", "~ab", "~abc=", "~ab==", "~ YWI ", "~_-8", "~77u_eA", "~YQ=a", "%20", "%zz", "%ff", "a%2Fb", `my-title-${UUID}`, "cron", "", "x.y", "é", "~é", "~😀"]);
  /** What `task-slug` (another card) answers for the key these pathnames decode to. */
  const slugs = (pathname: string) => {
    const key = tab.decodeTabSegment(pathname.split("/")[2] ?? "");
    return key ? { [key]: taskIdFromSegment(key) } : {};
  };
  const pathnameOf = () => {
    const kind = pick(["chat", "terminal", "project", "task", "panel", "browser", "file", "diff", "other", "", "toString"]);
    const parts = Array.from({ length: pick([1, 1, 1, 2, 2, 3, 0]) }, SEGMENTS);
    return pick(["/tab/", "/tab/", "/tab/", "/task/", "/topic/", "tab/", "/"]) + [kind, ...parts].join("/") + pick(["", "", "/", "//"]);
  };
  const searchOf = () => pick(["", "?", "?in=abc", "??in=abc", "???in=abc", "in=~L2E&task=t1", "?in=&task=", "?in=~!&task=%zz+a%20b", "?task=1&task=2", "?x&in=%E2%82%AC", "?in"]);

  test("segments", async () => {
    for (const k of [...KEYS, "", "a".repeat(100)]) await same("tab.encodeTabSegment", [k], () => tab.encodeTabSegment(k));
    for (let i = 0; i < 600; i++) {
      const s = SEGMENTS() + pick(["", "", "A", "=", "%41"]);
      await same("tab.decodeTabSegment", [s], () => tab.decodeTabSegment(s));
    }
  });

  test("building and describing", async () => {
    for (let i = 0; i < 1500; i++) {
      const target = {
        kind: pick(["chat", "terminal", "browser", "project", "file", "diff", "panel", "task", "other"]),
        key: pick([...KEYS, ""]),
        ...maybe({ projectPath: pick(KEYS.concat("")), taskId: pick([UUID, "a b&c=~é*", ""]) }),
      } as tab.TabTarget;
      await same("tab.buildTabPath", [target], () => tab.buildTabPath(target));
      await same("tab.describeTabTarget", [target], () => tab.describeTabTarget(target));
    }
  });

  test("reading paths and whole references", async () => {
    for (let i = 0; i < 4000; i++) {
      const [path, search] = [pathnameOf(), searchOf()];
      await same("tab.parseTabPath", [slugs(path), path, search], () => tab.parseTabPath(path, search));
      const ref = pick(["", "http://localhost:3000", "https://u:p@h.example:1", "//other", "tauri://localhost", "  ", "foo:"]) + path + search + pick(["", "#h", "  ", "\n"]);
      let pathname = "";
      try {
        pathname = new URL(ref.trim(), "http://tab.local").pathname;
      } catch { /* not a URL */ }
      await same("tab.parseTabRef", [slugs(pathname), ref], () => tab.parseTabRef(ref));
    }
    for (const ref of ["http://", "http://[", "a\\tab\\chat\\x", "/tab/chat/a/../b", "/tab/chat/%2e%2e", "mailto:/tab/chat/x", "data:text/plain,/tab/chat/x", "\\\\tab\\chat", "/tab/chat/a b", "/tab/chat/é\u0001", "http://h:99999/tab/chat/x", "?in=x", "#"]) {
      await same("tab.parseTabRef", [{}, ref], () => tab.parseTabRef(ref));
    }
  }, 60_000);
});

afterAll(() => console.log(`g2 parity: ${compared} inputs compared`));

// ── Shell reading ───────────────────────────────────────────────────────────

describe("readShell", () => {
  const repo = resolve(import.meta.dir, "../../..");
  const read = (command: string) => same("shell.readShell", [command], () => readShell(command));

  /** The shell this repository itself runs: its scripts, and every line of them alone. */
  function ownScripts(): string[] {
    const listed = spawnSync("git", ["-C", repo, "ls-files", "*.sh", "*.yml", "*.yaml", "package.json", "*/package.json"], { encoding: "utf8", env: gitEnv() });
    const whole: string[] = [];
    for (const file of listed.stdout.split("\n").filter(Boolean)) {
      const text = readFileSync(join(repo, file), "utf8");
      if (file.endsWith(".json")) whole.push(...Object.values((JSON.parse(text).scripts ?? {}) as Record<string, string>));
      else if (file.endsWith(".sh")) whole.push(text);
      else whole.push(...[...text.matchAll(/^( *)(?:- )?run: *(?:[|>][+-]?\n((?:(?:\1 .*)?\n)+)|(.+))/gm)].map((m) => m[2] ?? m[3]!));
    }
    return [...new Set([...whole, ...whole.flatMap((s) => s.split("\n")).map((l) => l.trim())])];
  }

  test("the commands of this repository read the same", async () => {
    const scripts = ownScripts();
    expect(scripts.length).toBeGreaterThan(1_000);
    for (const script of scripts) await read(script.toWellFormed());
  }, 300_000);

  const PROGRAMS = "git gh rg grep npm pnpm yarn bun npx bunx uvx uv pip brew cargo go swift make xcodebuild xcrun playwright vite wrangler bash sh zsh ssh scp rsync cp mv rm mkdir tar xz sed awk jq ls stat du find fd diff wc curl wget sqlite3 psql launchctl docker ffmpeg ffprobe pandoc open xargs cat tail head python3 python3.12 node perl vitest tsc eslint ps kill journalctl dig df sleep cd echo sudo timeout nice env while for do then if ./job.sh /tmp/poll.sh tool $CMD".split(" ");
  const WORDS = "status commit push pull merge rebase add diff log show branch checkout switch restore worktree grep clone stash reset fetch pr run issue api search view list create checks rerun workflow test build typecheck lint deploy publish install remove exec dlx x e2e dev gate:ci check:bloat -m -am --message= -C --cwd -c -e -n -r -v -i -f -o -O -X POST get -d -H --help -h -- --test -t --grep -name -l -p origin HEAD main abc1234 1 60 5902 client/src server/lib/a.ts a.test.ts shot.png clip.mp4 x.json README.md repos/o/r/pulls/7 repos/o/r/actions/jobs/1/logs https://www.example.org/a http://localhost:3000/x * . .. ~/x /dev/null @scope/pkg@1.2.3 name() F=a.ts $F ${F} \"a b\" 'x|y' 'foo\\|bar' 'select * from t' 'update t set a=1' \"open('a.py','w').write(s)\"".split(" ");
  const JOINS = [" && ", " || ", "; ", " | ", "\n", " & ", " > out.txt; ", " 2>&1 | ", " 2>/dev/null; ", " >> log; ", " <<'EOF'\nbody a.ts\nEOF\n", " $(", ") ", "`", "( ", " # note\n", " \\\n", ' "', " '"];
  const stage = () => [pick(PROGRAMS), ...Array.from({ length: rnd(6) }, () => pick(rnd(12) ? WORDS : ODD))].join(" ");
  const command = () => Array.from({ length: 1 + rnd(4) }, stage).reduce((all, next) => all + pick(JOINS) + next);

  test("random commands read the same", async () => {
    for (let i = 0; i < 20_000; i++) await read(command().toWellFormed());
  }, 300_000);
});
