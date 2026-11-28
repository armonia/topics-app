// @covers AGENTS-PERSONA-01
import { describe, test, expect, afterEach } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from "fs";
import { createHash } from "crypto";
import { tmpdir } from "os";
import { join } from "path";
import { migratePrincipalSoul } from "./persona-migrate";
import { planSoulSplit } from "./soul-sections";
import { toPersonaSplit } from "../../scripts/migrate-principal-soul";

let dirs: string[] = [];
afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs = []; });

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "persona-migrate-"));
  dirs.push(d);
  return d;
}

describe("migratePrincipalSoul", () => {
  test("directives go to RULES.md, never USER.md, agent-specific additions stay in SOUL.md, both backed up", () => {
    const home = tmp();
    const ws = tmp();
    writeFileSync(join(ws, "SOUL.md"), "Generic text plus directives plus permissions, 10 lines.\nAlways answer in Italian.\nMay read Discord DMs from the owner.");

    const result = migratePrincipalSoul(
      { home, expand: (p) => p },
      ws,
      { directives: "Always answer in Italian.", agentAdditions: "May read Discord DMs from the owner." },
      { baseSoul: "Generic text plus directives plus permissions, 10 lines." },
    );

    expect(readFileSync(result.userFile, "utf8").trim()).toBe("Always answer in Italian.");
    expect(readFileSync(result.soulFile, "utf8").trim()).toBe("May read Discord DMs from the owner.");
    expect(result.soulBackup).toBeTruthy();
    expect(existsSync(result.soulBackup!)).toBe(true);
    expect(readFileSync(result.soulBackup!, "utf8")).toContain("10 lines");
  });

  test("a second agent's directives append to an existing RULES.md instead of erasing it", () => {
    const home = tmp();
    writeFileSync(join(home, "RULES.md"), "Always answer in Italian.\n");
    const ws = tmp();
    writeFileSync(join(ws, "SOUL.md"), "second agent's generic text\nLives in Europe/Rome.");

    const result = migratePrincipalSoul(
      { home, expand: (p) => p },
      ws,
      { directives: "Lives in Europe/Rome.", agentAdditions: "" },
      { allowDrop: ["second agent's generic text"] },
    );

    const user = readFileSync(result.userFile, "utf8");
    expect(user).toContain("Always answer in Italian.");
    expect(user).toContain("Lives in Europe/Rome.");
  });

  test("no SOUL.md yet — no backup, still writes the new one", () => {
    const home = tmp();
    const ws = tmp();
    const result = migratePrincipalSoul({ home, expand: (p) => p }, ws, { directives: "", agentAdditions: "kept" });
    expect(result.soulBackup).toBeNull();
    expect(readFileSync(result.soulFile, "utf8").trim()).toBe("kept");
  });
});

const hashDir = (d: string): string[] =>
  readdirSync(d, { recursive: true }).map(String).sort().map((f) => {
    try { return `${f}:${createHash("sha1").update(readFileSync(join(d, f))).digest("hex")}`; } catch { return `${f}:dir`; }
  });

describe("migratePrincipalSoul never loses a line (LOSSLESS-05)", () => {
  const base = "# Base\n\n## Tone\nbe direct\n";
  const soul = "# Soul\n\nPreamble rule: never do X.\n\n## Tone\nbe direct\n\n## Directives\nAlways answer in Italian.\n\n## Permissions\nMay read DMs.\n";

  // @covers LOSSLESS-05
  test("the 23/11 case: an unkept Directives section lands in RULES and the plan passes", () => {
    const home = tmp(); const ws = tmp();
    writeFileSync(join(ws, "SOUL.md"), soul);
    const plan = planSoulSplit(soul, base, ["Permissions"]);
    const r = migratePrincipalSoul({ home, expand: (p) => p }, ws, toPersonaSplit(plan), { baseSoul: base });
    expect(readFileSync(r.userFile, "utf8")).toContain("Always answer in Italian.");
    expect(readFileSync(r.userFile, "utf8")).toContain("Preamble rule: never do X.");
    expect(readFileSync(r.soulFile, "utf8")).toContain("May read DMs.");
  });

  // @covers LOSSLESS-05
  test("a line left out of every destination refuses, writes nothing and backs nothing up", () => {
    const home = tmp(); const ws = tmp();
    writeFileSync(join(ws, "SOUL.md"), soul);
    writeFileSync(join(home, "RULES.md"), "existing rule\n");
    const before = [hashDir(home), hashDir(ws)];
    expect(() =>
      migratePrincipalSoul({ home, expand: (p) => p }, ws, { directives: "Always answer in Italian.", agentAdditions: "## Permissions\nMay read DMs." }, { baseSoul: base }),
    ).toThrow(/never do X/);
    expect([hashDir(home), hashDir(ws)]).toEqual(before);
  });

  // @covers LOSSLESS-05
  test("a named allow-drop lets the line go", () => {
    const home = tmp(); const ws = tmp();
    writeFileSync(join(ws, "SOUL.md"), "# S\nold line\nkeep me\n");
    migratePrincipalSoul({ home, expand: (p) => p }, ws, { directives: "", agentAdditions: "keep me" }, { allowDrop: ["- old  line"] });
    expect(readFileSync(join(ws, "SOUL.md"), "utf8").trim()).toBe("keep me");
  });
});
