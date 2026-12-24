### Requirement: PERSON-GESTURE-01 - Only what the person just asked for may ask for their signature

A write refused with `person_only` SHALL interrupt the person (the offer to register a key, a Touch ID, a passkey prompt) only when the call says it carries out something the person just chose (`personGesture`, read in one place: `client/src/lib/shell/personGesture.ts`). Every other write (a chat being created, a restore, a sync, a value detected after an answer) SHALL get its refusal back untouched. A new write is automatic until it says otherwise.

A new chat SHALL NOT inherit «Free» (`yolo`) from the last chat. «Free» chosen on a draft SHALL be accepted only when the server would take it from this device: `GET /api/person-key` says so with `accepted`, which repeats the verdict of the reserved routes and grants nothing. The composer SHALL show the level the chat really has.

#### Scenario: A new chat after «Free» was the last choice, and no key
- **GIVEN** the last autonomy chosen on this device is «Free» and the server holds no key and refuses
- **WHEN** the person opens a new chat and sends the first message
- **THEN** no write asks for «Free», nothing is refused, no notice shows, the chat follows the default permission policy, and the composer names no level (`tests/e2e/new-chat-person-signature.spec.ts`)

#### Scenario: «Free» chosen on a draft the server would refuse
- **WHEN** a chat not yet sent asks for «Free»
- **THEN** the level stays as it was and a message says why (the composer has no level picker: the policy is chosen in the settings)

#### Scenario: A refused automatic write
- **GIVEN** a server with no key
- **WHEN** a write with no gesture is refused with `person_only`
- **THEN** the server is asked nothing more, nothing is signed and nothing shows; the same write on the person's gesture brings the notice
