// node --test tools/egress.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { allowed, startEgress } from "./egress.mjs";

test("solo i domini in elenco, e i loro sottodomini", () => {
  const list = ["github.com", "*.npmjs.org"];
  assert.equal(allowed("github.com", list), true);
  assert.equal(allowed("api.github.com", list), true);
  assert.equal(allowed("evilgithub.com", list), false);
  assert.equal(allowed("registry.npmjs.org", list), true);
  assert.equal(allowed("npmjs.org", list), false);
  assert.equal(allowed("93.184.215.14", list), false);
  assert.equal(allowed("", list), false);
});

test("il proxy rifiuta un dominio fuori elenco", async () => {
  const seen = [];
  const p = await startEgress({ list: ["github.com"], note: (k, h, w) => seen.push(`${k} ${h} ${w}`) });
  // asincrono: il proxy gira in questo stesso processo
  const out = await promisify(execFile)("/usr/bin/curl", ["-sS", "-m", "5", "-x", p.url, "https://example.com"]).then(() => "", (e) => String(e.stderr));
  p.close();
  assert.match(out, /403/);
  assert.deepEqual(seen, ["rete example.com negato"]);
});
