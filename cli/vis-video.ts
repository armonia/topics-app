import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import watchSource from "./assets/watch.py.txt" with { type: "text" };
import jurySource from "./assets/giuria.py.txt" with { type: "text" };

type Result = { code: number; out: string };

export const WATCH_USAGE = `usage: topics vis watch VIDEO "question" [--fps N] [--model M] [--from S --to S]
Reads the video in motion with Gemini (GEMINI_API_KEY, or on macOS the Keychain item service
"gemini" account "api-key"). THE VIDEO LEAVES THE MACHINE: no real data.
When Gemini is busy (exit 75) falls back to codex on up to 24 frames. VIS_WATCH_BACKEND=codex skips Gemini.`;

export const JURY_USAGE = `usage: topics vis giuria VIDEO --atteso "X" --scelte "A; B; X" [--controllo VIDEO] [--positivo VIDEO]
Several models watch blind and pick from a shuffled list. Exit 0 green, 1 red, 3 uncertain.
VIDEO leaves the machine. Optional VIS_CODEX_GATE: command whose exit 10 brakes the codex reader.`;

const PATH = `${process.env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin`;

/** Writes an embedded python asset to a temp dir and runs it. */
function runPython(source: string, name: string, args: string[], env: Record<string, string> = {}): { code: number; stdout: string; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), "vis-py-"));
  try {
    const script = join(dir, name);
    writeFileSync(script, source);
    const r = spawnSync("python3", [script, ...args], { encoding: "utf8", env: { ...process.env, PATH, ...env }, maxBuffer: 64 * 1024 * 1024 });
    if (r.error) return { code: 2, stdout: "", stderr: "python3 not found" };
    return { code: r.status ?? 2, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function flag(args: string[], names: string[], fallback = ""): string {
  for (const n of names) {
    const i = args.indexOf(n);
    if (i >= 0 && args[i + 1]) return args[i + 1];
  }
  return fallback;
}

function geminiKey(): string {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY;
  if (process.platform !== "darwin") return "";
  const r = spawnSync("security", ["find-generic-password", "-s", "gemini", "-a", "api-key", "-w"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
}

/** Fallback: evenly spaced frames to codex when Gemini answers busy. */
function codexFallback(video: string, question: string, fps: number, from: string, to: string): Result {
  const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video], { encoding: "utf8", env: { ...process.env, PATH } });
  const duration = Number(probe.stdout?.trim());
  const t0 = Number(from) || 0;
  const t1 = Number(to) || (Number.isFinite(duration) && duration > 0 ? Math.max(0, duration - 0.1) : 0);
  if (!(t1 > t0)) return { code: 1, out: "cannot read the video duration for the codex fallback" };
  const frames = Math.max(2, Math.min(24, Math.ceil((t1 - t0) * fps)));
  const dir = mkdtempSync(join(tmpdir(), "vis-watch-"));
  try {
    const images: string[] = [];
    for (let i = 0; i < frames; i++) {
      const t = Math.round((t0 + ((t1 - t0) * i) / (frames - 1)) * 0.999 * 100) / 100;
      const file = join(dir, `f${String(i).padStart(2, "0")}.png`);
      const r = spawnSync("ffmpeg", ["-loglevel", "error", "-ss", String(t), "-i", video, "-frames:v", "1", "-vf", "scale=480:-2", file], { env: { ...process.env, PATH }, stdio: "ignore" });
      if (r.status === 0 && existsSync(file)) images.push(file);
    }
    if (!images.length) return { code: 1, out: `no frame extracted from ${video}` };
    const out = join(dir, "out.txt");
    const prompt = `These are ${images.length} frames in time order from the same video, attached here. Look only at them, do not search for files. ${question}`;
    const model = process.env.VIS_WATCH_CODEX_MODEL;
    const argv = ["exec", ...(model ? ["-m", model] : []), "--skip-git-repo-check", "-s", "read-only", ...images.flatMap((f) => ["-i", f]), "-o", out, prompt];
    const r = spawnSync("codex", argv, { cwd: dir, env: { ...process.env, PATH }, stdio: "ignore" });
    if (r.error || r.status !== 0 || !existsSync(out)) return { code: 1, out: "codex fallback failed" };
    return { code: 0, out: spawnSync("cat", [out], { encoding: "utf8" }).stdout.trim() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runWatch(args: string[]): Result {
  const [video, question] = args;
  if (!video || !question || video.startsWith("--")) return { code: 2, out: WATCH_USAGE };
  if (!existsSync(video)) return { code: 1, out: `file not found: ${video}` };
  const fps = flag(args, ["--fps"], "5");
  const model = flag(args, ["--model", "--modello"], process.env.VIS_WATCH_MODEL ?? "gemini-3.8-flash");
  const from = flag(args, ["--from", "--da"]);
  const to = flag(args, ["--to", "--a"]);
  const key = process.env.VIS_WATCH_BACKEND === "codex" ? "" : geminiKey();
  let code = 75;
  let out = "";
  if (key) {
    const r = runPython(watchSource, "watch.py", [video, question, fps, model, from, to], { VIS_KEY: key });
    code = r.code;
    out = r.code === 0 ? r.stdout.trim() : `${r.stdout}${r.stderr}`.trim();
    if (r.code === 0 && r.stderr.trim()) out += `\n${r.stderr.trim()}`;
  }
  if (code === 75) return codexFallback(video, question, Number(fps) || 5, from, to);
  return { code, out };
}

export function runJury(args: string[]): Result {
  if (!args[0] || args[0].startsWith("--")) return { code: args.includes("--help") ? 0 : 2, out: JURY_USAGE };
  const r = runPython(jurySource, "giuria.py", args);
  return { code: r.code, out: `${r.stdout}${r.stderr}`.trim() };
}
