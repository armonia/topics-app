### Requirement: RELEASE-13 — The Linux packages start on glibc 2.39

Every program inside the released Linux packages SHALL ask for a glibc no newer
than 2.39, the one of Ubuntu 24.04. The release workflow SHALL read what the built
packages ask for and SHALL NOT publish them when one asks for a newer glibc, or
when it could read no program at all.

#### Scenario: a program built on a newer system
- **WHEN** a program inside the built package asks for a glibc above 2.39
- **THEN** the Linux build SHALL fail, naming the program and the version, and the release SHALL stay a draft

#### Scenario: nothing to read
- **WHEN** the package holds no program the check can read
- **THEN** the check SHALL fail
