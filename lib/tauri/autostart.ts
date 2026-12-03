import { isTauri } from "./windows"

/** True when running inside the native Buzz desktop shell. */
export function isAutostartSupported(): boolean {
  return isTauri()
}

/** Whether Buzz is currently registered to start when the user logs in to their computer. */
export async function getAutostartEnabled(): Promise<boolean> {
  if (!isTauri()) return false
  try {
    const { isEnabled } = await import("@tauri-apps/plugin-autostart")
    return await isEnabled()
  } catch {
    return false
  }
}

/** Enables or disables launching Buzz (tucked into the tray) when the user logs in. */
export async function setAutostartEnabled(enabled: boolean): Promise<boolean> {
  if (!isTauri()) return false
  try {
    const { enable, disable, isEnabled } = await import("@tauri-apps/plugin-autostart")
    if (enabled) await enable()
    else await disable()
    return (await isEnabled()) === enabled
  } catch {
    return false
  }
}
