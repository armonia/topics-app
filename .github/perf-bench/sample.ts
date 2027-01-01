// TEMPORARY: the queue tier (a fixed-seed sample of it, or all of it), cut in plans like the e2e job.
import { mkdirSync, writeFileSync } from "node:fs";
import { listSpecFiles, loadDurations, planShards, shardFileBody } from "../../scripts/e2e-plan-shards.ts";
import { queueSpecs } from "../../scripts/e2e-quarantine.ts";

let state = 52781923;
const random = () => {
  state = (state + 0x6d2b79f5) | 0;
  let x = Math.imul(state ^ (state >>> 15), 1 | state);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
};
const files = queueSpecs(listSpecFiles());
for (let i = files.length - 1; i > 0; i--) {
  const j = Math.floor(random() * (i + 1));
  [files[i], files[j]] = [files[j], files[i]];
}
const sample = files.slice(0, Number(process.env.SAMPLE_SIZE || 40)).sort();
const parts = Number(process.env.PARTS || 2);
mkdirSync("plan", { recursive: true });
planShards(sample, loadDurations(), parts).forEach((p, i) =>
  writeFileSync(`plan/shard-${i + 1}.txt`, shardFileBody(p.files)),
);
console.log(`sample: ${sample.length} of ${files.length} files in ${parts} pieces`);
