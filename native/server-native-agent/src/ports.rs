//! What this crate needs from files that belong to other cards. Each part of the
//! crate declares its own traits in its own section; the host implements them.

// ---- shell and guards ------------------------------------------------------

/// `liveCheckoutRefusal` of `server/lib/live-checkout-branch-guard.ts`.
pub trait LiveCheckout: std::fmt::Debug + Send + Sync {
    /// Why a `bash` in `cwd` would move the HEAD of `production_root`, if it would.
    fn refusal(&self, command: &str, cwd: &str, production_root: &str) -> Option<String>;
}

/// What `host-guards.ts` reads from the server.
pub trait HostFacts {
    /// `PRODUCTION_CHECKOUT_ROOT`.
    fn production_root(&self) -> Option<String>;
    /// `worktreeRootDir()`.
    fn worktree_root(&self) -> String;
    /// The `agentDeletableFolders` setting as stored.
    fn deletable_folders_setting(&self) -> Option<String>;
    /// `resolveAppDataDir()`.
    fn app_data_dir(&self) -> String;
}

/// `isProtectedRoot` of `server/lib/protected-app-data.ts`.
pub trait ProtectedRoots {
    fn is_protected_root(&self, root: &str, workspace: &str, home: &str) -> bool;
}

/// What `production-isolation.ts` takes from the worktree, chat and process code.
#[async_trait::async_trait]
pub trait ChatCheckouts: Send + Sync {
    /// `ensureScratchDir(kind, root)`.
    fn ensure_scratch_dir(&self, kind: &str, root: Option<&str>) -> String;
    /// `scratchId(key)`.
    fn scratch_id(&self, key: &str) -> String;
    /// `git -C cwd args`, bounded at 120 s: exit code and stderr.
    async fn git(&self, cwd: &str, args: &[&str]) -> (i32, String);
    /// `isNativeChatLive`.
    fn is_live(&self, name: &str) -> bool;
    /// `lastNativeChatClaim`, 0 when never.
    fn last_claim(&self, name: &str) -> i64;
    /// `claimNativeChat`.
    fn claim(&self, id: &str);
    /// `withNativeChatLock`: held until the guard is dropped.
    async fn lock(&self, id: &str) -> Box<dyn Send>;
    /// `reasonToKeep` with `defaultRunGit`; `refreshed` memoizes the fetch per repository.
    async fn reason_to_keep(&self, from: &str, since: i64, repo: &str, refreshed: &mut std::collections::HashMap<String, bool>) -> Option<String>;
    /// `worktreeRepoOf`.
    fn worktree_repo_of(&self, dir: &str) -> Option<String>;
}



// ---- tools -----------------------------------------------------------------



// ---- engine (loop, compaction, history) ------------------------------------



// ---- access and MCP --------------------------------------------------------



// ---- session (provider, detached turns) ------------------------------------



// ---- sub-agents ------------------------------------------------------------


