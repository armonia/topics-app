### Requirement: MIGRATE-ATOMIC-01 — A migration that fails leaves the database as it was

The migration runner SHALL run a migration one statement at a time inside its
transaction and SHALL stop at the first that fails, so that column, rows and
registry stay what they were. Splitting the files SHALL build the same schema
as running each file whole.

On 22/12/2026 a review found that `db.exec` drops the error of a middle
statement: with the disk full while a column was copied, the statement that
dropped the old column still ran, outside the rolled-back transaction, and the
data was gone.

#### Scenario: the disk fills up halfway
- **GIVEN** a migration that copies a column and then drops the original
- **WHEN** the copy fails for lack of space
- **THEN** the original column, its values and the registry SHALL be unchanged

#### Scenario: all migrations from zero
- **WHEN** every migration runs on an empty database
- **THEN** the schema SHALL equal the one the whole-file run gave
