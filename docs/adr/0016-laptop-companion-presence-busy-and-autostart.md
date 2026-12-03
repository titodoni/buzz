# Laptop companion behaviour: desktop idle, Busy etiquette, window memory, and login autostart

Status: Accepted (3 Dec 2026).

Buzz is meant to sit beside a user's work on a laptop like classic Yahoo! Messenger, rather than behave like a mobile inbox. Four desktop-companion behaviours make that work all day without getting in the way.

## Decision

### 1. Desktop-wide idle time for Available and Away

- Listening only to input inside Buzz's own webviews marks a user **Away** five minutes into working in an editor or browser.
- The Rust shell exposes `system_idle_ms` (`src-tauri/src/idle.rs`) to the **Buddy List** window (`main` only):
  - **Linux:** queries `org.gnome.Mutter.IdleMonitor.GetIdletime` and `org.freedesktop.ScreenSaver.GetSessionIdleTime` over D-Bus (`dbus = "0.9"`), falling back to `xprintidle` when present.
  - **Windows:** reads `GetLastInputInfo` and `GetTickCount64` (`windows = "0.62"`).
  - **macOS:** reads `HIDIdleTime` from `ioreg -r -k HIDIdleTime -d 4` without requiring Accessibility permissions.
- **Privacy boundary:** only the elapsed idle duration in milliseconds leaves the OS query. No keystrokes, pointer positions, or active window titles are read, and nothing new is sent to Supabase beyond the existing `online` / `away` **Presence** state.
- When `system_idle_ms` returns `None` (plain browser or an unsupported session), the Buddy List falls back to in-window and cross-window (`buzz:lastActivityAt`, ADR 0008) activity.
- **Busy** and **Invisible** remain explicit user choices and are never overridden by desktop activity or idle time.

### 2. Busy etiquette

- Choosing **Busy** (or a **Preset Status**) means "don't expect a quick reply; let me focus":
  - Online **Toasts** and online chimes are suppressed while **Busy**.
  - Incoming **Messages** to a closed **Chat Window** still open the window unfocused behind the user's work and flash its taskbar entry, with the message sound muted.
  - Incoming **Nudges** ("Buzz!") do not steal focus, shake the window, or play the buzzer while **Busy**; they are recorded in **Recent Nudges**, shown as `"BUZZ!!!"` in an open chat, and counted on the **Friend**'s red row badge until the chat is focused.
- The Buddy List mirrors the current availability to `localStorage` (`buzz:myAvailability`, ADR 0008) so open Chat Windows apply the same rule without tracking Presence themselves (ADR 0003).

### 3. Spatial window memory and cascading

- The Rust shell (`src-tauri/src/window_bounds.rs`) saves normal (non-minimized, non-maximized) position and size for `main`, `preferences`, and `chat-<uuid>` in `window-bounds.json` under the app config folder, never for `toast`.
- Restored bounds are clamped into an active monitor's work area so unplugging an external display never leaves a window off screen.
- A Friend's Chat Window opened for the first time with no saved bounds cascades by `28 px` per open Chat Window instead of stacking at the same coordinates.

### 4. Login autostart tucked into the tray, and original sign-in fanfare

- `tauri-plugin-autostart` (`@tauri-apps/plugin-autostart`) is approved to register Buzz as an OS login item from `Preferences > General` ("Start Buzz when I log in to my computer").
- Login autostart passes `--minimized`: when a system tray is available, the Buddy List starts hidden in the tray rather than popping over the desktop.
- In keeping with ADR 0006 (original art and sound only), the sign-in sound (`lib/alerts/sounds.ts`) is synthesized entirely with Web Audio as a three-syllable vocal-formant yodel-chime fanfare, controlled by `Preferences > Alerts and Sounds > Sound when signing in`.
