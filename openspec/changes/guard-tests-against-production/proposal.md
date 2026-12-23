# Guard tests against the production Topics server

Tests of the channels bridge must never reach the production server or the real keychain (card 9c0a9b9c).
In test builds, `engine::call` refuses the production address, `topics_base` without `engine.json` fails with a GUARD message
instead of falling back to 127.0.0.1:3333, and the keychain lookup is skipped.
