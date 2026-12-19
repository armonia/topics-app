-- macOS memory-pressure gate (mac-memory-pressure-gate.ts): high swap closes
-- admissions only while the machine is also short now. Machine preference,
-- NULL = never touched = the default of the code:
--   mem_gate_swap_free_mb   vm_stat "Pages free", MB, under which high swap closes the gate (default 1024)
ALTER TABLE app_settings ADD COLUMN mem_gate_swap_free_mb INTEGER;
