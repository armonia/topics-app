#!/usr/bin/env bun
/**
 * scripts/check/check-words.ts - fail the build when a text on screen breaks the
 * standard of the words (spec-flow D26, the rules in `ui-words-rules.ts`).
 *
 * No baseline: the debt was zero when the gate came in, so every finding is
 * new. Configured by the `words` key of `spec-flow.completeness.json`, the one
 * `spec-flow check-words` reads, so moving to the package's command is a change
 * of script only.
 *
 * EXIT CODES  0 nothing found · 1 a text breaks a rule · 2 nothing was measured
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { buttonKeys, judgeWords, parseCatalogue, type Catalogue } from "./ui-words-rules";

interface WordsConfig {
  catalogues: Record<string, string[]>;
  uiRoots: string[];
  buttons: string[];
  calls: string[];
  maxButtonWords: number;
}

/** A measurement of nothing is not a pass. */
function blind(why: string): never {
  console.error(`check-words: ${why}`);
  process.exit(2);
}

/** `dir/name*.ts`: the star stands in the file name only. */
function matching(root: string, pattern: string): string[] {
  const dir = join(root, dirname(pattern));
  if (!existsSync(dir)) return [];
  const name = new RegExp(`^${basename(pattern).split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return readdirSync(dir).filter((f) => name.test(f)).sort().map((f) => join(dir, f));
}

function views(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" || e.name.startsWith(".") ? [] : views(path);
    return /\.[jt]sx$/.test(e.name) && !/\.(test|spec|stories)\./.test(e.name) ? [path] : [];
  });
}

export function measure(root: string) {
  const file = join(root, "spec-flow.completeness.json");
  if (!existsSync(file)) blind("spec-flow.completeness.json is missing");
  const config = (JSON.parse(readFileSync(file, "utf-8")) as { words?: WordsConfig }).words;
  if (!config?.catalogues) blind("`words.catalogues` is not declared");
  const texts: Record<string, Catalogue> = {};
  for (const [language, patterns] of Object.entries(config.catalogues)) {
    texts[language] = new Map(patterns.flatMap((p) => matching(root, p)).flatMap((f) => [...parseCatalogue(readFileSync(f, "utf-8"))]));
    if (!texts[language].size) blind(`no text read for «${language}»`);
  }
  const buttons = new Set(config.uiRoots.flatMap((r) => views(join(root, r)))
    .flatMap((f) => [...buttonKeys(readFileSync(f, "utf-8"), config.buttons, config.calls)]));
  if (!buttons.size) blind("no button with a text of the catalogue: check `words.uiRoots`, `buttons` and `calls`");
  return { texts, buttons, findings: judgeWords(texts, buttons, config.maxButtonWords) };
}

if (import.meta.main) {
  const { texts, buttons, findings } = measure(resolve(process.argv[2] ?? join(import.meta.dir, "../..")));
  const sizes = Object.entries(texts).map(([l, c]) => `${c.size} ${l} texts`).join(", ");
  console.log(`check-words: ${sizes}, ${buttons.size} on buttons, ${findings.length} breaking the standard`);
  for (const f of findings) console.error(`  ${f.rule}  ${f.language}  ${f.key}: «${f.text}», ${f.why}`);
  if (findings.length) process.exit(1);
}
