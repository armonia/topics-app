# connections Specification

## Purpose
One registry of the accesses the system depends on, checked and renewed by the system before they expire, so a person is only called for what only a person can give (card 3f468723).

## Requirements

### Requirement: CONN-01 — A failing check renews once and then calls the person

A connection whose check command fails SHALL go to «expired» and its renewal command SHALL run once in that round. A renewal that fixes the check SHALL return it to valid and close the alert by itself. A check still failing in two consecutive rounds SHALL go to «needs-person», the only state that calls a person.

#### Scenario: Failing check
- **GIVEN** a connection whose check exits non-zero and whose renewal fails
- **WHEN** a round runs
- **THEN** the row SHALL be «expired» and the renewal SHALL have run once

#### Scenario: Recovery
- **GIVEN** a connection in «needs-person»
- **WHEN** a round finds the check passing after the renewal
- **THEN** the row SHALL be valid with no failed rounds

### Requirement: CONN-02 — Renewal ahead of time, at least daily

A valid connection expiring within 24 hours, or not renewed for 24 hours, SHALL be renewed in the round even though nothing failed.

#### Scenario: Expires within 24 hours
- **GIVEN** a check that reports an expiry in one hour
- **WHEN** a round runs
- **THEN** the renewal SHALL run once and the new expiry SHALL be stored

### Requirement: CONN-03 — The Access section lists the registry

Settings SHALL offer an «Accessi» section listing each connection with its state, the time of its last check and a «Rinnova» button.

#### Scenario: The list
- **GIVEN** two registered connections
- **WHEN** the section opens
- **THEN** each row SHALL show its state and its last check time

### Requirement: CONN-04 — A proven browser login is shared per site across topics

A browser context SHALL start from its own topic state with the shared per-site sessions laid over it, the cookie expiring later winning on a clash. A site SHALL be published to the shared store only when the registry holds a «browser-session» connection for that site whose last check passed (valid or expiring). Loopback, private, IP and bare hosts SHALL never be shared.

#### Scenario: Login in one topic reaches another
- **GIVEN** a valid «browser-session» connection for a site and topic A saving a state with that site's cookies
- **WHEN** topic B, which never visited the site, creates its browser context
- **THEN** topic B SHALL start with that site's cookies and localStorage

#### Scenario: Site not proven stays private
- **GIVEN** a state holding cookies of a site with no connection, or whose check failed, or of localhost or an IP
- **WHEN** the state is saved
- **THEN** nothing for that site SHALL be published to the shared store

#### Scenario: A newer cookie is not rolled back
- **GIVEN** a shared cookie and the same cookie in a topic expiring later
- **WHEN** the two are merged or the older copy is published again
- **THEN** the later-expiring cookie SHALL be the one kept

### Requirement: CONN-05 — A connection that needs the person asks them on the phone, and only they answer

When a connection goes to «needs-person», the system SHALL open one request for it and SHALL push it to the person's devices naming the service and, when the row has one, the account. A connection SHALL have at most one pending request. The person SHALL answer with one of two choices: approve (run the renewal once more and check again) or refuse; switching to another account is not offered, because nothing could carry it out. The two answers SHALL be reserved to the person: a request without the person's signature or channel SHALL get 403 with code `person_only`, so the agent that depends on the access cannot approve it. A connection that recovers SHALL close its pending request, whether a round or the Renew button restored it.

#### Scenario: One request, one push
- **GIVEN** a connection with an account whose check keeps failing
- **WHEN** rounds move it to «needs-person» and further rounds keep it there
- **THEN** exactly one request SHALL be pending and exactly one push SHALL have been sent, naming the service and the account

#### Scenario: An agent cannot approve
- **GIVEN** a pending request
- **WHEN** a POST to approve or refuse carries only the interface mark, or an agent credential
- **THEN** it SHALL get 403 `person_only`, no renewal SHALL run and the request SHALL stay pending

#### Scenario: The person approves
- **GIVEN** a pending request and a renewal that restores the check
- **WHEN** the person's signed POST approves it
- **THEN** the renewal SHALL run once and the request SHALL be «approved»

#### Scenario: Recovery closes the request
- **GIVEN** a pending request
- **WHEN** a round finds the connection valid again
- **THEN** the request SHALL be closed as «resolved-by-recovery» and no longer listed as pending

### Requirement: CONN-07 — Several accesses are added from one pasted list

The form of the Access section SHALL take a pasted list of accesses and SHALL show, before adding, their number, their names and why any of them cannot be added. One button SHALL add the good ones one at a time through the same reserved action as a single one (CONN-06); what is not added SHALL stay in the field, and a missing signature SHALL end the run without asking again.

#### Scenario: A mixed list
- **GIVEN** a registry with one access and a pasted list of four: two new ones, one without a name and one with the registered name
- **WHEN** the person presses the button
- **THEN** the two new ones SHALL be added, the other two SHALL stay in the field, each with its reason
