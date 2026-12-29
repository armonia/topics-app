/** A checkout's way into the process of a round; the compiled binary goes through `sidecar-entry.ts`. */
import { runDiskRoundChild } from "./disk-round-child";

await runDiskRoundChild();
