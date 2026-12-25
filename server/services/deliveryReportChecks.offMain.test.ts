/**
 * A COMMIT THAT EXISTS IS NOT A COMMIT ON MAIN.
 *
 * Card ccf715f6 (R3): the code was in `~/.claude/jarvis` on the branch
 * `topics/r3-letture`. The card was closed as done, the land of topics-app
 * merged topics-app only, and that branch never reached main. The delivery
 * check verified the sha existed; it never asked where.
 *
 * @covers KANBAN-11
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { checkReport, type RepoProbe } from "./deliveryReportChecks";
import { probeForRoot } from "./deliveryReportProbe";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const SHA = "ab12cd34ef56";

function probe(over: Partial<RepoProbe>): RepoProbe {
  return {
    shaExists: () => true,
    migrations: () => [],
    fileMatches: () => true,
    readMigration: () => "",
    readLine: () => null,
    symbolInHistory: () => true,
    ...over,
  };
}

describe("sha-off-main con una sonda iniettata", () => {
  test("commit in un altro repo, solo su un ramo: lo dice", () => {
    const p = probe({ shaOffMain: () => ({ repo: "~/.claude/jarvis", branches: ["topics/r3-letture"] }) });
    const f = checkReport(`Fatto, commit ${SHA}.`, p);
    expect(f.map((x) => x.code)).toEqual(["sha-off-main"]);
    expect(f[0]!.detail).toContain("topics/r3-letture");
    expect(f[0]!.detail).toContain("~/.claude/jarvis");
    expect(f[0]!.detail).toContain("non lo porta su main");
  });

  test("nel dubbio nessuna accusa: la sonda che non sa risponde null", () => {
    expect(checkReport(`Fatto, commit ${SHA}.`, probe({ shaOffMain: () => null }))).toEqual([]);
    expect(checkReport(`Fatto, commit ${SHA}.`, probe({}))).toEqual([]);
  });

  test("un commit che non esiste resta sha-missing, non off-main", () => {
    const p = probe({ shaExists: () => false, shaOffMain: () => ({ repo: "x", branches: [] }) });
    expect(checkReport(`Fatto, commit ${SHA}.`, p).map((x) => x.code)).toEqual(["sha-missing"]);
  });
});

describe("sha-off-main con git vero, chiesto in prepare()", () => {
  const g = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" }).trim();
  const repo = (dir: string) => {
    g(dir, "init", "-q", "-b", "main");
    g(dir, "config", "user.email", "synthetic@example.invalid");
    g(dir, "config", "user.name", "Synthetic");
    writeFileSync(join(dir, "a.txt"), "a\n");
    g(dir, "add", "a.txt");
    g(dir, "commit", "-q", "-m", "init");
  };

  test("ramo non unito di un altro repo → accusa; lo stesso commit su main → niente", async () => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "off-main-")));
    try {
      const card = join(scratch, "card"); const other = join(scratch, "jarvis");
      execFileSync("mkdir", ["-p", card, other]);
      repo(card); repo(other);
      g(other, "checkout", "-q", "-b", "topics/r3-letture");
      writeFileSync(join(other, "b.txt"), "b\n");
      g(other, "add", "b.txt"); g(other, "commit", "-q", "-m", "r3");
      const sha = g(other, "rev-parse", "HEAD");
      const report = `Fatto in ${other}: commit ${sha}.`;
      const ctx = { homeDirectory: scratch, knownRoots: [other] };

      const before = await probeForRoot(card).prepare!([report], ctx);
      const f = checkReport(report, before);
      expect(f.map((x) => x.code)).toContain("sha-off-main");
      expect(f.find((x) => x.code === "sha-off-main")!.detail).toContain("topics/r3-letture");

      g(other, "checkout", "-q", "main");
      g(other, "merge", "-q", "--ff-only", "topics/r3-letture");
      // Answers are cached per root for 30 s: a fresh probe on a fresh card.
      const card2 = join(scratch, "card2"); execFileSync("mkdir", ["-p", card2]); repo(card2);
      const after = await probeForRoot(card2).prepare!([report], ctx);
      expect(checkReport(report, after).map((x) => x.code)).not.toContain("sha-off-main");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("squash merge in another repo: the branch commit is no ancestor, yet it is on main", async () => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "off-main-squash-")));
    try {
      const card = join(scratch, "card"); const other = join(scratch, "jarvis");
      execFileSync("mkdir", ["-p", card, other]);
      repo(card); repo(other);
      g(other, "checkout", "-q", "-b", "topics/r3-letture");
      writeFileSync(join(other, "b.txt"), "b\n");
      g(other, "add", "b.txt"); g(other, "commit", "-q", "-m", "r3");
      const sha = g(other, "rev-parse", "HEAD");
      g(other, "checkout", "-q", "main");
      g(other, "merge", "-q", "--squash", "topics/r3-letture");
      g(other, "commit", "-q", "-m", "r3 (#1)");
      // Main moves on after the squash, as it does before the card is checked.
      writeFileSync(join(other, "c.txt"), "c\n");
      g(other, "add", "c.txt"); g(other, "commit", "-q", "-m", "next");
      const report = `Fatto in ${other}: commit ${sha}.`;

      const p = await probeForRoot(card).prepare!([report], { homeDirectory: scratch, knownRoots: [other] });
      expect(checkReport(report, p).map((x) => x.code)).not.toContain("sha-off-main");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("squash merge whose lines main rewrote later: the merged pull request holds the commit", async () => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "off-main-pr-")));
    const path = process.env.PATH;
    try {
      const card = join(scratch, "card"); const other = join(scratch, "jarvis"); const bin = join(scratch, "bin");
      // A local path that reads as GitHub, so the pull request is asked of the fake `gh` below.
      const origin = join(scratch, "github.com", "jarvis.git");
      execFileSync("mkdir", ["-p", card, other, origin, bin]);
      repo(card); repo(other); g(origin, "init", "-q", "--bare");
      g(other, "remote", "add", "origin", origin);
      const squashed = (branch: string): string => {
        g(other, "checkout", "-q", "-b", branch);
        writeFileSync(join(other, `${branch}.txt`), "branch\n");
        g(other, "add", "."); g(other, "commit", "-q", "-m", branch);
        const sha = g(other, "rev-parse", "HEAD");
        g(other, "checkout", "-q", "main");
        g(other, "merge", "-q", "--squash", branch);
        g(other, "commit", "-q", "-m", `${branch} (#1)`);
        writeFileSync(join(other, `${branch}.txt`), "rewritten on main\n");
        g(other, "add", "."); g(other, "commit", "-q", "-m", "later");
        g(other, "push", "-q", "origin", "main", branch);
        return sha;
      };
      const merged = squashed("merged"); const unmerged = squashed("unmerged");
      writeFileSync(join(bin, "gh"), `#!/bin/sh
case "$*" in
  *"--head merged "*headRefOid*) echo '[{"headRefOid":"${merged}"}]' ;;
  *) echo '[]' ;;
esac
`, { mode: 0o755 });
      process.env.PATH = `${bin}:${path}`;
      const accused = async (sha: string): Promise<string[]> => {
        const report = `Fatto in ${other}: commit ${sha}.`;
        const p = await probeForRoot(card).prepare!([report], { homeDirectory: scratch, knownRoots: [other] });
        return checkReport(report, p).map((x) => x.code);
      };

      expect(await accused(merged)).not.toContain("sha-off-main");
      expect(await accused(unmerged)).toContain("sha-off-main");
    } finally {
      process.env.PATH = path;
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("commit sul ramo del repo della card stesso: nessuna accusa (lo porta il land)", async () => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "off-main-own-")));
    try {
      const card = join(scratch, "card"); execFileSync("mkdir", ["-p", card]); repo(card);
      g(card, "checkout", "-q", "-b", "topics/feature");
      writeFileSync(join(card, "b.txt"), "b\n");
      g(card, "add", "b.txt"); g(card, "commit", "-q", "-m", "feat");
      const sha = g(card, "rev-parse", "HEAD");
      const report = `Fatto: commit ${sha}.`;
      const p = await probeForRoot(card).prepare!([report], { homeDirectory: scratch });
      expect(checkReport(report, p).map((x) => x.code)).not.toContain("sha-off-main");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("card citata: deve esistere sulla board", () => {
  const known = new Set(["157b364b0000000000000000000000aa"]);
  test("resto nella card deadbeef, id assente: card-missing", () => {
    const f = checkReport("Fatto il punto 1, resto nella card deadbeef.", probe({}), known);
    expect(f.map((x) => x.code)).toContain("card-missing");
  });
  test("card presente sulla board: nessun finding", () => {
    const f = checkReport("Fatto il punto 1, resto nella card 157b364b.", probe({}), known);
    expect(f.map((x) => x.code)).not.toContain("card-missing");
  });
  test("bloccata su questa, ma sulla board non lo e': card-not-blocked", () => {
    const board = { selfId: "aaaa", blockedBy: new Map<string, string | null>([["157b364b0000000000000000000000aa", null]]) };
    const f = checkReport("Resto nella card 157b364b, bloccata su questa.", probe({}), known, board);
    expect(f.map((x) => x.code)).toContain("card-not-blocked");
  });
  test("bloccata su questa e lo e' davvero: nessun finding", () => {
    const board = { selfId: "aaaa", blockedBy: new Map<string, string | null>([["157b364b0000000000000000000000aa", "aaaa"]]) };
    const f = checkReport("Resto nella card 157b364b, bloccata su questa.", probe({}), known, board);
    expect(f.map((x) => x.code)).not.toContain("card-not-blocked");
  });
});
