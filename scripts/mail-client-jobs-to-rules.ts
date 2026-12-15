/**
 * Converts a table of client jobs (JSON array of `ClientJob`) into mail rules, printed as JSON.
 * Run: `bun scripts/mail-client-jobs-to-rules.ts <jobs.json>`; save each rule through the rules route.
 */
import { readFileSync } from "fs";
import { clientJobsToRules, type ClientJob } from "../server/mail/rules/client-jobs";

const file = process.argv[2];
if (!file) { console.error("usage: bun scripts/mail-client-jobs-to-rules.ts <jobs.json>"); process.exit(2); }
console.log(JSON.stringify(clientJobsToRules(JSON.parse(readFileSync(file, "utf8")) as ClientJob[]), null, 2));
