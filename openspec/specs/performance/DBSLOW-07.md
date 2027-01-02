### Requirement: DBSLOW-07 — A topic scan reads no prompt, and the run history is not walked

`topics.system_prompt` SHALL be the last column of the table, so that reading any
other column of a topic never walks the overflow pages of its prompt. Saving a
topic that was loaded in the list shape SHALL leave its stored prompt intact.
Closing the stale `starting` runs, counting the runs in flight and finding the
newest stored run of each scheduled job SHALL seek an index, never scan the run
history.

On 22/12/2026 topic scans took up to 7 s although they named no prompt: 21 of
the 28 columns sat behind 147 MB of prompts.

#### Scenario: saving a topic taken from the list
- **GIVEN** a topic with a prompt, loaded in the list shape
- **WHEN** it is saved back
- **THEN** the stored prompt SHALL be unchanged

#### Scenario: the query plans on a large history
- **GIVEN** 16,000 topics with a 10 KB prompt and 95,000 scheduled runs
- **WHEN** the plans of the three statements are asked for
- **THEN** none SHALL scan the whole table
