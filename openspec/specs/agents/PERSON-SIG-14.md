### Requirement: PERSON-SIG-14 - Protection with a key can be switched off, by a file only root can write

On a system with a root anchor (macOS) and no registered key, a reserved action SHALL be refused (PERSON-SIG-11) unless the owner of the machine chose otherwise: a file `person-protection` in the folder of the anchor (`/Library/Application Support/Topics/`) whose text, spaces around it aside, is exactly `off`. The file SHALL count only when it and its folder pass the check the key passes: owned by root, a plain file in a plain folder, not writable by the group or by others, no symlink. Where it counts, the server SHALL behave as it does without a key on the other systems: a request with the interface mark and no agent credential passes, one with an agent credential or with no mark is refused, and `TOPICS_REQUIRE_PERSON_SIGNATURE=1` still refuses all of them. With a registered key the file SHALL be ignored. No route, setting or environment variable SHALL write it or stand in for it.

With the protection off, any process of the user that imitates the interface can do what is reserved to the person: that is the price of the choice, and why it takes root to make it.

To switch the protection off:

```bash
sudo sh -c 'd="/Library/Application Support/Topics"; mkdir -p "$d" && chown root:wheel "$d" && chmod 755 "$d" && echo off > "$d/person-protection" && chmod 644 "$d/person-protection"'
```

To switch it on again:

```bash
sudo rm "/Library/Application Support/Topics/person-protection"
```

#### Scenario: The owner switched the protection off
- **GIVEN** no registered key and a valid `person-protection` that says `off`
- **WHEN** the interface sets `agentJobs` to `auto` with no signature
- **THEN** it passes, while the same request with an agent credential answers 403

#### Scenario: Nobody chose
- **GIVEN** no registered key and no such file, or one with any other text
- **WHEN** the interface sets `agentJobs` to `auto` with no signature
- **THEN** it answers 403 and the setting stays

#### Scenario: A process of the user writes the file
- **GIVEN** a `person-protection` that says `off` but is not owned by root, or is writable by others, or is a symlink, or sits in a folder others can write
- **WHEN** the interface sets `agentJobs` to `auto` with no signature
- **THEN** it answers 403 and the setting stays

#### Scenario: A key is registered
- **GIVEN** a registered key and a valid `person-protection` that says `off`
- **WHEN** the interface sets `agentJobs` to `auto` with no signature
- **THEN** it answers 403 and the setting stays
