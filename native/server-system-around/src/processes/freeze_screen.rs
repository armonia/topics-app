//! What every brake asks of a tree before it stops it.

use super::agent_tool_children::{allowed_groups, contains_agent_cli, Pids, PsRow};
use super::ports::FreezerWorld;

/// No agent CLI, nothing guarded and nobody from outside connected.
pub(super) fn passes_screen(world: &mut dyn FreezerWorld, table: &[PsRow], guard: &Pids, tree: &[i64]) -> bool {
    contains_agent_cli(table, tree).is_none()
        && !tree.iter().any(|p| guard.contains(p))
        && !allowed_groups(table, tree, guard).iter().any(|g| g.members.iter().any(|p| guard.contains(p)))
        && world.outside_peers(tree).is_some_and(|p| p.is_empty())
}
