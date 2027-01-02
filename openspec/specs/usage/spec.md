## Purpose

Answers the money question: how many tokens a turn actually consumed, what those
tokens cost, and how much the NEXT call will cost. It is a separate capability
from `resource-attribution` on purpose — that one attributes memory and CPU to a
pane, this one attributes tokens and dollars to a turn, a tool call and a
session. The two share nothing: no module, no table, no unit.

It is also separate from `context`, which describes the inspector (which sources
go into the prompt, and the dedup that keeps them from being re-sent). Here the
context window appears only as a DENOMINATOR: what the counter divides by, and
why a wrong denominator makes the ring lie.

## Background

Common preconditions:

- Prices are USD per 1M tokens and live in one table (`scripts/lib/usage/pricing.ts`).
  A wrong price does not raise an error — it produces a plausible number that
  nobody checks until the bill arrives. Measured on the production DB: with the
  table frozen on retired models every Opus turn fell into the family fallback
  at $15/$75 and was shown at three times its real cost ($643.66 against
  $214.55 on the sample). Migration `073_fix_opus_pricing` rewrote the stored
  rows; the requirements below keep the table from drifting again.
- The four kinds of prompt token are priced differently and are **disjoint
  shares of the same total**: fresh input at 1×, a 5-minute cache write at
  1.25×, a 1-hour cache write at 2×, a cache read at 0.1×. `prompt = fresh +
  cacheRead + cacheCreation`, and the 1-hour figure is a share of
  `cacheCreation`, never an addend.
- "Context" (the ring's numerator) is `input + cache_read + cache_creation` of
  ONE call: what the model just read. Output is not context, and reasoning
  tokens are not either — they are already inside the next round's input.
- A session's spend is not how much was said: it is how much context the model
  holds MULTIPLIED by how many times it is re-sent. Every tool call is a call to
  the model, and every call re-reads everything.

## Requirements

### Requirement: USAGE-01 — Every model resolves to a price, and an unpriced one is visible rather than free

The system SHALL resolve a model id to a price by exact match first, then by
longest known key contained in the id, then by an explicit family fallback that
points at the CURRENT model of that family. A window-mode suffix (`[1m]`) SHALL
be stripped before matching: it is a serving mode, not a different model. A model
that resolves to nothing SHALL be billed at zero rather than at a wrong rate.

#### Scenario: A shorter name does not borrow a longer key's rate
- **GIVEN** the table holds both `gpt-4o` and `gpt-4o-mini`
- **WHEN** a turn on `gpt-4o` is priced
- **THEN** it SHALL be billed at the `gpt-4o` rate, not at the cheaper `gpt-4o-mini` rate
- **AND** a versioned id such as `gpt-4o-2024-08-06` SHALL still resolve to `gpt-4o`

#### Scenario: The models actually in use have their own price, not the family fallback
- **GIVEN** every model id the native catalogue offers, its default and its aliases (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-1`, `claude-opus-5`, `claude-haiku-4-5`, ...)
- **WHEN** each is priced
- **THEN** each SHALL resolve to its own entry, never to a partial match or a family fallback
- **AND** an Opus turn SHALL NOT be billed at the retired $15/$75 rate
- **AND** `claude-opus-5-5` SHALL NOT borrow the shorter `claude-opus-5` row

#### Scenario: Haiku 5.5 has two rate cards
- **GIVEN** a Haiku 5.5 request whose prompt (fresh, cache writes and cache reads) is over 100,000 tokens
- **WHEN** it is priced
- **THEN** the whole request SHALL move to the long-prompt card ($0.50/$2.50 per million instead of $0.10/$0.50)
- **AND** a turn of many requests SHALL be priced call by call, each call on its own card, and the message's cost SHALL be the sum of its calls' prices (calls of 60k, 80k, 120k and 140k tokens: two on each card), never the turn total or its average priced as one request

#### Scenario: A call's reported speed selects its fast rate
<!-- @covers USAGE-01, USAGE-02 -->
- **GIVEN** an assistant call for Opus 5.5 whose `message.usage.speed` is `fast` or `standard`
- **WHEN** that call is priced
- **THEN** `fast` SHALL use $8/$40 per million input/output tokens and `standard` SHALL use $4/$20
- **AND** cache-read and cache-write multipliers SHALL apply on top of the selected rates
- **AND** each session's call SHALL use its own reported speed

#### Scenario: A dispatched session's spend is the sum of its calls
- **GIVEN** a board card whose session ran calls on Haiku 5.5 of 60k, 80k, 120k and 140k tokens of prompt, read from a CLI transcript or from the native engine's registry
- **WHEN** the spend cap books the session's cost
- **THEN** each call SHALL be priced with the model that served it and the cost SHALL be their sum (20 cents), not the session's totals as one request (30 cents)
- **AND** when one call has no model with a price, the session SHALL fall back to pricing its totals with the card's model

#### Scenario: Retired ids keep their own price
- **GIVEN** `claude-3-7-sonnet-20250219` or `claude-3-5-haiku-20241022`
- **WHEN** each is priced
- **THEN** it SHALL resolve to its own row ($3/$15 and $0.80/$4), never to the 5.5 model of its family

#### Scenario: The 5.5 history is repriced from its own tokens
- **GIVEN** message rows of Opus 5.5, Sonnet 5.5, Sonnet 5, Haiku 5.5, Fable or Mythos 5.1 whose stored cost is the old table's price of their own tokens
- **WHEN** the migration `20261024180000-reprice-5-5-history` runs
- **THEN** each SHALL be repriced at the official price from its tokens, with the old value kept in `cost_cents_before_reprice`
- **AND** a row whose cost does not match the old table, or has no cache split, SHALL be left as it was
- **AND** a Haiku 5.5 row over 100k tokens of prompt SHALL be priced as an upper bound and marked `cost_estimated`

#### Scenario: The family fallback points at the current model
- **GIVEN** an id of a known family that is not yet in the table (`claude-opus-99-inesistente`)
- **WHEN** it is priced
- **THEN** it SHALL be billed at the CURRENT model's rate for that family
- **AND** erring low SHALL be preferred to erring high

#### Scenario: The window suffix does not lose the exact price
- **GIVEN** the id `claude-opus-5[1m]`, which is what the CLI reports
- **WHEN** it is priced
- **THEN** it SHALL resolve to the same rate as `claude-opus-5`

#### Scenario: An unknown model is not billed
- **GIVEN** a model id present in no entry and in no family
- **WHEN** a turn on it is priced
- **THEN** the cost SHALL be zero
- **AND** the same SHALL hold when the cache-aware calculation is used

### Requirement: USAGE-02 — Cache tokens are billed at the cache rate, and the two write TTLs are disjoint

The system SHALL price a cache read at the model's own cache-read rate (0.025×
on Fable and Mythos 5.1, 0.05× on Opus 5.5 and Sonnet 5.5, 0.1× on every other
model), a 5-minute cache write at 1.25× and a 1-hour cache write at 2× the
model's input rate. The client that splits a turn's cost into "cache" and "the
rest" SHALL use the same per-model rate as the server. The 1-hour figure SHALL be a
share of the cache-write total, added alongside the 5-minute share and never on
top of the same tokens. Splitting a provider's prompt total into its shares
SHALL never produce a negative fresh figure — incoherent input SHALL yield a low
cost, never a credit.

#### Scenario: The waiting footer splits with the message's model
- **GIVEN** an Opus 5.5 turn stopped on a question to the human
- **WHEN** the footer under it splits the cost into cache and the rest
- **THEN** it SHALL use the message's model (cache read at 0.05×), as the finished footer of the same turn does

#### Scenario: A re-read prompt is not billed as fresh input
- **GIVEN** a turn whose prompt is almost entirely cache reads (a long agentic turn)
- **WHEN** it is priced with the shares separated
- **THEN** the cost SHALL be several times lower than pricing the same total as fresh input
- **AND** a call with no cache tokens SHALL cost exactly what the plain calculation gives

#### Scenario: An hour-long cache write costs twice a five-minute one
- **GIVEN** the same number of cache-write tokens on the same model
- **WHEN** they are billed once as 5-minute and once as 1-hour
- **THEN** the ratio SHALL be 2 to 1.25

#### Scenario: The two write shares add up instead of overwriting each other
- **GIVEN** a turn with both 5-minute and 1-hour cache writes
- **WHEN** it is priced
- **THEN** the result SHALL equal the sum of the two shares priced separately

#### Scenario: A caller that only has the total keeps the previous behaviour
- **GIVEN** a caller that passes only the cache-write total, with no TTL breakdown
- **WHEN** the turn is priced
- **THEN** the whole total SHALL be billed at 1.25×

#### Scenario: Incoherent shares do not produce a credit
- **GIVEN** a provider reporting more cache-read tokens than prompt tokens
- **WHEN** the prompt total is split into shares
- **THEN** the fresh share SHALL be zero, never negative
- **AND** the resulting cost SHALL still be positive

### Requirement: USAGE-03 — A turn's usage accumulates per model call and is not poisoned by a dirty number

The system SHALL accumulate the usage of a turn one model call at a time, count
the calls, and produce a NEW total rather than mutating the previous one. A value
that is not a usable number — `NaN`, `Infinity`, negative — SHALL contribute zero
to the sums while still counting as a call.

#### Scenario: The empty total is zero, calls included
- **GIVEN** a turn that has not yet seen a call
- **WHEN** its total is read
- **THEN** every field SHALL be zero, the call count included

#### Scenario: Calls sum and are counted
- **GIVEN** two calls with their own prompt, completion and cache-read figures
- **WHEN** both are accumulated
- **THEN** the total SHALL be their sum
- **AND** the call count SHALL be two

#### Scenario: Accumulation does not mutate the previous total
- **GIVEN** a total that crosses an asynchronous handler driven by a stream parser
- **WHEN** a call is accumulated onto it
- **THEN** the previous total SHALL be unchanged
- **AND** the result SHALL be a different object

#### Scenario: One dirty value does not poison the rest of the turn
- **GIVEN** a call reporting `NaN` between two well-formed calls
- **WHEN** all three are accumulated
- **THEN** the total SHALL be the sum of the two well-formed calls
- **AND** it SHALL remain a finite number

#### Scenario: Infinity and negatives count as zero but still count as a call
- **GIVEN** a call reporting `Infinity` for the prompt and a negative cache read
- **WHEN** it is accumulated
- **THEN** both sums SHALL be zero
- **AND** the call count SHALL be one

### Requirement: USAGE-04 — The shares written to a row and sent on the wire are disjoint

The system SHALL expose a turn's shares in the DISJOINT form used by the message
row (migration 070) and by the `stream:usage` frame, through a single
translation: fresh is the REMAINDER, the 1-hour write is capped at the write
total, and the four shares SHALL sum to the prompt total. Callers that persist or
transmit a turn's usage SHALL go through that translation rather than naming the
raw nested fields.

#### Scenario: Fresh is the remainder and the four shares sum to the prompt
- **GIVEN** a turn total with prompt, cache read, cache write and a 1-hour share
- **WHEN** the shares are computed
- **THEN** fresh SHALL be the prompt minus the reads and writes
- **AND** fresh plus read plus the two write shares SHALL equal the prompt

#### Scenario: The 1-hour figure is a share of the writes, not an addition
- **GIVEN** a turn with 40 write tokens of which 10 are at the 1-hour TTL
- **WHEN** the shares are computed
- **THEN** the 1-hour share SHALL be 10 and the 5-minute share 30, not 50 in total

#### Scenario: Everything written at the 1-hour TTL empties the 5-minute share
- **GIVEN** a turn whose cache-write total coincides with its 1-hour figure — the shape the CLI actually produces
- **WHEN** the shares are computed
- **THEN** the 5-minute share SHALL be zero rather than replicating the 1-hour one
- **AND** the four shares SHALL still sum to the prompt

#### Scenario: A 1-hour figure larger than the write total does not produce a negative
- **GIVEN** a provider reporting a 1-hour figure above the cache-write total (rounding between calls)
- **WHEN** the shares are computed
- **THEN** the 1-hour share SHALL be capped at the total and the 5-minute share SHALL be zero

#### Scenario: No input produces an impossible row
- **GIVEN** any combination of overflowing, inverted or dirty figures
- **WHEN** the shares are computed
- **THEN** neither write share SHALL be negative
- **AND** the two write shares together SHALL equal the cache-write total

### Requirement: USAGE-05 — The token-cost rule written in SQL agrees with the one written in TypeScript

The cost and context formulas SHALL exist as one decision with two writings — a
TypeScript function for per-row work and an SQL fragment for aggregation — and
the two SHALL produce the same number on the same input, including rows where a
column was never written and rows where the recorded cache read exceeds the
recorded prompt.

#### Scenario: The two writings agree on every row shape
- **GIVEN** a set of rows including zeroes, never-written columns and a legacy row whose cache read exceeds its prompt
- **WHEN** cost and context are computed once in SQL on a real SQLite database and once in TypeScript
- **THEN** the two results SHALL be equal for every row

#### Scenario: An estimated cost is said apart
- **GIVEN** message rows marked `cost_estimated` (Haiku 5.5 turns repriced without their single calls)
- **WHEN** the usage panel sums a project's cost
- **THEN** their dollars SHALL stay in the total
- **AND** the payload SHALL carry how many messages and how many dollars are estimated, and the panel SHALL say it

#### Scenario: The two tables agree on the same consumption
- **GIVEN** the same consumption expressed as a `messages` row and as a `tasks` row
- **WHEN** the cost is computed in SQL for both
- **THEN** the two SHALL be the same number

### Requirement: USAGE-06 — The context counter carries the literal ACP `usage_update` block

The payload of the context counter SHALL contain the ACP block verbatim —
`sessionUpdate: "usage_update"` with `used` and `size` — with the presentation
fields (`percent`, `level`, `reason`, `estimated`, `model`) alongside it and
never inside it. The numerator SHALL be `input + cache_read + cache_creation`;
output and reasoning tokens SHALL NOT count. The live event and the persisted
read SHALL produce the same object for the same measure.

#### Scenario: The numerator is input plus cache
- **GIVEN** a usage report with input, cache-read and cache-creation figures
- **WHEN** the context numerator is computed
- **THEN** it SHALL be their sum

#### Scenario: Output and reasoning are not context
- **GIVEN** a usage report carrying a large output figure, and one carrying reasoning tokens
- **WHEN** the numerator is computed
- **THEN** neither SHALL contribute

#### Scenario: A missing or malformed usage report is zero, not an exception
- **GIVEN** a usage report that is null, undefined, empty, or carries `NaN` and negative fields
- **WHEN** the numerator is computed
- **THEN** it SHALL be zero and nothing SHALL be thrown

#### Scenario: Presentation stays outside the protocol block
- **GIVEN** a context update built for a known model
- **WHEN** the payload is inspected
- **THEN** the ACP block SHALL contain exactly `sessionUpdate`, `used` and `size`
- **AND** `percent`, `level` and `estimated` SHALL sit beside it, not within

#### Scenario: Cost appears only when there is one
- **GIVEN** a context update built without a cost
- **WHEN** the payload is inspected
- **THEN** the block SHALL carry no `cost` field, rather than a zero
- **AND** a cost passed in SHALL appear verbatim

#### Scenario: The percentage saturates at 100 while the measure stays true
- **GIVEN** a measure larger than the resolved window
- **WHEN** the update is built
- **THEN** the percentage SHALL be 100 and the level critical
- **AND** `used` SHALL remain the real number

#### Scenario: Live and stored reads produce the same object
- **GIVEN** the same measure, once as a live event and once classified from the persisted row
- **WHEN** both payloads are built
- **THEN** they SHALL be equal

### Requirement: USAGE-07 — The context window is resolved from the model that served the call

The system SHALL size the context window from the model that SERVED the call,
falling back to the model that was requested. A window-mode suffix carried by the
request SHALL survive the bare id the CLI reports, but ONLY when the same model
answered: a fallback onto a different model SHALL bring its own window. A window
DECLARED by the provider SHALL outrank the table and SHALL clear the `estimated`
flag; a declared window that is zero, negative or not a number SHALL be ignored.
An unknown model SHALL fall back to the default window and SHALL declare that the
figure is an estimate.

#### Scenario: Full provider ids resolve, and longer keys win
- **GIVEN** ids carrying dates and suffixes (`claude-sonnet-4-5-20250929`, `gpt-4o-mini-2024-07-18`, `gpt-5-codex`)
- **WHEN** their window is resolved
- **THEN** each SHALL resolve to its own window rather than to a shorter key's

#### Scenario: A bare Claude id is the short window; the long window must be asked for
- **GIVEN** `claude-opus-5` bare and `claude-opus-5[1m]`
- **WHEN** their windows are resolved
- **THEN** the bare id SHALL be the short window and the suffixed one the long window
- **AND** a model whose long window is standard SHALL resolve long without a suffix

#### Scenario: An unknown model uses the default and declares it
- **GIVEN** a model id in no table entry, or no id at all
- **WHEN** the window is resolved
- **THEN** it SHALL be the default window
- **AND** it SHALL be marked as not known, so the interface can show an approximation instead of a false precision

#### Scenario: The requested suffix survives the CLI's bare id
- **GIVEN** a session started on a long-window mode whose events report the bare id
- **WHEN** the window model is resolved from the served id and the requested id
- **THEN** it SHALL keep the suffix and resolve to the long window

#### Scenario: A fallback onto another model brings its own window
- **GIVEN** a long-window request that was served by a different model (fast mode, overload)
- **WHEN** the window model is resolved
- **THEN** it SHALL be the model that answered, with that model's window

#### Scenario: The model serving the call outranks the one requested
- **GIVEN** a call served by a long-window model while a short-window model was requested
- **WHEN** the context update is built
- **THEN** the size SHALL be the long window and the percentage computed against it

#### Scenario: A window declared by the provider outranks the table
- **GIVEN** a provider that reports its own context window for a model absent from the table
- **WHEN** the update is built
- **THEN** the declared window SHALL be used and the estimate flag SHALL be off
- **AND** a declared window of zero, negative or `NaN` SHALL leave the resolved window untouched

#### Scenario: A recorded measure is re-divided by the current model's window
- **GIVEN** a persisted measure recorded against a window the table has since corrected
- **WHEN** it is re-read
- **THEN** the denominator SHALL be recomputed from the CURRENT model of the topic
- **AND** an unknown current model SHALL leave the recorded window in place, carrying its estimate flag

### Requirement: USAGE-08 — A measure that received an answer outranks a window too small to have served it

When the measured context exceeds the resolved window, the system SHALL treat the
measure as evidence and widen the window: a prompt that received an answer fit
inside the window that served it. Promotion to a named longer window SHALL happen
only for the model families that window is actually served for; beyond every
named window the measure itself SHALL become the size and SHALL be declared an
estimate. A window that was already an estimate SHALL NOT be promoted to a
certainty.

#### Scenario: A measure that fits changes nothing
- **GIVEN** a measure at or below the resolved window, or zero, or `NaN`
- **WHEN** the covering window is computed
- **THEN** the window SHALL be returned unchanged

#### Scenario: A measure that overflows promotes only the families served long
- **GIVEN** a measure above the short window on a family the long window is served for
- **WHEN** the covering window is computed
- **THEN** it SHALL be the long window
- **AND** on a family that long window is NOT served for, the size SHALL become the measure itself, declared an estimate

#### Scenario: Beyond every named window the measure is the size
- **GIVEN** a measure above the longest named window
- **WHEN** the covering window is computed
- **THEN** the size SHALL be the measure and it SHALL be declared an estimate

#### Scenario: A guess is not promoted to a certainty
- **GIVEN** a starting window already marked as not known
- **WHEN** a measure forces it wider
- **THEN** the result SHALL still be marked as not known

#### Scenario: No route lets a session read above 100%
- **GIVEN** a session started long, whose transcript reports the bare id, with and without a requested model
- **WHEN** the ratio of measure to resolved window is computed on each route
- **THEN** it SHALL never exceed 1

### Requirement: USAGE-09 — The warning level answers two questions: capacity, and price per call

The system SHALL raise the context level from the PERCENTAGE of the window used
and, independently, from the ABSOLUTE token count — because on a long window a
small percentage is still a large prompt that every call re-reads. The payload
SHALL say which of the two spoke. Colour SHALL follow the percentage alone, so a
cost warning does not repaint a ring that is not full.

#### Scenario: One scale for colour and warning
- **GIVEN** the warning and critical percentage thresholds
- **WHEN** a percentage is classified
- **THEN** below warning it SHALL be ok, at warning it SHALL be warn, at critical it SHALL be critical

#### Scenario: Absurd numbers do not produce NaN in the ring
- **GIVEN** a `NaN` measure, a negative measure, or a zero-sized window
- **WHEN** the measure is classified
- **THEN** the percentage SHALL be zero, the used figure SHALL be zero, and the size SHALL fall back to the default

#### Scenario: The absolute threshold fires on a long window at a low percentage
- **GIVEN** a measure at the absolute warning threshold on a long window
- **WHEN** it is classified
- **THEN** the percentage SHALL stay low and the level SHALL be warn
- **AND** the reason SHALL name cost rather than capacity

#### Scenario: Capacity is the explanation when both fire
- **GIVEN** a measure that trips both the percentage and the absolute threshold
- **WHEN** it is classified
- **THEN** the reason SHALL name the window, the more urgent of the two

#### Scenario: The ring stays cool where the warning fires on cost
- **GIVEN** a measure that is critical by absolute tokens but low by percentage
- **WHEN** the payload is read
- **THEN** the percentage SHALL remain low while the level is critical

### Requirement: USAGE-10 — The cost probe multiplies current context by calls, and shows measured beside projected

The system SHALL report, for a session, the CURRENT context multiplied by the
number of tool calls (the projection), alongside the prompt tokens actually sent
(the measurement), and the price of ONE more call — billed as a cache read,
because that is what a re-sent context is. The current context SHALL be the LAST
measure, not the largest, so a compaction lowers it. A persisted live measure
SHALL outrank the last message's, because it belongs to the turn in progress. A
session with no measures SHALL report zero, never an invented number.

#### Scenario: The probe reconstructs a measurement taken by hand on a real chat
- **GIVEN** a frozen 46-message prefix of a real session, and the figures read by hand from the interface
- **WHEN** the probe is computed on it
- **THEN** messages, tool calls, context, prompt tokens, cost and the last turn's prompt SHALL each be within 10% of the hand measurement
- **AND** the projected product SHALL exceed what was measured, within the same order of magnitude, because the context was growing

#### Scenario: The product is context times calls, not the sum of prompts
- **GIVEN** a turn with three calls and a known prompt total
- **WHEN** the probe is computed
- **THEN** the projection SHALL be the last context multiplied by the call count
- **AND** the measured prompt SHALL be reported separately

#### Scenario: The context is the last measure, so a compaction lowers it
- **GIVEN** a session whose later call measured far less context than an earlier one
- **WHEN** the probe is computed
- **THEN** the current context SHALL be the later, smaller figure

#### Scenario: A call without a measure still counts as a call
- **GIVEN** a turn whose trailing calls carry no context measure
- **WHEN** the probe is computed
- **THEN** they SHALL count towards the call total but not towards the context

#### Scenario: The live measure outranks the message row
- **GIVEN** a persisted session measure more recent than the last message's calls
- **WHEN** the probe is computed
- **THEN** the current context and the window SHALL come from it

#### Scenario: A session with no measures reports zero, not NaN
- **GIVEN** a session with no usage at all
- **WHEN** the probe is computed
- **THEN** context, projection and per-call price SHALL be zero and there SHALL be no last turn

#### Scenario: The last turn skips a reply that cost nothing
- **GIVEN** a costly turn followed by one interrupted before its first call
- **WHEN** the last turn is elected
- **THEN** it SHALL be the costly one, so the multiplier is not zeroed right after an expensive turn

#### Scenario: One more call is priced as a cache read
- **GIVEN** a session holding a known context on a priced model
- **WHEN** the price of one more call is computed
- **THEN** it SHALL be the context billed at the cache-read rate, not as fresh input

#### Scenario: The window never falls below the measure
- **GIVEN** a persisted window smaller than the measured context
- **WHEN** the probe is computed
- **THEN** the reported window SHALL be at least the measure

### Requirement: USAGE-11 — The probe reads a session's rows in conversation order

Reading the probe from the database SHALL return the session's messages in
conversation order — by sort order, not by timestamp. A read limited to a prefix of the conversation SHALL exclude the live persisted
measure, which belongs to the present rather than to the window being measured. A
session that does not exist SHALL produce an empty probe.

#### Scenario: The database read reproduces the probe's own figures
- **GIVEN** the fixture rows inserted into a database
- **WHEN** the probe is read through the query
- **THEN** messages, tool calls, context and prompt tokens SHALL match the values computed directly from the rows

#### Scenario: Order is the stored order, not the timestamp
- **GIVEN** rows whose timestamps deliberately alternate between two days
- **WHEN** the rows are read
- **THEN** their order SHALL be the stored conversation order

#### Scenario: A prefix really truncates
- **GIVEN** a limit of 12 messages on a 46-message session
- **WHEN** the probe is read
- **THEN** it SHALL report 12 messages, fewer calls and fewer prompt tokens

#### Scenario: On a prefix the live measure does not enter
- **GIVEN** a persisted live measure far larger than anything in the prefix
- **WHEN** the probe is read with a limit
- **THEN** the context SHALL come from the rows
- **AND** without a limit the live measure SHALL win

#### Scenario: A session that does not exist does not explode
- **GIVEN** a session key with no rows
- **WHEN** the probe is read
- **THEN** every figure SHALL be zero

### Requirement: USAGE-12 — The live turn strip shows the accumulated total, never a client-side sum

While a turn runs, the interface SHALL show the turn's consumption only once a
usage frame has arrived — never a count invented from zero — and SHALL REPLACE it
with each frame, because the server sends totals already accumulated. The figure
shown SHALL be the WEIGHTED cost (a cache read weighs 0.1), while the raw figures
and the call count SHALL remain readable in the element's title.

#### Scenario: No usage frame, no count
- **GIVEN** a turn that has started streaming and has received no usage frame
- **WHEN** the streaming strip is inspected
- **THEN** the turn-usage entry SHALL NOT be present

#### Scenario: The first frame shows the weighted cost
- **GIVEN** a usage frame with prompt, completion and cache-read figures
- **WHEN** the strip renders
- **THEN** it SHALL show the weighted token cost in compact form
- **AND** the title SHALL carry the raw cache-read and fresh figures

#### Scenario: The second frame replaces the first instead of summing
- **GIVEN** a second usage frame carrying the running total
- **WHEN** the strip updates
- **THEN** it SHALL show the cost of that total
- **AND** it SHALL NOT show the sum of the two frames

#### Scenario: The call count explains the tokens read
- **GIVEN** a turn that has made two model calls
- **WHEN** the strip's title is read
- **THEN** it SHALL name the number of calls

### Requirement: USAGE-13 — The turn multiplier needs both factors, and moves while the turn works

The figures of the running turn, in the panel over the composer, SHALL tell the
multiplier (tool calls × context, with the product spelled out) in their tooltip,
only when BOTH factors exist, and SHALL update it as calls accumulate during the
turn, with the two factors machine-readable. The context inspector SHALL show the
same multiplication for the whole session, together with the price of the next
call, the prompt tokens actually sent and the last turn's figures.

#### Scenario: One factor is not a multiplication
- **GIVEN** a live turn for which the context is known but no call has happened
- **WHEN** the figures of the turn are inspected
- **THEN** no product SHALL be told

#### Scenario: The multiplier appears with the first call and grows
- **GIVEN** a turn reporting one call, then six, then twelve, at a constant context
- **WHEN** each frame arrives
- **THEN** the tooltip SHALL tell the current call count against that context each time

#### Scenario: The factors are machine-readable and the product is spelled out
- **GIVEN** a multiplier showing twelve calls at a known context
- **WHEN** its attributes are read
- **THEN** the call count and the context SHALL be exposed as data
- **AND** the title SHALL state the resulting product

#### Scenario: The inspector shows the session's multiplication
- **GIVEN** a session probe with a context, a call count and a projected product
- **WHEN** the cost panel is opened from the context ring
- **THEN** it SHALL show context, calls and the product as one expression
- **AND** it SHALL show the price of the next call, the prompt tokens really sent, and the last turn

### Requirement: USAGE-14 — Each tool row carries the cost of the model call that decided it

Each tool row SHALL show the cost attributed to that single action, and a group
row SHALL show the sum of the costs of the actions it collapses. Those figures
SHALL be present in the document but painted only under the pointer, with their
space reserved so revealing them does not reflow the row. A group's reveal SHALL
be its own: hovering a sibling row SHALL NOT light up the group summary.

#### Scenario: Each row shows its own cost and a group sums its actions
- **GIVEN** a turn with two ungrouped tool calls of very different cost, and another with three collapsed into a group
- **WHEN** the transcript is rendered
- **THEN** each single row SHALL show its own attributed cost
- **AND** the group row SHALL show the sum of its three actions

#### Scenario: The figures are present but unpainted at rest
- **GIVEN** a finished tool row that is not under the pointer
- **WHEN** its cost and duration are measured
- **THEN** their painted opacity SHALL be zero
- **AND** their box SHALL already occupy width, so nothing moves when they light up

#### Scenario: The pointer reveals them without shifting the row
- **GIVEN** a tool row under the pointer
- **WHEN** cost and duration are measured
- **THEN** both SHALL be fully painted
- **AND** the cost box SHALL sit at the same horizontal position as at rest

#### Scenario: A group's reveal is its own
- **GIVEN** a transcript containing both single rows and a group row
- **WHEN** the pointer moves onto a single row
- **THEN** the group summary SHALL stay unpainted
- **AND** it SHALL light up only when the group's own summary is hovered

### Requirement: USAGE-15 — Il consumo di un turno si legge in avanti, e non si conta due volte

Il consumo SHALL essere letto dal transcript in modo INCREMENTALE, ripartendo
soltanto dai byte aggiunti: il file è in sola aggiunta e viene interrogato ogni
pochi secondi.

Le righe di consumo SHALL essere DEDUPLICATE per identificativo del messaggio. La
riga di comando ne scrive UNA per ogni blocco di contenuto della stessa risposta,
con gli stessi numeri: sommarle tutte sovracconta di due volte e mezzo.

Il conteggio fatturabile SHALL comprendere ingresso, uscita e scrittura di cache,
e NON la lettura di cache.

La cache a lunga durata SHALL essere letta dal campo che la dichiara e NON
dedotta dal tempo fra due richieste. Prima si tariffava tutto assumendo
l'aggregazione: su una sessione vera il costo passa da 149,69 a 175,75 dollari.

Un file che è DIVENTATO più piccolo dell'offset noto SHALL far ripartire il
conteggio da capo: è stato compattato, non è tornato indietro.

Una riga scritta a metà SHALL essere tenuta da parte come byte grezzi fino al
completamento, perché un carattere multi-byte può essere spezzato dal taglio.

Un file assente SHALL dare zero e NON un errore.

#### Scenario: tre righe per una risposta
- **GIVEN** tre righe di consumo con lo stesso identificativo di messaggio
- **THEN** SHALL contare una volta sola

### Requirement: USAGE-16 — Il consumo di un task comprende le sue sessioni figlie, e non torna mai indietro

Il consumo attribuito a un task SHALL comprendere quello delle sessioni FIGLIE.
Con un coordinatore il lavoro vero gira nelle figlie, ognuna col proprio
transcript: contare solo il padre mostrerebbe le card che delegano di più come
le più economiche.

Il registro NON SHALL mai decrescere. Una figlia MORTA SHALL restare sommata con
il suo ultimo valore noto, e un transcript diventato illeggibile o azzerato SHALL
valere l'ultimo valore noto e MAI zero. Il consumo di un turno si calcola come
differenza con un pavimento a zero: una lettura calante sparirebbe in silenzio.

Solo le figlie di QUELLA sessione SHALL entrare nel conto.

Una interrogazione fallita SHALL rispondere con quello che il registro ha, mai
con un'eccezione.

#### Scenario: una figlia che muore
- **GIVEN** una sessione figlia sparita dal registro delle sessioni
- **THEN** il suo ultimo consumo noto SHALL restare nel totale

#### Scenario: un transcript azzerato
- **GIVEN** una figlia il cui transcript torna un valore più basso di prima
- **THEN** SHALL valere il valore più alto già letto

### Requirement: USAGE-17 — Due strade, un numero solo

Lo stesso consumo arriva in tabella per DUE strade indipendenti: il trascritto
che la riga di comando scrive su disco e legge a incrementi (la strada di un
task della board), e gli eventi del fornitore accumulati sul turno (la strada di
una chat). Le due SHALL produrre lo STESSO numero a partire dallo stesso
consumo.

La definizione di «quanti token» SHALL essere UNA e SHALL essere provata
CONFRONTANDO le due strade sullo stesso ingresso, non verificandole ciascuna
contro le proprie aspettative. Due strade provate separatamente restano verdi
mentre divergono.

#### Scenario: lo stesso consumo per le due strade
- **GIVEN** un consumo fatto passare per il trascritto e per gli eventi
- **THEN** i due totali SHALL coincidere

### Requirement: USAGE-18 — L'uscita per le macchine è un contratto, non una stampa più ordinata

Lo strumento a riga di comando che riporta il consumo SHALL avere una forma
destinata a un PROGRAMMA, e quella forma SHALL essere analizzabile PER INTERO:
una riga di legenda, un colore o un'intestazione di tabella la rendono
inutilizzabile, e il guasto arriva a valle, dove nessuno lo collega allo
strumento.

La prova SHALL far girare lo strumento DAVVERO e analizzare tutta la sua uscita,
non cercare pezzi dentro il testo. I numeri attesi SHALL essere calcolati a mano
sull'ingresso: senza, lo strumento continua a stampare una forma valida e
sbagliata.

#### Scenario: uscita per macchina
- **GIVEN** lo strumento eseguito nella forma destinata ai programmi
- **THEN** tutta l'uscita SHALL essere analizzabile in una volta sola

### Requirement: USAGE-19 — Un numero non rappresentabile diventa ZERO, non finisce a schermo

I conteggi mostrati SHALL essere NORMALIZZATI prima di essere sommati: la sola
sostituzione dell'assenza copre il valore nullo e quello non definito, ma NON un
valore non rappresentabile — che passava e compariva a schermo come tale, accanto
alla parola «gettoni».

Un valore non finito, e uno NEGATIVO, SHALL valere ZERO. Un valore che non è
nemmeno un numero SHALL essere rifiutato.

Una somma con dentro un valore sporco SHALL restituire la parte VALIDA, non
propagare lo sporco. Una coppia di valori legittimi NON SHALL essere toccata.

#### Scenario: un valore non rappresentabile
- **GIVEN** un conteggio non finito
- **THEN** SHALL valere zero

#### Scenario: una somma mista
- **GIVEN** un valore valido e uno sporco
- **THEN** SHALL restare il valido

### Requirement: USAGE-20 — Il cartello del limite di piano scade da sé, e la scadenza è un EVENTO

Quando la finestra d'uso del piano è esaurita il server smette di avviare turni
fino al reset pubblicato, e lo annuncia col frame `provider:hold` — a ogni
cambio e di nuovo a ogni connessione, così un ricarico ritrova lo stesso
cartello. Un frame senza scadenza SHALL togliere il cartello.

La scadenza NON SHALL essere letta mentre si disegna. Il passare di `untilMs`
non lo annuncia nessuno: il server per quel momento non manda nulla. Chiedere
l'ora durante il rendering sembra coprirlo, ma risponde bene solo sui rendering
che capitano DOPO la scadenza, e quindi il cartello sopravvive al proprio
termine finché un rendering estraneo non lo butta giù.

Lo stato tenuto SHALL scadere da sé e dirlo a chi ascolta, così la lettura resta
pura. Un cartello che arriva già scaduto SHALL essere adottato come niente.

#### Scenario: il cartello scade senza che arrivi un frame
- **GIVEN** un hold in corso
- **WHEN** passa `untilMs`
- **THEN** lo stato SHALL leggersi come assente, senza nessun frame nuovo

#### Scenario: un hold già scaduto all'arrivo
- **GIVEN** un frame con `untilMs` nel passato
- **THEN** lo stato SHALL restare assente

#### Scenario: un frame senza scadenza scioglie il cartello
- **GIVEN** un hold in corso
- **WHEN** arriva un frame senza `untilMs`
- **THEN** lo stato SHALL leggersi come assente

### Requirement: USAGE-22 — Readable and actionable provider-limit notice

The plan-limit notice SHALL identify Claude, show the reset's day on its line (its hour when it is today) and the whole date with the time in its details, and remain readable on a narrow sidebar. A compact control SHALL open details explaining the affected usage window and that Claude tasks wait while tasks using other providers can continue, with a direct action to Provider AI settings. It SHALL not describe the limit as a Topics subscription or automatically change providers.

On mobile the notice SHALL remain visible without opening the sidebar and SHALL reserve its actual height so the composer and bottom navigation remain usable. While the software keyboard is open it SHALL close its details, hide and release its reserved space, keeping the underlying status subscribed. Offline status SHALL take precedence. A hold SHALL replace the approaching-limit notice; clearing or expiring it SHALL remove stale details and layout space. Colors and floating details SHALL use the existing chrome/menu design tokens.

#### Scenario: Weekly limit in the sidebar and on a phone
- **WHEN** Claude reports a weekly limit with a future reset
- **THEN** the notice identifies Claude and shows the reset day without truncating it, and its details the day and the time
- **AND** its details open by pointer or keyboard and lead to Provider AI settings without changing the selected provider.

#### Scenario: Notice and mobile composer
- **WHEN** a limit notice appears or disappears with the mobile sidebar closed
- **THEN** the notice, composer and bottom navigation do not overlap
- **AND** no duplicate approaching-limit notice is shown.

### Requirement: USAGE-21 — La finestra del piano si legge dall'evento della CLI, e frena la coda prima del muro

Con le CLI in abbonamento il vincolo non è il dollaro: è la finestra a cinque
ore. La CLI lo dice a ogni turno con `rate_limit_event`, e Topics lo scartava
come rumore — buttando via l'unico dato che dice QUANDO ti fermerai.

L'evento `rate_limit_event` NON SHALL essere classificato rumore. La sua
lettura SHALL portare, per ciascuna delle due finestre, la percentuale usata e
l'istante di reset in millisecondi: la CLI dà una FRAZIONE (0-1, che può
superare 1) e secondi epoch, il promemoria tiene percentuale e millisecondi.

La lettura SHALL finire nello STESSO promemoria di processo che già alimenta il
cartello del limite (`provider-hold`), scritto sia dall'evento della CLI sia
dalle letture dell'endpoint d'uso: due sorgenti, un solo numero. Una finestra
oltre il proprio reset SHALL sparire dal promemoria da sé, come l'hold.

Una finestra a cinque ore ESAURITA letta dall'evento SHALL produrre lo stesso
hold della lettura via endpoint (RESUME-04), passando per la stessa regola.

Sopra la soglia di freno, e con un reset ancora futuro, il giro di dispatch NON
SHALL avviare nuove card Claude; le card Codex/GPT restano eleggibili secondo MP-DISPATCH-01. SHALL dirne il motivo una volta sola per
istante di reset. Sotto la soglia il giro SHALL comportarsi esattamente come
prima; senza nessuna lettura registrata SHALL avviare, perché «non lo so» non è
«sei al limite». La soglia SHALL guardare la sola finestra a cinque ore: una
settimana quasi piena non ferma la coda di oggi.

Un evento RIASCOLTATO durante la ripresa di una sessione NON SHALL sovrascrivere
una lettura fresca: è la coda del registro, non una misura di adesso.

Sopra la soglia di avviso la fascia di stato SHALL mostrare percentuale e ora di
reset; il cartello dell'hold, quando c'è, SHALL prendere il suo posto invece di
affiancarlo. La riga SHALL scadere da sé al reset, con la regola di USAGE-20.

#### Scenario: l'evento della CLI si legge in percentuale e millisecondi
- **GIVEN** un `rate_limit_event` con la finestra a cinque ore a frazione 0.82 e reset in secondi epoch
- **THEN** la lettura SHALL dare 82 e lo stesso istante in millisecondi

#### Scenario: la finestra esaurita produce l'hold
- **GIVEN** un evento con la finestra a cinque ore piena e reset futuro
- **THEN** SHALL valere lo stesso hold della lettura via endpoint

#### Scenario: sopra la soglia il giro non avvia
- **GIVEN** una lettura della finestra a cinque ore sopra la soglia di freno, con reset futuro
- **WHEN** parte il giro di dispatch
- **THEN** nessun turno SHALL partire e la card SHALL restare in coda

#### Scenario: sotto la soglia il giro avvia
- **GIVEN** una lettura della finestra a cinque ore sotto la soglia
- **THEN** il giro SHALL avviare il turno come prima

#### Scenario: senza lettura si avvia
- **GIVEN** nessuna lettura registrata
- **THEN** il giro SHALL avviare il turno

#### Scenario: la lettura scade al reset
- **GIVEN** una lettura registrata
- **WHEN** passa il suo istante di reset
- **THEN** SHALL leggersi come assente

### Requirement: USAGE-23: Generation speed distinguishes live estimate from final usage

While a turn streams, the bottom status row SHALL show an explicitly marked
token-per-second estimate derived from generated text over a moving window of
approximately 2 to 3 seconds. Publishing SHALL be throttled so transport chunks
do not cause one render each. When provider output usage is available at the end
of the turn, the row SHALL replace the estimate with a visibly distinct measured
rate and SHALL keep the estimate-to-usage difference readable.

#### Scenario: Live text is an estimate
- **GIVEN** generated text is arriving for a turn
- **WHEN** the bottom status row updates
- **THEN** it SHALL mark the token rate as estimated
- **AND** it SHALL publish no more often than the configured throttle cadence

#### Scenario: Final provider usage wins
- **GIVEN** a tool-heavy turn whose generated-text estimate differs from output usage
- **WHEN** the terminal stream event reports output tokens
- **THEN** the row SHALL show a measured usage-based token rate
- **AND** the estimate-to-usage difference SHALL remain readable

### Requirement: USAGE-24 — Every side call leaves a priced row and a log line

The system SHALL record every `complete()` a provider runs (card titles, chat
names, goal and stall judges, commit messages, the task model choice, fallback
replies) as one row in `usage_records` carrying what the call was for, the
provider, the model the call ran on, the disjoint token shares, the cost and
the duration, and as one `[sidecall]` line in the server log, whatever the
provider and whether the call answered, failed or threw. Where the provider
reports a usage it SHALL be taken, unless all prompt, output, cache-read and
cache-write token counts are zero and it supplied no positive cost; that
all-zero usage SHALL be recorded as "not measured". Where the provider reports
no usage or an all-zero unmeasured usage, the row SHALL carry NULL tokens and
cost, never zeros. A call that
failed SHALL carry its reason. The cost SHALL be the provider's own figure when
it sends one, the price table's otherwise, NULL for a model without a price.
Recording SHALL never delay, alter or fail the call. The project usage SHALL
report the side calls outside any chat apart from the project rows, as "N
calls, M not measured", split by purpose; a call that answered a chat SHALL be
counted in that chat's project.

#### Scenario: A CLI one-shot brings back its cache shares and its price
- **GIVEN** a `claude -p --output-format json` result with cache writes (one-hour share included), `total_cost_usd` and one model in `modelUsage`
- **WHEN** it is parsed
- **THEN** the usage SHALL carry the read, write and one-hour write shares, the model and the cost

#### Scenario: A native completion returns its usage
- **GIVEN** a `complete()` answered by the native engine
- **WHEN** it returns
- **THEN** the result SHALL carry the prompt total, the shares, the model and the price of its rounds, each priced on its own

#### Scenario: Every provider the factory builds is metered
- **GIVEN** a provider made by `createProvider`
- **WHEN** its `complete()` answers
- **THEN** one row SHALL be written under the purpose the caller gave, or "other"

#### Scenario: A broken ledger does not break a title
- **GIVEN** a ledger whose insert fails
- **WHEN** a completion answers
- **THEN** the caller SHALL receive the same result, and no error

#### Scenario: The project usage shows side calls by purpose
- **GIVEN** side-call rows inside and outside the window
- **WHEN** the project usage is read for that window
- **THEN** only the rows inside SHALL be counted, grouped by purpose and kept out of the project totals

#### Scenario: A provider without a usage still leaves its row
- **GIVEN** a provider whose `complete()` answers with no usage (ACP, an older CLI)
- **WHEN** the call answers
- **THEN** one row SHALL be written with NULL tokens and cost and `measured = 0`, and the log line SHALL say `unmeasured`
- **AND** the panel SHALL count it as "1 call, 1 not measured"

#### Scenario: An all-zero fallback usage is not measured
- **GIVEN** a fallback provider returns zero prompt, output and cache tokens and no positive cost because it has no credentials
- **WHEN** the side-call row is written
- **THEN** the row SHALL carry NULL tokens and cost and `measured = 0`, and the log line SHALL say `unmeasured`

#### Scenario: Codex and Muse one-shots report their usage
- **GIVEN** `codex exec --json` ending in `turn.completed` with a usage, or `muse exec --json` with a `run.usage` event
- **WHEN** the one-shot is parsed
- **THEN** the answer SHALL be the last agent message (the run's closing text on Muse) and the usage SHALL carry the prompt total, the cached share and the output

#### Scenario: The API provider reports its cache shares and runs the model asked
- **GIVEN** the Anthropic API answers a `complete()` asked on Sonnet 5.5 with 3 fresh input tokens, 12,810 written to the cache and 21 output
- **WHEN** the call is recorded
- **THEN** the request SHALL name Sonnet 5.5, the prompt total SHALL be 12,813 with 12,810 written, and the row SHALL cost the official price of those shares, not of 3 tokens

#### Scenario: A call that fails or throws leaves a row with its reason
- **GIVEN** a CLI that exits non-zero, a call that times out, or a native turn without credentials
- **WHEN** the call ends
- **THEN** one row SHALL be written with its error, counted among the failed calls, and the caller SHALL get the same answer or the same error

#### Scenario: The row names the model the call ran on
- **GIVEN** a Claude CLI one-shot whose `modelUsage` names two models and a caller that asked for none
- **WHEN** the row is written
- **THEN** its model SHALL be the one-shot's default, not the chat default

#### Scenario: A fallback reply is filed under its chat
- **GIVEN** a chat whose provider has no streaming answers through `complete()`
- **WHEN** the call is recorded
- **THEN** the row SHALL carry that chat's session key and topic, and count in its project, not among the calls outside chats

#### Scenario: The write never holds the caller
- **GIVEN** a metered completion
- **WHEN** it answers
- **THEN** the caller SHALL have the answer before the row is written

### Requirement: USAGE-25 — The before/after restart comparison counts only measured turns, priced with the one cost rule

The restart comparison (`scripts/token-before-after.ts`) SHALL read the `messages` table read-only, so it can run against the production database while the server is up. It SHALL split the rows at the given cut instant into a window before it and a window after it; a cut written without a zone SHALL be read as UTC, like the stored timestamps. It SHALL count only assistant rows that are not partial and whose `usage_prompt_tokens` is not NULL: a NULL means "not measured" and SHALL NOT be turned into a zero, which would lower the average. Each counted turn SHALL be priced with `costTokens`, the number the UI shows.

#### Scenario: The cut splits the rows and unmeasured rows stay out
- **GIVEN** assistant rows on both sides of the cut, plus a user row, a partial row, a row with NULL prompt tokens and a row outside the window
- **WHEN** the comparison runs
- **THEN** each side SHALL count only its measured rows
- **AND** every average and cost SHALL be that of the measured rows alone

#### Scenario: A cut without a zone is UTC
- **GIVEN** a cut written without a zone
- **WHEN** the comparison runs
- **THEN** the cut it reports SHALL be the same instant read as UTC

#### Scenario: A missing cut stops the run
- **GIVEN** no `--cut` option
- **WHEN** the comparison runs
- **THEN** it SHALL exit 1 and name the missing option

### Requirement: USAGE-26 — What a session costs is read from one answer, and a shared process is split by a written rule

Every surface that shows what a live session costs (the load screen of the PC, the machine's Processes view, the card drawer) SHALL read ONE answer, built by one service (`GET /api/usage/consumption`; the load screen reads the same answer through `GET /api/system/screen-sessions`, the only route a screen device may reach, which adds what the screen needs: the jobs the Mac sent to the watched machine and their placement), built from the sources that already exist: the fleet process table, the native usage registry, the dispatcher's transcript reader and the card's own token counter. A third consumption table SHALL NOT exist.

Per session the answer SHALL carry the readable title, the project, the model, the tokens (input, output, cache), the output rate (tokens per second, averaged over the window the answer declares) and the memory and CPU billed to it. A figure not measured SHALL be `null` and shown as a dash, never as zero.

A process belongs to the nearest session head above it. A process several sessions use at once (the server, a bridge) SHALL be split in equal slices between the sessions that use it, and the row SHALL say it («1/N server di Topics»). Work Topics started for nobody SHALL be reported apart and never shared out. What the sessions are billed plus what is reported apart SHALL equal what was scanned: nothing is counted twice.

#### Scenario: Two sessions share the server
- **GIVEN** two cards in progress, each with its own tokens and one process
- **WHEN** the Processes view opens on the sessions
- **THEN** each row SHALL show its model, its tokens and «1/2 server di Topics», the output rate SHALL appear from the growth of the counter, and the processes SHALL be listed only inside the row, closed by default

#### Scenario: The card's own drawer
- **GIVEN** a card in progress
- **WHEN** its drawer opens on the details
- **THEN** it SHALL show that session's figures (model, tokens, memory, processor, start), one per line, from the same answer

### Requirement: USAGE-27 — Who spent the weekly quota is read per person, from the sender each channel declares

A message that reaches Topics from a channel (Discord, WhatsApp, any bridge) SHALL carry its sender (`channel`, external id, display name, owner flag). The pair (channel, external id) SHALL map to exactly one person, created the first time and reused after; the owner flag SHALL map to the default person and create no one. Only the owner's token may declare a sender. A missing or malformed sender SHALL leave the previous attribution untouched. WhatsApp ids written as `+number`, `@s.whatsapp.net` or `@c.us` SHALL be the same person.

`GET /api/usage/people?days=N` SHALL say, per person, the share of ONE weekly account they spent: each hour's rise in the weekly percentage of every account (a drop is a reset and counts the new value) is split across that hour's calls by weighted tokens, and every call belongs to the author of the turn that caused it. A subagent SHALL inherit the author its parent had when it was born, recursively. Work done outside Topics SHALL enter through `POST /api/usage/records`, idempotent on the caller's id, refused to a guest.

The senders already written in the text of past messages (`<messaggio da="…">`) SHALL be recoverable by a backfill that overwrites only messages with no author or the owner as author, ignores the system tag, and has a dry run that writes nothing.

#### Scenario: A channel sender becomes a person once
- **GIVEN** two messages from the same Discord id
- **WHEN** both reach the chat route with their sender
- **THEN** one person SHALL exist and both messages SHALL carry it as author

#### Scenario: The weekly points follow the hours
- **GIVEN** two accounts whose weekly percentage rises in the same hour, and calls by two people in that hour
- **WHEN** the people's usage is read
- **THEN** each person SHALL get the hour's points in proportion to the weight of their calls, and a subagent's calls SHALL count for its parent's author

#### Scenario: A record sent twice counts once
- **GIVEN** a usage record already posted with an id
- **WHEN** the same id is posted again
- **THEN** one row SHALL exist, with its author

#### Scenario: One human on two channels becomes one person
- **GIVEN** the same human known as a Discord person and as a WhatsApp person, both born from a channel
- **WHEN** the owner merges one into the other from the Dashboard
- **THEN** identities, messages, usage records and started tasks SHALL follow, the list SHALL show one row at once, and a person with a device, an organisation or an account SHALL NOT be mergeable


### Requirement: USAGE-28 — An account's quota percentage is read from the quota history, the same file the hub's pacing reads

`GET /api/quota-readings` SHALL answer, per provider and account, the last 7-day and 5-hour percentage found in the quota history file (newest sample wins, whatever the line order), and the Dashboard SHALL draw those numbers for the accounts it lists, so the figure shown equals the one the hub's pace report prints. Without a history file the route SHALL answer 404 and the Dashboard SHALL keep the proxy's number.

#### Scenario: The newest sample wins
- **GIVEN** a history with several samples of the same account and window, out of order
- **WHEN** the readings are read
- **THEN** each account and window SHALL carry the sample with the greatest timestamp

### Requirement: USAGE-29 — The Dashboard names the sessions that spent the most in the last 24 hours, read as a stream

`GET /api/usage/top-sessions` SHALL rank the heaviest Claude sessions of the last 24 hours from the user's transcripts, counting a subagent on its parent session. Each transcript SHALL be read one line at a time into a per-session numeric accumulator and its text discarded, so memory does not grow with the size of the transcripts. The Dashboard SHALL draw the first five with title, where it runs, model, share of the week, average context and age, mark the one holding half or more of the total, and show nothing when no transcript exists. A row's first action SHALL be «Apri» when a chat or a terminal of Topics runs the session, and open it there; for a session living elsewhere it SHALL be «Copia comando» and copy the command that resumes it, so no action says it opens what it only copies.

#### Scenario: Open means open
- **GIVEN** one session run by a chat of Topics and one of the desktop app
- **WHEN** the list is drawn
- **THEN** the first SHALL offer «Apri», which brings that chat to the front, and the second «Copia comando»

#### Scenario: A subagent counts on its parent
- **GIVEN** a session transcript and a subagent transcript of the same session
- **WHEN** the ranking is built
- **THEN** their tokens SHALL be summed on one row

#### Scenario: A message that starts with a dash stays a message
- **GIVEN** a listed session that is not open anywhere
- **WHEN** the owner sends it a text that starts with `--`
- **THEN** the CLI SHALL receive it after the end of options, as the prompt

### Requirement: USAGE-33 — Project budgets held by the usage hub brake the weekly spend

The weekly brake SHALL read the project budgets published by the usage hub, refuse a start when a project is over its share, and register a chat's new project on the hub with low priority and a small default share.

#### Scenario: A project over its weekly share is refused
- **GIVEN** a hub snapshot where a project has spent more than its weekly share
- **WHEN** a session of that project asks to start
- **THEN** the start SHALL be refused with a reason naming the project

#### Scenario: A folder spends the project that names it best
- **GIVEN** the hub lists, before `sands`, a project named after the user of this computer, born from chats opened in the home folder
- **WHEN** the budget of `~/Projects/Games/sands` is read
- **THEN** it SHALL be that of `sands`, with the cap a person raised for it: a whole folder name SHALL win over a part of one, then the deepest, then the longest, whatever the order of the list
- **AND** a name found inside the path of the home folder SHALL speak for the home folder alone, and a folder no project names SHALL have no budget

#### Scenario: An agent cannot lift its own brake
- **GIVEN** a project stopped by the weekly brake
- **WHEN** an agent or a guest answers it on `POST /api/usage/weekly-budgets/:project/continue`, `raise` or `leave`, also from this computer
- **THEN** the answer SHALL be refused and the cap SHALL stay as it was

#### Scenario: The person answers with their click, with or without a registered key
- **GIVEN** no person key registered, also on macOS
- **WHEN** the person presses one of the three answers in the app
- **THEN** the answer SHALL be taken; with a key registered it SHALL be taken only signed, and a `person_only` refusal SHALL be said as a missing signature, with what to do, never as an unreachable server

#### Scenario: The hub's cap is not raised through the bridge
- **GIVEN** the hub's `project-settings`, which holds the weekly caps
- **WHEN** an agent or a guest writes it through `POST /api/hub/project-settings`
- **THEN** the answer SHALL be refused and the hub SHALL receive nothing; the person's write SHALL pass under the same rule as the three answers

### Requirement: USAGE-CAP-ANYTIME-01 — A person sees and changes a project's weekly cap before it stops anybody

On top of the board of a project the usage hub knows, one quiet line SHALL say how
much of the weekly cap is used and SHALL let the person choose another cap at any
time, higher or lower, until the end of the week. Above the composer of the
project's chats the same line SHALL appear only once at least three quarters of the
cap in force are used; below that the chat SHALL show nothing. In the last day of a
raised cap both places SHALL ask whether it goes on, with the button that raises it for the next week too, before any agent stops.
Every change SHALL be taken from the person only, as the answers to the brake are.

#### Scenario: The cap is changed before it is reached
- **GIVEN** a project at 16% of a 20% cap
- **WHEN** the person opens «Cambia tetto» from a chat or from the board and chooses 30
- **THEN** the cap in force SHALL be 30% until the end of the week, and no agent SHALL have been stopped

#### Scenario: Below three quarters a chat says nothing
- **GIVEN** a project at 14% of a 20% cap
- **WHEN** one of its chats is open
- **THEN** no line about the cap SHALL be there, and the board SHALL still show it

#### Scenario: A raised cap in its last day
- **GIVEN** a cap raised to 45% that expires in less than 24 hours, and not reached
- **WHEN** a chat or the board of the project is open
- **THEN** the strip SHALL say so with «Alza a 45% anche la prossima settimana», and no refusal SHALL be in force
- **AND** pressing it SHALL keep the cap to the end of the next week; pressing it again SHALL NOT add a week

#### Scenario: An agent cannot change the cap
- **WHEN** an agent or a guest asks for a raise, with or without `renew`
- **THEN** the answer SHALL be refused and the cap SHALL stay as it was

### Requirement: USAGE-34 — In the saving phase, a message typed by hand in a non-work project asks before it spends

While the usage hub's budgets file carries a `risparmio` switch not yet expired, a message the app's composer sends (`origin: "composer"` on `POST /api/chat`) from a chat whose folder belongs to a project of low priority SHALL NOT start a turn: it SHALL be stored, with its request kept in a file that survives a restart, and the chat SHALL show a panel of two buttons («Procedi» primary, «Lascia per dopo il reset» secondary, each with its description, one click answers) with no technical tool line, no free-text box and no «agent is waiting» label, and the composer SHALL NOT treat it as a question to answer: a word typed meanwhile takes the normal chat route. «Procedi» SHALL send the held messages, in order, as they were typed, and unlock the chat until the phase ends; «Lascia per dopo il reset» SHALL keep them and send them by themselves when the phase ends, or on the next «Procedi». Typing «procedi», «sì», «ok» or «vai» while something is held SHALL count as «Procedi». Wakes, scheduled jobs, channel messages, messages from agents and the resume after a restart SHALL never be held, because they never carry the composer's mark. The file SHALL be read with a cache that follows its modification time and SHALL NEVER stop a message when it is missing, unreadable or of another shape. Each chat SHALL have at most one timer for the end of the phase.

#### Scenario: A typed message in a non-work project waits for the person
- **GIVEN** the phase is on and a chat in a project of low priority
- **WHEN** the person types a message in the composer
- **THEN** no turn SHALL start, the panel SHALL appear, and pressing «Procedi» SHALL start the turn with that message, written once

#### Scenario: Anything else passes
- **GIVEN** the same chat and phase
- **WHEN** a wake, a scheduled job, a channel message or an agent writes to it, or the phase has ended, or the project is a work one, or the budgets file is broken
- **THEN** the message SHALL start its turn as usual

### Requirement: USAGE-35 — The day's quota counts only accounts read in the last 24 hours

The day's quota SHALL sum only the accounts whose latest 7-day reading is at most 24 hours old; an account read earlier SHALL contribute nothing, and when every account is older the quota SHALL be unknown (percentage limits fail open). The pause strip and the pause push SHALL state the usage, the limit and the day's quota as a percentage of one account's week (one unit everywhere).

#### Scenario: A ghost account does not inflate the limit
- **GIVEN** one account read 23 days ago and one read a second ago
- **WHEN** the day's quota is computed
- **THEN** only the account read a second ago SHALL contribute
