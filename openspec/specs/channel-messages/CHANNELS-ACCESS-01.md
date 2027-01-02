### Requirement: CHANNELS-ACCESS-01 — Work stopped by lost access to Claude resumes without a nudge

When Claude refuses the account (subscription ended or unpaid, login expired), the channels service SHALL open the same block it opens for an exhausted quota: the owner's messages wait and resume by themselves, and the outcome of a job that died in the meantime is handed to its conversation again once the block ends. The block SHALL last ten minutes at a time, never the return time of a usage window, and its line in the chat SHALL name the access, not the quota.

#### Scenario: a job dies while access is refused
- **GIVEN** an agent stopped by refused access, whose outcome round is refused too
- **WHEN** access returns and nobody writes in the chat
- **THEN** the round is done again and the job closes only after it
