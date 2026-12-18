/**
 * Tools the gateway serves itself, no child process needed:
 *  - on-demand skills: skills kept out of the system listing, read when needed;
 *  - distilled workflows: one folder each (manifest.json + executable `run`).
 * Both folders come from the gateway settings and are empty by default.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { GatewayNativeTool, GatewayCallResult, GatewayToolSpec } from "./gateway";
import { expandEnv } from "./config";

const text = (t: string, isError = false): GatewayCallResult => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });

// ---- skills ----

interface SkillEntry { name: string; path: string; doc: string | null; isDir: boolean }

function skillEntries(dir: string): SkillEntry[] {
  const root = expandEnv(dir);
  if (!root || !existsSync(root)) return [];
  return readdirSync(root)
    .filter((n) => !n.startsWith(".") && n !== "attic.json")
    .flatMap((n) => {
      const p = join(root, n);
      try {
        const isDir = statSync(p).isDirectory();
        if (!isDir && !n.endsWith(".md")) return [];
        const doc = isDir ? join(p, "SKILL.md") : p;
        return [{ name: isDir ? n : n.replace(/\.md$/, ""), path: p, doc: existsSync(doc) ? doc : null, isDir }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** First useful line: the frontmatter description, else the first line of prose. */
function oneLiner(doc: string | null): string {
  if (!doc) return "(no SKILL.md)";
  const t = readFileSync(doc, "utf8");
  const fm = /^---\n([\s\S]*?)\n---/.exec(t);
  const d = fm ? /description:\s*(?:\|[^\n]*\n)?([\s\S]*?)(?=\n[a-zA-Z-]+:\s|$)/.exec(fm[1]) : null;
  if (d) return d[1].replace(/\s+/g, " ").replace(/^["']|["']$/g, "").trim();
  const prose = t.replace(/^---[\s\S]*?---/, "").split("\n").find((l) => l.trim() && !l.startsWith("#"));
  return (prose ?? "(no description)").trim();
}

function tree(p: string, depth = 0): string[] {
  if (depth > 3) return [];
  const out: string[] = [];
  for (const e of readdirSync(p).sort()) {
    const full = join(p, e);
    let st;
    try { st = statSync(full); } catch { continue; }
    out.push(`${"  ".repeat(depth)}${e}${st.isDirectory() ? "/" : ` (${st.size} B)`}`);
    if (st.isDirectory()) out.push(...tree(full, depth + 1));
  }
  return out;
}

const SKILL_TOOLS: GatewayToolSpec[] = [
  {
    name: "skills_list",
    description: "List the on-demand skills (name and one line each). They are kept out of the system listing to save context; use this when you need a capability you do not see among the active skills.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "substring filter on name or description" } } },
  },
  {
    name: "skills_read",
    description: "Return the full SKILL.md of an on-demand skill plus the tree of its attached files. Follow it as you would an active skill.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
  {
    name: "skills_file",
    description: "Read one file attached to an on-demand skill (script, reference, template).",
    inputSchema: { type: "object", properties: { name: { type: "string" }, path: { type: "string", description: "path relative to the skill folder" } }, required: ["name", "path"] },
  },
];

function callSkills(name: string, args: Record<string, unknown>, dir: string): GatewayCallResult {
  if (!dir) return text("No skills folder is configured (gateway setting skillsDir).", true);
  const entries = skillEntries(dir);
  const find = (n: unknown) => entries.find((e) => e.name === n);
  if (name === "skills_list") {
    const q = typeof args.query === "string" ? args.query.toLowerCase() : "";
    const rows = entries.map((e) => ({ name: e.name, desc: oneLiner(e.doc) })).filter((r) => !q || r.name.toLowerCase().includes(q) || r.desc.toLowerCase().includes(q));
    if (rows.length === 0) return text(q ? `no on-demand skill matches "${q}"` : "no on-demand skills");
    return text(`${rows.length} on-demand skills:\n\n${rows.map((r) => `- ${r.name}: ${r.desc.slice(0, 220)}`).join("\n")}\n\nskills_read {name} for the full text.`);
  }
  const e = find(args.name);
  if (!e) return text(`"${String(args.name)}" is not an on-demand skill: try skills_list`, true);
  if (name === "skills_read") {
    if (!e.doc) return text(`"${e.name}" has no readable SKILL.md`, true);
    const files = e.isDir ? tree(e.path).filter((l) => !l.startsWith("SKILL.md")) : [];
    const tail = files.length ? `\n\n---\nAttached files (read with skills_file {name:"${e.name}", path:"<path>"}):\n${files.join("\n")}` : "";
    return text(`${readFileSync(e.doc, "utf8")}${tail}`);
  }
  const rel = typeof args.path === "string" ? args.path : "";
  const target = resolve(e.path, rel);
  // Path traversal guard: the file must stay inside the skill folder.
  if (!rel || target === resolve(e.path) || !target.startsWith(resolve(e.path) + sep)) return text("path outside the skill", true);
  if (!existsSync(target) || statSync(target).isDirectory()) return text(`file not found: ${rel}`, true);
  const size = statSync(target).size;
  if (size > 400_000) return text(`file too large (${size} B)`, true);
  return text(readFileSync(target, "utf8"));
}

// ---- distilled workflows ----

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_OUTPUT_BYTES = 1_000_000;
export const DISTILLED_PREFIX = "distilled__";

interface Distillate { name: string; dir: string; description: string; inputSchema: Record<string, unknown>; timeoutMs: number }

/** Rescanned on every call, so a promoted draft shows up without a restart. Folders starting with "_" or "." are drafts. */
function scanDistilled(dir: string): Map<string, Distillate> {
  const out = new Map<string, Distillate>();
  const root = expandEnv(dir);
  if (!root || !existsSync(root)) return out;
  for (const entry of readdirSync(root)) {
    if (entry.startsWith("_") || entry.startsWith(".")) continue;
    const d = join(root, entry);
    try {
      if (!statSync(d).isDirectory() || !existsSync(join(d, "manifest.json")) || !existsSync(join(d, "run"))) continue;
      const m = JSON.parse(readFileSync(join(d, "manifest.json"), "utf8")) as { name?: string; description?: string; inputSchema?: Record<string, unknown>; timeoutMs?: number };
      const name = String(m.name || entry);
      if (!NAME_RE.test(name) || !m.description) continue;
      out.set(name, { name, dir: d, description: m.description, inputSchema: m.inputSchema ?? { type: "object", properties: {} }, timeoutMs: Math.min(Number(m.timeoutMs) || DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS) });
    } catch { /* a broken manifest hides that one workflow only */ }
  }
  return out;
}

function runDistillate(d: Distillate, args: Record<string, unknown>): Promise<GatewayCallResult> {
  return new Promise((done) => {
    const child = spawn(join(d.dir, "run"), [], { cwd: d.dir, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let settled = false;
    const finish = (r: GatewayCallResult) => { if (!settled) { settled = true; clearTimeout(timer); done(r); } };
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(text(`timeout after ${d.timeoutMs}ms`, true)); }, d.timeoutMs);
    child.stdout.on("data", (b: Buffer) => { if (stdout.length < MAX_OUTPUT_BYTES) stdout += b.toString("utf8"); else truncated = true; });
    child.stderr.on("data", (b: Buffer) => { if (stderr.length < 20_000) stderr += b.toString("utf8"); });
    child.on("error", (e) => finish(text(`spawn error: ${e.message}`, true)));
    child.on("close", (code) => {
      const body = stdout.trim() + (truncated ? "\n[output truncated]" : "");
      finish(code === 0 ? text(body || "(no output)") : text(`exit ${code}\n${body}\n${stderr.trim()}`.trim(), true));
    });
    child.stdin.on("error", () => { /* the close handler reports a child that died early */ });
    child.stdin.end(JSON.stringify(args));
  });
}

export const gatewayNativeTools: GatewayNativeTool = {
  list(settings) {
    const out: GatewayToolSpec[] = settings.skillsDir ? [...SKILL_TOOLS] : [];
    for (const d of scanDistilled(settings.distilledDir).values()) {
      out.push({ name: `${DISTILLED_PREFIX}${d.name}`, description: d.description, inputSchema: d.inputSchema });
    }
    return out;
  },
  async call(name, args, settings) {
    if (SKILL_TOOLS.some((t) => t.name === name)) return callSkills(name, args, settings.skillsDir);
    if (name.startsWith(DISTILLED_PREFIX)) {
      const d = scanDistilled(settings.distilledDir).get(name.slice(DISTILLED_PREFIX.length));
      return d ? runDistillate(d, args) : text(`unknown distillate: ${name}`, true);
    }
    return null;
  },
};
