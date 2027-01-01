### Requirement: RELEASE-12 — A trial build of a release is never published

The release workflow SHALL build, by hand, the signed packages and `latest.json`
of a chosen commit into a draft of a chosen version, with no version raised on any
branch and no tag made. Such a trial build SHALL NOT be published by the workflow,
whatever its other inputs say. It SHALL NOT touch a release it did not make. The
real release of the same version SHALL NOT reuse a trial's draft or its packages.

#### Scenario: a trial build asked to publish
- **WHEN** a trial build runs with `publish` true and every system built
- **THEN** the release SHALL stay a draft

#### Scenario: the version already has a release
- **WHEN** a trial build is asked for a version that has a release not made by a trial, or a tag
- **THEN** it SHALL fail and change nothing

#### Scenario: the real release after a trial
- **WHEN** the release of a version with a trial draft is built
- **THEN** the trial draft SHALL be removed and a new one made from the released commit
