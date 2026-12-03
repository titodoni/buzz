import { describe, expect, it } from "vitest"
import { generateKeyPair } from "../../crypto/box"
import { encryptMessage } from "../../crypto/message"
import { DEFAULT_FORMAT } from "../../chat/format"
import type { WireRow } from "../../chat/wire"
import type { HistoryMessageRecord, HistoryStore } from "../store"
import { importServerHistory } from "../import"

const ME = "00000000-0000-4000-8000-000000000001"
const FRIEND = "00000000-0000-4000-8000-000000000002"

function makeFakeStore(initialDone = false, failOnId?: string) {
  let doneAt: string | null = initialDone ? "2026-12-01T00:00:00Z" : null
  const rows = new Map<string, HistoryMessageRecord>()
  const store: Pick<HistoryStore, "put" | "getImportDone" | "markImportDone"> = {
    async put(_account, message) {
      if (failOnId && message.id === failOnId) return false
      rows.set(message.id, { ...message })
      return true
    },
    async getImportDone() {
      return doneAt !== null
    },
    async markImportDone(_account, at) {
      doneAt = at
      return true
    },
  }
  return { store, rows, getDoneAt: () => doneAt }
}

describe("ADR 0015 Step 2: importServerHistory", () => {
  it("pages through all server history, decrypts, stores receipts, and marks import done", async () => {
    const meKeys = await generateKeyPair()
    const friendKeys = await generateKeyPair()

    const makeEncryptedWire = async (n: number, fromFriend: boolean): Promise<WireRow> => {
      const enc = await encryptMessage(`msg-${n}`, DEFAULT_FORMAT, {
        friendPublicKey: fromFriend ? meKeys.publicKey : friendKeys.publicKey,
        myPublicKey: fromFriend ? friendKeys.publicKey : meKeys.publicKey,
        myPrivateKey: fromFriend ? friendKeys.privateKey : meKeys.privateKey,
      })
      if (!enc.ok) throw new Error("encrypt failed")
      return {
        id: `00000000-0000-4000-8000-00000000000${n}`,
        sender_id: fromFriend ? FRIEND : ME,
        receiver_id: fromFriend ? ME : FRIEND,
        body: null,
        created_at: `2026-12-03T10:0${n}:00Z`,
        encrypted: true,
        cipher_receiver: enc.pair.cipherReceiver,
        cipher_sender: enc.pair.cipherSender,
        sender_public_key: fromFriend ? friendKeys.publicKey : meKeys.publicKey,
        delivered_at: `2026-12-03T10:0${n}:01Z`,
        read_at: n <= 3 ? `2026-12-03T10:0${n}:05Z` : null,
      }
    }

    // Stored newest-first on the server (5 messages total -> 3 pages with pageSize=2).
    const allRows = [
      await makeEncryptedWire(5, true),
      await makeEncryptedWire(4, false),
      await makeEncryptedWire(3, true),
      await makeEncryptedWire(2, false),
      await makeEncryptedWire(1, true),
    ]

    const fake = makeFakeStore(false)
    const trustedFriends: string[] = []
    let fetchCount = 0

    const res = await importServerHistory(
      {
        me: ME,
        pageSize: 2,
        readKey: { id: ME, privateKey: meKeys.privateKey, trustsSender: () => true },
      },
      {
        store: fake.store,
        ensureTrust: async (friendId) => {
          trustedFriends.push(friendId)
        },
        fetchPage: async (before, limit) => {
          fetchCount += 1
          return allRows.filter((r) => !before || r.created_at < before).slice(0, limit)
        },
        now: () => "2026-12-03T12:00:00Z",
      },
    )

    expect(res).toEqual({ status: "done", imported: 5 })
    expect(fetchCount).toBe(3)
    expect(trustedFriends).toEqual([FRIEND])
    expect(fake.getDoneAt()).toBe("2026-12-03T12:00:00Z")
    expect(fake.rows.size).toBe(5)
    expect(fake.rows.get("00000000-0000-4000-8000-000000000005")?.body).toBe("msg-5")
    expect(fake.rows.get("00000000-0000-4000-8000-000000000005")?.delivered_at).toBe("2026-12-03T10:05:01Z")
    expect(fake.rows.get("00000000-0000-4000-8000-000000000003")?.read_at).toBe("2026-12-03T10:03:05Z")
  })

  it("skips immediately without fetching when already marked done", async () => {
    const fake = makeFakeStore(true)
    let fetched = false
    const res = await importServerHistory(
      { me: ME, readKey: { id: ME, privateKey: "k" } },
      {
        store: fake.store,
        fetchPage: async () => {
          fetched = true
          return []
        },
      },
    )
    expect(res).toEqual({ status: "already-done", imported: 0 })
    expect(fetched).toBe(false)
  })

  it("skips without marking done when readKey is not ready", async () => {
    const fake = makeFakeStore(false)
    const res = await importServerHistory(
      { me: ME, readKey: null },
      { store: fake.store, fetchPage: async () => [] },
    )
    expect(res).toEqual({ status: "skipped", imported: 0 })
    expect(fake.getDoneAt()).toBeNull()
  })

  it("aborts without marking done when a local write or server fetch fails", async () => {
    const wire: WireRow = {
      id: "00000000-0000-4000-8000-000000000009",
      sender_id: FRIEND,
      receiver_id: ME,
      body: "hi",
      created_at: "2026-12-03T10:00:00Z",
      encrypted: false,
    }
    const failWrite = makeFakeStore(false, wire.id)
    const res1 = await importServerHistory(
      { me: ME, readKey: { id: ME, privateKey: "k" } },
      { store: failWrite.store, fetchPage: async () => [wire] },
    )
    expect(res1).toEqual({ status: "failed", imported: 0 })
    expect(failWrite.getDoneAt()).toBeNull()

    const failFetch = makeFakeStore(false)
    const res2 = await importServerHistory(
      { me: ME, readKey: { id: ME, privateKey: "k" } },
      {
        store: failFetch.store,
        fetchPage: async () => {
          throw new Error("offline")
        },
      },
    )
    expect(res2).toEqual({ status: "failed", imported: 0 })
    expect(failFetch.getDoneAt()).toBeNull()
  })
})
