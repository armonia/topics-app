/**
 * What counts as a secret in a text, and what only talks about one.
 *
 * @covers HOME-FILE-06
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSecretFile } from "./home-files-path";
import { renameExclusive } from "./rename-exclusive";
import { bytesHoldSecret, textHoldsSecret } from "./secret-content";

// Put together here, so that no scanner takes a fixture for a real key.
const RANDOM = "q8Zr41mXx0Lw93Tb";
const address = (user: string, password: string): string => `postgres://${[user, password].join(":")}@db.example.com/shop`;
const HEADER = `-----BEGIN RSA ${"PRIVATE"} KEY-----`;

describe("a text that holds a secret", () => {
  const cases: Record<string, string> = {
    "a private key": `${HEADER}\n${"MIIEowIBAAKCAQEA".repeat(4)}\n`,
    "a private key inside JSON": JSON.stringify({ type: "service_account", private_key: `${HEADER}\n${"MIIEowIBAAKCAQEA".repeat(4)}\n` }),
    "a known token in the middle of a note": `call Marco\n${["sk", "ant", "api03"].join("-")}-${RANDOM.repeat(3)}\nbuy milk`,
    "a signed web token": `session ${["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dozjgNryP4J3jVmNHl0w5N"].join(".")}`,
    "a shell line": "export STRIPE_API_KEY=abcdefghijkl",
    "an ini file": `[remote]\ntype = drive\npass = ${RANDOM}`,
    "a JSON value": `{"clientSecret": "${RANDOM}"}`,
    "a YAML value": `db:\n  password: ${RANDOM}\n`,
    "a password written in a note": "Wi-Fi password: Tr0ub4dor99",
    "an address with its password": address("shop", "hunter2x"),
    "one long random word alone": `${RANDOM.repeat(3)}\n`,
  };
  for (const [what, text] of Object.entries(cases)) test(what, () => { expect(textHoldsSecret(text)).toBe(true); });

  test("a program with a real key in it, and a note of Windows", () => {
    expect(textHoldsSecret(`const API_KEY = "${RANDOM.repeat(2)}";`, true)).toBe(true);
    expect(bytesHoldSecret(new Uint8Array(Buffer.from(`\uFEFFMAIL_PASSWORD=${RANDOM}\r\n`, "utf16le")))).toBe(true);
  });
});

describe("a text that only talks about secrets", () => {
  const cases: Record<string, [string, boolean?]> = {
    "a manual": ["# Sign in\nThe password: at least 8 letters.\nPassword: obbligatoria. The token expires in 30 days."],
    "placeholders": ["API_KEY=your-key-here\nSECRET_KEY=changeme\nTOKEN=<your token>\nDB_PASSWORD=${DB_PASSWORD}\nMAIL_TOKEN=xxxxxxxxxxxx"],
    "the header of a key, quoted": [`Files that start with ${HEADER} are private keys.`],
    "a translation": ['{"login.password": "Password", "login.token": "Gettone di accesso"}'],
    "numbers": ["MAX_TOKENS: 4096000\nmax_token = 1234567"],
    "a public key and a sort key": ["PUBLIC_KEY=abcdefghijkl\nSORT_KEY=created_at"],
    "an address with an example password": [address("postgres", "password")],
    "names of keys in a program": ["export const PINNED_KEY = 'home-files:pinned';\nconst HEADER_TOKEN = 'X-Topics-Token';", true],
    "types and references in a program": ["interface A { password: string; token?: string }\nconst password = form.password.value;\nlogin({ apiKey: process.env.API_KEY })", true],
    "an ordinary letter": ["Dear all,\n\nthe twelve bowls leave on Friday.\n"],
  };
  for (const [what, [text, code]] of Object.entries(cases)) test(what, () => { expect(textHoldsSecret(text, code)).toBe(false); });

  test("a picture is not read as text", () => {
    expect(bytesHoldSecret(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13]))).toBe(false);
  });
});

test("two megabytes are judged in the time of a blink", () => {
  const worst = ["const total = rows.map((row) => row.price * row.count);\n", "a-b_c.d ", "key=", "x".repeat(200)].map((line) => line.repeat(Math.floor(2_000_000 / line.length)));
  for (const text of worst) {
    const from = performance.now();
    textHoldsSecret(text);
    // A wide limit: what must be excluded is a pattern that grows with the square of the text.
    expect(performance.now() - from).toBeLessThan(2_500);
  }
});

test("names: the ones that hold keys, and the ones that only sound like it", () => {
  for (const name of [".topics-server-env", ".zshenv", ".claude.json", ".config/gh/hosts.yml", ".config/rclone/rclone.conf", "gcp-key.json", "server.key.bak", "prod.env", ".env.local", "passwords.pdf", "passwords.xlsx", ".ssh/config"]) {
    expect([name, isSecretFile("/h", `/h/${name}`)]).toEqual([name, true]);
  }
  for (const name of ["README.md", "keyboard.json", "keybindings.json", "monkey.json", "tokenizer.json", "tokens.ts", "secrets.md", "segretaria.txt", ".env.example", "id_rsa.pub", "Design/tokens.css"]) {
    expect([name, isSecretFile("/h", `/h/${name}`)]).toEqual([name, false]);
  }
});

test("the rename of the kernel takes a free name and refuses a taken one, a file or an empty folder", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "topics-rename-")));
  try {
    const [from, file, folder] = [join(base, "from"), join(base, "file"), join(base, "folder")];
    writeFileSync(from, "mine");
    writeFileSync(file, "theirs");
    mkdirSync(folder);
    expect([renameExclusive(from, file), renameExclusive(from, folder)]).toEqual([false, false]);
    expect([readFileSync(from, "utf8"), readFileSync(file, "utf8"), readdirSync(folder)]).toEqual(["mine", "theirs", []]);
    // Windows has no such call: there the caller goes the longer way.
    expect(renameExclusive(from, join(base, "città"))).toBe(process.platform !== "win32");
    expect(existsSync(from)).toBe(process.platform === "win32");
  } finally { rmSync(base, { recursive: true, force: true }); }
});
