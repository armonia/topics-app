// Unit tests for the pure config helpers: ${VAR} expansion and the file serializer.
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { expandEnv, serializeConfig } from "../config.mjs";

// ${HOME} expands in every place a child config can carry a path
const env = { HOME: "/home/someone", TOKEN: "t0k" };
const cfg = {
  name: "x", transport: "stdio",
  command: "${HOME}/bin/run", args: ["--root", "${HOME}/data", "plain"],
  env: { ROOTS: "${HOME}/a:${HOME}/b" },
  headers: { Authorization: "Bearer ${TOKEN}" },
};
const out = expandEnv(cfg, { env });
assert.equal(out.command, "/home/someone/bin/run");
assert.deepEqual(out.args, ["--root", "/home/someone/data", "plain"]);
assert.equal(out.env.ROOTS, "/home/someone/a:/home/someone/b");
assert.equal(out.headers.Authorization, "Bearer t0k");
assert.equal(cfg.command, "${HOME}/bin/run", "expansion does not mutate the stored config");
console.log("  ✓ expandEnv: ${HOME} and other vars in command, args, env, headers");

// HOME missing from the environment: falls back to the OS home, no warning
const warned = [];
assert.equal(expandEnv("${HOME}/x", { env: {}, warn: (m) => warned.push(m) }), `${homedir()}/x`);
assert.deepEqual(warned, []);
// any other unset var: empty string and one warning
assert.equal(expandEnv("a${NOPE}b", { env: {}, warn: (m) => warned.push(m) }), "ab");
assert.equal(warned.length, 1);
console.log("  ✓ expandEnv: HOME falls back to the OS home; unset vars expand to '' with a warning");

// serializer keeps every field of every child, the excluded ones and the other top-level keys
const configured = new Map([
  ["a", { name: "a", transport: "stdio", command: "x", platforms: ["linux"], reason: "r1", futureField: { k: 1 }, autoMount: undefined }],
]);
const excluded = [{ name: "b", transport: "stdio", platforms: ["darwin"], reason: "r2" }];
const written = JSON.parse(serializeConfig({ configured, excluded, rest: { note: "keep me" } }));
assert.deepEqual(written, {
  note: "keep me",
  children: [
    { name: "a", transport: "stdio", command: "x", platforms: ["linux"], reason: "r1", futureField: { k: 1 } },
    { name: "b", transport: "stdio", platforms: ["darwin"], reason: "r2" },
  ],
});
console.log("  ✓ serializeConfig: unknown fields, excluded children and top-level keys survive");
