/**
 * @covers PERMPOL-09
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewPermission, type ReviewRequest } from "./permission-reviewer";

let root: string;
/** The folder as it is on disk, and the link the server names it through. */
let real: string;
let linked: string;

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "review-links-")));
  mkdirSync(join(root, "stored", "work"), { recursive: true });
  mkdirSync(join(root, "elsewhere"));
  // A junction on Windows (no privilege needed), a plain symlink elsewhere.
  symlinkSync(join(root, "stored"), join(root, "alias"), "junction");
  real = join(root, "stored", "work");
  linked = join(root, "alias", "work");
  symlinkSync(join(root, "elsewhere"), join(real, "out"), "junction");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** What the reviewer model is asked, through the real entry point. */
async function asked(req: ReviewRequest): Promise<{ input: any; written_as?: any; folder: string }> {
  let prompt = "";
  await reviewPermission(req, { ask: async (p) => { prompt = p; return "ALLOW\nok"; } });
  const payload = JSON.parse(prompt.split("<request>\n")[1]!.split("\n</request>")[0]!);
  return { ...payload, folder: /^Working folder: (.*)$/m.exec(prompt)![1]! };
}

describe("the reviewer compares folders by real place", () => {
  it("reads a file written directly as inside a folder named through a link", async () => {
    const file = join(real, "new.ts");
    const r = await asked({ toolName: "Write", input: { file_path: file, content: "x" }, cwd: linked });
    expect(r.folder).toBe(real);
    expect(r.input.file_path).toBe(file);
  });

  it("reads a file written through the link as the same folder", async () => {
    const typed = join(linked, "new.ts");
    const r = await asked({ toolName: "Edit", input: { file_path: typed, old_string: "a", new_string: "b" }, cwd: real });
    expect(r.input.file_path).toBe(join(real, "new.ts"));
    expect(r.written_as).toEqual({ file_path: typed });
  });

  it("keeps a link that leaves the folder outside it", async () => {
    const typed = join(real, "out", "new.ts");
    const r = await asked({ toolName: "Write", input: { file_path: typed, content: "x" }, cwd: linked });
    expect(r.input.file_path).toBe(join(root, "elsewhere", "new.ts"));
    expect(r.input.file_path.startsWith(r.folder)).toBe(false);
  });
});
