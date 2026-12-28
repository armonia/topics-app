/**
 * The two gates on the words of the app: no English in the Italian app, and no
 * text off the words standard. Each must see what it exists for.
 *
 * @covers I18N-01
 */
import { describe, expect, test } from "bun:test";
import { copiedEntries, scanEnglish } from "./ui-english-scan";
import { buttonKeys, judgeWords, parseCatalogue } from "./ui-words-rules";

const english = (src: string, allowed: string[] = []) =>
  scanEnglish("client/src/components/X.tsx", src, new Set(allowed), () => false).map((h) => h.text);

describe("English written by hand", () => {
  test("is seen between tags, in a readable attribute, a label field and a toast", () => {
    expect(english("const a = <p>Drop files here</p>;")).toEqual(["Drop files here"]);
    expect(english("const a = <div>{busy || 'typing...'}</div>;")).toEqual(["typing..."]);
    expect(english("const a = <input placeholder=\"Commit message\" />;")).toEqual(["Commit message"]);
    expect(english("const a = [{ label: 'Show all' }];")).toEqual(["Show all"]);
    expect(english("toast.error(`Upload failed: ${name}`);")).toEqual(["Upload failed: {v}"]);
  });

  test("leaves keys, declared words, styles and lines marked Italian", () => {
    expect(english("const a = <p>{tr('chat.drop.files')}</p>;")).toEqual([]);
    expect(english("const a = <p>Chat</p>;", ["chat"])).toEqual([]);
    expect(english("const a = <style>{'.x { display: none }'}</style>;")).toEqual([]);
    expect(english("const a = [{ label: 'Consumi' }]; // allow-italian: a stored tab title")).toEqual([]);
  });

  test("is seen in the Italian catalogue too, when the entry is the English one", () => {
    const catalogues = { it: parseCatalogue("export default { 'a': 'Run now', 'b': 'Chat' };"), en: parseCatalogue("export default { 'a': 'Run now', 'b': 'Chat' };") };
    expect(copiedEntries(catalogues, new Set(["chat"]))).toEqual([{ key: "a", text: "Run now" }]);
  });
});

describe("the standard of the words", () => {
  const judge = (it: string, en: string, more = "") => judgeWords(
    { it: parseCatalogue(`export default { 'x': '${it}'${more} };`), en: parseCatalogue(`export default { 'x': '${en}' };`) },
    new Set(["x"]), 2,
  ).map((f) => `${f.rule} ${f.language}`);

  test("a button of three words, three dots and all caps are findings", () => {
    expect(judge("Elimina il branch ora", "Delete")).toEqual(["length it"]);
    expect(judge("Invio...", "Send")).toEqual(["dots it"]);
    expect(judge("ELIMINA", "Delete")).toEqual(["capitals it"]);
    expect(judge("Elimina il branch", "Delete branch")).toEqual([]);
  });

  test("one action with two words in one language is a finding", () => {
    const texts = {
      it: parseCatalogue("export default { 'a': 'Togli', 'b': 'Togli', 'c': 'Rimuovi' };"),
      en: parseCatalogue("export default { 'a': 'Remove', 'b': 'Remove', 'c': 'Remove' };"),
    };
    expect(judgeWords(texts, new Set(["a", "b", "c"]), 2).map((f) => `${f.rule} ${f.key}`)).toEqual(["synonym c"]);
  });

  test("the keys of a button are those inside it, not in its attributes", () => {
    const src = "const a = <button title={tr('hint')}>{busy ? tr('one') : tr('two')}</button>;";
    expect([...buttonKeys(src, ["button"], ["tr"])]).toEqual(["one", "two"]);
  });
});
