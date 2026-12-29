/**
 * scripts/check/ui-words-rules.ts - what a machine can tell about the words on screen.
 *
 * Four rules, on the catalogues and on the buttons that read them: `length` (a
 * button is a verb, two words when the object is needed; articles and
 * prepositions do not count), `synonym` (one action, one word: a text that is
 * one in a language is one in the other), `dots` (`…`, not three dots) and
 * `capitals` (no all caps, no lowercase start). Whether a wait says why, or a
 * name may leave the app, is a reader's call: nothing here pretends to judge it.
 */
import ts from "typescript";

export type Catalogue = Map<string, string>;
export type WordRule = "length" | "synonym" | "dots" | "capitals";
export interface WordFinding { rule: WordRule; language: string; key: string; text: string; why: string }

/** The literal `'key': 'text'` entries of a catalogue module; a text built at run time is left out. */
export function parseCatalogue(source: string): Catalogue {
  const out: Catalogue = new Map();
  const tree = ts.createSourceFile("catalogue.ts", source, ts.ScriptTarget.Latest, false);
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && ts.isStringLiteralLike(node.name) && ts.isStringLiteralLike(node.initializer)) {
      out.set(node.name.text, node.initializer.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return out;
}

/**
 * The keys written inside a button, not in its attributes. Two keys and more
 * with no choice between them are a row one can press, not a button's label.
 */
export function buttonKeys(source: string, tags: string[], calls: string[]): Set<string> {
  const keys = new Set<string>();
  const tree = ts.createSourceFile("view.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const labelOf = (element: ts.JsxElement): void => {
    const found: string[] = [];
    let choice = false;
    const read = (node: ts.Node): void => {
      if (ts.isJsxAttributes(node)) return;
      if (ts.isConditionalExpression(node)) choice = true;
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && calls.includes(node.expression.text)) {
        const key = node.arguments[0];
        if (key && ts.isStringLiteralLike(key)) found.push(key.text);
      }
      ts.forEachChild(node, read);
    };
    element.children.forEach(read);
    if (found.length === 1 || choice) for (const key of found) keys.add(key);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isJsxElement(node) && tags.includes(node.openingElement.tagName.getText())) labelOf(node);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return keys;
}

/** Words that carry no weight on a button. */
const LIGHT: Record<string, Set<string>> = {
  it: new Set("il lo la i gli le l un uno una di a da in con su per tra fra del dello della dei degli delle al allo alla ai agli alle dal dalla nel nella sul sulla all dell dall nell sull d e ed o od ad".split(" ")),
  en: new Set("the a an of to in on with for from at by and or it as".split(" ")),
};

export function weightyWords(text: string, language: string): string[] {
  return text.replace(/\{[^}]*\}/g, " ").split(/[^\p{L}\p{N}]+/u).filter((w) => w && !LIGHT[language]?.has(w.toLowerCase()));
}

/** The same word under another ending or article is the same word. */
function stem(text: string, language: string): string {
  const words = weightyWords(text, language).map((w) => (language === "it" ? w.toLowerCase().replace(/[aeiou]+$/, "") : w.toLowerCase()));
  return words.join(" ") + (text.endsWith("…") ? "…" : "");
}

const startsSmall = (text: string): boolean => /^[^\p{L}{]*\p{Ll}/u.test(text);

function labelRules(text: string, language: string, maxWords: number): [WordRule, string][] {
  const out: [WordRule, string][] = [];
  const words = weightyWords(text, language).length;
  if (words > maxWords) out.push(["length", `${words} words on a button, ${maxWords} at most`]);
  if (startsSmall(text)) out.push(["capitals", "starts in lowercase"]);
  else if (/\p{L}{4,}/u.test(text) && text === text.toUpperCase()) out.push(["capitals", "all caps"]);
  return out;
}

export function judgeWords(texts: Record<string, Catalogue>, buttons: Set<string>, maxWords: number): WordFinding[] {
  const out: WordFinding[] = [];
  const languages = Object.keys(texts);
  // A status one can press («late») is lowercase in every language: not a button's label.
  const actions = [...buttons].filter((key) => !languages.every((l) => startsSmall(texts[l]!.get(key) ?? "a")));
  const isAction = new Set(actions);
  for (const language of languages) {
    for (const [key, text] of texts[language]!) {
      if (/(?<![./])\.{3}(?![./])/.test(text)) out.push({ rule: "dots", language, key, text, why: "three dots instead of «…»" });
      if (!isAction.has(key)) continue;
      for (const [rule, why] of labelRules(text, language, maxWords)) out.push({ rule, language, key, text, why });
    }
  }
  for (const language of languages) for (const other of languages.filter((l) => l !== language)) {
    // What the other language says as one text, grouped by the words this one uses for it.
    const groups = new Map<string, Map<string, string[]>>();
    for (const key of actions) {
      const here = texts[language]!.get(key);
      const there = texts[other]!.get(key);
      if (!here || !there) continue;
      const same = there.toLowerCase().trim();
      const group = groups.get(same) ?? new Map<string, string[]>();
      groups.set(same, group.set(stem(here, language), [...(group.get(stem(here, language)) ?? []), key]));
    }
    for (const [there, words] of groups) {
      // The most used word is the one kept.
      const [kept, ...rest] = [...words.values()].sort((a, b) => b.length - a.length);
      for (const key of rest.flat()) {
        out.push({ rule: "synonym", language, key, text: texts[language]!.get(key)!, why: `always «${there}» in ${other}, elsewhere «${texts[language]!.get(kept![0]!)}» here` });
      }
    }
  }
  return out;
}
