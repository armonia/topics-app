import uiAuditSource from "./assets/ui-audit.js.txt" with { type: "text" };
import axeSource from "axe-core/axe.min.js" with { type: "text" };

export const UI_AUDIT_USAGE = `usage: topics ui-audit [--opts '{"scope":"body","tol":4,"minTap":44}']
Prints a self-contained JavaScript snippet that measures the layout of the page it runs in
(getBoundingClientRect + computed style): misalignments, spacing, overlaps, off-screen
elements, tap targets, horizontal overflow. Evaluate it in the page (browser_eval or the
devtools console); it returns a compact JSON string. Options: scope, tol, maxEls, minTap, limit.
       topics ui-audit --axe
Prints a snippet that injects axe-core in the page and returns a Promise of the accessibility
violations as compact JSON (id, impact, help, nodes).`;

export function runUiAudit(args: string[]): { code: number; out: string } {
  if (args.includes("--help") || args.includes("-h")) return { code: 0, out: UI_AUDIT_USAGE };
  if (args.includes("--axe")) return { code: 0, out: axeSnippet() };
  const i = args.indexOf("--opts");
  let opts = "{}";
  if (i >= 0) {
    try {
      opts = JSON.stringify(JSON.parse(args[i + 1] ?? "{}"));
    } catch {
      return { code: 2, out: "--opts must be valid JSON" };
    }
  }
  return { code: 0, out: `var __UIAUDIT_OPTS__ = ${opts};\n${uiAuditSource}` };
}

/** Self-contained snippet: injects axe-core, runs it, resolves to a compact JSON string. */
export function axeSnippet(): string {
  return `${axeSource}\n;(async () => JSON.stringify((await axe.run()).violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.slice(0, 5).map((n) => n.target.join(" ")), count: v.nodes.length }))))();`;
}
