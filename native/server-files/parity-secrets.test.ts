/**
 * The Rust recognition of files that hold keys, by name and by content, against
 * the verdicts recorded from the Bun server (`parity-secrets.cases.json`). The
 * verdicts are in the order of the inputs below: a new input gets its own entry.
 *
 *   bun test ./native/server-files/parity-secrets.test.ts
 *
 * @covers RUSTSRV-05
 */
import { expect, test } from "bun:test";
import { join } from "node:path";
import recorded from "./parity-secrets.cases.json";

const HERE = import.meta.dir;

/** One process for all the questions: the answers come back in order. */
function ask(requests: unknown[]): boolean[] {
  const run = Bun.spawnSync(["cargo", "run", "--quiet", "--manifest-path", join(HERE, "Cargo.toml"), "--bin", "secrets"], {
    stdin: new TextEncoder().encode(requests.map((r) => `${JSON.stringify(r)}\n`).join("")),
    stderr: "pipe",
    env: { ...process.env, CARGO_PROFILE_DEV_DEBUG: "0" },
  });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  return run.stdout.toString().trim().split("\n").map((line) => line === "true");
}

// Put together here, so that no scanner takes a fixture for a real key.
const RANDOM = "q8Zr41mXx0Lw93Tb";
const address = (password: string): string => `postgres://shop:${password}@db.example.com/shop`; // allow-secret: made-up address, the password is put in by the test
const HEADER = `-----BEGIN RSA ${"PRIVATE"} KEY-----`;
const prefixed = (prefix: string, length: number): string => `${prefix}${RANDOM.repeat(8).slice(0, length)}`;

const TEXTS: string[] = [
  `${HEADER}\n${"MIIEowIBAAKCAQEA".repeat(4)}\n`,
  JSON.stringify({ private_key: `${HEADER}\n${"MIIEowIBAAKCAQEA".repeat(4)}\n` }),
  `Files that start with ${HEADER} are private keys.`,
  `call Marco\n${prefixed("sk-ant-", 40)}\nbuy milk`,
  prefixed("ghp_", 36), prefixed("github_pat_", 60), prefixed("sk-proj-", 30), prefixed("sk_live_", 24), prefixed("hf_", 34), prefixed("npm_", 36),
  prefixed("xoxb-", 20), `AKIA${"ABCDEFGH12345678"}`, `ASIA${"ABCDEFGH12345678"}`, "PuTTY-User-Key-File-2: ssh-rsa",
  ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dozjgNryP4J3jVmNHl0w5N"].join("."),
  "export STRIPE_API_KEY=abcdefghijkl",
  `[remote]\npass = ${RANDOM}`,
  `{"clientSecret": "${RANDOM}"}`,
  `db:\n  password: ${RANDOM}\n`,
  "Wi-Fi password: Tr0ub4dor99",
  "passwort: Tr0ub4dor99",
  "città_password=Tr0ub4dor99",
  address("hunter2x"), address("password"), address("<password>"),
  `${RANDOM.repeat(3)}\n`, "abcdefghijklmnopqrstuvwxyzabcdefgh",
  `token=${"a1".repeat(400)}`,
  "The password: at least 8 letters.\nPassword: obbligatoria. The token expires in 30 days.",
  "API_KEY=your-key-here\nSECRET_KEY=changeme\nTOKEN=<your token>\nDB_PASSWORD=${DB_PASSWORD}\nMAIL_TOKEN=xxxxxxxxxxxx",
  '{"login.password": "Password", "login.token": "Gettone di accesso"}',
  "MAX_TOKENS: 4096000\nmax_token = 1234567",
  "PUBLIC_KEY=abcdefghijkl\nSORT_KEY=created_at",
  "export const PINNED_KEY = 'home-files:pinned';\nconst HEADER_TOKEN = 'X-Topics-Token';",
  `const API_KEY = "${RANDOM.repeat(2)}";`,
  "interface A { password: string; token?: string }\nconst password = form.password.value;\nlogin({ apiKey: process.env.API_KEY })",
  "Dear all,\n\nthe twelve bowls leave on Friday.\n",
];

const NAMES: string[] = [
  ".topics-server-env", ".zshenv", ".zshrc", ".bashrc", ".claude.json", ".claude/.credentials.json", ".topics/daemon-state.json", ".config/gh/hosts.yml",
  ".config/rclone/rclone.conf", ".config/stripe/config.toml", "gcp-key.json", "server.key.bak", "prod.env", ".env.local", "passwords.pdf", "passwords.xlsx",
  ".ssh/config", ".aws/notes.txt", "Library/Keychains/login.db", "vault.kdbx", "id_backup", "Cookies", "Login Data", "history/.zsh_history",
  "README.md", "keyboard.json", "keybindings.json", "monkey.json", "tokenizer.json", "tokens.ts", "secrets.md", "segretaria.txt", ".env.example",
  "id_rsa.pub", "Design/tokens.css", "photos/a.jpg",
];

test("what a file says is judged as recorded", () => {
  const cases = TEXTS.flatMap((text) => [false, true].map((code) => ({ text, code, bytes: new TextEncoder().encode(text) })));
  cases.push({ text: "utf-16", code: false, bytes: new Uint8Array(Buffer.from(`\uFEFFMAIL_PASSWORD=${RANDOM}\r\n`, "utf16le")) });
  cases.push({ text: "a picture", code: false, bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13]) });
  const rust = ask(cases.map((c) => ({ bytes: [...c.bytes], code: c.code })));
  expect(cases.length).toBe(recorded.content.length);
  const differ = cases.flatMap((c, i) => (recorded.content[i] === rust[i] ? [] : [`${c.text.slice(0, 60)} (code: ${c.code}) Rust says ${rust[i]}`]));
  expect(differ).toEqual([]);
  // Both answers occur: a recording of all noes would pass a Rust that always says no.
  expect(new Set(rust).size).toBe(2);
}, 600_000);

test("names and places are judged as recorded", () => {
  const home = process.platform === "win32" ? "C:\\h" : "/h";
  const paths = NAMES.map((name) => join(home, name));
  const rust = ask(paths.map((path) => ({ home, path })));
  expect(paths.length).toBe(recorded.names.length);
  expect(paths.filter((_, i) => recorded.names[i] !== rust[i])).toEqual([]);
  expect(new Set(rust).size).toBe(2);
}, 600_000);
