import { APP_VERSION } from "../app/version"
import { getSupabase } from "../supabase/browser-client"

export const FEEDBACK_KINDS = [
  { value: "idea", label: "An idea" },
  { value: "bug", label: "Something broke" },
  { value: "other", label: "Something else" },
] as const
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number]["value"]

export const FEEDBACK_MAX = 2000

export type FeedbackResult = { ok: true } | { ok: false; message: string }

/** "Windows", "macOS", "Linux" or "Unknown", from the webview's user agent. */
export function platformName(ua: string): string {
  if (/windows/i.test(ua)) return "Windows"
  if (/mac os|macintosh/i.test(ua)) return "macOS"
  if (/linux|x11/i.test(ua)) return "Linux"
  return "Unknown"
}

/** Trimmed text, or null when it is empty or too long to send. */
export function cleanMessage(text: string): string | null {
  const t = text.trim()
  return t.length === 0 || t.length > FEEDBACK_MAX ? null : t
}

/** Sends feedback to the team. Only the text, kind, app version and system name leave the device. */
export async function sendFeedback(kind: FeedbackKind, text: string): Promise<FeedbackResult> {
  const message = cleanMessage(text)
  if (!message) return { ok: false, message: `Write a message of up to ${FEEDBACK_MAX} characters.` }
  try {
    const { error } = await getSupabase()
      .from("feedback")
      .insert({ kind, message, app_version: APP_VERSION, platform: platformName(navigator.userAgent) })
    if (!error) return { ok: true }
    if (error.message.includes("feedback_rate_limited"))
      return { ok: false, message: "You've sent a lot of feedback. Please try again in an hour." }
    return { ok: false, message: "That didn't work. Please try again." }
  } catch {
    return { ok: false, message: "That didn't work. Please try again." }
  }
}
