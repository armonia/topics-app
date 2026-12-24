//! «Approva per me»: the permission policy of a chat and the reviewer that
//! answers on the permission channel (`server/lib/permission-*.ts` and what they
//! read). Here because the fixed rules are [`crate::guard::decide`].

pub mod checked_out_branch;
pub mod leased_push;
pub mod policy;
pub mod read_paths;
pub mod reviewer;
pub mod session;
pub mod shell_line;
pub mod shell_read_only;
pub mod widening;

#[cfg(test)]
mod tests;
