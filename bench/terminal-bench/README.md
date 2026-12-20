# Terminal-Bench pilot

Adapter (`topics_agent.py`), driver with plan-quota guard (`run-pilot.sh`) and
aggregation (`aggregate.py`) for comparing Topics native with Claude Code on 20
tasks of `terminal-bench@4.1.0`, same model and effort, on the Claude plan.

Status: written, NOT yet run. The Harbor CLI flags and the `BaseAgent` hooks
are taken from its documentation, not exercised: expect a first dry run on one
task to fix them. No result file exists until a night run completes.

Regenerate: `TOPICS_BENCH_BUNDLE=... QUOTA_COMMAND=... bash bench/terminal-bench/run-pilot.sh`
