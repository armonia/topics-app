// @covers SWCACHE-01
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createStaticFiles } from "./static-files";

const publicDir = mkdtempSync(join(tmpdir(), "static-files-"));
afterAll(() => rmSync(publicDir, { recursive: true, force: true }));

const files = createStaticFiles({ PORT: 3333, PUBLIC_DIR: publicDir, ctx: {}, getMimeType: () => "text/html" } as never);
const open = async (path: string) => {
  const url = new URL(path, "https://127.0.0.1:3333");
  const req = new Request(url, { headers: { accept: "text/html" } });
  const page = (await files.serveStatic(req, url, url.pathname, "GET")) ?? (await files.spaFallback(req, url.pathname, "GET"));
  return { header: page!.headers.get("x-bundle-rev"), html: await page!.text() };
};

describe("the app shell names its bundle in a header", () => {
  test("the same one stamped in the html, on `/` and on a deep link, and it follows a new build", async () => {
    for (const build of ["AAA", "BBB"]) {
      writeFileSync(join(publicDir, "index.html"), `<html><head><script src="/assets/index-${build}.js"></script></head></html>`);
      for (const path of ["/", "/task/abc"]) {
        const { header, html } = await open(path);
        expect(header).toBe(`/assets/index-${build}.js`);
        expect(html).toContain(`<meta name="topics-bundle-rev" content="${header}">`);
      }
    }
  });

  test("a page with no known bundle carries no header, so the worker renews its copy", async () => {
    writeFileSync(join(publicDir, "index.html"), "<html><head></head></html>");
    expect((await open("/")).header).toBeNull();
  });
});
