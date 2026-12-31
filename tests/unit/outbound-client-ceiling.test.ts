import { describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { join } from "path";
import { isServerSource, uncappedClients } from "../../scripts/check/check-outbound-clients";

// @covers MP-DIAL-01
describe("no HTTP client of the Rust server without a ceiling on connecting", () => {
  test("the tree of today is clean", () => {
    const script = join(import.meta.dir, "../../scripts/check/check-outbound-clients.ts");
    expect(execFileSync("bun", ["run", script], { encoding: "utf8" })).toContain("ok");
  });

  test.each([
    "let c = reqwest::Client::new();",
    "let c = reqwest::Client::builder()\n    .build();",
    "let c = people::solo::reqwest::Client::default();",
    "let c = reqwest::get(url).await;",
    "use reqwest::{Client, Method};",
    "#[derive(Clone, Default)]\npub struct Net(reqwest::Client);",
    "struct P { client: reqwest::Client }\nfn p() -> P { P { client: Default::default() } }",
    "let https = HttpsConnectorBuilder::new().https_or_http().enable_http1().build();",
    "let https = HttpsConnectorBuilder::new().enable_http1().wrap_connector(HttpConnector::new());",
  ])("refuses %p", (source) => {
    expect(uncappedClients(source).length).toBeGreaterThan(0);
  });

  test("accepts the one door, comments and inline tests", () => {
    const source = [
      "// reqwest::Client::new() has no ceiling.",
      "let c = crate::outbound_client::client_builder().build();",
      "#[cfg(test)]",
      "mod tests { fn c() { reqwest::Client::new(); } }",
    ].join("\n");
    expect(uncappedClients(source)).toEqual([]);
  });

  test("looks at the server, not at its tests and drivers", () => {
    expect(isServerSource("native/server-providers/src/openai/wire.rs")).toBe(true);
    expect(isServerSource("server-rs/src/proxy.rs")).toBe(true);
    expect(isServerSource("native/server-relay/tests/client.rs")).toBe(false);
    expect(isServerSource("native/server-fleet/src/bin/nodes_driver.rs")).toBe(false);
    expect(isServerSource("native/turn-host/src/outbound_client.rs")).toBe(false);
  });
});
