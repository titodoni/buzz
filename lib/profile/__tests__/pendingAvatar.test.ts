import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  uploadAvatarMock: vi.fn(),
}))

vi.mock("../api", () => ({
  uploadAvatar: mocks.uploadAvatarMock,
}))

import { flushPendingAvatar, loadPendingAvatar, savePendingAvatar } from "../pendingAvatar"

function makeStorage() {
  const store = new Map<string, string>()
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v)
    },
    removeItem: (k: string) => {
      store.delete(k)
    },
  }
}

describe("pendingAvatar", () => {
  beforeEach(() => {
    mocks.uploadAvatarMock.mockReset()
    vi.stubGlobal("window", { localStorage: makeStorage() })
  })

  it("persists a valid avatar and uploads + clears it on flush", async () => {
    const png = new File(["hello-png"], "pic.png", { type: "image/png" })
    await savePendingAvatar("u1", png)

    const loaded = loadPendingAvatar("u1")
    expect(loaded).not.toBeNull()
    expect(loaded?.name).toBe("pic.png")
    expect(loaded?.type).toBe("image/png")
    expect(await loaded?.text()).toBe("hello-png")

    mocks.uploadAvatarMock.mockResolvedValue({ ok: true, url: "https://example.test/u1/a.png" })
    const flushed = await flushPendingAvatar("u1")
    expect(flushed).toBe(true)
    expect(mocks.uploadAvatarMock).toHaveBeenCalledTimes(1)
    expect(loadPendingAvatar("u1")).toBeNull()
  })

  it("keeps the pending avatar if upload fails so a later attempt can retry", async () => {
    const png = new File(["hello-png"], "pic.png", { type: "image/png" })
    await savePendingAvatar("u1", png)

    mocks.uploadAvatarMock.mockResolvedValue({ ok: false, message: "Upload failed." })
    const flushed = await flushPendingAvatar("u1")
    expect(flushed).toBe(false)
    expect(loadPendingAvatar("u1")).not.toBeNull()
  })

  it("ignores invalid avatar types", async () => {
    const gif = new File(["gif"], "bad.gif", { type: "image/gif" })
    await savePendingAvatar("u1", gif)
    expect(loadPendingAvatar("u1")).toBeNull()
  })
})
