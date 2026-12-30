/**
 * The primary argument of a call still being written.
 *
 * @covers CHAT-NTOOL-06
 * @covers CHAT-TOOL-19
 */
import { describe, expect, test } from "bun:test";
import { deriveToolDetail } from "../../shared/tool-detail";
import { extractPartialToolArgs, extractPrimaryToolArg } from "./partial-tool-input";

describe("extractPrimaryToolArg", () => {
  test("a complete value is read in both modes", () => {
    const buffer = '{"command":"ls -la","cwd":"sub';
    expect(extractPrimaryToolArg(buffer)).toEqual({ key: "command", value: "ls -la" });
    expect(extractPrimaryToolArg(buffer, { open: true })).toEqual({ key: "command", value: "ls -la" });
  });

  test("a value still being written is skipped by default (the CLI contract)", () => {
    expect(extractPrimaryToolArg('{"command":"cat > a.txt <<\'EOF\'\\nline 1')).toBeNull();
  });

  test("open: the value so far, with its escapes decoded", () => {
    const got = extractPrimaryToolArg('{"command":"cat > a.txt <<\'EOF\'\\nline 1\\tx', { open: true });
    expect(got).toEqual({ key: "command", value: "cat > a.txt <<'EOF'\nline 1\tx" });
  });

  test("open: an escape split across two chunks never shows as a backslash", () => {
    expect(extractPrimaryToolArg('{"command":"echo a\\', { open: true })).toEqual({ key: "command", value: "echo a" });
    expect(extractPrimaryToolArg('{"command":"echo \\u00', { open: true })).toEqual({ key: "command", value: "echo " });
    expect(extractPrimaryToolArg('{"command":"echo \\u00e8', { open: true })).toEqual({ key: "command", value: "echo è" });
  });

  test("open: nothing before the first character of the value", () => {
    expect(extractPrimaryToolArg('{"command":"', { open: true })).toBeNull();
    expect(extractPrimaryToolArg('{"comm', { open: true })).toBeNull();
  });

  test("a complete higher-priority key wins over an open lower one", () => {
    const buffer = '{"file_path":"/tmp/x.ts","content":"export const';
    expect(extractPrimaryToolArg(buffer, { open: true })).toEqual({ key: "file_path", value: "/tmp/x.ts" });
  });

  test("the value grows as chunks arrive", () => {
    const json = JSON.stringify({ command: "for i in 1 2 3; do echo \"riga $i\"; done" });
    const seen: string[] = [];
    for (let end = 1; end <= json.length; end++) {
      const got = extractPrimaryToolArg(json.slice(0, end), { open: true });
      if (got && got.value !== seen.at(-1)) seen.push(got.value);
    }
    expect(seen.at(-1)).toBe("for i in 1 2 3; do echo \"riga $i\"; done");
    for (let i = 1; i < seen.length; i++) expect(seen[i]!.startsWith(seen[i - 1]!)).toBe(true);
  });
});

describe("extractPartialToolArgs: a file being written", () => {
  const file = Array.from({ length: 300 }, (_, i) => `line ${i + 1}: "x" \\ è 🎉`).join("\n");
  const cut = (name: string, input: Record<string, unknown>, end: number) => extractPartialToolArgs(name, JSON.stringify(input).slice(0, end));

  test("whatever the cut, the text is whole lines of the file from the line the count says", () => {
    const whole = JSON.stringify({ file_path: "a.ts", content: file }).length;
    let last = 0;
    for (let end = 40; end < whole; end += 7) {
      const args = cut("Write", { file_path: "a.ts", content: file }, end)!;
      expect(args.file_path).toBe("a.ts");
      if (args.content === undefined) continue;
      expect(String(args.content).length).toBeLessThanOrEqual(2_000);
      expect(file.split("\n").slice(Number(args.lines_above)).join("\n").startsWith(String(args.content))).toBe(true);
      const arrived = Number(args.lines_above) + String(args.content).split("\n").length;
      expect(arrived).toBeGreaterThanOrEqual(last);
      last = arrived;
    }
    expect(last).toBe(300);
  });

  test("of an edit, the side being written", () => {
    expect(extractPartialToolArgs("Edit", '{"file_path":"a","old_string":"bef')).toEqual({ file_path: "a", old_string: "bef", lines_above: 0 });
    expect(extractPartialToolArgs("edit_file", '{"path":"a","old":"before","new":"say \\"old\\": \\"y')).toEqual({ path: "a", new: 'say "old": "y', lines_above: 0 });
  });

  test("a tool that writes no file shows its primary field alone", () => {
    expect(extractPartialToolArgs("comment_task", '{"content":"hi')).toBeNull();
    expect(extractPartialToolArgs("bash", '{"command":"ls')).toEqual({ command: "ls" });
  });

  test("a piece never passes for the file, nor a plan being written for the plan", () => {
    const piece = extractPartialToolArgs("Write", '{"file_path":"/h/.claude/plans/a.md","content":"# Pl')!;
    expect(deriveToolDetail("Write", piece)).toEqual({ type: "write", filePath: "/h/.claude/plans/a.md", content: "# Pl", linesAbove: 0 });
    expect(deriveToolDetail("Write", { file_path: "/h/.claude/plans/a.md", content: "# Plan" })).toEqual({ type: "plan", text: "# Plan" });
  });
});
