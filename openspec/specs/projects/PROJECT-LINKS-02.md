### Requirement: PROJECT-LINKS-02 — The person confirms, corrects, refuses and takes back the proposed projects

The Automations view SHALL show one line that says how many jobs and channels name their project; opened, it lists the proposals ticked and, folded below, the rest to place by hand. Nothing SHALL be written before the button that says how many are placed. The person can change the project of a row, untick it, or refuse the proposal: a refused pair is never proposed again. A yes and a no can be taken back from the notice that follows; taking back a yes SHALL NOT clear an earlier no on the same pair. The confirm button SHALL stay in sight however long the list, and on a phone every name SHALL read whole. The answers SHALL need the interface's mark and no agent credential (403 otherwise), and SHALL NOT ask for a signature: the mark is a header, so it does not prove the person, and an agent can place a job or a channel through the job's and the project's own routes. This is accepted because a placement can be undone. A job placed elsewhere meanwhile is skipped and reported, never moved. A job already under a project shows that project on its row.

#### Scenario: confirm the proposals
- **GIVEN** two jobs and one channel that name their project
- **WHEN** the person unticks one and confirms
- **THEN** the other two are linked, the unticked one is still proposed, and the notice offers to undo

#### Scenario: refuse a proposal
- **WHEN** the person refuses the project proposed for a job
- **THEN** that pair is not proposed again, and the job can still be placed by hand

#### Scenario: refused, placed by hand, taken back
- **GIVEN** a refused pair the person then placed by hand
- **WHEN** the person takes the placement back
- **THEN** the pair is still refused and is not proposed

#### Scenario: an agent's credential
- **WHEN** a request with an agent's credential posts a link to this route
- **THEN** the server answers 403 and nothing changes
