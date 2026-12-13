## Purpose

Modules that live next to the app (`harness/` and, later, `services/`) have their own CI job
and their own way into service. The release of the app must not carry them.

## Requirements

### Requirement: MODULES-01 — The release flow builds the app and nothing else

A fast-forward of `main` is also a deploy. The release workflows, the scripts they call, the
sidecar build, the Tauri config and the `build*` scripts SHALL NOT name a top-level `services/`
or `harness/` path, and the Tauri manifest SHALL NOT declare a workspace that could pull one in.

#### Scenario: a release step names a module path
- **GIVEN** a release workflow or build script that compiles or copies `services/` or `harness/`
- **THEN** the test SHALL fail
