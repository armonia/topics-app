# person-key-secure-enclave

Card b08e24b5. The person's signing key moves into the Secure Enclave on macOS (P-256, Touch ID or the Mac password at every signature) and the "no key" regime and the pin file disappear there. Replacing the key needs the old key's signature or a code on a configurable verified channel (`TOPICS_PERSON_KEY_CODE_COMMAND`). Requirement: PERSON-SIG-05 in `agents`.

Feasibility probe (20/12): an ad-hoc signed binary creates the Secure Enclave key with `.userPresence` without entitlements.
