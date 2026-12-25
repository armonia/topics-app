/**
 * The minifier must not copy our hooks and factories into their one caller: the
 * merged scope keeps one dead topics map alive per update (LEAK-02). The browser
 * spec measures the leak; this one tells in a second whether the guard still
 * holds against the installed minifier.
 *
 * @covers LEAK-02
 */
import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { functionsUsedOnce, keepFunctionScopes } from "../../client/keepFunctionScopes";

const req = createRequire(resolve(import.meta.dir, "../../client/package.json"));
type Minify = (fileName: string, code: string, options: object) => Promise<{ code: string }>;
const { minify } = (await import(req.resolve("vite"))) as { minify: Minify };

const CHUNK = `
function createSender(latest) { return (value) => latest.current(value); }
export function Window(props) {
  const ref = useRef(props.send);
  return useState(() => createSender(ref));
}`;

type RenderChunk = (code: string, chunk: { fileName: string; moduleIds: string[] }) => { code: string } | null;
const renderChunk = keepFunctionScopes().renderChunk as unknown as RenderChunk;

const compressed = async (code: string): Promise<string> =>
  (await minify("chunk.js", code, { compress: true, mangle: false, codegen: { removeWhitespace: false } })).code;

describe("keepFunctionScopes", () => {
  test("names the top-level function declarations used once, exported ones too", () => {
    expect(functionsUsedOnce("chunk.js", CHUNK)).toEqual(["createSender", "Window"]);
  });

  test("one named twice is left out, unless another thing in the chunk has its name", () => {
    const twice = `${CHUNK}\nexport const other = () => createSender({ current: 1 });`;
    expect(functionsUsedOnce("chunk.js", twice)).toEqual(["Window"]);
    // A property of that name is not a use, and an export is.
    expect(functionsUsedOnce("chunk.js", `${CHUNK}\nconsole.log({ createSender: 1 }.createSender);`)).toContain("createSender");
    expect(functionsUsedOnce("chunk.js", `${CHUNK}\nexport { createSender as x };`)).not.toContain("createSender");
    for (const shadow of ["(createSender) => createSender(1)", "() => { const { createSender } = window; return createSender; }", "function createSender() { return createSender; }"]) {
      expect(functionsUsedOnce("chunk.js", `${CHUNK}\nexport const y = ${shadow};`)).toContain("createSender");
    }
  });

  test("the minifier leaves alone what is named twice, which is why it needs no help", async () => {
    const out = await compressed(`${CHUNK}\nexport const other = () => useState(() => createSender({ current: 1 }));`);
    expect(out).toContain("createSender(ref)");
  });

  test("without it the minifier still copies a single-use factory into the component", async () => {
    // The day this fails, the minifier stopped doing it and the plugin can go.
    expect(await compressed(CHUNK)).not.toContain("createSender");
  });

  test("with it the factory stays a function of its own", async () => {
    const out = renderChunk(CHUNK, { fileName: "chunk.js", moduleIds: ["/app/client/src/Window.tsx"] });
    expect(await compressed(out!.code)).toContain("createSender(ref)");
  });

  test("leaves a chunk made only of dependencies alone", () => {
    expect(renderChunk(CHUNK, { fileName: "vendor.js", moduleIds: ["/app/node_modules/react/index.js", "\0helper"] })).toBeNull();
  });
});
