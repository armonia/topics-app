/**
 * Converts a table of client jobs into mail rules, printed as JSON.
 * Accepts the `ClientJob` array, the legacy watcher's client jobs table as it is, or its PEC map
 * (`PEC_THREADS` dumped as `{ "address": "thread" }`): see `legacyTableToJobs`.
 * Run: `bun scripts/mail-client-jobs-to-rules.ts <table.json> [label]`; save each rule through the rules route.
 */
import { readFileSync } from "fs";
import { isWholeAddress } from "../server/mail/inbox/mailboxes";
import { clientJobsToRules, legacyTableToJobs } from "../server/mail/rules/client-jobs";

const file = process.argv[2];
if (!file) { console.error("usage: bun scripts/mail-client-jobs-to-rules.ts <table.json> [label]"); process.exit(2); }
let rules;
try {
  rules = clientJobsToRules(legacyTableToJobs(JSON.parse(readFileSync(file, "utf8"))), process.argv[3]);
} catch (error) {
  console.error(`cannot convert ${file}: ${(error as Error).message}`);
  process.exit(1);
}
// A PEC mailbox refuses a domain-only sender at save time: say so before the save fails.
for (const rule of rules) if (!isWholeAddress(rule.condition.from)) console.error(`warning: "${rule.condition.from}" is a domain; it cannot be saved on a PEC mailbox`);
console.log(JSON.stringify(rules, null, 2));
