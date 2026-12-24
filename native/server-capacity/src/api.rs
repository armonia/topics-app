//! Public types and functions of the crate.

pub use crate::queues::heavy_command::{heavy_label, is_heavy_command};
pub use crate::queues::heavy_slot::{
    admits, Admission, HeavyPressure, HeavySlotAnswer, HeavySlotBroker, HeavySlotConfig, HeavySlotStatus, Lease, Waiter,
    HEAVY_SLOT_DEFAULTS,
};
pub use crate::queues::serial_queue::SerialQueue;
pub use crate::queues::slot_acquired::{
    find_slot_queued_again, find_slot_reacquired, has_slot_waiting, parse_slot_acquired, parse_slot_run,
    slot_acquired_line, slot_queued_again_line, slot_waiting_line, QueuedAgain, SlotRun, SLOT_ACQUIRED_PREFIX,
    SLOT_WAITING_PREFIX,
};

// --- capacity ---
pub use crate::capacity::block_signal::{day_spend_sentence, BlockSignal};
pub use crate::capacity::card_weight::{CardWeightMeter, CardWeightStore, FileCardWeightStore, WeighedTurn};
pub use crate::capacity::check_queue::{check_queue_snapshot, CheckQueueSnapshot};
pub use crate::capacity::defaults::{
    apply_dispatch_default_patch, dispatch_default_fields, has_dispatch_default_patch, DispatchDefaults, DispatchDefaultsPatch,
};
pub use crate::capacity::dispatch_hold::{DispatchHold, DISPATCH_HOLD_MAX_MS};
pub use crate::capacity::fleet_plan::{predict_card_mb, work_kind_mb, work_kind_of, CardWorkKind, MIN_MEASURED_MB, STEAL_AFTER_MS, STEAL_SKIP_MS};
pub use crate::capacity::floor::{
    dispatch_resource_verdict, FloorReadings, MemoryFloorHold, ResourceFloorKind, ResourceFloorVerdict, DISPATCH_MEM_FLOOR_GB,
    DISPATCH_MEM_FLOOR_NATIVE_GB,
};
pub use crate::capacity::memory::{available_mem_gb, free_disk_gb, local_memory_measurable, parse_vm_stat, probe_vm, VmStat, SYSCTL_BIN, VM_STAT_BIN};
pub use crate::capacity::no_check::{
    board_has_no_local_checks, can_start_no_check_exemption, reservation_for_runtime, NoCheckLedger, NO_LOCAL_CHECK_EMERGENCY_FLOOR_GB,
};
pub use crate::capacity::pressure::{cap_mode, live_pressure_band, CapMode, GlobalCapPatch, ThresholdBand};
pub use crate::capacity::reservations::NoCheckReservations;
pub use crate::capacity::resource_block::dispatch_resource_block;
pub use crate::capacity::settings::{read_checks_mem_floor_gb, read_global_cap, read_spend_caps, GlobalCap, SpendCaps};
pub use crate::capacity::slots::{
    fleet_slot_budget, machine_percents, structural_dispatch_capacity, BudgetKnob, CapacityMeter, CapacityReading, FleetSlots, FrozenBy,
    GovernorReading, MachineShares, OtherLoad, CLI_AGENT_PEAK_GB, GB_PER_AGENT_CLI, GB_PER_AGENT_NATIVE, NATIVE_CHILD_FLOOR_GB,
    NATIVE_CHILD_PRICE_GB, NATIVE_NO_LOCAL_CHECK_RESERVATION_GB, OTHER_WINDOW_MS,
};
