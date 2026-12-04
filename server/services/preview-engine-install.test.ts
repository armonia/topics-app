/**
 * @covers KANBAN-119
 *
 * The WebKit install of the preview never hangs: stock installer deadline, then system extractor.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installWebkit, parseDryRun, type RunFn } from "./preview-engine-install";

const made: string[] = [];
afterEach(async () => { for (const d of made.splice(0)) await rm(d, { recursive: true, force: true }); });

const dryOut = (dir: string) => `WebKit 26.4 (playwright webkit v2272)
  Install location:    ${dir}
  Download url:        https://a/x.zip
  Download fallback 1: https://b/x.zip

FFmpeg (playwright ffmpeg v1011)
  Install location:    /nope
  Download url:        https://a/f.zip
`;

describe("installWebkit", () => {
  it("parses the WebKit block of the dry run only", () => {
    expect(parseDryRun(dryOut("/c/webkit-1"))).toEqual({ dir: "/c/webkit-1", urls: ["https://a/x.zip", "https://b/x.zip"] });
  });

  it("falls back to system extraction when the stock installer hangs", async () => {
    const root = await mkdtemp(join(tmpdir(), "pw-test-"));
    made.push(root);
    const dir = join(root, "webkit-1");
    const calls: string[] = [];
    const run: RunFn = async (argv) => {
      calls.push(argv[0] === "npx" ? argv.slice(-2).join(" ") : argv[0]);
      if (argv.includes("--dry-run")) return { code: 0, out: dryOut(dir), timedOut: false };
      if (argv.at(-1) === "webkit") return { code: 124, out: "", timedOut: true };
      if (argv[0] === "curl") return { code: 0, out: "", timedOut: false };
      return { code: 0, out: "", timedOut: false }; // ditto / unzip
    };
    const logs: unknown[][] = [];
    const code = await installWebkit(["npx"], { run, log: (...a) => logs.push(a), stockTimeoutMs: 1, stepTimeoutMs: 1 });
    expect(code).toBe(0);
    expect(existsSync(join(dir, "INSTALLATION_COMPLETE"))).toBe(true);
    expect(String(logs[0][0])).toContain("hung and was killed");
    expect(calls.some((c) => c === "ditto" || c === "unzip")).toBe(true);
  });

  it("reports failure when the download fails too", async () => {
    const run: RunFn = async (argv) => {
      if (argv.includes("--dry-run")) return { code: 0, out: dryOut("/tmp/never"), timedOut: false };
      if (argv[0] === "curl" || argv.at(-1) === "webkit") return { code: 1, out: "", timedOut: false };
      return { code: 0, out: "", timedOut: false };
    };
    expect(await installWebkit(["npx"], { run, log: () => {}, stockTimeoutMs: 1, stepTimeoutMs: 1 })).toBe(1);
  });
});
