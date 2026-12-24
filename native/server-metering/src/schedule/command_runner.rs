//! Is a scheduled command still alive, and what did it leave behind
//! (`command-life.ts`, `command-runner.ts`). "The probe did not answer" is not
//! "it is dead": an unknown command is never started again.

use std::collections::HashMap;
use std::sync::Arc;

use crate::schedule::ports::{CommandSpec, GroupIdentity, ProcessGroup, ProcessRegistry};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Life {
    Alive,
    Dead,
    Unknown,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CommandReport {
    pub exit_code: Option<i64>,
    pub timed_out: bool,
}

/// One sweep reads the registry once and asks the kernel once per pid.
#[derive(Default)]
pub struct Round {
    groups: Option<Vec<ProcessGroup>>,
    alive: HashMap<i64, bool>,
    identity: HashMap<i64, Option<GroupIdentity>>,
}

pub fn command_life(
    group: Option<&ProcessGroup>,
    alive: &mut dyn FnMut(i64) -> Result<bool, ()>,
    identity_of: &mut dyn FnMut(i64) -> Result<Option<GroupIdentity>, ()>,
) -> Life {
    let Some(group) = group else { return Life::Dead };
    match alive(group.pgid) {
        Err(()) => return Life::Unknown,
        Ok(false) => return Life::Dead,
        Ok(true) => {}
    }
    match identity_of(group.leader_pid) {
        // The leader is gone but a member still lives: the command is not over.
        Err(()) | Ok(None) => Life::Unknown,
        Ok(Some(i)) if i.pgid == group.pgid && i.pid == group.leader_pid && i.start_time == group.leader_start_time => Life::Alive,
        Ok(Some(_)) => Life::Dead,
    }
}

pub struct CommandRunner {
    pub registry: Arc<dyn ProcessRegistry>,
}

impl CommandRunner {
    pub fn start(&self, spec: &CommandSpec) -> Result<String, String> {
        self.registry.start(spec)
    }

    pub fn stop(&self, process_id: &str) {
        self.registry.stop(process_id);
    }

    fn judge(&self, group: Option<&ProcessGroup>, round: &mut Round) -> Life {
        let Round { alive, identity, .. } = round;
        // A probe that fails is not remembered.
        command_life(
            group,
            &mut |pgid| match alive.get(&pgid) {
                Some(seen) => Ok(*seen),
                None => self.registry.group_alive(pgid).inspect(|a| {
                    alive.insert(pgid, *a);
                }),
            },
            &mut |pid| match identity.get(&pid) {
                Some(seen) => Ok(seen.clone()),
                None => self.registry.identity(pid).inspect(|i| {
                    identity.insert(pid, i.clone());
                }),
            },
        )
    }

    fn groups(&self, round: &mut Round) -> Vec<ProcessGroup> {
        round.groups.get_or_insert_with(|| self.registry.groups()).clone()
    }

    pub fn life(&self, process_id: &str, round: &mut Round) -> Life {
        let groups = self.groups(round);
        self.judge(groups.iter().find(|g| g.process_id == process_id), round)
    }

    pub fn report(&self, process_id: &str) -> Option<CommandReport> {
        let code = self.registry.exit_code(process_id)?;
        Some(CommandReport { exit_code: Some(code), timed_out: self.registry.timed_out(process_id) })
    }

    pub fn tails(&self, process_id: &str) -> (String, String) {
        self.registry.tails(process_id, crate::schedule::command::OUTPUT_TAIL_BYTES)
    }

    /// The live groups that belong to scheduled jobs: `(process id, job id)`.
    pub fn job_groups(&self, round: &mut Round) -> Vec<(String, String)> {
        self.groups(round)
            .iter()
            .filter_map(|group| {
                let job = group.owner_key.strip_prefix("job:").filter(|j| !j.is_empty())?;
                (self.judge(Some(group), round) != Life::Dead).then(|| (group.process_id.clone(), job.to_string()))
            })
            .collect()
    }
}
