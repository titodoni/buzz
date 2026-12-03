import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => {
  const signUpMock = vi.fn()
  const signInWithPasswordMock = vi.fn()
  const updateEqMock = vi.fn()
  const updateMock = vi.fn(() => ({ eq: updateEqMock }))
  const fromMock = vi.fn(() => ({ update: updateMock }))
  const uploadAvatarMock = vi.fn()
  const savePendingAvatarMock = vi.fn()
  const flushPendingAvatarMock = vi.fn()
  return {
    signUpMock,
    signInWithPasswordMock,
    updateEqMock,
    updateMock,
    fromMock,
    uploadAvatarMock,
    savePendingAvatarMock,
    flushPendingAvatarMock,
  }
})

vi.mock("@/lib/supabase/browser-client", () => ({
  getSupabase: () => ({
    auth: { signUp: mocks.signUpMock, signInWithPassword: mocks.signInWithPasswordMock },
    from: mocks.fromMock,
  }),
}))

vi.mock("../../profile/api", () => ({
  uploadAvatar: mocks.uploadAvatarMock,
}))

vi.mock("../../profile/pendingAvatar", () => ({
  savePendingAvatar: mocks.savePendingAvatarMock,
  flushPendingAvatar: mocks.flushPendingAvatarMock,
}))

import { signIn, signUp } from "../session"

describe("signUp", () => {
  beforeEach(() => {
    mocks.signUpMock.mockReset()
    mocks.signInWithPasswordMock.mockReset()
    mocks.updateEqMock.mockReset()
    mocks.updateMock.mockClear()
    mocks.fromMock.mockClear()
    mocks.uploadAvatarMock.mockReset()
    mocks.savePendingAvatarMock.mockReset()
    mocks.flushPendingAvatarMock.mockReset()
  })

  it("rejects an invalid avatar before calling auth.signUp", async () => {
    const badFile = new File(["x"], "bad.gif", { type: "image/gif" })
    const res = await signUp("ann@buzz.test", "password123", { displayName: "Ann", avatarFile: badFile })
    expect(res.ok).toBe(false)
    expect(mocks.signUpMock).not.toHaveBeenCalled()
  })

  it("sends trimmed display_name in user metadata and uploads avatar when signed in", async () => {
    mocks.signUpMock.mockResolvedValue({
      data: { user: { id: "u1", identities: [{}] }, session: { access_token: "tok" } },
      error: null,
    })
    mocks.updateEqMock.mockResolvedValue({ error: null })
    mocks.uploadAvatarMock.mockResolvedValue({ ok: true, url: "https://example.test/u1/a.png" })

    const png = new File(["png"], "pic.png", { type: "image/png" })
    const res = await signUp("ann@buzz.test", "password123", { displayName: "  Ann Lee  ", avatarFile: png })

    expect(mocks.signUpMock).toHaveBeenCalledWith({
      email: "ann@buzz.test",
      password: "password123",
      options: { data: { display_name: "Ann Lee" } },
    })
    expect(mocks.fromMock).not.toHaveBeenCalled()
    expect(mocks.uploadAvatarMock).toHaveBeenCalledWith("u1", png)
    expect(res).toEqual({ ok: true, needsConfirmation: false })
  })

  it("reports an avatar upload failure without failing the sign-up", async () => {
    mocks.signUpMock.mockResolvedValue({
      data: { user: { id: "u1", identities: [{}] }, session: { access_token: "tok" } },
      error: null,
    })
    mocks.uploadAvatarMock.mockResolvedValue({ ok: false, message: "Upload failed." })
    const png = new File(["png"], "pic.png", { type: "image/png" })
    const res = await signUp("ann@buzz.test", "password123", { displayName: "Ann", avatarFile: png })
    expect(res).toEqual({ ok: true, needsConfirmation: false, avatarError: "Upload failed." })
  })

  it("saves pending avatar when sign-up requires email confirmation and flushes on signIn", async () => {
    mocks.signUpMock.mockResolvedValue({
      data: { user: { id: "u2", identities: [{}] }, session: null },
      error: null,
    })
    const png = new File(["png"], "pic.png", { type: "image/png" })
    const res = await signUp("ann@buzz.test", "password123", { displayName: "Ann", avatarFile: png })
    expect(res).toEqual({ ok: true, needsConfirmation: true })
    expect(mocks.uploadAvatarMock).not.toHaveBeenCalled()
    expect(mocks.savePendingAvatarMock).toHaveBeenCalledWith("u2", png)

    mocks.signInWithPasswordMock.mockResolvedValue({
      data: { user: { id: "u2" }, session: { access_token: "tok" } },
      error: null,
    })
    const signInRes = await signIn("ann@buzz.test", "password123")
    expect(signInRes).toEqual({ ok: true })
    expect(mocks.flushPendingAvatarMock).toHaveBeenCalledWith("u2")
  })
})
