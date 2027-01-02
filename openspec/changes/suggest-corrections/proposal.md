# suggest-corrections

## Why

A draft shown by an agent could only be corrected by describing the corrections in words.

## What changes

«Correggi» on a `.md`/`.txt` file in the panel and on a text block in the chat (FILE-32). The corrections are written into the text, stay marked, and one button sends them to the chat.

## Engine: CodeMirror, not ProseMirror

Both were tried on the same three edits (a word replaced, a line removed, two lines added).

| | CodeMirror 6 | ProseMirror + `@handlewithcare/prosemirror-suggest-changes` 0.1.8 |
|---|---|---|
| The document | the text itself | one paragraph per line, converted both ways |
| Original after reverting | identical | a zero-width space left where the removed line was |
| New dependencies | none, already in the client | about 236 KB minified (73 KB gzip) |
| Rich paste, ⌘B | nothing to switch off | to be forced to plain text and disabled |

With CodeMirror a correction is not tracked on the side: it is the difference between the text it started from and the text now (`presentableDiff`, already in `@codemirror/merge`), widened to whole words. What is drawn, what «undo this one» puts back and what the chat receives are one list. `unifiedMergeView` was not used: it shows removed text as blocks above the line, not struck inside the sentence.

## Not in this step

- The agent opening a text directly in this mode.
- The text reopening with what became of each correction: today the agent answers in the chat, and its new text block can be corrected again.
- A comparison beside Google Docs: no Google account where this was built.
