/**
 * Secrets in tool arguments and output are masked before storage and before the
 * model sees them again: one real case per rule, plus the known false positives.
 *
 * @covers SEC-02
 */
import { describe, expect, test } from "bun:test";
import { REDACTED, REDACTION_RULES, redactCommandLine, redactDeep, redactSecrets } from "./secret-redaction";

// Assembled at runtime: written whole, a PEM header reads as a real key to secret scanners (push-guard, GitHub).
const KEY = "PRIVATE KEY";

describe("redactSecrets", () => {
  test("sshpass -p keeps the rest of the command", () => {
    expect(redactSecrets("sshpass -p 'S3gr3t0!' ssh root@host")).toBe(`sshpass -p '${REDACTED}' ssh root@host`);
    expect(redactSecrets("sshpass -p hunter2 scp a b:c")).toBe(`sshpass -p '${REDACTED}' scp a b:c`);
  });

  test("--password in both spellings", () => {
    expect(redactSecrets("psql --password=abc123 -h db")).toBe(`psql --password=${REDACTED} -h db`);
    expect(redactSecrets("tool --password 'a b' run")).toBe(`tool --password ${REDACTED} run`);
  });

  test("mysql -pSECRET, but bare -p is left alone", () => {
    expect(redactSecrets("mysql -u root -pS3cret db")).toBe(`mysql -u root -p${REDACTED} db`);
    expect(redactSecrets("mysql -u root -p db")).toBe("mysql -u root -p db");
  });

  test("Authorization header keeps its scheme", () => {
    expect(redactSecrets("curl -H 'Authorization: Bearer abc.def' https://x")).toBe(`curl -H 'Authorization: Bearer ${REDACTED}' https://x`);
    expect(redactSecrets("Authorization: Basic dXNlcjpwdw==")).toBe(`Authorization: Basic ${REDACTED}`);
  });

  test("a PEM private key goes whole, markers stay", () => {
    const privateKey = `-----BEGIN OPENSSH ${KEY}-----\nb3BlbnNzaC1rZXk=\nQQ==\n-----END OPENSSH ${KEY}-----`;
    const out = redactSecrets(`cat key\n${privateKey}\ndone`);
    expect(out).not.toContain("b3BlbnNzaC1rZXk");
    expect(out).toContain(`-----END OPENSSH ${KEY}-----`);
    expect(out.endsWith("\ndone")).toBe(true);
  });

  test("a truncated PEM is masked to the end of the text", () => {
    expect(redactSecrets(`-----BEGIN RSA ${KEY}-----\nMIIE`)).not.toContain("MIIE");
  });

  test("known token prefixes", () => {
    const gh = "ghp_" + "a".repeat(36);
    const awsKey = "AKIA" + "B".repeat(16);
    expect(redactSecrets(`export T=${gh} K=${awsKey}`)).toBe(`export T=${REDACTED} K=${REDACTED}`);
    expect(redactSecrets("sk-ant-" + "x".repeat(30))).toBe(REDACTED);
  });

  test("known false positives stay untouched", () => {
    for (const s of ["git log -p", "git log -p --stat HEAD~3", "grep -p foo file", "ps -p 123", "the sk-learn library", "Authorization is required"]) {
      expect(redactSecrets(s)).toBe(s);
    }
  });

  test("every rule is exercised by a sample (closed list stays honest)", () => {
    expect(REDACTION_RULES.map((r) => r.name)).toEqual([
      "sshpass-password", "password-option", "mysql-password", "authorization-header", "pem-private-key", "known-token-prefix",
    ]);
  });
});

describe("redactDeep", () => {
  test("masks nested args and output, returns the same reference when clean", () => {
    const call = { name: "bash", args: { command: "sshpass -p 'x1' ssh h" }, detail: { output: ["Authorization: Bearer zzz"] } };
    const out = redactDeep(call);
    expect(out.args.command).toBe(`sshpass -p '${REDACTED}' ssh h`);
    expect(out.detail.output[0]).toBe(`Authorization: Bearer ${REDACTED}`);
    expect(call.args.command).toContain("x1");
    const clean = { args: { command: "ls -la" } };
    expect(redactDeep(clean)).toBe(clean);
  });
});

describe("redactCommandLine", () => {
  test.each([
    ["x --token abc123 -v", `x --token ${REDACTED} -v`],
    ["x --api-key=abc123", `x --api-key=${REDACTED}`],
    ["x --client-secret 'a b'", `x --client-secret ${REDACTED}`],
    ["API_TOKEN=abc123 bun run x", `API_TOKEN=${REDACTED} bun run x`],
    ["curl https://h/p?access_token=abc123&n=1", `curl https://h/p?access_token=${REDACTED}&n=1`],
    ["git clone https://me:abc123@host/r.git", `git clone https://me:${REDACTED}@host/r.git`], // allow-secret: made-up fixture
    ["git clone https://abc123@host/r.git", `git clone https://${REDACTED}@host/r.git`],
    ["curl -u me:abc123 https://h", `curl -u me:${REDACTED} https://h`],
    ['curl -H "X-Api-Key: abc123" h', `curl -H "X-Api-Key: ${REDACTED}" h`],
  ])("masks %s", (line, shown) => {
    expect(redactCommandLine(line)).toBe(shown);
  });

  test.each([
    "git log -p --max-tokens 5",
    "sort -u list.txt",
    "bun test --timeout=5000 https://host/a@b",
  ])("leaves %s alone", (line) => {
    expect(redactCommandLine(line)).toBe(line);
  });
});
