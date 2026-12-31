/**
 * The scan that finds the Rust code no program reaches, on small sources.
 * @covers KANBAN-15
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { judged, keyOf, verdict } from "./check-rust-callers";
import { type Crate, scan } from "./rust-callers";

const darkOf = (sources: Record<string, string>, uses: Record<string, string[]> = { app: ["engine"], engine: [] }) => {
  const crates: Crate[] = Object.entries(uses).map(([name, of]) => ({ name, dir: name, uses: new Set(of), files: Object.keys(sources).filter((f) => f.startsWith(`${name}/`)) }));
  return scan(crates, new Set(["app/main.rs"]), (file) => sources[file]!).dark.filter(judged).map((fn) => fn.id).sort();
};

describe("what no program reaches", () => {
  test("a function only its own tests call is dark, and so is what only it calls", () => {
    expect(darkOf({
      "app/main.rs": "use engine::lit; fn main() { lit(); }",
      "engine/lib.rs": "pub fn lit() {} pub fn wire() { step(); } pub fn step() {}\n#[cfg(test)]\nmod tests { #[test] fn t() { super::wire(); } }",
    })).toEqual(["engine::step", "engine::wire"]);
  });

  test("a method is not saved by a method of the same name on a type somebody builds", () => {
    // The comment lines WebKit needs: `touch` was called all over, on other things.
    expect(darkOf({
      "app/main.rs": "use engine::File; fn main() { File::open().touch(); }",
      "engine/lib.rs": "pub struct File; impl File { pub fn open() -> File { File } pub fn touch(&self) {} }\npub struct Nudge; impl Nudge { pub fn new() -> Nudge { Nudge } pub fn touch(&self) {} }",
    })).toEqual(["engine::Nudge::new", "engine::Nudge::touch"]);
  });

  test("a method of a port is called by the crate that declares it, below the one that implements it", () => {
    expect(darkOf({
      "app/main.rs": "use engine::{run, Port}; struct Host; impl Port for Host { fn said(&self) {} fn never(&self) {} } fn main() { run(&Host); }",
      "engine/lib.rs": "pub trait Port { fn said(&self); fn never(&self); } pub fn run(p: &impl Port) { p.said(); }",
    })).toEqual(["engine::Port::never"]);
  });

  test("a name in a comment, a string or an import is not a call; one in an attribute is", () => {
    expect(darkOf({
      "app/main.rs": 'use engine::{asked, Saved};\n// asked()\nfn main() { println!("asked()"); let _: Saved; }',
      "engine/lib.rs": 'pub fn asked() {} pub fn blank() -> u8 { 0 }\n#[derive(Deserialize)] pub struct Saved { #[serde(default = "blank")] a: u8 }',
    })).toEqual(["engine::asked"]);
  });

  test("a crate that cannot see another does not call it", () => {
    expect(darkOf({ "app/main.rs": "fn main() { stop(); } fn stop() {}", "engine/lib.rs": "pub fn stop() {}" }, { app: [], engine: [] })).toEqual(["engine::stop"]);
  });
});

describe("the verdict", () => {
  const fn = (name: string) => ({ id: `engine::${name}`, name, owner: null, crate: "engine", file: "engine/lib.rs", line: 1, isPublic: true, viaTrait: null });
  const reason = "kept for the drivers of the contract";

  test("a new dark function is named, a known one is not, one that got a caller leaves the list", () => {
    const out = verdict([fn("known"), fn("fresh")], [{ reason, functions: [keyOf(fn("known")), keyOf(fn("wired"))] }]);
    expect(out.fresh.map((f) => f.name)).toEqual(["fresh"]);
    expect(out.stale).toEqual([keyOf(fn("wired"))]);
  });

  test("a group with no real reason is refused", () => {
    expect(verdict([], [{ reason: "later", functions: [] }]).noReason).toEqual(["later"]);
  });

  test("it runs with the guards of every delivery", () => {
    const { scripts } = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(scripts["gates:fast"]).toContain("bun run check:rust-callers &&");
  });
});
