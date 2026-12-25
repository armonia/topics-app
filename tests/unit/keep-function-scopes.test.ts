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
import { keepFunctionScopes, topLevelFunctionNames } from "../../client/keepFunctionScopes";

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
  test("names the top-level function declarations, exported ones too", () => {
    expect(topLevelFunctionNames("chunk.js", CHUNK)).toEqual(["createSender", "Window"]);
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
