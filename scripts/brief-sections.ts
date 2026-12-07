#!/usr/bin/env bun
/**
 * Prints the deterministic tail of a scheduled brief: the output of each command
 * listed in the sections file, skipping the ones that fail or print nothing.
 * Run it as a command job right after the agent job that writes the brief text:
 *   bun scripts/brief-sections.ts [file]
 * File: argument, else $TOPICS_BRIEF_SECTIONS, else ~/.topics/brief-sections.json
 * (missing file = no output). Shape: see server/lib/brief-sections.ts.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { collectSections, parseSections, type SectionRunner } from "../server/lib/brief-sections";

const file = process.argv[2] || process.env.TOPICS_BRIEF_SECTIONS || join(homedir(), ".topics", "brief-sections.json");
if (!existsSync(file)) process.exit(0);

const run: SectionRunner = (command, timeoutSec) =>
  new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], { stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += String(d)));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutSec * 1000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout });
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: 1, stdout: "" });
    });
  });

const blocks = await collectSections(parseSections(JSON.parse(readFileSync(file, "utf8"))), run);
if (blocks.length) console.log(blocks.join("\n\n"));
