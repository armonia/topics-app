/**
 * A signature that does not change with the version, for the Rust server on macOS.
 *
 * CI leaves the program signed ad hoc: its designated requirement is the hash of that very
 * build, so to the macOS firewall every version is an application never seen, and it asks
 * again whether to let it accept connections. Until somebody answers, phones may not get in.
 *
 * TOPICS_SERVER_SIGN_IDENTITY names the identity (name or SHA-1, as `codesign --sign` takes
 * it), `none` leaves the program as CI built it. Unset: the identity the installed Topics
 * app is signed with, when its key is in the keychain of this machine. No identity, or a
 * signing that fails: the program stays as it was downloaded.
 */
import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

/** Never changes: the firewall knows the program by this name and by the certificate. */
export const SIGNING_IDENTIFIER = "app.topics.server";

/** A keychain that asks a question nobody is there to answer must not hold a release. */
const SIGN_TIMEOUT_MS = 60_000;

/** Off macOS neither tool exists and every call just fails. */
const tool = (command: string, args: string[]) =>
  spawnSync(command, args, { encoding: "utf8", timeout: SIGN_TIMEOUT_MS, killSignal: "SIGKILL" });

/** SHA-1 of the certificate `app` is signed with, the way `security` prints it. */
function certificateOf(app: string): string | null {
  const dir = mkdtempSync(join(tmpdir(), "topics-certificate-"));
  try {
    tool("codesign", ["-d", `--extract-certificates=${join(dir, "c")}`, app]);
    const leaf = join(dir, "c0"); // An ad hoc signature leaves none.
    return existsSync(leaf) ? createHash("sha1").update(readFileSync(leaf)).digest("hex").toUpperCase() : null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** What to sign with, or `null` to leave the program as it is. */
export function signingIdentity(env: NodeJS.ProcessEnv = process.env): string | null {
  const asked = env.TOPICS_SERVER_SIGN_IDENTITY?.trim();
  if (asked) return asked === "none" ? null : asked;
  const apps = env.TOPICS_APP ? [env.TOPICS_APP] : ["/Applications/Topics.app", join(homedir(), "Applications/Topics.app")];
  const certificates = apps.filter((app) => existsSync(app)).map(certificateOf).filter((hash) => hash !== null);
  if (certificates.length === 0) return null;
  // Without `-v`: it hides a self-signed certificate, which signs just as well.
  const mine = tool("security", ["find-identity", "-p", "codesigning"]).stdout ?? "";
  return certificates.find((hash) => mine.includes(hash)) ?? null;
}

/** True when the requirement macOS keeps for `program` also fits its next version. */
export function hasStableSignature(program: string): boolean {
  const said = tool("codesign", ["-d", "-r-", program]).stdout ?? "";
  // An ad hoc one is printed as a comment: `# designated => cdhash H"..."`.
  const requirement = said.match(/^designated => (.+)$/m)?.[1] ?? "";
  return requirement.startsWith(`identifier "${SIGNING_IDENTIFIER}" and `) && !requirement.includes("cdhash");
}

/**
 * Signs `program` with `identity`. The work is done on a copy that takes its place only when
 * the signature holds and `check` accepts it: a failure leaves the program untouched.
 */
export function signProgram(program: string, identity: string, check: (signed: string) => void): boolean {
  const copy = `${program}.signed`;
  try {
    copyFileSync(program, copy, constants.COPYFILE_FICLONE);
    // No timestamp: it would need Apple's server, and the requirement does not carry it.
    const signed = tool("codesign", ["--force", "--sign", identity, "--identifier", SIGNING_IDENTIFIER, "--timestamp=none", copy]);
    if (signed.status !== 0) throw new Error((signed.stderr || signed.error?.message || "codesign failed").trim().split("\n").pop());
    if (tool("codesign", ["--verify", "--strict", copy]).status !== 0) throw new Error("the signature does not verify");
    if (!hasStableSignature(copy)) throw new Error("the signature changes with every version");
    check(copy);
    renameSync(copy, program);
    return true;
  } catch (error) {
    // On stderr: stdout is the path the callers read.
    console.error(`Rust program not signed, macOS may ask about the network again: ${(error as Error).message}`);
    return false;
  } finally {
    rmSync(copy, { force: true });
    rmSync(`${copy}.cstemp`, { force: true }); // What a killed codesign leaves.
  }
}
