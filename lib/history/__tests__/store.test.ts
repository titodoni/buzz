import { describe, expect, it } from "vitest"
import { encryptMessage } from "../../crypto/message"
import { generateKeyPair } from "../../crypto/box"
import { DEFAULT_FORMAT } from "../../chat/format"
import { UNREADABLE_TEXT, UNVERIFIED_TEXT, type WireRow } from "../../chat/wire"
import {
  cacheHistoryRows,
  fromHistoryRecord,
  loadEarlierWithHistory,
  receiveAndStoreMessage,
  sendWithHistory,
  toHistoryRecord,
  type HistoryMessageRecord,
  type HistoryStore,
} from "../store"

const ME = "00000000-0000-4000-8000-000000000001"
const FRIEND = "00000000-0000-4000-8000-000000000002"
const MSG_ID = "00000000-0000-4000-8000-000000000101"

function fakeStore(options: { failPut?: boolean } = {}) {
  const events: string[] = []
  const rows = new Map<string, HistoryMessageRecord>()
  const store: HistoryStore = {
    async put(_account, message) {
      events.push(`put:${message.id}:${message.status}`)
      if (options.failPut) return false
      rows.set(message.id, { ...message })
      return true
    },
    async setStatus(_account, _friendId, id, status) {
      events.push(`status:${id}:${status}`)
      const cur = rows.get(id)
      if (cur) rows.set(id, { ...cur, status })
      return true
    },
    async updateReceipts(_account, _friendId, id, deliveredAt, readAt) {
      const cur = rows.get(id)
      if (cur) {
        rows.set(id, {
          ...cur,
          delivered_at: cur.delivered_at ?? deliveredAt,
          read_at: cur.read_at ?? readAt,
        })
      }
      return true
    },
    async list(_account, friendId, before, limit) {
      return [...rows.values()]
        .filter((r) => r.friend_id === friendId && (!before || r.created_at < before))
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
        .slice(0, limit)
    },
    async getImportDone() {
      return false
    },
    async markImportDone() {
      return true
    },
    async close() {
      events.push("close")
    },
  }
  return { store, rows, events }
}

describe("ADR 0015 Chat History store orchestration", () => {
  it("receive order: decrypts, writes locally, then stamps delivered_at", async () => {
    const alice = await generateKeyPair()
    const bob = await generateKeyPair()
    const enc = await encryptMessage("hey bob", DEFAULT_FORMAT, {
      friendPublicKey: bob.publicKey,
      myPublicKey: alice.publicKey,
      myPrivateKey: alice.privateKey,
    })
    if (!enc.ok) throw new Error("encrypt failed")

    const wire: WireRow = {
      id: MSG_ID,
      sender_id: FRIEND,
      receiver_id: ME,
      body: null,
      created_at: "2026-12-03T10:00:00Z",
      encrypted: true,
      cipher_receiver: enc.pair.cipherReceiver,
      cipher_sender: enc.pair.cipherSender,
      sender_public_key: alice.publicKey,
    }

    const fake = fakeStore()
    const result = await receiveAndStoreMessage(
      {
        me: ME,
        friendId: FRIEND,
        wire,
        readKey: { id: ME, privateKey: bob.privateKey, trustsSender: () => true },
      },
      {
        store: fake.store,
        stampDelivered: async (id) => {
          fake.events.push(`stamp:${id}`)
        },
      },
    )

    expect(result.stored).toBe(true)
    expect(result.message.body).toBe("hey bob")
    expect(fake.events).toEqual([`put:${MSG_ID}:sent`, `stamp:${MSG_ID}`])
    expect(fake.rows.get(MSG_ID)?.body).toBe("hey bob")
    expect(fake.rows.get(MSG_ID)?.direction).toBe("in")
  })

  it("does not stamp delivered_at when local write fails", async () => {
    const wire: WireRow = {
      id: MSG_ID,
      sender_id: FRIEND,
      receiver_id: ME,
      body: "legacy plaintext",
      created_at: "2026-12-03T10:00:00Z",
      encrypted: false,
    }
    const fake = fakeStore({ failPut: true })
    let stamped = false
    const result = await receiveAndStoreMessage(
      { me: ME, friendId: FRIEND, wire, readKey: null },
      {
        store: fake.store,
        stampDelivered: async () => {
          stamped = true
        },
      },
    )

    expect(result.stored).toBe(false)
    expect(stamped).toBe(false)
  })

  it("send state changes: writes sending -> sent on success, sending -> failed on error", async () => {
    const row = {
      id: MSG_ID,
      sender_id: ME,
      receiver_id: FRIEND,
      body: "hi there",
      created_at: "2026-12-03T10:00:00Z",
      format: DEFAULT_FORMAT,
    }

    const okFake = fakeStore()
    const ok = await sendWithHistory(
      { me: ME, friendId: FRIEND, row, senderPublicKey: "pub" },
      { store: okFake.store, send: async () => ({ ok: true }) },
    )
    expect(ok).toEqual({ ok: true })
    expect(okFake.events).toEqual([`put:${MSG_ID}:sending`, `status:${MSG_ID}:sent`])
    expect(okFake.rows.get(MSG_ID)?.status).toBe("sent")

    const failFake = fakeStore()
    const fail = await sendWithHistory(
      { me: ME, friendId: FRIEND, row, senderPublicKey: "pub" },
      { store: failFake.store, send: async () => ({ ok: false, message: "not sent" }) },
    )
    expect(fail.ok).toBe(false)
    expect(failFake.events).toEqual([`put:${MSG_ID}:sending`, `status:${MSG_ID}:failed`])
    expect(failFake.rows.get(MSG_ID)?.status).toBe("failed")
  })

  it("stores unreadable and unverified markers with null body and restores notice text", async () => {
    const unreadableRec = toHistoryRecord(ME, FRIEND, {
      id: MSG_ID,
      sender_id: FRIEND,
      receiver_id: ME,
      body: UNREADABLE_TEXT,
      created_at: "2026-12-03T10:00:00Z",
      unreadable: true,
    })
    expect(unreadableRec.body).toBeNull()
    expect(fromHistoryRecord(unreadableRec).body).toBe(UNREADABLE_TEXT)

    const unverifiedRec = toHistoryRecord(ME, FRIEND, {
      id: MSG_ID,
      sender_id: FRIEND,
      receiver_id: ME,
      body: UNVERIFIED_TEXT,
      created_at: "2026-12-03T10:00:00Z",
      unreadable: true,
      unverified: true,
    })
    expect(unverifiedRec.body).toBeNull()
    expect(fromHistoryRecord(unverifiedRec).body).toBe(UNVERIFIED_TEXT)

    const fake = fakeStore()
    await cacheHistoryRows(
      ME,
      FRIEND,
      [{ id: MSG_ID, sender_id: FRIEND, receiver_id: ME, body: null, created_at: "2026-12-03T10:00:00Z", sender_public_key: "pk" }],
      [fromHistoryRecord(unreadableRec)],
      fake.store,
    )
    expect(fake.rows.get(MSG_ID)?.sender_public_key).toBe("pk")
    expect(fake.rows.get(MSG_ID)?.body).toBeNull()
  })

  it("preserves failed status and maps stale sending rows to failed on reopen", () => {
    const failedRec = toHistoryRecord(
      ME,
      FRIEND,
      { id: "f1", sender_id: ME, receiver_id: FRIEND, body: "oops", created_at: "2026-12-03T10:00:00Z" },
      { status: "failed" },
    )
    const sendingRec = toHistoryRecord(
      ME,
      FRIEND,
      { id: "s1", sender_id: ME, receiver_id: FRIEND, body: "interrupted", created_at: "2026-12-03T10:01:00Z" },
      { status: "sending" },
    )
    const sentRec = toHistoryRecord(
      ME,
      FRIEND,
      { id: "ok1", sender_id: ME, receiver_id: FRIEND, body: "ok", created_at: "2026-12-03T10:02:00Z" },
      { status: "sent" },
    )
    expect(fromHistoryRecord(failedRec).status).toBe("failed")
    expect(fromHistoryRecord(sendingRec).status).toBe("failed")
    expect(fromHistoryRecord(sentRec).status).toBeUndefined()
  })

  it("loadEarlierWithHistory returns older local rows even when server returns empty after 7-day purge", async () => {
    const fake = fakeStore()
    for (let i = 1; i <= 3; i++) {
      await fake.store.put(
        ME,
        toHistoryRecord(ME, FRIEND, {
          id: `00000000-0000-4000-8000-00000000020${i}`,
          sender_id: FRIEND,
          receiver_id: ME,
          body: `local-${i}`,
          created_at: `2026-11-01T10:0${i}:00Z`,
        }),
      )
    }

    const res = await loadEarlierWithHistory(
      { me: ME, friendId: FRIEND, before: "2026-12-01T00:00:00Z", limit: 2, readKey: null },
      { store: fake.store, fetchServerEarlier: async () => [] },
    )
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.messages.map((m) => m.body)).toEqual(["local-3", "local-2"])
    }
  })

  it("loadEarlierWithHistory serves local cache offline and only errors when both fail/empty", async () => {
    const fake = fakeStore()
    await fake.store.put(
      ME,
      toHistoryRecord(ME, FRIEND, {
        id: MSG_ID,
        sender_id: ME,
        receiver_id: FRIEND,
        body: "cached offline",
        created_at: "2026-11-15T10:00:00Z",
      }),
    )

    const offlineWithLocal = await loadEarlierWithHistory(
      { me: ME, friendId: FRIEND, before: "2026-12-01T00:00:00Z", limit: 50, readKey: null },
      {
        store: fake.store,
        fetchServerEarlier: async () => {
          throw new Error("offline")
        },
      },
    )
    expect(offlineWithLocal).toEqual({
      ok: true,
      messages: [expect.objectContaining({ id: MSG_ID, body: "cached offline" })],
    })

    const emptyFake = fakeStore()
    const offlineEmpty = await loadEarlierWithHistory(
      { me: ME, friendId: FRIEND, before: "2026-12-01T00:00:00Z", limit: 50, readKey: null },
      {
        store: emptyFake.store,
        fetchServerEarlier: async () => {
          throw new Error("offline")
        },
      },
    )
    expect(offlineEmpty).toEqual({ ok: false })
  })
})
