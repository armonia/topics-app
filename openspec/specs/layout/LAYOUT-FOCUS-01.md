### Requirement: LAYOUT-FOCUS-01 — One rule for what has the focus

What has the focus SHALL be drawn by one rule of the app, never by a component.
A field that is the only one of its surface and already holds the caret SHALL
draw nothing around it. Any other field SHALL draw a line over its own border
and a soft halo, the same with the mouse and with the keyboard; where a box
around the field is what a person sees as the field, the box SHALL draw it and
the text inside nothing. A button, a row or a tab SHALL draw a ring inside its
own shape, from the keyboard only. None of them SHALL move the layout, be cut by
its container or stay under 3:1 on its ground. What the Tab reaches SHALL never
be without a mark.

#### Scenario: a field in a form
- **WHEN** a field of a form or of a bar takes the focus
- **THEN** one line is drawn over its border, with the halo, and nothing moves

#### Scenario: a component draws its own
- **WHEN** a component adds a form of focus of its own, or takes the common one off
- **THEN** the check of the rule fails and names the file
