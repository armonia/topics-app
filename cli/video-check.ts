import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import videoCheckSource from "./assets/video-check.py.txt" with { type: "text" };

export const VIDEO_CHECK_USAGE = `usage: topics video-check VIDEO [--audio TRACK] [--beat-tol-ms 80] [--json]
       topics video-check --selftest
Checks a video before showing it: cuts off the beat, repeated clips, a face that changes
between scenes. Exit 0 clean, 1 problems found, 2 error.
Needs python3 with opencv-python and numpy; face models are downloaded on first use.`;

export function runVideoCheck(args: string[]): { code: number; out: string } {
  if (args.includes("--help") || args.includes("-h")) return { code: 0, out: VIDEO_CHECK_USAGE };
  // The checker is Python/OpenCV: it ships inside the CLI as text and runs from a temp file.
  const dir = mkdtempSync(join(tmpdir(), "video-check-"));
  try {
    const script = join(dir, "video_check.py");
    writeFileSync(script, videoCheckSource);
    const r = spawnSync("python3", [script, ...args], { encoding: "utf8" });
    if (r.error) return { code: 2, out: "python3 not found" };
    return { code: r.status ?? 2, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trimEnd() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
