### Requirement: CONTRAST-02 — The small text of Consumi and the accounts holds 4.5 in both themes

The active switch of the model chart, the «in use» mark of an account and the figures of the saving SHALL use the approved text tones (`ACTIVE_TEXT`, `SUCCESS_TEXT`), at 4.5:1 or more in light and dark. The active tone SHALL name `primary-dark` in dark: `dark:text-primary` is not reached by the rule that retints `text-primary`.

#### Scenario: both themes
- **WHEN** Consumi and the accounts are drawn in light and in dark
- **THEN** the contrast check finds none of those texts under 4.5:1
