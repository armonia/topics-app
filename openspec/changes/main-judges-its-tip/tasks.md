## Tracce
- [x] `scripts/ci-supersede.ts` (check / inherit) + `scripts/ci-supersede.test.ts`
- [x] `ci.yml`: passo «Is this commit still the tip of main?» in `changes`, job `inherited verdict`
- [x] `ci-changes.ts`: una run superata non è base dell'induzione (+ test)
- [x] Posto rapido: `light-placement` e `changes` su `permanent-quick` quando `vars.QUICK_RUNNER == '1'`
- [ ] Rollout nodo (dopo il merge): `ci-runner@q1` con label `self-hosted,permanent-quick`, `CI_EXEMPT=ci-runner:0,ci-runner:q1,hetzner-runner:backup` nel ci-governor, poi `gh variable set QUICK_RUNNER -b 1`. Rollback: variabile a 0.
- [ ] Dopo il merge: misura 48 h (run complete/ora su main, p50/p90 PR)
