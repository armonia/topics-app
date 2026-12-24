# Skeleton (temporary, delete before delivery)

The foundation agent owns: `lib.rs`, `engine.rs`, `state.rs`, `types.rs`, `ports.rs`, `ports_core.rs`, `fake.rs`, `core.rs`, `runs.rs`, `hold.rs`, `remote_host.rs`, `concurrency_test.rs`.
Everything else is filled by its owner: `<part>.rs` (bodies, state struct, extra private methods) and `ports_<part>.rs` (foreign functions + their `Fake` impl).

## Conventions
- Every cross-part function is an `Engine` method `self: &Rc<Self>`, snake_case of the TS name. Signatures are in the part's file: change one only if you also change its callers, and prefer adding.
- `ctx.core.X` is `self.core.X` (`state.rs`; maps are `RefCell<IndexMap>`, delete with `shift_remove`), `ctx.core.shared.X` is `self.core.shared.borrow().X`. Never hold a borrow across an await or a port call.
- `deps.X` / `svc.X` is `self.ports.x(..)` (`ports.rs`). Thrown errors are `PortError`; argument objects are the camelCase JSON of the TS; optional deps answer `None`.
- `deps.now?.() ?? Date.now()` AND plain `Date.now()` both are `self.clock()` (core.rs), so tests drive time.
- Timers: `self.set_timeout(ms, |e| ..)` / `set_interval`, dropping the `Timer` is `clearTimeout`. Async work inside a callback or `void promise`: `tokio::task::spawn_local`.
- Card fields: `types::TaskExt`, `types::text(value, key)`.
- Your part's private state goes in your `<Part>State` struct (`#[derive(Default)]`, interior mutability); Engine already has the field (`self.<part>`).
- Missing port method: add it to YOUR `ports_<part>.rs` (default body allowed), not to `ports.rs`. `Ports` includes every part trait. `Fake` fields you need: keep them in your own file (`fake.other::<T>()`, a typed bag).
- Remote lane: its host is implemented in `remote_host.rs`. `RunSlot.node` is the JSON of `NodeSlot`. `deps.node` = `HostPorts::node_ports()` (`None` = no node).
- The one test that fails until tick, claim, queue and resume are filled: `concurrency_test.rs` (`-- --skip concurrency` to leave it out).
- Helper hosts (`ports_helpers.rs`): `SupportHost`, `FreeRules`, `Pricing`, `ResumeGit` are supertraits of `Ports`. `SpendStore` (admission), `CarryHost` and `DelegatedHost` (launch), `EmptyRunHost` (turn_end/remote) are implemented by an adapter in the file of the part that uses them.

## Dispatcher members that moved
- `ctx.admission.spendBrake.{caps,dayBlock,dayStop,taskBlock}` = `spend_{caps,day_block,day_stop,task_block}`
- `ctx.admission.cardPrices.priceFor` = `card_price_for`; `cardWeights.{sample,finish}` = `card_weight_{sample,finish}`
- `ctx.queue.manualMemoryStart.{clearAdmittedWhenIdle,selectedTask,startAnyway}` = `memory_start_clear_admitted_when_idle`, `memory_start_selected_task`, `start_anyway`
- `ctx.hold.fallback.{onWall,giveBack}` = `on_wall`, `give_back`
- `ctx.runs.remote.*` = `self.remote_lane()` (`remote_host.rs`, wired)
