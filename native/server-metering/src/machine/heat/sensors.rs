//! What the two macOS tools of `lib/heat-sensors.ts` print. An answer that is not
//! a reading is `None`, never zero.

use std::sync::LazyLock;

use regex::Regex;

static UTILISATION: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r#""Device Utilization %"\s*=\s*([0-9]+)"#).ok());

/// `ioreg -r -d 1 -w0 -c IOAccelerator`: the busiest accelerator.
pub fn parse_gpu_percent(text: &str) -> Option<f64> {
    let found = UTILISATION.as_ref()?.captures_iter(text).filter_map(|c| c[1].parse::<f64>().ok());
    found.reduce(f64::max)
}

/// `NSProcessInfo.thermalState` printed by `osascript`: 0 to 3.
pub fn parse_thermal_state(text: &str) -> Option<f64> {
    text.trim().parse::<u8>().ok().filter(|n| *n <= 3).map(f64::from)
}
