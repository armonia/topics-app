### Requirement: PROJECT-LINKS-02 — The person confirms, corrects, refuses and takes back the proposed projects

The Automations view SHALL show one line that says how many jobs and channels name their project; opened, it lists the proposals ticked and, folded below, the rest to place by hand. Nothing SHALL be written before the button that says how many are placed. The person can change the project of a row, untick it, or refuse the proposal: a refused pair is never proposed again. A yes and a no can be taken back from the notice that follows. Only the person answers, from the app and with no fingerprint asked, as for the approval of a card: a request with an agent credential, or from outside the app, gets 403. A job placed elsewhere meanwhile is skipped and reported, never moved. A job already under a project shows that project on its row.

#### Scenario: confirm the proposals
- **GIVEN** two jobs and one channel that name their project
- **WHEN** the person unticks one and confirms
- **THEN** the other two are linked, the unticked one is still proposed, and the notice offers to undo

#### Scenario: refuse a proposal
- **WHEN** the person refuses the project proposed for a job
- **THEN** that pair is not proposed again, and the job can still be placed by hand

#### Scenario: an agent answers
- **WHEN** an agent posts a link
- **THEN** the server answers 403 and nothing changes
