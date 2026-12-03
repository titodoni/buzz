/** What a friend can see: Invisible is never visible to others (they see offline). */
export type PresenceState = "online" | "away" | "busy" | "offline";
/** What the user has chosen for themselves: a PresenceState, or Invisible. */
export type Availability = PresenceState | "invisible";

export type PresenceEvent =
  | { type: "activity"; now: number }
  | { type: "idleTimeout"; now: number; lastActivityAt: number }
  | { type: "setBusy" }
  | { type: "setInvisible" }
  | { type: "setOnline" }
  | { type: "disconnect" }
  | { type: "heartbeatMissed" };

/** Idle time (ms) after which an online user becomes away. */
export const IDLE_TIMEOUT_MS = 300_000;

/**
 * Pure presence transition.
 *
 * - `activity` yields `online`, except from `busy`: a user who chose Busy
 *   stays Busy while active (Req 4.3). From `offline` it also yields
 *   `online`; the caller only emits events while connected.
 * - `setOnline` (the user picks Available) always yields `online`.
 * - `idleTimeout` yields `away` only when `now - lastActivityAt >= 5 min`
 *   and current is `online` or `away`. It never overrides `busy` or `offline`.
 *   Otherwise the current state is returned unchanged.
 * - `setBusy` yields `busy`.
 * - `setInvisible` yields `invisible`. Like Busy it is a choice, so neither
 *   `activity` nor `idleTimeout` ends it; only Available, Busy, or losing the
 *   connection does (Req 12.7).
 * - `disconnect` and `heartbeatMissed` yield `offline`.
 */
export function nextPresenceState(
  current: Availability,
  e: PresenceEvent,
): Availability {
  switch (e.type) {
    case "activity":
      // A user who chose Busy or Invisible stays that way while they keep working (Req 4.3, 12.7).
      return current === "busy" || current === "invisible" ? current : "online";
    case "setOnline":
      return "online";
    case "idleTimeout":
      if (current === "busy" || current === "offline" || current === "invisible") return current;
      return e.now - e.lastActivityAt >= IDLE_TIMEOUT_MS ? "away" : current;
    case "setBusy":
      return "busy";
    case "setInvisible":
      return "invisible";
    case "disconnect":
    case "heartbeatMissed":
      return "offline";
  }
}

/**
 * Combines in-window DOM activity with desktop-wide OS idle time (ADR 0016).
 * When the OS reports how long the user has been idle (`systemIdleMs`), working
 * in any other laptop app updates `lastActivityAt` so Buzz stays Available.
 */
export function effectiveLastActivityAt(
  domLastAt: number,
  now: number,
  systemIdleMs: number | null,
): number {
  if (systemIdleMs === null || !Number.isFinite(systemIdleMs) || systemIdleMs < 0) {
    return domLastAt;
  }
  return Math.max(domLastAt, now - systemIdleMs);
}

/**
 * Produces the 5-second idle-check event from combined DOM + OS activity:
 * - If the user was `away` and used the laptop anywhere (`now - last < 5 min`),
 *   emits `activity` so they return to `online` without clicking Buzz.
 * - Otherwise emits `idleTimeout` with the combined `lastActivityAt` (`busy` and
 *   `invisible` remain sticky in `nextPresenceState`).
 */
export function idleTickEvent(
  current: Availability,
  domLastAt: number,
  now: number,
  systemIdleMs: number | null,
): PresenceEvent {
  const lastActivityAt = effectiveLastActivityAt(domLastAt, now, systemIdleMs);
  if (current === "away" && now - lastActivityAt < IDLE_TIMEOUT_MS) {
    return { type: "activity", now: lastActivityAt };
  }
  return { type: "idleTimeout", now, lastActivityAt };
}

const MY_AVAILABILITY_KEY = "buzz:myAvailability";

/** Shares the Buddy List's current Availability with open Chat Windows (ADR 0008, ADR 0016). */
export function saveMyAvailability(state: Availability): void {
  try {
    window.localStorage.setItem(MY_AVAILABILITY_KEY, state);
  } catch {
    // Storage unavailable; chat windows assume Available.
  }
}

/** Reads the user's current Availability from localStorage (`"online"` if unset). */
export function readMyAvailability(): Availability {
  try {
    const raw = window.localStorage.getItem(MY_AVAILABILITY_KEY);
    if (raw === "online" || raw === "away" || raw === "busy" || raw === "offline" || raw === "invisible") {
      return raw;
    }
    return "online";
  } catch {
    return "online";
  }
}
