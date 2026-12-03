"use client"
import { isTauri } from "../tauri/windows"

export type AvailableUpdate = {
  kind: "available"
  version: string
  notes: string
  install: (onProgress: (pct: number | null) => void) => Promise<void>
}

export type UpdateCheck =
  | { kind: "unavailable" } // plain browser: there is no installer to update
  | { kind: "current" }
  | AvailableUpdate
  | { kind: "error"; message: string }

const DISMISSED_KEY = "buzz:dismissed-update-version"

type SessionStore = Pick<Storage, "getItem" | "setItem">

function getSessionStore(): SessionStore | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null
  } catch {
    return null
  }
}

/** True when the user already dismissed the update banner for this exact version in this session. */
export function isUpdateDismissed(version: string, store: SessionStore | null = getSessionStore()): boolean {
  try {
    return store?.getItem(DISMISSED_KEY) === version
  } catch {
    return false
  }
}

/** Hides the update banner for `version` for the rest of this session. */
export function dismissUpdate(version: string, store: SessionStore | null = getSessionStore()): void {
  try {
    store?.setItem(DISMISSED_KEY, version)
  } catch {
    // Ignore storage errors (private mode, quota, etc.).
  }
}

const MSG_CHECK_FAILED = "Couldn't check for updates. Please try again later."

/** Plain words for the update notes: the release body is Markdown, shown as text. */
export function readableNotes(body: string | null | undefined): string {
  const text = (body ?? "")
    .replace(/\r/g, "")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/^\s*[-*]\s+/gm, "\u2022 ")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .trim()
  return text || "Bug fixes and improvements."
}

/** Asks GitHub Releases whether a newer signed build exists (docs/adr/0014). */
export async function checkForUpdate(): Promise<UpdateCheck> {
  if (!isTauri()) return { kind: "unavailable" }
  try {
    const { check } = await import("@tauri-apps/plugin-updater")
    const update = await check()
    if (!update) return { kind: "current" }
    return {
      kind: "available",
      version: update.version,
      notes: readableNotes(update.body),
      install: async (onProgress) => {
        let total = 0
        let got = 0
        await update.downloadAndInstall((e) => {
          if (e.event === "Started") total = e.data.contentLength ?? 0
          else if (e.event === "Progress") {
            got += e.data.chunkLength
            onProgress(total > 0 ? Math.min(100, Math.round((got / total) * 100)) : null)
          }
        })
        const { relaunch } = await import("@tauri-apps/plugin-process")
        await relaunch()
      },
    }
  } catch {
    return { kind: "error", message: MSG_CHECK_FAILED }
  }
}
