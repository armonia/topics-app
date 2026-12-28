//! Where the Kimi Code CLI is looked for (`server/lib/kimi-bin.ts`). The probe
//! itself is the shared resolver of the agents (`server/lib/cli-bin.ts`).

use std::path::Path;

use crate::ports::CliBinSpec;

/// `home` and `npm_dir` are the `HOME` and `WINDOWS_NPM_DIR` of `cli-bin.ts`.
pub fn kimi_bin_spec(home: &str, npm_dir: &str) -> CliBinSpec {
    let at = |tail: &str| Path::new(home).join(tail).to_string_lossy().into_owned();
    CliBinSpec {
        agent_id: "kimi-code",
        binary: "kimi",
        env_var: "KIMI_BIN",
        windows_dirs: vec![at(".kimi-code/bin"), at(".local/bin"), at(".bun/bin"), npm_dir.to_string()],
        posix_paths: vec![at(".kimi-code/bin/kimi"), "/opt/homebrew/bin/kimi".into(), "/usr/local/bin/kimi".into(), at(".local/bin/kimi"), at(".bun/bin/kimi")],
    }
}
