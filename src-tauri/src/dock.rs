// Docking's native side: says when a drag or resize has ended, and applies the frame and corners
// the frontend decided (src/window/snap.ts).
use objc2::msg_send;
use objc2::runtime::AnyObject;
use serde::Deserialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Emitter, LogicalPosition, LogicalSize, PhysicalPosition, Runtime, WebviewWindow};

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventSourceButtonState(state_id: i32, button: u32) -> bool;
}

// kCGEventSourceStateCombinedSessionState, kCGMouseButtonLeft. Reads state only: no permission.
fn left_button_down() -> bool {
    unsafe { CGEventSourceButtonState(0, 0) }
}

const POLL: Duration = Duration::from_millis(30);
const QUIET: Duration = Duration::from_millis(100);

static WATCHING: AtomicBool = AtomicBool::new(false);
static LAST_EVENT: Mutex<Option<Instant>> = Mutex::new(None);

fn quiet() -> bool {
    LAST_EVENT
        .lock()
        .map(|t| t.is_none_or(|t| t.elapsed() >= QUIET))
        .unwrap_or(true)
}

// The native drag swallows mouse-up, so the end of a drag is: button up and no move for 100 ms.
// One short-lived watcher per gesture; nothing polls while idle.
pub fn on_moved_or_resized<R: Runtime>(
    window: &WebviewWindow<R>,
    moved_to: Option<PhysicalPosition<i32>>,
) {
    if let Ok(mut last) = LAST_EVENT.lock() {
        *last = Some(Instant::now());
    }
    // Only the user's own drags glow: Lyra's moves happen with the button up.
    if let Some(position) = moved_to {
        if left_button_down() {
            window.emit("panel-dragged", position).ok();
        }
    }
    if WATCHING.swap(true, Ordering::SeqCst) {
        return;
    }
    let window = window.clone();
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(POLL);
            if !quiet() || left_button_down() {
                continue;
            }
            WATCHING.store(false, Ordering::SeqCst);
            // An event between the check and the store saw the flag still set and returned:
            // take the watch back, unless a newer watcher already has it.
            if quiet() {
                break;
            }
            if WATCHING.swap(true, Ordering::SeqCst) {
                return;
            }
        }
        window.emit("panel-settled", ()).ok();
    });
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Edge {
    Left,
    Right,
}

#[derive(Deserialize)]
pub struct Frame {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Dock {
    edge: Edge,
    min_width: f64,
    max_width: f64,
}

// Docked: only the width can change. Floating: the limits in tauri.conf.json.
#[tauri::command]
pub fn set_panel_frame(
    window: WebviewWindow,
    frame: Frame,
    dock: Option<Dock>,
) -> Result<(), String> {
    let (min, max) = match &dock {
        Some(d) => (
            LogicalSize::new(d.min_width, frame.height),
            LogicalSize::new(d.max_width, frame.height),
        ),
        None => (
            LogicalSize::new(crate::MIN_WIDTH as f64, crate::MIN_HEIGHT as f64),
            LogicalSize::new(crate::MAX_WIDTH as f64, crate::MAX_HEIGHT as f64),
        ),
    };
    // Limits off first: the old ones would clamp the new size, and new ones set before the size
    // can briefly have min above max.
    let result = (|| {
        window.set_min_size(None::<LogicalSize<f64>>)?;
        window.set_max_size(None::<LogicalSize<f64>>)?;
        window.set_size(LogicalSize::new(frame.width, frame.height))?;
        window.set_position(LogicalPosition::new(frame.x, frame.y))?;
        window.set_min_size(Some(min))?;
        window.set_max_size(Some(max))
    })();
    round_corners(&window, dock.map(|d| d.edge));
    result.map_err(|e| e.to_string())
}

// Matches --radius-panel in tokens.css.
const PANEL_RADIUS: f64 = 14.0;
// window-vibrancy 0.5's tag for the view it adds.
const VIBRANCY_VIEW_TAG: isize = 91376254;

// The frost is a native view CSS can't clip, so its corners come from a layer mask: all four
// when floating, the inner two when docked. Only X is named, so the layer's flip doesn't matter.
pub fn round_corners<R: Runtime>(window: &WebviewWindow<R>, docked: Option<Edge>) {
    // CACornerMask: MinXMinY 1, MaxXMinY 2, MinXMaxY 4, MaxXMaxY 8.
    let mask: usize = match docked {
        None => 1 | 2 | 4 | 8,
        Some(Edge::Left) => 2 | 8,
        Some(Edge::Right) => 1 | 4,
    };
    let w = window.clone();
    let _ = window.run_on_main_thread(move || unsafe {
        let Ok(view) = w.ns_view() else { return };
        let effect: *mut AnyObject =
            msg_send![view as *mut AnyObject, viewWithTag: VIBRANCY_VIEW_TAG];
        if effect.is_null() {
            return;
        }
        let _: () = msg_send![effect, setWantsLayer: true];
        let layer: *mut AnyObject = msg_send![effect, layer];
        if layer.is_null() {
            return;
        }
        let _: () = msg_send![layer, setCornerRadius: PANEL_RADIUS];
        let _: () = msg_send![layer, setMaskedCorners: mask];
        let _: () = msg_send![layer, setMasksToBounds: true];
        // The shadow is drawn from the window's shape; without this it keeps the old corners.
        if let Ok(ns_window) = w.ns_window() {
            let _: () = msg_send![ns_window as *mut AnyObject, invalidateShadow];
        }
    });
}
