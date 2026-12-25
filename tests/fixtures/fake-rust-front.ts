/**
 * A stand-in for the Rust front binary, compiled by the tests that need one that
 * misbehaves. It never opens a port. `FAKE_FRONT_MODE=silent` ends before the
 * ready line; otherwise it says it is ready and dies right after.
 */
if (process.env.FAKE_FRONT_MODE === "silent") process.exit(1);
console.log(`ready ${process.env.PORT}`);
setTimeout(() => process.exit(1), 100);
