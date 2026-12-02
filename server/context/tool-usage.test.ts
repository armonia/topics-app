// @covers CTX-TOOLS-01
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { readTranscriptUsage, sourceKeysOf, ToolUsageIndex, type ReadUsage } from "./tool-usage";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tool-usage-"));
  mkdirSync(join(root, "p1"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const call = (name: string, input: unknown = {}) =>
  JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } });

function transcript(session: string, lines: string[], ageDays = 1, dir = "p1"): string {
  const path = join(root, dir, `${session}.jsonl`);
  writeFileSync(path, lines.join("\n") + "\n");
  const t = new Date(Date.now() - ageDays * 86_400_000);
  utimesSync(path, t, t);
  return path;
}

describe("sourceKeysOf", () => {
  const gateways = new Set(["hub"]);
  test("sorts a name into its source", () => {
    expect(sourceKeysOf("Bash", gateways)).toEqual(["builtin:Bash"]);
    expect(sourceKeysOf("mcp__docs__search", gateways)).toEqual(["server:docs"]);
    expect(sourceKeysOf("mcp__hub__mail__send", gateways)).toEqual(["server:hub", "child:hub/mail"]);
    expect(sourceKeysOf("Skill:docx", gateways)).toEqual(["skill:docx"]);
  });
  test("with no gateway configured nothing is a child", () => {
    expect(sourceKeysOf("mcp__hub__mail__send", new Set())).toEqual(["server:hub"]);
  });
});

describe("readTranscriptUsage", () => {
  test("collects tool names, skills and slash commands", async () => {
    const path = transcript("s1", [
      call("Read"),
      call("Skill", { skill: "docx" }),
      JSON.stringify({ type: "user", entrypoint: "cli", message: { content: "<command-name>/review</command-name>" } }),
      '{"broken',
    ]);
    const { names, entrypoint } = await readTranscriptUsage(path);
    expect(names.sort()).toEqual(["Read", "Skill", "Skill:docx", "Skill:review"]);
    expect(entrypoint).toBe("cli");
  });
});

describe("ToolUsageIndex", () => {
  const counting = () => {
    const opened: string[] = [];
    const read: ReadUsage = async (path) => {
      opened.push(path);
      return readTranscriptUsage(path);
    };
    return { opened, read };
  };

  test("counts sessions of the window per source, with the gateway child", async () => {
    transcript("a", [call("mcp__hub__mail__send"), call("Bash")]);
    transcript("b", [call("Bash"), call("Bash")]);
    transcript("old", [call("mcp__docs__search")], 45);
    const index = new ToolUsageIndex(() => root);
    await index.scanRound();
    const s = index.summary(new Set(["hub"]));
    expect(s.sessions).toBe(2);
    expect(s.counts.get("builtin:Bash")).toBe(2);
    expect(s.counts.get("child:hub/mail")).toBe(1);
    expect(s.counts.has("server:docs")).toBe(false);
  });

  test("the second read does not reopen unchanged files", async () => {
    const { opened, read } = counting();
    transcript("a", [call("Bash")]);
    transcript("b", [call("Read")]);
    const index = new ToolUsageIndex(() => root, read);
    expect(await index.scanRound()).toBe(2);
    index.summary(new Set());
    index.summary(new Set());
    expect(await index.scanRound()).toBe(0);
    expect(opened).toHaveLength(2);
  });

  test("a file that grew is read again, the others are not", async () => {
    const { opened, read } = counting();
    const a = transcript("a", [call("Bash")]);
    transcript("b", [call("Read")]);
    const index = new ToolUsageIndex(() => root, read);
    await index.scanRound();
    writeFileSync(a, [call("Bash"), call("Grep")].join("\n") + "\n");
    await index.scanRound();
    expect(opened.filter((p) => p === a)).toHaveLength(2);
    expect(opened).toHaveLength(3);
    expect(index.summary(new Set()).counts.get("builtin:Grep")).toBe(1);
  });

  test("a round reads at most its cap and reports the rest as pending", async () => {
    for (let i = 0; i < 5; i++) transcript(`s${i}`, [call("Bash")], 1 + i);
    const index = new ToolUsageIndex(() => root, readTranscriptUsage, 2);
    await index.scanRound();
    expect(index.summary(new Set()).pending).toBe(3);
    await index.scanRound();
    await index.scanRound();
    expect(index.summary(new Set()).pending).toBe(0);
  });

  test("one session recorded under two folders counts once", async () => {
    mkdirSync(join(root, "p2"));
    transcript("same", [call("Bash")]);
    transcript("same", [call("Bash")], 1, "p2");
    const index = new ToolUsageIndex(() => root);
    await index.scanRound();
    const s = index.summary(new Set());
    expect(s.sessions).toBe(1);
    expect(s.counts.get("builtin:Bash")).toBe(1);
  });
});
