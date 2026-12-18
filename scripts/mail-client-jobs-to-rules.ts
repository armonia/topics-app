/**
 * Converts a table of client jobs into mail rules, printed as JSON.
 * Accepts the `ClientJob` array, the legacy watcher's client jobs table as it is, or its PEC map
 * (`PEC_THREADS` dumped as `{ "address": "thread" }`): see `legacyTableToJobs`.
 * Given the watcher's Python source (`mailwatch.py`), it reads `PEC_THREADS` from it directly, labelled `PEC`.
 * Run: `bun scripts/mail-client-jobs-to-rules.ts <table.json | mailwatch.py> [label]`; save each rule through the rules route.
 */
import { readFileSync } from "fs";
import { isWholeAddress } from "../server/mail/inbox/mailboxes";
import { clientJobsToRules, legacyTableToJobs, pythonDictConstant } from "../server/mail/rules/client-jobs";

const file = process.argv[2];
if (!file) { console.error("usage: bun scripts/mail-client-jobs-to-rules.ts <table.json | mailwatch.py> [label]"); process.exit(2); }
let rules;
try {
  const text = readFileSync(file, "utf8");
  const isPython = file.endsWith(".py");
  const table = isPython ? pythonDictConstant(text, "PEC_THREADS") : JSON.parse(text);
  rules = clientJobsToRules(legacyTableToJobs(table), process.argv[3] ?? (isPython ? "PEC" : undefined));
} catch (error) {
  console.error(`cannot convert ${file}: ${(error as Error).message}`);
  process.exit(1);
}
// A PEC mailbox refuses a domain-only sender at save time: say so before the save fails.
for (const rule of rules) if (!isWholeAddress(rule.condition.from)) console.error(`warning: "${rule.condition.from}" is a domain; it cannot be saved on a PEC mailbox`);
console.log(JSON.stringify(rules, null, 2));
