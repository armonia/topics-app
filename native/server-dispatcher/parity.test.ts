/**
 * The Rust dispatcher held to what Bun's answered on the same inputs
 * (`parity.cases.json`), errors included.
 *
 *   cargo build --manifest-path native/server-dispatcher/Cargo.toml
 *   bun test ./native/server-dispatcher/parity.test.ts
 *
 * A module adds its cases in ONE place: `parity/<name>.ts`, exporting a function
 * of the driver, and one line here.
 *
 * @covers RUSTSRV-01
 */
import { afterAll } from "bun:test";
import { startDriver } from "./driver";
import { helperCases } from "./parity/helpers";
import { launchCases } from "./parity/launch";
import { queueClaimCases } from "./parity/queue_claim";
import { resumeCases } from "./parity/resume";
import { launchFlowCases } from "./parity/launch_flow";
import { fanoutCases } from "./parity/fanout";
import { fallbackCases } from "./parity/fallback";
import { usageCases } from "./parity/usage";
import { eventsCases } from "./parity/events";
import { turnEndCases } from "./parity/turn_end";
import { tickCases } from "./parity/tick";

const driver = startDriver();
afterAll(() => driver.stop());

helperCases(driver);
launchCases(driver);
queueClaimCases(driver);
resumeCases(driver);
turnEndCases(driver);
eventsCases(driver);
usageCases(driver);
fallbackCases(driver);
tickCases(driver);
fanoutCases(driver);
launchFlowCases(driver);
