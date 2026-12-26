/**
 * The history main accepts.
 *
 * @covers RUSTSRV-07
 */
import { expect, test } from "bun:test";
import { cleanCommit } from "./strip-trailers";

const commit = (parent: string, message: string) =>
  `tree t\nparent ${parent}\nauthor a <a@b> 1 +0000\ncommitter a <a@b> 1 +0000\ngpgsig -----BEGIN\n line\n -----END\n\n${message}`;

test("the refused lines go, the rest of the message stays", () => {
  const out = cleanCommit(commit("p", "subject\n\nbody\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n"), new Map());
  expect(out).toBe("tree t\nparent p\nauthor a <a@b> 1 +0000\ncommitter a <a@b> 1 +0000\n\nsubject\n\nbody\n");
});

test("a commit with nothing refused and no renamed parent is kept as it is", () => {
  expect(cleanCommit(commit("p", "subject\n\nCo-Authored-By: Someone <s@x>\n"), new Map())).toBeNull();
});

test("a child of a rewritten commit points at the new one", () => {
  expect(cleanCommit(commit("p", "subject\n"), new Map([["p", "q"]]))).toContain("parent q\n");
});
