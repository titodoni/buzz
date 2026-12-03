import type { RealtimeChannel, RealtimeChannelOptions } from "@supabase/supabase-js"
import { ensureFreshSession } from "../auth/session"
import { getSupabase } from "../supabase/browser-client"

// The one module that owns a Realtime channel's life: opening, rejoining after
// a drop, waking after sleep, and removal. Every channel in the app goes
// through `openLiveChannel` (long-lived) or `sendOnce` (one send).
//
// Why the removal rule exists: supabase-js hands back the SAME channel object
// for a topic until that channel has been fully removed. React runs effects
// twice in development (mount, unmount, mount) and reconnects re-enter the same
// code, so a second `client.channel(topic)` can return a channel that is still
// joined and waiting to be removed. Adding a listener to it throws "cannot add
// `presence` callbacks ... after `subscribe()`". So opening waits for any
// removal of the same topic to finish.

/** Pause before each rejoin attempt; the last value repeats. */
const BACKOFF_MS = [1000, 2000, 5000, 10000] as const
/** How long a channel must stay joined before the backoff resets. */
const STABLE_AFTER_MS = 30_000

const removals = new Map<string, Promise<void>>()

async function openChannel(
  name: string,
  options: RealtimeChannelOptions | undefined,
  isCancelled: () => boolean,
): Promise<RealtimeChannel | null> {
  // Yield once first. React's dev double-mount runs effect, cleanup, effect in
  // one synchronous pass; without this yield the first effect would create the
  // channel before its cleanup could cancel it, and the second effect would be
  // handed that same channel (already subscribing).
  await Promise.resolve()
  let pending = removals.get(name)
  while (pending) {
    await pending
    pending = removals.get(name)
  }
  if (isCancelled()) return null
  return getSupabase().channel(name, options)
}

/**
 * Removes `channel` and records the removal at once, before `before` (such as
 * an untrack) runs, so a reopen in the meantime can never be handed the old one.
 */
function closeChannel(name: string, channel: RealtimeChannel, before?: () => Promise<unknown>): Promise<void> {
  const removal: Promise<void> = Promise.resolve()
    .then(() => before?.())
    .catch(() => undefined) // a failed untrack must not stop the removal
    .then(() => getSupabase().removeChannel(channel))
    .then(
      () => undefined,
      () => undefined, // a failed removal must not block reopening the topic
    )
    .then(() => {
      if (removals.get(name) === removal) removals.delete(name)
    })
  removals.set(name, removal)
  return removal
}

export interface LiveChannelOptions {
  topic: string
  options?: RealtimeChannelOptions
  /** Adds listeners to each fresh channel, before it subscribes. */
  bind: (channel: RealtimeChannel) => void
  /**
   * Runs on every join. `rejoin` is false for the first join and true after a
   * drop, so the caller can reload what it missed (Realtime does not replay
   * changes made while the socket was down).
   */
  onJoined?: (channel: RealtimeChannel, rejoin: boolean) => void
  /**
   * Runs each time the window wakes (focus, visible, back online), also when
   * the channel looks healthy: a socket that died during sleep may not have
   * said so yet. Use it to reload what may have been missed.
   */
  onWake?: () => void
  /** Runs before a joined channel is removed on `close()`, such as an untrack. */
  beforeClose?: (channel: RealtimeChannel) => Promise<unknown>
}

export interface LiveChannel {
  /** The channel while it is joined, or null while joining or waiting to rejoin. */
  current(): RealtimeChannel | null
  close(): Promise<void>
}

// Window wake (focus, visible, back online) is handled once for all channels.
const live = new Set<{ wake: () => void }>()
let stopListening: (() => void) | null = null

function onWake() {
  if (document.visibilityState === "hidden") return
  void (async () => {
    // The token refresh timer is frozen during sleep, so the access token may
    // have expired, and a private channel will not rejoin with it.
    await ensureFreshSession()
    for (const entry of [...live]) entry.wake()
  })()
}

function register(entry: { wake: () => void }) {
  live.add(entry)
  if (stopListening || typeof window === "undefined") return
  window.addEventListener("online", onWake)
  window.addEventListener("focus", onWake)
  document.addEventListener("visibilitychange", onWake)
  stopListening = () => {
    window.removeEventListener("online", onWake)
    window.removeEventListener("focus", onWake)
    document.removeEventListener("visibilitychange", onWake)
  }
}

function unregister(entry: { wake: () => void }) {
  live.delete(entry)
  if (live.size === 0 && stopListening) {
    stopListening()
    stopListening = null
  }
}

/**
 * Opens `topic` and keeps it joined. On CHANNEL_ERROR, TIMED_OUT or CLOSED it
 * removes the channel and rejoins with a fresh one after 1s, 2s, 5s, then 10s.
 * After sleep it rejoins at once if the channel is dead.
 */
export function openLiveChannel(opts: LiveChannelOptions): LiveChannel {
  let channel: RealtimeChannel | null = null
  let joined = false
  let everJoined = false
  let connecting = false
  let attempt = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let stableTimer: ReturnType<typeof setTimeout> | null = null
  let closed = false

  const clearTimers = () => {
    if (retryTimer) clearTimeout(retryTimer)
    if (stableTimer) clearTimeout(stableTimer)
    retryTimer = stableTimer = null
  }

  const lose = (ch: RealtimeChannel) => {
    channel = null
    joined = false
    if (stableTimer) clearTimeout(stableTimer)
    void closeChannel(opts.topic, ch)
  }

  const connect = async () => {
    if (closed || connecting) return
    connecting = true
    const ch = await openChannel(opts.topic, opts.options, () => closed).finally(() => {
      connecting = false
    })
    if (!ch) return
    channel = ch
    joined = false
    opts.bind(ch)
    ch.subscribe((status) => {
      if (closed || channel !== ch) return
      if (status === "SUBSCRIBED") {
        joined = true
        // Reset the backoff only once the channel has stayed up, so a server
        // that closes it straight after the join can't cause a 1 s loop.
        stableTimer = setTimeout(() => {
          attempt = 0
        }, STABLE_AFTER_MS)
        const rejoin = everJoined
        everJoined = true
        opts.onJoined?.(ch, rejoin)
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        // CLOSED here means the server ended it: we only remove channels after setting `closed`.
        lose(ch)
        const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]
        attempt += 1
        retryTimer = setTimeout(() => void connect(), delay)
      }
    })
  }

  const entry = {
    wake() {
      if (closed) return
      opts.onWake?.()
      if (connecting) return
      // The channel's own state is the truth: a socket that died during sleep
      // leaves `joined` true until a status event arrives, which may never come.
      if (channel && (channel.state === "joined" || channel.state === "joining")) return
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = null
      if (channel) lose(channel)
      void connect()
    },
  }
  register(entry)
  void connect()

  return {
    current: () => (joined ? channel : null),
    async close() {
      closed = true
      unregister(entry)
      clearTimers()
      const ch = channel
      const wasJoined = joined
      channel = null
      joined = false
      if (!ch) return
      const before = wasJoined && opts.beforeClose ? () => opts.beforeClose!(ch) : undefined
      await closeChannel(opts.topic, ch, before)
    },
  }
}

/**
 * Opens `topic` just long enough to run `send` (an `httpSend`, no subscription
 * needed), then removes it. Resolves false when the channel or the send fails.
 */
export async function sendOnce(
  topic: string,
  options: RealtimeChannelOptions | undefined,
  send: (channel: RealtimeChannel) => Promise<boolean>,
): Promise<boolean> {
  const channel = await openChannel(topic, options, () => false)
  if (!channel) return false
  try {
    return await send(channel)
  } catch {
    return false
  } finally {
    void closeChannel(topic, channel)
  }
}
