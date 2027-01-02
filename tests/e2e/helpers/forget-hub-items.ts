import { startFakeHub } from "./fake-hub";
import { E2E_BASE } from "./test-server";

/**
 * The server keeps the hub's items on file and drops one only when a hub that
 * answers no longer lists it: with the hub closed they stay for good, in the
 * bell of every spec that runs after. A hub with no items takes them away. The
 * write goes through the Topics proxy, which reads the hub again before it
 * answers, so there is no reading interval (15 s) to wait for.
 */
export async function forgetHubItems(): Promise<void> {
  const hub = await startFakeHub([]);
  try {
    const deadline = Date.now() + 30_000;
    let left = -1;
    while (Date.now() < deadline) {
      await fetch(`${E2E_BASE}/api/hub/refresh`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const rows = (await (await fetch(`${E2E_BASE}/api/needs-you`)).json()) as Array<{ source: string }>;
      left = rows.filter((r) => r.source === "entry").length;
      if (left === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`${left} items still wait in /api/needs-you after 30 s of an empty hub`);
  } finally {
    await hub.close();
  }
}
