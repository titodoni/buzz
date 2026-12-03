import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

type Status = "SUBSCRIBED" | "CHANNEL_ERROR" | "TIMED_OUT" | "CLOSED"

// A fake supabase-js client. Like the real one, `channel(name)` hands back the
// SAME object for a topic until that channel has been removed.
interface FakeChannel {
  name: string
  state: string
  cb?: (s: Status) => void
  subscribe(cb: (s: Status) => void): FakeChannel
  on(): FakeChannel
  httpSend: ReturnType<typeof vi.fn>
}
const live = new Map<string, FakeChannel>()
const made: FakeChannel[] = []
const removed: FakeChannel[] = []
let releaseRemoval: (() => void) | null = null

const fake = {
  channel: (name: string): FakeChannel => {
    const existing = live.get(name)
    if (existing) return existing
    const ch: FakeChannel = {
      name,
      state: "closed",
      subscribe(cb) {
        this.cb = cb
        this.state = "joining"
        return this
      },
      on() {
        return this
      },
      httpSend: vi.fn(async () => ({ success: true })),
    }
    live.set(name, ch)
    made.push(ch)
    return ch
  },
  removeChannel: async (ch: FakeChannel) => {
    if (releaseRemoval) await new Promise<void>((r) => (releaseRemoval = r))
    live.delete(ch.name)
    removed.push(ch)
    return "ok"
  },
}
const ensureFreshSession = vi.fn(async () => undefined)
vi.mock("../../supabase/browser-client", () => ({ getSupabase: () => fake }))
vi.mock("../../auth/session", () => ({ ensureFreshSession: () => ensureFreshSession() }))

import { openLiveChannel, sendOnce } from "../liveChannel"

// The tests run in a Node environment: give the module a window and document that can fire wake events.
const win = new EventTarget()
const doc = Object.assign(new EventTarget(), { visibilityState: "visible" })
vi.stubGlobal("window", win)
vi.stubGlobal("document", doc)

const tick = () => vi.advanceTimersByTimeAsync(0)
const asChannel = (c: FakeChannel) => c as never

describe("openLiveChannel", () => {
  beforeEach(() => {
    live.clear()
    made.length = 0
    removed.length = 0
    releaseRemoval = null
    ensureFreshSession.mockClear()
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("reports the first join as not a rejoin, and current() is the joined channel", async () => {
    const onJoined = vi.fn()
    const l = openLiveChannel({ topic: "t", bind: () => undefined, onJoined })
    await tick()
    expect(l.current()).toBeNull()
    made[0].cb?.("SUBSCRIBED")
    expect(onJoined).toHaveBeenCalledWith(made[0], false)
    expect(l.current()).toBe(asChannel(made[0]))
    await l.close()
  })

  it.each(["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"] as const)(
    "rejoins with a fresh channel after %s and reports a rejoin",
    async (status) => {
      const onJoined = vi.fn()
      const bind = vi.fn()
      const l = openLiveChannel({ topic: "t", bind, onJoined })
      await tick()
      made[0].cb?.("SUBSCRIBED")
      made[0].cb?.(status)
      expect(l.current()).toBeNull()
      await vi.advanceTimersByTimeAsync(1000)
      expect(made).toHaveLength(2)
      expect(bind).toHaveBeenCalledTimes(2)
      made[1].cb?.("SUBSCRIBED")
      expect(onJoined).toHaveBeenLastCalledWith(made[1], true)
      await l.close()
    },
  )

  it("backs off 1s, 2s, 5s, 10s and keeps retrying at 10s", async () => {
    const l = openLiveChannel({ topic: "t", bind: () => undefined })
    await tick()
    for (const wait of [1000, 2000, 5000, 10000, 10000]) {
      const before = made.length
      made[before - 1].cb?.("CHANNEL_ERROR")
      await vi.advanceTimersByTimeAsync(wait - 1)
      expect(made).toHaveLength(before)
      await vi.advanceTimersByTimeAsync(1)
      expect(made).toHaveLength(before + 1)
    }
    await l.close()
  })

  it("resets the backoff only after 30s joined, so an immediate server close cannot loop at 1s", async () => {
    const l = openLiveChannel({ topic: "t", bind: () => undefined })
    await tick()
    made[0].cb?.("CHANNEL_ERROR")
    await vi.advanceTimersByTimeAsync(1000)
    made[1].cb?.("SUBSCRIBED")
    made[1].cb?.("CLOSED") // closed straight after the join
    await vi.advanceTimersByTimeAsync(1999)
    expect(made).toHaveLength(2) // next wait is 2s, not 1s
    await vi.advanceTimersByTimeAsync(1)
    expect(made).toHaveLength(3)
    made[2].cb?.("SUBSCRIBED")
    await vi.advanceTimersByTimeAsync(30_000) // stable: backoff resets
    made[2].cb?.("CHANNEL_ERROR")
    await vi.advanceTimersByTimeAsync(1000)
    expect(made).toHaveLength(4)
    await l.close()
  })

  it("on wake, refreshes the session once, rejoins a dead channel, and leaves a healthy one alone", async () => {
    const onWake = vi.fn()
    const a = openLiveChannel({ topic: "a", bind: () => undefined, onWake })
    const b = openLiveChannel({ topic: "b", bind: () => undefined })
    await tick()
    made.forEach((c) => (c.state = "joined"))
    made[0].cb?.("SUBSCRIBED")
    made[1].cb?.("SUBSCRIBED")
    made[1].state = "closed" // died silently during sleep: no status event ever came
    doc.dispatchEvent(new Event("visibilitychange"))
    await tick()
    expect(ensureFreshSession).toHaveBeenCalledTimes(1)
    expect(onWake).toHaveBeenCalledTimes(1)
    expect(made).toHaveLength(3) // only b was replaced
    expect(made[2].name).toBe("b")
    await a.close()
    await b.close()
  })

  it("a wake while waiting to retry reconnects at once", async () => {
    const l = openLiveChannel({ topic: "t", bind: () => undefined })
    await tick()
    made[0].cb?.("CHANNEL_ERROR") // waiting 1s
    win.dispatchEvent(new Event("online"))
    await tick()
    expect(made).toHaveLength(2)
    await l.close()
  })

  it("does not rejoin after close(), and stops listening for wake once the last channel closes", async () => {
    const l = openLiveChannel({ topic: "t", bind: () => undefined })
    await tick()
    made[0].cb?.("CHANNEL_ERROR")
    await l.close()
    await vi.advanceTimersByTimeAsync(20_000)
    win.dispatchEvent(new Event("online"))
    await tick()
    expect(made).toHaveLength(1)
    expect(ensureFreshSession).not.toHaveBeenCalled()
  })

  it("runs beforeClose (untrack) only for a joined channel, and still removes it when that fails", async () => {
    const beforeClose = vi.fn(() => Promise.reject(new Error("offline")))
    const l = openLiveChannel({ topic: "t", bind: () => undefined, beforeClose })
    await tick()
    made[0].cb?.("SUBSCRIBED")
    await l.close()
    expect(beforeClose).toHaveBeenCalledTimes(1)
    expect(live.has("t")).toBe(false)

    const l2 = openLiveChannel({ topic: "u", bind: () => undefined, beforeClose })
    await tick() // never joined
    await l2.close()
    expect(beforeClose).toHaveBeenCalledTimes(1)
  })

  it("a reopen during a slow removal waits and gets a new channel (Buddy List remount)", async () => {
    const first = openLiveChannel({ topic: "p", bind: () => undefined })
    await tick()
    made[0].cb?.("SUBSCRIBED")
    let finish: () => void = () => undefined
    releaseRemoval = () => undefined
    const closing = first.close()
    // removeChannel is now waiting on `finish`
    await tick()
    finish = releaseRemoval!
    const second = openLiveChannel({ topic: "p", bind: () => undefined })
    await tick()
    expect(made).toHaveLength(1) // old channel not handed out, new one not made yet
    releaseRemoval = null
    finish()
    await closing
    await tick()
    expect(made).toHaveLength(2)
    expect(made[1]).not.toBe(made[0])
    await second.close()
  })
})

describe("sendOnce", () => {
  beforeEach(() => {
    live.clear()
    made.length = 0
    removed.length = 0
    releaseRemoval = null
  })

  it("sends, removes the channel, and returns the result", async () => {
    const ok = await sendOnce("inbox:x", undefined, async (ch) => (await ch.httpSend("nudge", {})).success)
    expect(ok).toBe(true)
    await new Promise((r) => setTimeout(r, 0)) // removal runs in the background
    expect(live.has("inbox:x")).toBe(false)
  })

  it("returns false and still removes the channel when the send throws", async () => {
    const ok = await sendOnce("inbox:y", undefined, async () => {
      throw new Error("network")
    })
    expect(ok).toBe(false)
    await new Promise((r) => setTimeout(r, 0))
    expect(live.has("inbox:y")).toBe(false)
  })
})
