//! `Event`, `EventTarget`, `CustomEvent`, `MessageEvent`, `AbortController`, and `AbortSignal`
//! from the DOM and HTML Standards.
//!
//! The interfaces are written in TypeScript. The native operations provide the time origin
//! for `Event.timeStamp` and the timers behind `AbortSignal.timeout()`.

mod ops;

use ops::{cancel_timeout, event_time_stamp, schedule_timeout, schedule_unreferenced_timeout};
use tuki_core::extension;

extension! {
    name = "events",
    dependencies = ["webidl"],
    grants = ["streams", "fetch", "performance", "http", "node", "node-stream", "workers", "blob"],
    ops = [event_time_stamp, schedule_unreferenced_timeout, schedule_timeout, cancel_timeout],
    modules = {
        tuki {
            Private "events/interfaces" => ts("interfaces.ts"),
            Private "events/algorithms" => ts("algorithms.ts"),
            Private "events/bootstrap" => ts("bootstrap.ts"),
        }
    },
    bootstrap = ["tuki:events/bootstrap"],
    state = ops::initialize,
}
