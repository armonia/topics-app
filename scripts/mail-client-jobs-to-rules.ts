/**
 * Converts a table of client jobs (JSON array of `ClientJob`) into mail rules, printed as JSON.
 * Run: `bun scripts/mail-client-jobs-to-rules.ts <jobs.json>`; save each rule through the rules route.
 */
import { readFileSync } from "fs";
import { isWholeAddress } from "../server/mail/inbox/mailboxes";
import { clientJobsToRules, type ClientJob } from "../server/mail/rules/client-jobs";

const file = process.argv[2];
if (!file) { console.error("usage: bun scripts/mail-client-jobs-to-rules.ts <jobs.json>"); process.exit(2); }
const rules = clientJobsToRules(JSON.parse(readFileSync(file, "utf8")) as ClientJob[]);
// A PEC mailbox refuses a domain-only sender at save time: say so before the save fails.
for (const rule of rules) if (!isWholeAddress(rule.condition.from)) console.error(`warning: "${rule.condition.from}" is a domain; it cannot be saved on a PEC mailbox`);
console.log(JSON.stringify(rules, null, 2));
