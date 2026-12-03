//! Remembers where the user parked the Buddy List, Preferences, and each
//! friend's Chat Window across restarts, and cascades brand-new Chat Windows
//! so multiple conversations never stack on the same pixel (ADR 0016).

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, Window};

use crate::ids;

const FILE_NAME: &str = "window-bounds.json";
const CASCADE_STEP_PX: i32 = 28;
const CASCADE_SLOTS: usize = 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WorkArea {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Default)]
struct Inner {
    path: Option<PathBuf>,
    map: HashMap<String, SavedBounds>,
    dirty: bool,
}

#[derive(Default)]
pub struct WindowBoundsState(Mutex<Inner>);

/// Only the Buddy List, Preferences, and valid UUID Chat Windows keep bounds;
/// the ephemeral `"toast"` popup is never persisted.
pub fn is_tracked_window(label: &str) -> bool {
    if label == "main" || label == "preferences" {
        return true;
    }
    if let Some(rest) = label.strip_prefix("chat-") {
        return ids::is_uuid(rest);
    }
    false
}

/// Clamps `saved` into the monitor work area containing its titlebar midpoint,
/// or falls back to the first monitor when an external display was unplugged.
pub fn clamp_bounds(
    areas: &[WorkArea],
    saved: SavedBounds,
    min_size: (u32, u32),
) -> Option<SavedBounds> {
    if areas.is_empty() || saved.width == 0 || saved.height == 0 {
        return None;
    }
    let probe_x = saved.x.saturating_add((saved.width / 2) as i32);
    let probe_y = saved.y.saturating_add(16);
    let area = areas
        .iter()
        .copied()
        .find(|a| {
            let right = a.x.saturating_add(a.width as i32);
            let bottom = a.y.saturating_add(a.height as i32);
            probe_x >= a.x && probe_x < right && probe_y >= a.y && probe_y < bottom
        })
        .unwrap_or(areas[0]);

    if area.width == 0 || area.height == 0 {
        return None;
    }

    let width = saved.width.max(min_size.0).min(area.width);
    let height = saved.height.max(min_size.1).min(area.height);
    let max_x = (area.x + area.width as i32 - width as i32).max(area.x);
    let max_y = (area.y + area.height as i32 - height as i32).max(area.y);
    let x = saved.x.clamp(area.x, max_x);
    let y = saved.y.clamp(area.y, max_y);

    Some(SavedBounds {
        x,
        y,
        width,
        height,
    })
}

/// Picks a cascaded position for a newly opened Chat Window that has no saved
/// bounds yet, fanning out by `28 px` per open chat window inside `area`.
pub fn cascade_chat_position(area: WorkArea, win_size: (u32, u32), slot: usize) -> (i32, i32) {
    let step = ((slot % CASCADE_SLOTS) as i32) * CASCADE_STEP_PX;
    let base_x = area.x.saturating_add(72).saturating_add(step);
    let base_y = area.y.saturating_add(56).saturating_add(step);
    let max_x = (area.x + area.width as i32 - win_size.0 as i32).max(area.x);
    let max_y = (area.y + area.height as i32 - win_size.1 as i32).max(area.y);
    (base_x.clamp(area.x, max_x), base_y.clamp(area.y, max_y))
}

fn work_areas(window: &WebviewWindow) -> Vec<WorkArea> {
    let mut out = Vec::new();
    if let Ok(Some(primary)) = window.primary_monitor() {
        let a = primary.work_area();
        out.push(WorkArea {
            x: a.position.x,
            y: a.position.y,
            width: a.size.width,
            height: a.size.height,
        });
    }
    if let Ok(monitors) = window.available_monitors() {
        for m in monitors {
            let a = m.work_area();
            let wa = WorkArea {
                x: a.position.x,
                y: a.position.y,
                width: a.size.width,
                height: a.size.height,
            };
            if !out.contains(&wa) {
                out.push(wa);
            }
        }
    }
    out
}

impl WindowBoundsState {
    pub fn load(&self, app: &AppHandle) {
        let Ok(dir) = app.path().app_config_dir() else {
            return;
        };
        let path = dir.join(FILE_NAME);
        let map = fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<HashMap<String, SavedBounds>>(&raw).ok())
            .unwrap_or_default()
            .into_iter()
            .filter(|(k, _)| is_tracked_window(k))
            .collect();
        if let Ok(mut guard) = self.0.lock() {
            guard.path = Some(path);
            guard.map = map;
            guard.dirty = false;
        }
    }

    /// Restores saved bounds for `window`, or cascades a first-time `chat-*` window.
    pub fn apply(&self, window: &WebviewWindow, min_logical: (u32, u32), open_chat_count: usize) {
        let label = window.label();
        if !is_tracked_window(label) {
            return;
        }
        let areas = work_areas(window);
        if areas.is_empty() {
            return;
        }
        let scale = window.scale_factor().unwrap_or(1.0);
        let min_phys = (
            (f64::from(min_logical.0) * scale) as u32,
            (f64::from(min_logical.1) * scale) as u32,
        );
        let saved = self.0.lock().ok().and_then(|g| g.map.get(label).copied());

        if let Some(bounds) = saved.and_then(|b| clamp_bounds(&areas, b, min_phys)) {
            let _ = window.set_size(PhysicalSize::new(bounds.width, bounds.height));
            let _ = window.set_position(PhysicalPosition::new(bounds.x, bounds.y));
        } else if label.starts_with("chat-") {
            if let Ok(size) = window.outer_size() {
                let (x, y) =
                    cascade_chat_position(areas[0], (size.width, size.height), open_chat_count);
                let _ = window.set_position(PhysicalPosition::new(x, y));
            }
        }
    }

    /// Captures normal (non-minimized, non-maximized) bounds in memory.
    pub fn record(&self, window: &Window) {
        let label = window.label();
        if !is_tracked_window(label) {
            return;
        }
        if window.is_minimized().unwrap_or(false) || window.is_maximized().unwrap_or(false) {
            return;
        }
        let (Ok(pos), Ok(size)) = (window.outer_position(), window.inner_size()) else {
            return;
        };
        if size.width == 0 || size.height == 0 {
            return;
        }
        let bounds = SavedBounds {
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
        };
        if let Ok(mut guard) = self.0.lock() {
            if guard.map.get(label).copied() != Some(bounds) {
                guard.map.insert(label.to_string(), bounds);
                guard.dirty = true;
            }
        }
    }

    /// Writes any pending bounds changes to `window-bounds.json`.
    pub fn flush(&self) {
        let snapshot = {
            let Ok(mut guard) = self.0.lock() else {
                return;
            };
            if !guard.dirty {
                return;
            }
            let Some(path) = guard.path.clone() else {
                return;
            };
            guard.dirty = false;
            (path, guard.map.clone())
        };
        if let Some(parent) = snapshot.0.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(&snapshot.1) {
            let _ = fs::write(snapshot.0, json);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{cascade_chat_position, clamp_bounds, is_tracked_window, SavedBounds, WorkArea};

    #[test]
    fn tracks_main_preferences_and_uuid_chats_never_toast() {
        assert!(is_tracked_window("main"));
        assert!(is_tracked_window("preferences"));
        assert!(is_tracked_window(
            "chat-123e4567-e89b-12d3-a456-426614174000"
        ));
        assert!(!is_tracked_window("toast"));
        assert!(!is_tracked_window("chat-not-a-uuid"));
    }

    #[test]
    fn clamps_unplugged_external_monitor_back_onto_laptop_screen() {
        let laptop = WorkArea {
            x: 0,
            y: 0,
            width: 1920,
            height: 1040,
        };
        let off_screen = SavedBounds {
            x: 2500,
            y: -400,
            width: 300,
            height: 600,
        };
        assert_eq!(
            clamp_bounds(&[laptop], off_screen, (220, 400)),
            Some(SavedBounds {
                x: 1620,
                y: 0,
                width: 300,
                height: 600,
            })
        );
    }

    #[test]
    fn keeps_window_on_second_monitor_with_negative_coordinates() {
        let primary = WorkArea {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let left_display = WorkArea {
            x: -1440,
            y: 0,
            width: 1440,
            height: 900,
        };
        let parked_left = SavedBounds {
            x: -400,
            y: 80,
            width: 260,
            height: 560,
        };
        assert_eq!(
            clamp_bounds(&[primary, left_display], parked_left, (220, 400)),
            Some(parked_left)
        );
    }

    #[test]
    fn cascades_new_chat_windows_instead_of_stacking() {
        let area = WorkArea {
            x: 0,
            y: 0,
            width: 1920,
            height: 1040,
        };
        let p0 = cascade_chat_position(area, (440, 420), 0);
        let p1 = cascade_chat_position(area, (440, 420), 1);
        let p2 = cascade_chat_position(area, (440, 420), 2);
        assert_eq!(p1.0 - p0.0, 28);
        assert_eq!(p1.1 - p0.1, 28);
        assert_eq!(p2.0 - p1.0, 28);
    }
}
