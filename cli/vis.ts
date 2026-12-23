import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runVision } from "./vision";
import { runJury, runWatch } from "./vis-video";

export const VIS_USAGE = `usage: topics vis <command> ...
  ocr FILE [--lang eng]          text from an image (tesseract)
  ask FILE "question"            ask about an image (cloud vision)
  desc FILE [--long]             describe an image
  point FILE "object"            coordinates of an element
  diff A B [--threshold 0.1] [--out map.png]   share of differing pixels, exit 1 over the threshold
  frames VIDEO [--every S] [--out DIR]         extract frames
  sheet VIDEO [--out FILE]       one contact-sheet image for a video
  side-by-side IMG IMG [IMG [IMG]] [--out FILE] [--labels a,b]   same-height montage with labels
  qr FILE                        read QR and barcodes (zbarimg)
  meta FILE                      size, format, EXIF
  crop FILE X Y W H [--out F]    crop (0-1 fractions or pixels)
  shrink FILE [--max N] [--out F]  downscale to fit a context
  watch VIDEO "question" [--fps N] [--from S --to S]   read a video in motion (Gemini; the video leaves the machine)
  giuria VIDEO --atteso X --scelte "A; B"       blind jury of models, exit 0 green / 1 red / 3 uncertain
  doctor                         what is installed and what is missing
Needs imagemagick, ffmpeg, tesseract, zbar on PATH where used.`;

type Result = { code: number; out: string };
const fail = (out: string, code = 1): Result => ({ code, out });
// Homebrew binaries are not on a non-interactive PATH (hooks, launchd, agents).
const PATH = `${process.env.PATH ?? ""}:/opt/homebrew/bin:/usr/local/bin`;

function run(bin: string, args: string[]): { code: number; stdout: string; stderr: string } {
  const r = spawnSync(bin, args, { encoding: "utf8", env: { ...process.env, PATH } });
  if (r.error) return { code: 127, stdout: "", stderr: `missing tool: ${bin}` };
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function opt(args: string[], name: string, fallback: string): string {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

/** Positional args: everything that is not a `--flag value` pair. */
function positional(args: string[], valueFlags: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (valueFlags.includes(args[i])) i++;
    else if (!args[i].startsWith("--")) out.push(args[i]);
  }
  return out;
}

const tmpPng = (tag: string) => join(mkdtempSync(join(tmpdir(), `vis-${tag}-`)), "out.png");

/** Magick's `compare -metric AE` prints "count (fraction)"; the fraction is what a threshold is measured against. */
export function parseCompare(raw: string): { pixels: number; ratio: number | null } {
  const pixels = Number(raw.trim().split(/\s+/)[0]) || 0;
  const m = /\(([0-9.e+-]+)\)/.exec(raw);
  return { pixels, ratio: m ? Number(m[1]) : null };
}

function cmdDiff(args: string[]): Result {
  const [a, b] = positional(args, ["--threshold", "--out"]);
  if (!a || !b) return fail("usage: topics vis diff A B [--threshold 0.1] [--out map.png]", 2);
  for (const f of [a, b]) if (!existsSync(f)) return fail(`file not found: ${f}`);
  const threshold = Number(opt(args, "--threshold", "0.1"));
  const out = opt(args, "--out", tmpPng("diff"));
  const dim = (f: string) => run("magick", ["identify", "-format", "%w %h", f]).stdout.trim().split(" ").map(Number);
  const [w, h] = dim(a);
  let right = b;
  const [bw, bh] = dim(b);
  const notes: string[] = [];
  // Two screenshots of one screen can differ by a pixel (scrollbar, browser chrome): resize B instead of failing.
  if (bw !== w || bh !== h) {
    right = tmpPng("b");
    run("magick", [b, "-resize", `${w}x${h}!`, right]);
    notes.push(`sizes differ (${w}x${h} vs ${bw}x${bh}): B resized`);
  }
  // The threshold is a FRACTION: 1 means 100% and always passes, so say it instead of staying silent.
  if (threshold >= 1) notes.push(`warning: --threshold ${threshold} is a fraction (0-1), so it always passes; use 0.01 for 1%`);
  const c = run("magick", ["compare", "-metric", "AE", a, right, out]);
  const { pixels, ratio } = parseCompare(c.stderr);
  const r = ratio ?? (w * h > 0 ? pixels / (w * h) : 0);
  const lines = [...notes, `differing pixels: ${pixels} / ${w * h}  (${(r * 100).toFixed(4)}%)`, `map: ${out}`];
  if (r > threshold) return fail([...lines, `OVER THRESHOLD (${threshold})`].join("\n"));
  return { code: 0, out: [...lines, `within threshold (${threshold})`].join("\n") };
}

function cmdCrop(args: string[]): Result {
  const [file, ...nums] = positional(args, ["--out"]);
  if (!file || nums.length !== 4) return fail("usage: topics vis crop FILE X Y W H [--out F]", 2);
  const [w, h] = run("magick", ["identify", "-format", "%w %h", file]).stdout.trim().split(" ").map(Number);
  const [x, y, cw, ch] = nums.map(Number);
  const px = (v: number, full: number) => (v <= 1 ? Math.round(v * full) : Math.round(v));
  const out = opt(args, "--out", tmpPng("crop"));
  const r = run("magick", [file, "-crop", `${px(cw, w)}x${px(ch, h)}+${px(x, w)}+${px(y, h)}`, "+repage", out]);
  return r.code === 0 ? { code: 0, out } : fail(r.stderr);
}

export async function runVis(args: string[]): Promise<Result> {
  const [cmd, ...rest] = args;
  if (!cmd || cmd === "--help" || cmd === "-h" || rest.includes("--help")) return { code: 0, out: VIS_USAGE };
  const file = rest[0];
  const needFile = () => (file && existsSync(file) ? null : fail(`file not found: ${file ?? "(none)"}`));
  switch (cmd) {
    case "ocr": {
      const e = needFile();
      if (e) return e;
      const r = run("tesseract", [file, "-", "-l", opt(rest, "--lang", "eng")]);
      return r.code === 0 ? { code: 0, out: r.stdout.trim() } : fail(r.stderr || "tesseract failed");
    }
    case "ask":
    case "desc":
    case "point": {
      const e = needFile();
      if (e) return e;
      if (cmd === "ask") return runVision([file, rest[1] ?? ""]);
      if (cmd === "point") return runVision([file, "--point", rest[1] ?? ""]);
      return runVision(rest.includes("--long") ? [file, "--long"] : [file]);
    }
    case "watch":
    case "video":
      return runWatch(rest);
    case "giuria":
    case "jury":
      return runJury(rest);
    case "diff":
      return cmdDiff(rest);
    case "frames": {
      const e = needFile();
      if (e) return e;
      const out = opt(rest, "--out", mkdtempSync(join(tmpdir(), "vis-frames-")));
      const every = opt(rest, "--every", "2");
      const r = run("ffmpeg", ["-loglevel", "error", "-i", file, "-vf", `fps=1/${every}`, join(out, "frame-%03d.png")]);
      return r.code === 0 ? { code: 0, out: `frames (one every ${every}s) in: ${out}` } : fail(r.stderr);
    }
    case "sheet": {
      const e = needFile();
      if (e) return e;
      const out = opt(rest, "--out", tmpPng("sheet"));
      const r = run("ffmpeg", ["-loglevel", "error", "-y", "-i", file, "-vf", "fps=1/2,scale=320:-1,tile=4x4", "-frames:v", "1", out]);
      return r.code === 0 ? { code: 0, out } : fail(r.stderr);
    }
    case "affianca":
    case "side-by-side": {
      const imgs = positional(rest, ["--out", "--labels"]);
      if (imgs.length < 2 || imgs.length > 4) return fail("usage: topics vis side-by-side IMG IMG [IMG [IMG]] [--out FILE]", 2);
      for (const f of imgs) if (!existsSync(f)) return fail(`file not found: ${f}`);
      const defaults = imgs.length === 4 ? ["reference", "one", "two", "three"] : imgs.length === 3 ? ["reference", "before", "after"] : ["reference", "after"];
      const labels = opt(rest, "--labels", process.env.VIS_LABELS ?? "") ? opt(rest, "--labels", process.env.VIS_LABELS ?? "").split(",") : defaults;
      const out = opt(rest, "--out", tmpPng("side"));
      // Common height 900 px keeps a 2x reference and a 1x screenshot comparable by eye.
      const margs = imgs.flatMap((f, i) => ["-label", labels[i] ?? "", f]);
      const r = run("magick", ["montage", "-pointsize", "28", ...margs, "-tile", `${imgs.length}x1`, "-geometry", "x900+16+16", "-background", "#f4f4f4", out]);
      return r.code === 0 && existsSync(out) ? { code: 0, out } : fail(r.stderr || "montage produced nothing");
    }
    case "qr": {
      const e = needFile();
      if (e) return e;
      const r = run("zbarimg", ["--quiet", file]);
      return r.code === 0 ? { code: 0, out: r.stdout.trim() } : fail(r.stderr || "no code found");
    }
    case "meta": {
      const e = needFile();
      if (e) return e;
      const r = run("magick", ["identify", "-verbose", file]);
      return r.code === 0 ? { code: 0, out: r.stdout.trim() } : fail(r.stderr);
    }
    case "crop":
      return cmdCrop(rest);
    case "shrink": {
      const e = needFile();
      if (e) return e;
      const out = opt(rest, "--out", tmpPng("shrink"));
      const max = opt(rest, "--max", "1568");
      const r = run("magick", [file, "-resize", `${max}x${max}>`, out]);
      return r.code === 0 ? { code: 0, out } : fail(r.stderr);
    }
    case "doctor": {
      const tools = ["magick", "ffmpeg", "tesseract", "zbarimg"];
      const lines = tools.map((t) => `${run("which", [t]).code === 0 ? "ok     " : "MISSING"} ${t}`);
      return { code: lines.some((l) => l.startsWith("MISSING")) ? 1 : 0, out: lines.join("\n") };
    }
    default:
      return fail(`unknown vis command: ${cmd}\n${VIS_USAGE}`, 2);
  }
}
