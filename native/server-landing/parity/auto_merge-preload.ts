/**
 * `bun test --preload` for one existing test file: its imports of the three
 * modules of the automatic merge get the shim, everybody else's (the server's
 * own code, the shim itself) the real ones. The repo's own preload stays on.
 *
 * The specifiers are rewritten while the test file is loaded: at run time Bun
 * does not ask `onResolve` about the static imports of a file.
 */
import { afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import "../../../tests/setup/bun-test-preload";
import { stopDriver } from "./auto_merge-driver";

const SHIM = JSON.stringify(join(import.meta.dir, "auto_merge-shim.ts"));
const IMPORTED = /(\bfrom\s*|\bimport\s*\(\s*)(["'])\.[^"'\n]*\/(?:task-automerge|task-automerge-gates|auto-land)\2/g;

Bun.plugin({
  name: "auto-merge-parity",
  setup(build) {
    build.onLoad({ filter: /\.test\.ts$/ }, ({ path }) => ({
      loader: "ts",
      contents: readFileSync(path, "utf8").replace(IMPORTED, (_all, before: string) => before + SHIM),
    }));
  },
});

afterAll(stopDriver);
