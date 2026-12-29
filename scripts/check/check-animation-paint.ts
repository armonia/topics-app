#!/usr/bin/env bun
/**
 * scripts/check-animation-paint.ts: fail when a looping animation touches a
 * property that repaints.
 *
 * Why: `background-position` swept through the text of every live timer and
 * turn phrase repainted a gradient on every frame, once per element, and kept
 * the WebKit GPU process above a full core with the window merely open. A loop
 * runs for as long as an agent works, so it may only touch what the compositor
 * moves on its own. The list is what is ALLOWED, not what is forbidden: a
 * property nobody thought of is red until someone shows it is free.
 *
 * Read in `client/src`: CSS files, `<style>` blocks and inline `animation`
 * strings in TS/TSX, Tailwind `animate-[…]`, and `.animate()` with
 * `iterations: Infinity`. A loop whose keyframes cannot be found or read is red
 * too. One-shot animations are not this gate's business.
 *
 * Run: `bun run check:animation-paint`
 *      `bun run scripts/check-animation-paint.ts dir` (scan that tree instead)
 */
import { readFileSync, readdirSync, statSync } from "fs";
import { join, relative, resolve } from "path";

const ROOT = resolve(import.meta.dir, "../..");
const SCAN_ROOT = "client/src";
const EXTENSIONS = /\.(css|tsx?|jsx?)$/;
const TEST_FILE = /\.test\.[tj]sx?$/;

export const ALLOWED = new Set(["opacity", "transform", "translate", "rotate", "scale"]);
/** Keyframe settings and `.animate()` options per frame: they name no painted property. */
const NOT_A_PROPERTY = new Set(["animation-timing-function", "offset", "easing", "composite"]);
/** Tailwind's own loops (`animate-spin` and friends), all on transform and opacity. */
const BUILT_IN = new Set(["spin", "ping", "pulse", "bounce"]);
/** The words an `animation` shorthand is made of besides the keyframe name. */
const SHORTHAND_WORDS = new Set([
  "infinite", "linear", "ease", "ease-in", "ease-out", "ease-in-out", "step-start", "step-end",
  "normal", "reverse", "alternate", "alternate-reverse", "none", "forwards", "backwards", "both",
  "running", "paused",
]);

export interface Source { file: string; text: string }
export interface Hit { file: string; line: number; problem: string }

/** Comments become spaces, so offsets and line numbers stay where they were. */
function blankComments(text: string, css: boolean): string {
  const blank = (m: string) => m.replace(/[^\n]/g, " ");
  const out = text.replace(/\/\*[\s\S]*?\*\//g, blank);
  return css ? out : out.replace(/(^|[^:\\])\/\/.*$/gm, (m, lead: string) => lead + blank(m.slice(lead.length)));
}

const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;

/** The index just past the bracket that closes the one at `open`. */
function closing(text: string, open: number): number {
  const pair = { "{": "}", "(": ")", "[": "]" }[text[open] as "{" | "(" | "["];
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === text[open]) depth++;
    else if (text[i] === pair && --depth === 0) return i + 1;
  }
  return text.length;
}

function keyframesOf(sources: Source[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const { text } of sources) {
    for (const m of text.matchAll(/@keyframes\s+([\w-]+)\s*\{/g)) {
      const open = m.index + m[0].length - 1;
      const body = text.slice(open + 1, closing(text, open) - 1);
      const props = out.get(m[1]!) ?? new Set<string>();
      for (const frame of body.matchAll(/\{([^{}]*)\}/g)) {
        for (const p of frame[1]!.matchAll(/(?:^|;)\s*([\w-]+)\s*:/g)) props.add(p[1]!);
      }
      out.set(m[1]!, props);
    }
  }
  return out;
}

function painted(props: Iterable<string>): string[] {
  return [...props].filter((p) => !ALLOWED.has(p) && !NOT_A_PROPERTY.has(p));
}

/** The problems of one looping shorthand value, or `animation-name` list. */
function judge(value: string, keyframes: Map<string, Set<string>>): string[] {
  const problems: string[] = [];
  for (const part of value.replace(/!important/g, "").replace(/\([^()]*\)/g, "").split(",")) {
    const words = part.trim().split(/[\s_]+/).filter(Boolean);
    const names = words.filter((w) => /^[A-Za-z_-][\w-]*$/.test(w) && !SHORTHAND_WORDS.has(w) && w !== "steps" && w !== "cubic-bezier");
    // `animate-[a_b_1s]` splits on underscores: a keyframe name that carries one is tried whole first.
    const name = [...keyframes.keys()].find((k) => new RegExp(`(^|[\\s_])${k}($|[\\s_])`).test(part)) ?? names[0];
    if (!name) {
      problems.push(`looping animation with no readable keyframe name: \`${part.trim()}\``);
      continue;
    }
    const props = keyframes.get(name);
    if (!props) {
      if (!BUILT_IN.has(name)) problems.push(`looping animation \`${name}\` has no @keyframes under ${SCAN_ROOT}`);
      continue;
    }
    const bad = painted(props);
    if (bad.length) problems.push(`looping animation \`${name}\` repaints: ${bad.join(", ")}`);
  }
  return problems;
}

export function scan(input: Source[]): Hit[] {
  const sources = input.map(({ file, text }) => ({ file, text: blankComments(text, file.endsWith(".css")) }));
  const keyframes = keyframesOf(sources);
  const hits: Hit[] = [];
  for (const { file, text } of sources) {
    const report = (index: number, problems: string[]) => {
      for (const problem of problems) hits.push({ file, line: lineAt(text, index), problem });
    };
    // CSS declarations, in stylesheets and in the CSS a component writes inline.
    for (const block of text.matchAll(/\{([^{}]*)\}/g)) {
      const body = block[1]!;
      const decl = (prop: string) => new RegExp(`(?:^|;)\\s*(${prop})\\s*:\\s*([^;{}'"\`]+?)\\s*(?=;|$)`, "g");
      for (const d of body.matchAll(decl("animation|--animate-[\\w-]+"))) {
        const loops = d[2]!.split(/,(?![^()]*\))/).filter((p) => /\binfinite\b/.test(p));
        report(block.index + 1 + d.index, loops.flatMap((p) => judge(p, keyframes)));
      }
      for (const d of body.matchAll(decl("animation-iteration-count"))) {
        if (!d[2]!.includes("infinite")) continue;
        const named = [...body.matchAll(decl("animation-name|animation"))].map((n) => n[2]!);
        report(block.index + 1 + d.index, named.length
          ? named.flatMap((n) => judge(n, keyframes))
          : ["`animation-iteration-count: infinite` without its animation name in the same rule"]);
      }
    }
    if (file.endsWith(".css")) continue;
    // Style objects and `el.style.animation = …`.
    for (const m of text.matchAll(/\banimation\s*[:=]\s*(['"`])((?:(?!\1)[^\n])*\binfinite\b(?:(?!\1)[^\n])*)\1/g)) {
      report(m.index, judge(m[2]!, keyframes));
    }
    for (const m of text.matchAll(/\banimationIterationCount\s*[:=]\s*['"`]infinite/g)) {
      report(m.index, ["inline `animationIterationCount: infinite`: write the loop as a class with its keyframes"]);
    }
    for (const m of text.matchAll(/\banimate-\[([^\]\s]*infinite[^\]\s]*)\]/g)) {
      report(m.index, judge(m[1]!, keyframes));
    }
    for (const m of text.matchAll(/\.animate\(/g)) {
      const call = text.slice(m.index, closing(text, m.index + m[0].length - 1));
      if (!/iterations\s*:\s*Infinity/.test(call)) continue;
      const first = call.slice(m[0].length).trimStart();
      if (!/^[[{]/.test(first)) {
        report(m.index, ["looping `.animate()` with keyframes the gate cannot read: write them in the call"]);
        continue;
      }
      const frames = first.slice(0, closing(first, 0));
      const props = [...frames.matchAll(/[{,]\s*([A-Za-z]+)\s*:/g)].map((p) => p[1]!.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`));
      const bad = painted(new Set(props));
      if (bad.length) report(m.index, [`looping \`.animate()\` repaints: ${bad.join(", ")}`]);
    }
  }
  return hits;
}

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (EXTENSIONS.test(name) && !TEST_FILE.test(name)) out.push(p);
  }
  return out;
}

if (import.meta.main) {
  const dir = resolve(process.argv[2] ?? join(ROOT, SCAN_ROOT));
  const files = walk(dir, []);
  const hits = scan(files.map((f) => ({ file: relative(ROOT, f).replaceAll("\\", "/"), text: readFileSync(f, "utf8") })));
  if (hits.length) {
    console.error(`check:animation-paint: ${hits.length} looping animation(s) that repaint.`);
    for (const h of hits) console.error(`  ${h.file}:${h.line}  ${h.problem}`);
    console.error("A loop may only touch opacity or transform (see `live-breathe` in client/src/index.css).");
    process.exit(1);
  }
  console.log(`check:animation-paint: ok (${files.length} files, every looping animation stays on the compositor).`);
}
