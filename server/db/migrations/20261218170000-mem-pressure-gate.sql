-- macOS memory-pressure gate thresholds (mac-memory-pressure-gate.ts). Machine
-- preferences, all NULL = never touched = the default of the code:
--   mem_gate_swap_pct          swap used, % of allocated swap, above which dispatch stops (default 60)
--   mem_gate_compressor_pct    compressor RAM, % of total RAM, above which dispatch stops (default 20)
--   mem_gate_pressure_level    kern.memorystatus_vm_pressure_level at or above which dispatch stops (default 2)
ALTER TABLE app_settings ADD COLUMN mem_gate_swap_pct INTEGER;
ALTER TABLE app_settings ADD COLUMN mem_gate_compressor_pct INTEGER;
ALTER TABLE app_settings ADD COLUMN mem_gate_pressure_level INTEGER;
