/**
 * @covers KANBAN-23
 */
import { describe, it, expect, beforeEach, afterEach, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { DEEP_LINK_MARKER, PREVIEW_CONTRACT_READY_MS, resolvePreviewCommand } from "./preview-command";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "preview-command-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const pkg = (body: object) => writeFileSync(join(dir, "package.json"), JSON.stringify(body));

describe("resolvePreviewCommand", () => {
  it("returns null without a package.json or without a matching script", () => {
    expect(resolvePreviewCommand(dir, {}, () => null)).toBeNull();
    pkg({ scripts: { build: "x" } });
    expect(resolvePreviewCommand(dir, {}, () => null)).toBeNull();
  });

  it("prefers preview:worktree, then preview, dev, start", () => {
    pkg({ scripts: { start: "s", dev: "d", "preview:worktree": "p" } });
    expect(resolvePreviewCommand(dir, {}, () => null)?.cmd.at(-1)).toBe("preview:worktree");
    pkg({ scripts: { start: "s", dev: "d" } });
    expect(resolvePreviewCommand(dir, {}, () => null)?.cmd.at(-1)).toBe("dev");
  });

  it("gives the contract script a wide wait cap and the others the default", () => {
    pkg({ scripts: { "preview:worktree": "p" } });
    expect(resolvePreviewCommand(dir, {}, () => null)?.readyTimeoutMs).toBe(PREVIEW_CONTRACT_READY_MS);
    pkg({ scripts: { dev: "d" } });
    expect(resolvePreviewCommand(dir, {}, () => null)?.readyTimeoutMs).toBeUndefined();
  });

  it("announces a deep-link file only for the contract script", () => {
    pkg({ scripts: { "preview:worktree": "p" } });
    expect(resolvePreviewCommand(dir, {}, () => null)?.deepLinkFile).toContain("{port}");
    pkg({ scripts: { dev: "d" } });
    expect(resolvePreviewCommand(dir, {}, () => null)?.deepLinkFile).toBeUndefined();
  });

  it("installs dependencies only when the package declares some and node_modules is missing", () => {
    pkg({ scripts: { dev: "d" } });
    expect(resolvePreviewCommand(dir, {}, () => null)?.prepare).toEqual([]);
    pkg({ scripts: { dev: "d" }, dependencies: { left: "1" } });
    expect(resolvePreviewCommand(dir, {}, () => null)?.prepare?.length).toBe(1);
    mkdirSync(join(dir, "node_modules"));
    expect(resolvePreviewCommand(dir, {}, () => null)?.prepare).toEqual([]);
  });

  it("lets the env override win, with the deep-link path", () => {
    pkg({ scripts: { dev: "d" } });
    const res = resolvePreviewCommand(dir, { TOPICS_PREVIEW_CMD: "serve --port {port}", TOPICS_PREVIEW_PATH: "/x" }, () => null);
    expect(res).toEqual({ cmd: ["serve", "--port", "{port}"], deepLinkPath: "/x" });
  });
});

describe("the preview server runs on the node (devremote), not on the Mac", () => {
  const has = (bin: string) => `/opt/bin/${bin}`;
  const contract = () => writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { "preview:worktree": "bun run scripts/preview-worktree.ts" } }));

  it("wraps the contract script in devremote with the pool port tunnelled back", () => {
    contract();
    const c = resolvePreviewCommand(dir, {}, has)!;
    const script = c.cmd.join(" ");
    expect(c.cmd[0]).toBe("bash");
    expect(script).toContain("'/opt/bin/devremote' --target node --port {port}");
    expect(script).toContain("preview:worktree");
    expect(script).toContain(DEEP_LINK_MARKER);
    expect(c.prepare).toEqual([]);
  });

  it("falls back to the Mac only when devremote exits 69, and logs it", () => {
    contract();
    const script = resolvePreviewCommand(dir, {}, has)!.cmd.join(" ");
    expect(script).toContain('"$rc" = 69');
    expect(script).toContain("RICADUTA anteprima sul Mac");
  });

  it("stays local without devremote, with TOPICS_PREVIEW_LOCAL=1 or an explicit command", () => {
    contract();
    expect(resolvePreviewCommand(dir, {}, () => null)!.cmd[0]).not.toBe("bash");
    expect(resolvePreviewCommand(dir, { TOPICS_PREVIEW_LOCAL: "1" }, has)!.cmd[0]).not.toBe("bash");
    expect(resolvePreviewCommand(dir, { TOPICS_PREVIEW_CMD: "x y" }, has)!.cmd).toEqual(["x", "y"]);
  });
});

describe("on this machine no `bun run` launcher stays beside the script", () => {
  test("a contract script that only runs one file is spawned as that file", () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { "preview:worktree": "bun run scripts/preview-worktree.ts" } }));
    writeFileSync(join(dir, "bun.lock"), "");
    expect(resolvePreviewCommand(dir, {}, () => null)!.cmd).toEqual(["bun", "scripts/preview-worktree.ts"]);
  });

  test("a script with flags keeps its launcher", () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { "preview:worktree": "bun --watch server.ts" } }));
    writeFileSync(join(dir, "bun.lock"), "");
    expect(resolvePreviewCommand(dir, {}, () => null)!.cmd).toEqual(["bun", "run", "preview:worktree"]);
  });
});
