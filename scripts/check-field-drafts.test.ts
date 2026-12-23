/** The gate on written fields.
 * @covers CHAT-DRAFT-01
 */
import { describe, expect, test } from "bun:test";
import { findFieldsWithoutDraft } from "./check-field-drafts";

const component = (decl: string, field: string) => `export function F() {\n  ${decl}\n  return ${field};\n}\n`;
const hits = (decl: string, field: string, holder?: (n: string) => string | null) =>
  findFieldsWithoutDraft("client/src/components/F.tsx", component(decl, field), holder);

describe("check:field-drafts", () => {
  test("a text field held only in state fails", () => {
    expect(hits("const [t, setT] = useState('');", "<textarea value={t} onChange={setT} />")).toHaveLength(1);
    expect(hits("const [t, setT] = useState('');", "<TextField value={t} onChange={setT} />")).toHaveLength(1);
    expect(hits("", "<div contentEditable />")).toHaveLength(1);
  });

  test("a value from a draft hook passes, a shadowing parameter does not", () => {
    expect(hits("const [t, setT] = useDraft('k', '');", "<input value={t} />")).toHaveLength(0);
    expect(hits("const [f] = useDraft('k', blank);", "<input value={f.name} />")).toHaveLength(0);
    expect(hits("const [t] = useDraft('k', '');", "rows.map((t) => <input value={t} />)")).toHaveLength(1);
  });

  test("a declared reason passes, an empty one does not", () => {
    expect(hits("", "<input /* draft-exempt: a folder path, not a sentence */ value={p} />")).toHaveLength(0);
    expect(hits("", "<input /* draft-exempt: no */ value={p} />")).toHaveLength(1);
  });

  test("draft-held is checked against the file it names", () => {
    const field = "<input /* draft-held: Owner keeps it */ value={t} />";
    expect(hits("", field, () => "const x = useDraft('k', '')")).toHaveLength(0);
    expect(hits("", field, () => "const x = useState('')")).toHaveLength(1);
    expect(hits("", field, () => null)).toHaveLength(1);
  });

  test("types without a sentence are free; a drafted password is an error", () => {
    expect(hits("", "<input type=\"number\" value={n} />")).toHaveLength(0);
    expect(hits("const [t] = useDraft('k', '');", "<input type=\"password\" value={t} />")).toHaveLength(1);
  });
});
