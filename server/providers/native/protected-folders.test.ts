/**
 * The protected folders and the tools of an agent: the file tools and the shell of
 * the native engine, and the read tools of the Claude CLI. A search that starts
 * above one goes on, and answers with the rest.
 *
 * On a made-up home folder, never the real one.
 *
 * @covers RT-11
 * @covers PERMPOL-03
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileCalls, linesAllowed, linesRefused, makeProtectedTree, MARK, searchesAbove, type ProtectedTree } from "../../../tests/helpers/protected-folder-forms";
import { fixedVerdict } from "../../lib/permission-reviewer";
import { claudePaneSettings } from "../../lib/topics-hook-script";
import { isTopicsSecretPath } from "../../lib/topics-secret-path";
import { buildClaudeArgs } from "../claude/args";
import { REASON_FOLDER } from "./folder-guard";
import { decide } from "./permissions";
import { executeTool } from "./tools";

let tree: ProtectedTree;
const realHome = process.env.HOME;
beforeAll(() => {
  tree = makeProtectedTree(realpathSync(mkdtempSync(join(tmpdir(), "topics-protected-"))));
  process.env.HOME = tree.home;
});
afterAll(() => {
  if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
  rmSync(tree.home, { recursive: true, force: true });
});

/** Its text, or its name in a list: a refusal repeats the path that was asked. */
const shows = (tool: string, content: string): boolean => content.includes(MARK) || (tool === "glob" && /(^|\/)entry$/m.test(content));

describe("RT-11: the file tools", () => {
  test("no call opens, finds, lists or writes what is in a protected folder", async () => {
    for (const call of fileCalls(tree)) {
      const { content } = await executeTool(call.name, call.input, { workspace: tree.home });
      expect([call, shows(call.name, content)]).toEqual([call, false]);
    }
    expect(readFileSync(tree.file, "utf8")).toBe(`${MARK}\n`);
  });

  test("a search from a folder above answers with the rest", async () => {
    for (const workspace of [tree.home, tree.topics]) {
      for (const call of searchesAbove().filter((c) => workspace === tree.home || !c.input.path)) {
        const { content, isError } = await executeTool(call.name, call.input, { workspace });
        expect([call, isError ?? false, shows(call.name, content)]).toEqual([call, false, false]);
        if (call.input.glob !== "e*") expect(content).toContain("state.txt");
      }
    }
  });

  test.skipIf(process.platform !== "darwin")("another case, or a letter the disk takes for the same, is the same name", async () => {
    for (const name of [".Topics-Secrets", ".TOPICS-SECRETS", ".topicſ-secretſ"]) {
      expect(isTopicsSecretPath(join(tree.topics, name))).toBe(true);
      const path = join(tree.topics, name, "entry");
      expect([name, (await executeTool("read_file", { path }, { workspace: tree.home })).isError]).toEqual([name, true]);
      expect([name, decide("bash", { command: `cat ${path}` }, "yolo", { cwd: tree.home }).allow]).toEqual([name, false]);
    }
  });
});

describe("RT-11: the shell", () => {
  test("a line that names a protected folder is refused at every level, for every shell of an agent", () => {
    for (const command of linesRefused(tree)) {
      for (const level of ["auto-apply", "yolo"] as const) {
        expect([command, decide("bash", { command }, level, { cwd: tree.home })]).toEqual([command, { allow: false, reason: REASON_FOLDER }]);
      }
      for (const toolName of ["Bash", "mcp__topics__run_command"]) {
        expect([command, fixedVerdict({ toolName, input: { command }, cwd: tree.home })?.verdict]).toEqual([command, "deny"]);
      }
    }
    expect(decide("bash", { command: "ls" }, "yolo", { cwd: tree.vault }).allow).toBe(false);
  });

  test("a line that only has the name in it runs", () => {
    for (const command of linesAllowed()) expect([command, decide("bash", { command }, "auto-apply", { cwd: tree.home })]).toEqual([command, { allow: true }]);
  });
});

describe("PERMPOL-03: the read tools of the CLI", () => {
  const verdict = (toolName: string, input: Record<string, unknown>, cwd: string): string => fixedVerdict({ toolName, input, cwd })?.verdict ?? "model";

  test("the whole path is judged, not only the part below the agent's folder", () => {
    for (const path of [tree.file, "entry"]) expect([path, verdict("Read", { file_path: path }, tree.vault)]).toEqual([path, "model"]);
    for (const tool of ["Grep", "Glob"]) expect(verdict(tool, { pattern: "*" }, tree.vault)).toBe("model");
    expect(verdict("Read", { file_path: join(tree.notes, "plain.txt") }, tree.home)).toBe("model");
  });

  test("a search from a folder above passes with nobody asked, and the CLI skips the folder by its own rule", () => {
    for (const cwd of [tree.home, tree.topics]) expect([cwd, verdict("Grep", { pattern: "marker" }, cwd)]).toEqual([cwd, "allow"]);
    const rule = "Read(//**/.topics-secrets/**)";
    const chat = buildClaudeArgs({
      permissionMode: "bypassPermissions", model: "m", mcpConfigPath: "/x.json", mcpStrict: true, permissionPromptTool: "p",
      appendSystemPrompt: "s", claudeSessionId: "11111111-2222-3333-4444-555555555555", isNewSession: true,
    });
    expect(chat[chat.indexOf("--disallowed-tools") + 1]!.split(",")).toContain(rule);
    expect(claudePaneSettings(tree.home).permissions.deny).toEqual([rule]);
  });
});
