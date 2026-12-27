/** @covers GUEST-18 */
import { expect, test } from "bun:test";
import { installationInviteUrl } from "./installation-invite";

test("the installation link contains no pairing code, guest token or secret", () => {
  const url = installationInviteUrl({ baseUrl: "https://relay.example/", relayId: "relay one" });
  expect(url).toBe("https://relay.example/i/relay%20one");
  expect(url).not.toContain("token");
  expect(url).not.toContain("key");
});

test("without the relay or its id there is no link", () => {
  expect(installationInviteUrl(null)).toBeNull();
  expect(installationInviteUrl({ baseUrl: null, relayId: "r1" })).toBeNull();
  expect(installationInviteUrl({ baseUrl: "https://relay.example", relayId: "" })).toBeNull();
});
