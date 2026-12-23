-- macOS memory-pressure gate (mac-memory-pressure-gate.ts), the rule chosen on
-- 18/12/2026: a still swap never closes admissions alone (macOS does not give
-- it back), so the swap share goes and swap GROWTH takes its place; the free
-- pages now back the compressor check instead of the swap one.
-- Machine preferences, NULL = never touched = the default of the code:
--   mem_gate_free_mb           vm_stat "Pages free", MB, under which a high compressor closes the gate (default 1024)
--   mem_gate_swap_growth_mb    swap growth, MB, over the window above which the gate closes (default 1024)
--   mem_gate_swap_growth_min   the swap growth window, minutes (default 15)
ALTER TABLE app_settings RENAME COLUMN mem_gate_swap_free_mb TO mem_gate_free_mb;
ALTER TABLE app_settings DROP COLUMN mem_gate_swap_pct;
ALTER TABLE app_settings ADD COLUMN mem_gate_swap_growth_mb INTEGER;
ALTER TABLE app_settings ADD COLUMN mem_gate_swap_growth_min INTEGER;
