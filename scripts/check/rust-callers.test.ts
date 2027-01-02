/**
 * The scan that finds the Rust code no program reaches, on small sources.
 * @covers GATE-50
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

describe("the questions nobody answers", () => {
  const crate = (name: string, uses: string[]): Crate => ({ name, dir: name, uses: new Set(uses), files: [name === "app" ? "app/main.rs" : `${name}/lib.rs`] });
  const unwiredIn = (crates: Crate[], sources: Record<string, string>) => scan(crates, new Set(["app/main.rs"]), (file) => sources[file]!).unwired.map((fn) => fn.id);
  const unwiredOf = (host: string, port = "fn landed(&self) -> bool { false } fn said(&self);", asks = "if p.landed() { p.said(); }") =>
    unwiredIn([crate("app", ["engine"]), crate("engine", [])], {
      "app/main.rs": `use engine::{run, Port}; struct Host; impl Port for Host { ${host} } fn main() { run(&Host); }`,
      "engine/lib.rs": `pub trait Port { ${port} } pub fn run(p: &impl Port) { ${asks} }`,
    });
  const said = "fn said(&self) { print(); }";

  test("a standard answer of no that the product never replaces is named, one it replaces is not", () => {
    expect(unwiredOf(said)).toEqual(["engine::Port::landed"]);
    expect(unwiredOf(`${said} fn landed(&self) -> bool { probe() }`)).toEqual([]);
  });

  test("an answer the product writes as nothing is an empty hook too, a work whose result is thrown away is not", () => {
    expect(unwiredOf(`${said} fn landed(&self) -> bool { let _ = self; false }`)).toEqual(["engine::Port::landed"]);
    expect(unwiredOf("fn said(&self) { let _ = db.execute(1); } fn landed(&self) -> bool { true }")).toEqual([]);
    expect(unwiredOf("#[cfg(unix)] fn said(&self) { print(); } #[cfg(windows)] fn said(&self) {} fn landed(&self) -> bool { true }")).toEqual([]);
  });

  test("what nobody asks is a dark function, not an empty hook; a yes is an answer", () => {
    expect(unwiredOf(said, undefined, "p.said();")).toEqual([]);
    expect(unwiredOf(said, "fn landed(&self) -> bool { true } fn said(&self);")).toEqual([]);
  });

  test("two traits of one name are not mixed up", () => {
    expect(unwiredIn([crate("app", ["engine", "other"]), crate("engine", []), crate("other", [])], {
      "app/main.rs": "use engine::{run, Port}; use other::Port as Second; struct A; impl Port for A { fn landed(&self) -> bool { probe() } } struct B; impl Second for B { fn room(&self) -> u8 { 1 } } fn main() { run(&A); other::go(&B); }",
      "engine/lib.rs": "pub trait Port { fn landed(&self) -> bool { false } } pub fn run(p: &impl Port) { p.landed(); }",
      "other/lib.rs": "pub trait Port { fn room(&self) -> u8 { 0 } fn full(&self) -> bool { false } } pub fn go(p: &impl Port) { p.room(); p.full(); }",
    })).toEqual(["other::Port::full"]);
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
