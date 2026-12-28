/** @covers WINDOW-08 */
import { expect, test } from "bun:test";
import { mayHoldKeys } from "./secret-names";

test("the files that usually hold keys, by name and by folder, on both systems", () => {
  for (const path of ["/p/.env", "/p/.env.production", "/p/server.pem", "/p/tls.key", "/h/id_rsa", "/h/id_github", "/p/credentials", "/p/credentials.json", "/p/prod.env", "/h/.pgpass", "/p/token.json", "/p/service-account.json", "/p/my-service_account-prod.json", "/h/.netrc", "/h/.npmrc", "/h/.aws/config", "C:\\p\\.env", "C:\\h\\.ssh\\config"]) {
    expect([path, mayHoldKeys(path)]).toEqual([path, true]);
  }
});

test("an ordinary file, and the example meant to be read", () => {
  for (const path of ["/p/README.md", "/p/src/tokens.ts", "/p/keyboard.json", "/p/.env.example", "/h/id_rsa.pub", "/p/id_card.txt", "task:12:title"]) {
    expect([path, mayHoldKeys(path)]).toEqual([path, false]);
  }
});
