### Requirement: BROWSER-DIALOG-01 — A page's alert, confirm and prompt SHALL be seen and answered

When a page in a browser pane, or in a window that page opens, calls `alert`,
`confirm` or `prompt`, the person SHALL see the dialog, and their answer SHALL
reach the page. The dialog SHALL name the site. It SHALL NOT block the rest of
Topics while the page waits.

On macOS the shell SHALL draw the dialog, as a sheet on the window hosting the
page; an engine that draws its own dialogs SHALL keep them. Topics' own webviews
SHALL NOT gain one.

From the second dialog of the same page on, the person SHALL be able to stop
that page from opening more. A stopped dialog, or one whose window nobody can
see, SHALL be answered at once as cancelled.

#### Scenario: a confirm in a browser pane
- **GIVEN** a site open in a browser pane
- **WHEN** the page calls `confirm`
- **THEN** a dialog SHALL name the site, and the page SHALL wait for the answer
- **AND** OK SHALL give the page `true` and Cancel SHALL give it `false`

#### Scenario: alert and prompt
- **GIVEN** a site open in a browser pane
- **WHEN** the page calls `alert` or `prompt`
- **THEN** a dialog SHALL show the message
- **AND** `prompt` SHALL return the text of the field on OK and `null` on Cancel

#### Scenario: a page that loops on dialogs
- **GIVEN** a page that already opened one dialog
- **WHEN** it opens another and the person ticks the box that stops it
- **THEN** the next dialog of that page SHALL NOT appear
