import type { PresenceState } from "../presence/state"

/** Where the chat window with a friend stands when their message arrives. */
export type ChatWindowState = "closed" | "unfocused" | "focused"

export interface MessageAlertPlan {
  /** Open the chat window behind the others, without taking focus. */
  open: boolean
  /** Flash its taskbar entry. */
  flash: boolean
  sound: boolean
}

/**
 * What to do when a friend's message arrives (Req 16.1, 16.2, 16.10, ADR 0016).
 * While `busy` is true, a closed chat window still opens unfocused behind the
 * user's work and flashes quietly, with the message chime muted.
 */
export function incomingMessagePlan(
  window: ChatWindowState,
  switches: { allSounds: boolean; messageSound: boolean; busy?: boolean },
): MessageAlertPlan {
  if (window === "focused") return { open: false, flash: false, sound: false }
  return {
    open: window === "closed",
    flash: true,
    sound: !switches.busy && switches.allSounds && switches.messageSound,
  }
}

export interface OnlineAlerts {
  /** Friends to announce with a Toast "<name> is now online". */
  toastFor: string[]
  sound: boolean
}

/**
 * Announces friends who went from Offline to Available (Req 16.4, ADR 0016).
 * Before presence has `settled` after start-up, or while the user chose `Busy`,
 * nothing pops up or chimes over their work.
 */
export function friendOnlineAlerts(
  prev: Readonly<Record<string, PresenceState>>,
  next: Readonly<Record<string, PresenceState>>,
  opts: { settled: boolean; allSounds: boolean; onlineSound: boolean; onlineToast: boolean; busy?: boolean },
): OnlineAlerts {
  if (!opts.settled || opts.busy) return { toastFor: [], sound: false }
  const cameOnline = Object.keys(next).filter((id) => next[id] === "online" && (prev[id] ?? "offline") === "offline")
  return {
    toastFor: opts.onlineToast ? cameOnline : [],
    sound: cameOnline.length > 0 && opts.allSounds && opts.onlineSound,
  }
}

export interface IncomingNudgePlan {
  /** Pop/raise the chat window to the front. */
  openAndFocus: boolean
  /** Shake the chat window and Buddy List row. */
  shake: boolean
  /** Play the Buzz! buzzer sound. */
  sound: boolean
  /** Increment the red missed-Buzz badge immediately without stealing focus. */
  quietBadge: boolean
}

/**
 * What an accepted incoming Buzz! does (Req 18, ADR 0016).
 * While `busy` is true, Buzzes never yank window focus, shake the screen, or
 * play the buzzer — they wait quietly as a red count on the friend's row.
 */
export function incomingNudgePlan(opts: {
  allSounds: boolean
  sound: boolean
  shake: boolean
  busy?: boolean
}): IncomingNudgePlan {
  if (opts.busy) {
    return { openAndFocus: false, shake: false, sound: false, quietBadge: true }
  }
  return {
    openAndFocus: true,
    shake: opts.shake,
    sound: opts.allSounds && opts.sound,
    quietBadge: false,
  }
}
