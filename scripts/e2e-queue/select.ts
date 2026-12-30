#!/usr/bin/env bun
/**
 * scripts/e2e-queue/select.ts - which e2e specs a merge group could run instead
 * of the whole tier, built on the selection of check-e2e-touched.ts.
 *
 * WHY. A queue run is about 4,700 browser tests, about 200 machine-minutes over
 * eight shards. `selectSpecs` (the touched-specs gate) is not enough to decide
 * what the queue may skip: it caps the selection, drops "furniture" testids and
 * ignores whatever it cannot link. A gate that adds specs can afford to miss; a
 * gate that removes them cannot. So here every doubt answers "full".
 *
 * WHAT MAY BE REDUCED, and nothing else:
 *   - documentation, the landing page, the desktop shell, unit tests: no spec
 *     of their own;
 *   - a changed spec: it runs;
 *   - a changed module under client/src/components: the specs naming a testid
 *     it draws (or, when it draws none or forwards one, a testid of whoever
 *     renders it), the specs importing it, the specs of its area.
 * Server, shared, configuration, workflows, e2e helpers, styles, hooks, state,
 * a deleted component, a component of the app shell or one that composes many
 * others, a component no spec can be linked to, and any file not listed
 * above: the whole suite.
 *
 * ALWAYS IN A REDUCED RUN: the smoke of ci-impact.ts and every spec that names
 * no testid of the client (it reads roles, text or boxes, so no change can be
 * traced to it, and leaving it out would be a guess).
 *
 * IT ONLY OBSERVES. ci.yml computes this selection on every merge group and
 * records what it would have skipped (scripts/e2e-queue/observe.ts); the plan
 * is reduced only when the repository variable E2E_QUEUE_SELECT is "1", and it
 * is not set. What has to be true before setting it: docs/e2e-queue-selection.md.
 *
 * USAGE
 *   bun run scripts/e2e-queue/select.ts (--from-main | --base <sha>) [--head <sha>] [--out f.json] [--plan-out only.json]
 */
import { writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { areaTokens } from "../check-e2e-touched.ts";
import { SMOKE_SPECS } from "../ci-impact.ts";
import { resolveSpecifier, specifiersOf } from "../test-touched.ts";

export interface Change {
  /** git name-status letter: A, M, D (renames are read as D plus A). */
  status: string;
  path: string;
}

/** A tree of the repository at one commit. */
export interface Tree {
  files: readonly string[];
  read(path: string): string | null;
}

export type QueueSelection =
  | { kind: "full"; reason: string }
  | { kind: "reduced"; specs: string[]; skipped: string[]; reasons: Record<string, string> };

/** Changes no browser test reads. `native/` and `.github/` are NOT here: the shards build and run both. */
const INERT: readonly RegExp[] = [
  /^docs\//,
  /^openspec\//,
  /^[^/]+\.md$/,
  /^LICENSE$/,
  /^landing\//,
  /^desktop-tauri\//,
  /\.test\.tsx?$/,
  /^tests\/(unit|integration|tauri-shell|voice|manual|contract|gate-table|features)\//,
  /^tests\/e2e\/[^/]+\.md$/,
];

const COMPONENTS = "client/src/components/";
const isSpec = (f: string) => /^tests\/e2e\/[^/]+\.spec\.ts$/.test(f);
const isComponentModule = (f: string) => f.startsWith(COMPONENTS) && /\.tsx?$/.test(f) && !/\.d\.ts$/.test(f);
const isClientModule = (f: string) => f.startsWith("client/src/") && /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f);

/** Shortest static prefix of a template testid that still says which element it is. */
const MIN_PREFIX = 4;

const TEST_ID_SITE = /(?:data-testid|\btestId|\bTestId)\s*(?:=|:|\?\?)\s*|\bgetByTestId\(\s*/g;
const STRING_LITERAL = /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g;

/**
 * Every testid a source puts in the DOM, and whether some of them cannot be
 * read from the text (`data-testid={props.id}`, a template with no usable
 * prefix): then the file's own list is not the whole story.
 */
export function drawnTestIds(source: string): { ids: string[]; opaque: boolean } {
  let found = drawn.get(source);
  if (!found) drawn.set(source, (found = readTestIds(source)));
  return found;
}

const drawn = new Map<string, { ids: string[]; opaque: boolean }>();

function readTestIds(source: string): { ids: string[]; opaque: boolean } {
  const ids = new Set<string>();
  let opaque = false;
  const take = (quote: string, body: string) => {
    const cut = quote === "`" ? body.indexOf("${") : -1;
    const id = (cut < 0 ? body : body.slice(0, cut)).trim();
    if (cut >= 0 && id.length < MIN_PREFIX) opaque = true;
    else if (/^[A-Za-z0-9][\w:.-]*$/.test(id)) ids.add(id);
  };
  for (const m of source.matchAll(TEST_ID_SITE)) {
    let at = m.index + m[0].length;
    if (source[at] === "{") {
      let depth = 0;
      let end = at;
      for (; end < source.length && end < at + 600; end++) {
        if (source[end] === "{") depth++;
        else if (source[end] === "}" && --depth === 0) break;
      }
      const expression = source.slice(at + 1, end);
      const literals = [...expression.matchAll(STRING_LITERAL)];
      for (const l of literals) take(l[1]!, l[2]!);
      // Whatever is left once the literals are gone names a value this file does not spell.
      const rest = expression.replace(STRING_LITERAL, "").replace(/\b(undefined|null|true|false)\b/g, "");
      if (literals.length === 0 ? /[A-Za-z_]/.test(rest) : /(\?\?|\|\||:)\s*[A-Za-z_]|[\w\])]\s*(\?\?|\|\|)/.test(rest)) opaque = true;
    } else {
      STRING_LITERAL.lastIndex = 0;
      const literal = new RegExp(STRING_LITERAL.source, "y");
      literal.lastIndex = at;
      const l = literal.exec(source);
      if (l) take(l[1]!, l[2]!);
      else if (m[0].includes("data-testid")) opaque = true;
    }
  }
  return { ids: [...ids], opaque };
}

/** file -> the client modules that import it. */
function importersOf(head: Tree): Map<string, Set<string>> {
  const known = new Set(head.files);
  const out = new Map<string, Set<string>>();
  for (const file of head.files) {
    if (!isClientModule(file)) continue;
    for (const spec of specifiersOf(head.read(file) ?? "")) {
      const target = resolveSpecifier(spec, file, (c) => known.has(c));
      if (!target || target === file) continue;
      if (!out.has(target)) out.set(target, new Set());
      out.get(target)!.add(file);
    }
  }
  return out;
}

/** Each spec with the text of the e2e helpers it imports: a testid used by a helper is used by the spec. */
function specTexts(head: Tree): Map<string, string> {
  const known = new Set(head.files);
  const out = new Map<string, string>();
  for (const spec of head.files.filter(isSpec)) {
    const seen = new Set<string>([spec]);
    const stack = [spec];
    let text = "";
    while (stack.length) {
      const file = stack.pop()!;
      const source = head.read(file) ?? "";
      text += `\n${source}`;
      for (const s of specifiersOf(source)) {
        const target = resolveSpecifier(s, file, (c) => known.has(c));
        if (target && target.startsWith("tests/") && !target.endsWith(".json") && !seen.has(target)) {
          seen.add(target);
          stack.push(target);
        }
      }
    }
    out.set(spec, text);
  }
  return out;
}

/** The shell of the app: its changes move surfaces whose specs name none of its testids. */
const SHELL = "client/src/components/Layout/";
/** A module that composes this many components is a container, not a surface. */
export const HUB_IMPORTS = 8;

/**
 * Why a changed module is too central to be linked to a few specs, or null.
 * Measured on the queue runs of 17-30/12/2026: every candidate defect the
 * testid link missed sat behind a change to the tab bar, a pane group or the
 * chat pane, seen by specs that name testids drawn elsewhere.
 */
function hubReason(file: string, head: Tree): string | null {
  if (file.startsWith(SHELL)) return `${file} is part of the app shell`;
  const known = new Set(head.files);
  const composed = new Set<string>();
  for (const spec of specifiersOf(head.read(file) ?? "")) {
    const target = resolveSpecifier(spec, file, (c) => known.has(c));
    if (target && target.startsWith(COMPONENTS) && target.endsWith(".tsx")) composed.add(target);
  }
  return composed.size >= HUB_IMPORTS ? `${file} composes ${composed.size} components` : null;
}

/**
 * The testids that stand for a changed component, or the reason it has none.
 * A module that draws no testid, or forwards one, is measured through whoever
 * renders it; a climb that leaves components/ reaches the whole app.
 */
function idsOfComponent(
  file: string,
  head: Tree,
  base: Tree,
  importers: () => Map<string, Set<string>>,
): { ids: Set<string> } | { full: string } {
  const own = [head.read(file), base.read(file)].map((s) => drawnTestIds(s ?? ""));
  const ids = new Set(own.flatMap((o) => o.ids));
  const climbs = ids.size === 0 || own[0]!.opaque;
  const seen = new Set<string>([file]);
  const stack = [...(importers().get(file) ?? [])];
  if (climbs && stack.length === 0) return { full: `${file} draws no testid of its own and nothing imports it` };
  while (stack.length) {
    const parent = stack.pop()!;
    if (seen.has(parent)) continue;
    seen.add(parent);
    if (!parent.startsWith(COMPONENTS)) {
      if (climbs) return { full: `${file} is rendered by ${parent}, outside components/` };
      continue;
    }
    const drawn = drawnTestIds(head.read(parent) ?? "");
    for (const id of drawn.ids) ids.add(id);
    // One level of parents is always read; further up only while nothing names the surface.
    if (climbs && (drawn.ids.length === 0 || drawn.opaque)) {
      const up = [...(importers().get(parent) ?? [])];
      if (up.length === 0 && drawn.ids.length === 0) return { full: `${file}: ${parent} draws no testid and nothing imports it` };
      stack.push(...up);
    }
  }
  return ids.size ? { ids } : { full: `${file} cannot be tied to any testid` };
}

/**
 * Whether a spec names a testid that is distinctive enough to link it to a
 * surface (two words, eight characters: `row` or `panel` are in every file).
 * Its hyphen prefixes count, for `pane-add-menu-${type}`.
 */
function namesATestId(text: string, ids: ReadonlySet<string>): boolean {
  for (const [token] of text.matchAll(/[A-Za-z0-9]+(?:-[A-Za-z0-9]+)+/g)) {
    for (let cut = token.length; cut >= 8; cut = token.lastIndexOf("-", cut - 1)) {
      if (ids.has(token.slice(0, cut))) return true;
    }
  }
  return false;
}

export function selectQueueSpecs(changes: readonly Change[], head: Tree, base: Tree): QueueSelection {
  if (changes.length === 0) return { kind: "full", reason: "no changed file is known" };
  const specs = head.files.filter(isSpec);
  const known = new Set(specs);
  const components: string[] = [];
  const reasons: Record<string, string> = {};
  const keep = (spec: string, why: string) => {
    if (known.has(spec)) reasons[spec] ??= why;
  };
  for (const { status, path } of changes) {
    if (INERT.some((p) => p.test(path))) continue;
    if (isSpec(path)) {
      keep(path, "the spec itself changed");
      continue;
    }
    if (isComponentModule(path)) {
      if (status === "D") return { kind: "full", reason: `${path} was deleted` };
      components.push(path);
      continue;
    }
    return { kind: "full", reason: `${path} is not a component, a spec or documentation` };
  }

  const texts = specTexts(head);
  if (components.length) {
    let cache: Map<string, Set<string>> | null = null;
    const importers = () => (cache ??= importersOf(head));
    for (const file of components) {
      const hub = hubReason(file, head);
      if (hub) return { kind: "full", reason: hub };
      const found = idsOfComponent(file, head, base, importers);
      if ("full" in found) return { kind: "full", reason: found.full };
      const ids = [...found.ids];
      const tokens = areaTokens(file);
      const tail = new RegExp(`from\\s+["'][^"']*${basename(dirname(file))}/${basename(file).replace(/\.tsx?$/, "")}["']`);
      let linked = 0;
      for (const spec of specs) {
        const text = texts.get(spec)!;
        const name = basename(spec, ".spec.ts");
        const id = ids.find((i) => text.includes(i));
        const why = id
          ? `${file} draws or renders "${id}"`
          : tail.test(text)
            ? `${file} is imported by the spec`
            : tokens.some((t) => name === t || name.startsWith(`${t}-`))
              ? `${file} is in the spec's area`
              : null;
        if (!why) continue;
        linked++;
        keep(spec, why);
      }
      if (linked === 0) return { kind: "full", reason: `${file} is linked to no spec` };
    }
  }

  const clientIds = new Set<string>();
  for (const file of head.files.filter(isClientModule)) for (const id of drawnTestIds(head.read(file) ?? "").ids) clientIds.add(id.replace(/-+$/, ""));
  for (const spec of specs) {
    if (!reasons[spec] && !namesATestId(texts.get(spec)!, clientIds)) keep(spec, "names no testid: no change can be traced to it");
  }
  for (const s of SMOKE_SPECS) keep(`tests/e2e/${s}`, "smoke");
  const picked = Object.keys(reasons).sort();
  return { kind: "reduced", specs: picked, skipped: specs.filter((s) => !reasons[s]).sort(), reasons };
}

function git(args: string[], cwd: string, input?: string): Buffer {
  const p = Bun.spawnSync(["git", ...args], { cwd, stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`git ${args.slice(0, 3).join(" ")}: ${p.stderr.toString().trim()}`);
  return p.stdout;
}

const blobs = new Map<string, string>();
/** Only what the selection reads is loaded: client sources and the tests. */
const READ_BY_SELECTION = /^(client\/src|tests)\/.*\.(ts|tsx|mjs|js)$/;

/** A tree read on first use: a diff that names a server file needs none. */
function lazy(load: () => Tree): Tree {
  let tree: Tree | null = null;
  const get = () => (tree ??= load());
  return {
    get files() {
      return get().files;
    },
    read: (path) => get().read(path),
  };
}

/** The tree of a commit, read from git objects: no checkout needed. */
export function gitTree(rev: string, cwd: string = process.cwd()): Tree {
  const entries = new Map<string, string>();
  for (const line of git(["ls-tree", "-r", "-z", "--full-tree", rev], cwd).toString().split("\0")) {
    const tab = line.indexOf("\t");
    if (tab > 0) entries.set(line.slice(tab + 1), line.slice(0, tab).split(" ")[2]!);
  }
  const missing = [...new Set([...entries].filter(([p, sha]) => READ_BY_SELECTION.test(p) && !blobs.has(sha)).map(([, sha]) => sha))];
  if (missing.length) {
    const out = git(["cat-file", "--batch"], cwd, `${missing.join("\n")}\n`);
    let at = 0;
    for (const sha of missing) {
      const lineEnd = out.indexOf(10, at);
      const size = Number(out.subarray(at, lineEnd).toString().split(" ")[2]);
      blobs.set(sha, out.subarray(lineEnd + 1, lineEnd + 1 + size).toString());
      at = lineEnd + 1 + size + 1;
    }
  }
  return { files: [...entries.keys()], read: (path) => blobs.get(entries.get(path) ?? "") ?? null };
}

/** `git diff base head` as changes, renames split into delete and add. */
export function changesBetween(base: string, head: string, cwd: string = process.cwd()): Change[] {
  const parts = git(["diff", "--name-status", "--no-renames", "-z", base, head], cwd).toString().split("\0");
  const out: Change[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) out.push({ status: parts[i]!, path: parts[i + 1]! });
  return out;
}

/**
 * WHAT A GROUP CAN PUT ON MAIN is not its own diff. The queue is HEADGREEN: a
 * green head merges the entries ahead of it too, whatever their own runs said.
 * So the selection reads from where the group left main, which holds every
 * change still queued in front of it, never from `merge_group.base_sha` (the
 * head of the group ahead). Null when that point cannot be found.
 */
export function mainBase(head: string, cwd: string = process.cwd()): string | null {
  try {
    // The queue's checkout is one commit deep; five entries at most sit ahead.
    git(["fetch", "--quiet", "--no-tags", "--depth=200", "origin", "+refs/heads/main:refs/remotes/origin/main", head], cwd);
    return git(["merge-base", "refs/remotes/origin/main", head], cwd).toString().trim() || null;
  } catch {
    return null;
  }
}

/** The selection of one diff. Anything that goes wrong is a full run, with the reason. */
export function selectForRange(base: string, head: string, cwd: string = process.cwd()): QueueSelection {
  try {
    return selectQueueSpecs(changesBetween(base, head, cwd), lazy(() => gitTree(head, cwd)), lazy(() => gitTree(base, cwd)));
  } catch (e) {
    return { kind: "full", reason: `selection failed: ${(e as Error).message}` };
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const arg = (name: string) => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : argv[i + 1];
  };
  const head = arg("--head") ?? "HEAD";
  // `--from-main` is the queue's call; `--base` reads any range by hand.
  const base = argv.includes("--from-main") ? mainBase(head) : (arg("--base") ?? null);
  if (!base && !argv.includes("--from-main")) {
    console.error("usage: e2e-queue/select.ts (--from-main | --base <sha>) [--head <sha>] [--out f.json] [--plan-out only.json]");
    process.exit(2);
  }
  const selection: QueueSelection = base ? selectForRange(base, head) : { kind: "full", reason: "no merge base with main" };
  console.log(
    selection.kind === "full"
      ? `e2e-queue-select: whole suite (${selection.reason})`
      : `e2e-queue-select: ${selection.specs.length} spec(s) would run, ${selection.skipped.length} would be skipped`,
  );
  const out = arg("--out");
  if (out) writeFileSync(out, JSON.stringify(selection, null, 2));
  const planOut = arg("--plan-out");
  // The shape `e2e-plan-shards.ts --only` reads. No file means the whole tier.
  if (planOut && selection.kind === "reduced") writeFileSync(planOut, JSON.stringify({ files: selection.specs.map((s) => basename(s)) }));
}
