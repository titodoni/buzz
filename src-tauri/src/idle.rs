//! System-wide user idle time for laptop-companion Presence (ADR 0016).
//!
//! Only the elapsed idle duration in milliseconds ever leaves this module.
//! No keystrokes, cursor coordinates, or active window titles are read.

/// Parses macOS `ioreg -r -k HIDIdleTime -d 4` output (`"HIDIdleTime" = <nanoseconds>`)
/// into milliseconds. Pure so it runs in `cargo test` on every OS.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn parse_macos_ioreg_idle_ms(raw: &str) -> Option<u64> {
    for line in raw.lines() {
        let Some((lhs, rhs)) = line.split_once('=') else {
            continue;
        };
        if !lhs.contains("\"HIDIdleTime\"") {
            continue;
        }
        let digits: String = rhs
            .trim()
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if let Ok(ns) = digits.parse::<u64>() {
            return Some(ns / 1_000_000);
        }
    }
    None
}

/// Computes elapsed idle milliseconds from Windows `GetTickCount64` and `LASTINPUTINFO.dwTime`
/// using wrapping 32-bit subtraction so the 49.7-day `u32` tick rollover never underflows.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn elapsed_win32_idle_ms(now_tick64: u64, last_input_tick32: u32) -> u64 {
    u64::from((now_tick64 as u32).wrapping_sub(last_input_tick32))
}

/// Parses plain integer milliseconds printed by tools such as `xprintidle`.
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
fn parse_trimmed_u64(raw: &str) -> Option<u64> {
    raw.trim().parse::<u64>().ok()
}

#[cfg(target_os = "linux")]
mod os {
    use super::parse_trimmed_u64;
    use dbus::blocking::Connection;
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    const DBUS_TIMEOUT: Duration = Duration::from_millis(400);
    const CMD_TIMEOUT: Duration = Duration::from_millis(400);

    fn dbus_idle_ms() -> Option<u64> {
        let conn = Connection::new_session().ok()?;

        // 1. GNOME (Wayland & X11): org.gnome.Mutter.IdleMonitor.GetIdletime -> (u64,) ms
        let mutter = conn.with_proxy(
            "org.gnome.Mutter.IdleMonitor",
            "/org/gnome/Mutter/IdleMonitor/Core",
            DBUS_TIMEOUT,
        );
        if let Ok((ms,)) =
            mutter.method_call::<(u64,), _, _, _>("org.gnome.Mutter.IdleMonitor", "GetIdletime", ())
        {
            return Some(ms);
        }

        // 2. KDE Plasma / freedesktop ScreenSaver (Wayland & X11): GetSessionIdleTime -> (u32,) ms
        for path in ["/org/freedesktop/ScreenSaver", "/ScreenSaver"] {
            let saver = conn.with_proxy("org.freedesktop.ScreenSaver", path, DBUS_TIMEOUT);
            if let Ok((ms,)) = saver.method_call::<(u32,), _, _, _>(
                "org.freedesktop.ScreenSaver",
                "GetSessionIdleTime",
                (),
            ) {
                return Some(u64::from(ms));
            }
        }

        None
    }

    fn xprintidle_ms() -> Option<u64> {
        let mut child = Command::new("xprintidle")
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let started = Instant::now();
        loop {
            match child.try_wait().ok()? {
                Some(status) if status.success() => break,
                Some(_) => return None,
                None if started.elapsed() > CMD_TIMEOUT => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                None => std::thread::sleep(Duration::from_millis(25)),
            }
        }
        let mut out = String::new();
        child.stdout.take()?.read_to_string(&mut out).ok()?;
        parse_trimmed_u64(&out)
    }

    pub fn current_idle_ms() -> Option<u64> {
        dbus_idle_ms().or_else(xprintidle_ms)
    }
}

#[cfg(target_os = "macos")]
mod os {
    use super::parse_macos_ioreg_idle_ms;
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    const CMD_TIMEOUT: Duration = Duration::from_millis(800);

    pub fn current_idle_ms() -> Option<u64> {
        let mut child = Command::new("ioreg")
            .args(["-r", "-k", "HIDIdleTime", "-d", "4"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let started = Instant::now();
        loop {
            match child.try_wait().ok()? {
                Some(status) if status.success() => break,
                Some(_) => return None,
                None if started.elapsed() > CMD_TIMEOUT => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                None => std::thread::sleep(Duration::from_millis(25)),
            }
        }
        let mut out = String::new();
        child.stdout.take()?.read_to_string(&mut out).ok()?;
        parse_macos_ioreg_idle_ms(&out)
    }
}

#[cfg(windows)]
mod os {
    use super::elapsed_win32_idle_ms;
    use windows::Win32::System::SystemInformation::GetTickCount64;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};

    pub fn current_idle_ms() -> Option<u64> {
        let mut info = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        let ok = unsafe { GetLastInputInfo(&mut info) }.as_bool();
        if !ok {
            return None;
        }
        let now = unsafe { GetTickCount64() };
        Some(elapsed_win32_idle_ms(now, info.dwTime))
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
mod os {
    pub fn current_idle_ms() -> Option<u64> {
        None
    }
}

/// Milliseconds since the user last used keyboard, mouse, or trackpad anywhere
/// on the desktop, or `None` when the current environment does not report it.
#[tauri::command]
pub async fn system_idle_ms() -> Option<u64> {
    tauri::async_runtime::spawn_blocking(os::current_idle_ms)
        .await
        .ok()
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::{elapsed_win32_idle_ms, parse_macos_ioreg_idle_ms, parse_trimmed_u64};

    #[test]
    fn parses_macos_hid_idle_time_nanoseconds_into_ms() {
        let sample = r#"
+-o IOHIDSystem  <class IOHIDSystem, id 0x100000315, registered, matched, active, busy 0 (0 ms), retain 21>
    {
      "HIDIdleTime" = 4250000000
    }
"#;
        assert_eq!(parse_macos_ioreg_idle_ms(sample), Some(4_250));
        assert_eq!(parse_macos_ioreg_idle_ms("\"HIDIdleTime\" = 0\n"), Some(0));
        assert_eq!(parse_macos_ioreg_idle_ms("nothing here"), None);
    }

    #[test]
    fn win32_idle_handles_normal_and_wrapped_32_bit_ticks() {
        assert_eq!(elapsed_win32_idle_ms(10_500, 10_000), 500);
        // Rollover past u32::MAX (~49.7 days uptime): (u32::MAX + 1) wraps to 0.
        let wrapped_now: u64 = u64::from(u32::MAX) + 1 + 250;
        let before_wrap: u32 = u32::MAX - 749;
        assert_eq!(elapsed_win32_idle_ms(wrapped_now, before_wrap), 1_000);
    }

    #[test]
    fn parses_trimmed_millisecond_output() {
        assert_eq!(parse_trimmed_u64("12345\n"), Some(12_345));
        assert_eq!(parse_trimmed_u64(""), None);
        assert_eq!(parse_trimmed_u64("error"), None);
    }
}
