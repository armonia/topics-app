/** The one-minute load average per core: how many processes queue for each one. */
import os from "node:os";
import { machineCores } from "./machine-cores";

export function loadPerCore(): number | null {
  // Windows answers zeros, which reads as idle and blocks nothing.
  const load = os.loadavg()[0];
  return load == null || !Number.isFinite(load) ? null : load / machineCores();
}
