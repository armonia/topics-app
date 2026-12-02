// @covers CTX-START-01
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { hookLabel, measureStartup, measureTranscript, readableServerName, readStartupLines, rescaleToTotal } from "./startup";

const SYSTEM = "You are the harness. Follow the rules of the harness carefully and be helpful.";
const USER_RULES = "# Rules\n- Always answer in Italian.\n- Never send an email without asking.\n";
const REPO_RULES = "# Repo\n- Comments in English.\n- Run only the touched tests.\n";
const MEMORY = "- [Card one](one.md): what happened on Monday\n- [Card two](two.md): the fix\n";
const SKILLS = "- alpha: does the alpha thing well\n- plug:beta: a plugin skill with a colon\n- gamma (g): an aliased skill";
const DEFERRED = ["CronCreate", "CronDelete", "WebFetch"];
const AGENTS = ["- general: catch-all agent (Tools: *)", "- explorer: reads code fast (Tools: Read, Grep)"];
const MCP_DOCS = "## docs\nUse the docs server for library questions, never for refactors.";
const MCP_CHROME = "## chrome\nLoad the chrome tools in one batch before the first browser step.";
const STYLE = "Be terse. Lead with the outcome. No preamble, no closing summary at all.";
const HOOK_TEXT = "Other sessions active in this repo: one on main, opened two minutes ago.";
const PROMPT = "Please fix the parser bug in the startup reader.";

const tool = (name: string, description = `the ${name} tool`) => ({
  name,
  description,
  input_schema: { type: "object", properties: { q: { type: "string" } } },
});

const wrap = (s: string) => `<system-reminder>\n${s}\n</system-reminder>`;

function lines(opts: { answer?: boolean } = {}): Record<string, unknown>[] {
  const userMessage = {
    role: "user",
    content: [
      { type: "text", text: wrap(`Contents of /home/u/.claude/CLAUDE.md:\n\n${USER_RULES}\n\nContents of /work/repo/CLAUDE.md:\n\n${REPO_RULES}\n\nContents of /home/u/.claude/projects/repo/memory/MEMORY.md:\n\n${MEMORY}`) },
      { type: "text", text: PROMPT },
    ],
  };
  const systemMessage = {
    role: "system",
    content: [
      {
        type: "text",
        text: [
          `SessionStart hook additional context: ${HOOK_TEXT}`,
          STYLE,
          `Deferred tools:\n${DEFERRED.join("\n")}`,
          `Agents:\n${AGENTS.join("\n")}`,
          MCP_DOCS,
          MCP_CHROME,
          `Skills:\n${SKILLS}`,
          "Today's date is 2026-12-02.",
        ].join("\n\n"),
      },
    ],
  };
  const out: Record<string, unknown>[] = [
    { type: "queue-operation", operation: "enqueue" },
    {
      type: "attachment",
      cwd: "/work/repo",
      sessionId: "s-1",
      attachment: {
        type: "hook_success",
        hookEvent: "SessionStart",
        command: '[ -n "$SECRET_TOKEN" ] || /opt/bin/ai-memory --data-dir /private/place hook --event start',
        stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: HOOK_TEXT } }),
      },
    },
    { type: "attachment", attachment: { type: "hook_additional_context", hookName: "SessionStart", content: [HOOK_TEXT] } },
    { type: "attachment", attachment: { type: "output_style_instructions", style: { name: "Terse", prompt: STYLE } } },
    { type: "attachment", attachment: { type: "deferred_tools_delta", addedNames: DEFERRED } },
    { type: "attachment", attachment: { type: "agent_listing_delta", addedLines: AGENTS } },
    { type: "attachment", attachment: { type: "mcp_instructions_delta", addedNames: ["docs", "chrome"], addedBlocks: [MCP_DOCS, MCP_CHROME] } },
    { type: "attachment", attachment: { type: "skill_listing", content: SKILLS, names: ["alpha", "plug:beta", "gamma"], skillCount: 3 } },
    {
      type: "attachment",
      attachment: {
        type: "instructions",
        files: [
          { path: "/home/u/.claude/CLAUDE.md", type: "User", content: USER_RULES },
          { path: "/work/repo/CLAUDE.md", type: "Project", content: REPO_RULES },
          { path: "/home/u/.claude/projects/repo/memory/MEMORY.md", type: "AutoMem", content: MEMORY },
        ],
      },
    },
    { type: "attachment", attachment: { type: "prompt_snapshot", systemPrompt: [SYSTEM] } },
    {
      type: "api-request-shape",
      sessionId: "s-1",
      shapeHash: "shape-1",
      timestamp: "2026-12-02T18:46:29.000Z",
      version: "2.1.334",
      shape: {
        system: [{ type: "text", text: SYSTEM }],
        tools: [
          tool("Bash"),
          tool("Read"),
          tool("mcp__docs__search"),
          tool("mcp__docs__fetch"),
          tool("mcp__chrome__click"),
          { name: "DeferredToolPlaceholder", description: "placeholder", input_schema: {} },
          { ...tool("mcp__later__thing"), defer_loading: true },
        ],
      },
    },
    { type: "api-request-blob", hash: "h-user", message: userMessage },
    { type: "api-request-blob", hash: "h-system", message: systemMessage },
    {
      type: "api-request",
      id: "req-1",
      shapeHash: "shape-1",
      timestamp: "2026-12-02T18:46:29.294Z",
      version: "2.1.334",
      params: { model: "claude-opus-5-5" },
      tail: ["h-user", "h-system"],
    },
  ];
  if (opts.answer !== false) {
    out.push({
      type: "assistant",
      requestRef: "req-1",
      message: { usage: { input_tokens: 3, cache_creation_input_tokens: 4000, cache_read_input_tokens: 1234, output_tokens: 50 } },
    });
  }
  return out;
}

const EXACT = 3 + 4000 + 1234;
const byId = (s: ReturnType<typeof measureStartup>) => new Map(s!.layers.map((l) => [l.id, l]));

describe("measureStartup", () => {
  test("one layer per tool server and one for the built-ins, with their deny keys", () => {
    const layers = byId(measureStartup(lines(), "s-1"));
    expect(layers.get("tools:docs")).toMatchObject({ group: "tools", kind: "tool-server", label: "docs", deny: "mcp__docs" });
    expect(layers.get("tools:docs")!.items!.map((i) => i.name).sort()).toEqual(["mcp__docs__fetch", "mcp__docs__search"]);
    expect(layers.get("tools:chrome")).toMatchObject({ deny: "mcp__chrome" });
    expect(layers.get("tools:builtin")!.items!.map((i) => i.name).sort()).toEqual(["Bash", "Read"]);
    // The placeholder and a deferred tool send no schema.
    expect([...layers.keys()].filter((id) => id.startsWith("tools:")).sort()).toEqual(["tools:builtin", "tools:chrome", "tools:docs"]);
  });

  test("one layer per instruction file, the memory index in memory", () => {
    const s = measureStartup(lines(), "s-1")!;
    const instructions = s.layers.filter((l) => l.group === "instructions");
    expect(instructions.map((l) => [l.label, l.path]).sort()).toEqual([
      [".claude/CLAUDE.md", "/home/u/.claude/CLAUDE.md"],
      ["repo/CLAUDE.md", "/work/repo/CLAUDE.md"],
    ]);
    const memory = s.layers.filter((l) => l.group === "memory");
    expect(memory).toHaveLength(1);
    expect(memory[0]).toMatchObject({ kind: "memory-index", label: "memory/MEMORY.md", path: "/home/u/.claude/projects/repo/memory/MEMORY.md", chars: MEMORY.length });
  });

  test("listings, style and hooks: one skill per line, one MCP server per layer, a hook named by its program", () => {
    const layers = byId(measureStartup(lines(), "s-1"));
    expect(layers.get("listings:skills")!.items!.map((i) => i.name).sort()).toEqual(["alpha", "gamma", "plug:beta"]);
    expect(layers.get("listings:deferred")!.chars).toBe(DEFERRED.join("\n").length);
    expect(layers.get("listings:agents")!.chars).toBe(AGENTS.join("\n").length);
    expect(layers.get("listings:mcp:docs")!.chars).toBe(MCP_DOCS.length);
    expect(layers.get("listings:mcp:chrome")!.chars).toBe(MCP_CHROME.length);
    expect(layers.get("style:Terse")!.chars).toBe(STYLE.length);
    // The same text came as `hook_success` and as `hook_additional_context`: counted once.
    const hooks = [...layers.values()].filter((l) => l.group === "hooks");
    expect(hooks.map((h) => [h.label, h.chars])).toEqual([["ai-memory", HOOK_TEXT.length]]);
    expect(JSON.stringify(hooks)).not.toContain("SECRET_TOKEN");
  });

  test("the prompt is what is left of the user's message; reminders and wrappers go to the harness", () => {
    const layers = byId(measureStartup(lines(), "s-1"));
    expect(layers.get("prompt")!.chars).toBe(PROMPT.length);
    expect(layers.get("harness")!.chars).toBeGreaterThan(SYSTEM.length);
  });

  test("the layers add up to the first answer's input + cache-creation + cache-read tokens", () => {
    const s = measureStartup(lines(), "s-1")!;
    expect(s.estimated).toBe(false);
    expect(s.total).toBe(EXACT);
    expect(s.layers.reduce((sum, l) => sum + l.tokens, 0)).toBe(EXACT);
    expect(s).toMatchObject({ harness: "claude-code", session: "s-1", at: "2026-12-02T18:46:29.294Z", cwd: "/work/repo", version: "2.1.334", model: "claude-opus-5-5" });
  });

  test("layers come in group order, heaviest first inside a group", () => {
    const s = measureStartup(lines(), "s-1")!;
    const order = ["harness", "tools", "instructions", "memory", "listings", "style", "hooks", "prompt"];
    const groups = s.layers.map((l) => order.indexOf(l.group));
    expect(groups).toEqual([...groups].sort((a, b) => a - b));
    const tools = s.layers.filter((l) => l.group === "tools").map((l) => l.tokens);
    expect(tools).toEqual([...tools].sort((a, b) => b - a));
  });

  test("a session without an answer is an estimate and says so", () => {
    const s = measureStartup(lines({ answer: false }), "s-1")!;
    expect(s.estimated).toBe(true);
    expect(s.total).toBeGreaterThan(0);
    expect(s.total).toBe(s.layers.reduce((sum, l) => sum + l.tokens, 0));
  });

  test("no recorded request: no measure", () => {
    expect(measureStartup(lines().filter((l) => l.type !== "api-request-shape"), "s-1")).toBeNull();
  });
});

describe("readStartupLines", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("stops at the first answer", async () => {
    dir = mkdtempSync(join(tmpdir(), "startup-read-"));
    const path = join(dir, "s-1.jsonl");
    const later = [
      { type: "api-request-shape", shapeHash: "shape-2", shape: { system: [], tools: [tool("mcp__late__tool")] } },
      { type: "assistant", message: { usage: { input_tokens: 999999 } } },
    ];
    // Two megabytes after the answer that a full read would have to go through.
    const filler = Array.from({ length: 2000 }, (_, i) => JSON.stringify({ type: "user", i, pad: "x".repeat(1000) }));
    writeFileSync(path, [...lines(), ...later].map((l) => JSON.stringify(l)).concat(filler).join("\n") + "\n");

    const { lines: read, bytesRead } = await readStartupLines(path);
    expect(read[read.length - 1]!.type).toBe("assistant");
    expect(read.filter((l) => l.type === "assistant")).toHaveLength(1);
    expect(bytesRead).toBeLessThan(statSync(path).size / 2);

    const s = (await measureTranscript(path))!;
    expect(s.session).toBe("s-1");
    expect(s.total).toBe(EXACT);
    expect(s.layers.some((l) => l.id === "tools:late")).toBe(false);
  });
});

describe("rescaleToTotal", () => {
  test("one factor for every layer, the rounding remainder on the biggest", () => {
    // 2.5 + 2.5 + 5 rounds to 3 + 3 + 5 = 11: the extra token comes off the biggest.
    expect(rescaleToTotal([1, 1, 2], 10)).toEqual([3, 3, 4]);
    expect(rescaleToTotal([10.4, 20.4, 0.4, 30.4], 100)).toEqual([17, 33, 1, 49]);
  });
});

describe("opaque server names", () => {
  const ID = "1a59c906-04da-521d-bda7-7f71b9f9e01c";
  const BLOCK = `## ${ID}\nClaude Docs: living docs you create and edit here.`;

  test("a server registered under an id reads the words its instructions open with", () => {
    expect(readableServerName(ID, BLOCK)).toBe("Claude Docs");
    expect(readableServerName(ID, `## ${ID}\n**Notes.** Keep them short.`)).toBe("Notes");
    // A readable name stays; an id whose instructions open with a whole sentence keeps the id.
    expect(readableServerName("docs", MCP_DOCS)).toBeNull();
    expect(readableServerName(ID, `## ${ID}\n${"word ".repeat(20)}`)).toBeNull();
  });

  test("its tool layer and its instructions carry that name, and the measure lists it", () => {
    const withId = lines().map((l) => {
      if (l.type === "api-request-shape") {
        const shape = l.shape as { tools: unknown[] };
        return { ...l, shape: { ...shape, tools: [...shape.tools, tool(`mcp__${ID}__read`)] } };
      }
      const a = l.attachment as { type?: string } | undefined;
      if (a?.type === "mcp_instructions_delta") return { ...l, attachment: { ...a, addedNames: ["docs", "chrome", ID], addedBlocks: [MCP_DOCS, MCP_CHROME, BLOCK] } };
      return l;
    });
    const s = measureStartup(withId, "s-1")!;
    const layers = byId(s);
    expect(layers.get(`tools:${ID}`)).toMatchObject({ label: "Claude Docs", deny: `mcp__${ID}` });
    expect(layers.get(`listings:mcp:${ID}`)!.label).toBe("Claude Docs");
    expect(layers.get("tools:docs")!.label).toBe("docs");
    expect(s.serverNames).toEqual({ [ID]: "Claude Docs" });
  });
});

describe("hookLabel", () => {
  test("the first program the command runs, never the whole command", () => {
    expect(hookLabel('[ -n "$X" ] || /opt/bin/ai-memory --flag value')).toBe("ai-memory");
    expect(hookLabel("/home/u/.claude/hooks/session-neighbours.py")).toBe("session-neighbours.py");
    expect(hookLabel("python3 -u /home/u/hooks/recall.py --x")).toBe("recall.py");
    expect(hookLabel("FOO=1 bun run /home/u/hooks/start.ts")).toBe("start.ts");
  });

  test("inline code is never the label: the interpreter that runs it is", () => {
    expect(hookLabel(`node -e "require('/opt/h/run.js').go({key:'sk-123'})"`)).toBe("node");
    expect(hookLabel("bash -c 'echo hi'")).toBe("bash");
    expect(hookLabel("bash -lc 'curl -H \"Authorization: Bearer sk-123\" https://x'")).toBe("bash");
    expect(hookLabel(`python3 -c "import os; print(os.environ['TOKEN'])"`)).toBe("python3");
    expect(hookLabel("perl -ne 'print if /x/' /etc/hosts")).toBe("perl");
    expect(hookLabel("deno eval 'console.log(1)'")).toBe("deno");
    expect(hookLabel("bun --eval 'await fetch(\"https://x?key=sk-123\")'")).toBe("bun");
  });

  test("a word that is not a file name falls back to the interpreter, or to «hook»", () => {
    expect(hookLabel("python3 'print(1)'")).toBe("python3");
    expect(hookLabel(`"curl -s https://x?key=sk-123"`)).toBe("hook");
  });
});
