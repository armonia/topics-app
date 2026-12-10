import { readFileSync } from "node:fs";
import { describeImage, pointObject } from "../server/integrations/moondream-client";

/** `topics vision <image> [question] [--long] [--point <object>]`: cloud vision as text. */
export async function runVision(args: string[]): Promise<{ code: number; out: string }> {
  if (args.includes("--help") || args.includes("-h")) {
    return { code: 0, out: "usage: topics vision <image> [question] [--long] [--point <object>]" };
  }
  const flags = new Set(args.filter((a) => a === "--long" || a === "-l"));
  const pi = args.indexOf("--point");
  const pointTarget = pi >= 0 ? args[pi + 1] : undefined;
  const rest = args.filter((a, i) => !a.startsWith("-") && !(pi >= 0 && i === pi + 1));
  const [file, question] = rest;
  if (!file) return { code: 2, out: "usage: topics vision <image> [question] [--long] [--point <object>]" };
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (err) {
    return { code: 1, out: `cannot read ${file}: ${(err as Error).message}` };
  }
  const imageBase64 = bytes.toString("base64");
  const mime = file.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
  if (pointTarget) {
    const r = await pointObject({
      contextId: "cli",
      imageBase64,
      description: pointTarget,
      viewport: { width: 1, height: 1 },
      mime,
    });
    if ("error" in r) return { code: 1, out: r.error };
    return { code: 0, out: JSON.stringify(r.points) };
  }
  const r = await describeImage({
    contextId: "cli",
    imageBase64,
    question,
    length: flags.size ? "long" : "short",
    mime,
  });
  if ("error" in r) return { code: 1, out: r.error };
  return { code: 0, out: r.text };
}
