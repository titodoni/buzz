import type { MessageRow, MessageStatus } from "../chat/conversation"
import type { SendOutcome } from "../chat/send"
import { readWireRow, readWireRows, UNREADABLE_TEXT, UNVERIFIED_TEXT, type ReadKey, type WireRow } from "../chat/wire"

/**
 * One row in the per-account encrypted SQLCipher Chat History database (ADR 0015).
 * Mirrors `HistoryMessage` in `src-tauri/src/history_store.rs`.
 */
export interface HistoryMessageRecord {
  id: string
  friend_id: string
  sender_id: string
  receiver_id: string
  direction: "in" | "out"
  /** Null for unreadable/unverified markers (ADR 0015). */
  body: string | null
  /** JSON-serialized message format, or null. */
  format: string | null
  unreadable: boolean
  unverified: boolean
  status: MessageStatus
  sender_public_key: string | null
  created_at: string
  delivered_at: string | null
  read_at: string | null
}

/** Injectable persistence interface for Chat History (implemented by Tauri SQLCipher). */
export interface HistoryStore {
  put(account: string, message: HistoryMessageRecord): Promise<boolean>
  setStatus(account: string, friendId: string, id: string, status: MessageStatus): Promise<boolean>
  updateReceipts(
    account: string,
    friendId: string,
    id: string,
    deliveredAt: string | null,
    readAt: string | null,
  ): Promise<boolean>
  list(account: string, friendId: string, before: string | null, limit: number): Promise<HistoryMessageRecord[]>
  getImportDone(account: string): Promise<boolean>
  markImportDone(account: string, at: string): Promise<boolean>
  close(account: string): Promise<void>
}

function serializeFormat(format: unknown): string | null {
  if (format === undefined || format === null) return null
  if (typeof format === "string") return format
  try {
    return JSON.stringify(format)
  } catch {
    return null
  }
}

function deserializeFormat(format: string | null): unknown {
  if (!format) return undefined
  try {
    return JSON.parse(format)
  } catch {
    return undefined
  }
}

/** Converts a decrypted `MessageRow` to a SQLCipher `HistoryMessageRecord`. */
export function toHistoryRecord(
  me: string,
  friendId: string,
  row: MessageRow,
  meta: {
    status?: MessageStatus
    senderPublicKey?: string | null
    deliveredAt?: string | null
    readAt?: string | null
  } = {},
): HistoryMessageRecord {
  const unreadable = Boolean(row.unreadable)
  const unverified = Boolean(row.unverified)
  return {
    id: row.id,
    friend_id: friendId,
    sender_id: row.sender_id,
    receiver_id: row.receiver_id,
    direction: row.sender_id === me ? "out" : "in",
    body: unreadable ? null : row.body,
    format: unreadable ? null : serializeFormat(row.format),
    unreadable,
    unverified,
    status: meta.status ?? "sent",
    sender_public_key: meta.senderPublicKey ?? null,
    created_at: row.created_at,
    delivered_at: meta.deliveredAt ?? null,
    read_at: meta.readAt ?? null,
  }
}

/** Converts a stored SQLCipher record back into a `MessageRow` for the chat reducer. */
export function fromHistoryRecord(record: HistoryMessageRecord): MessageRow {
  // An interrupted "sending" row from a closed window never completed; show it as not sent.
  const status: MessageStatus = record.status === "sending" ? "failed" : record.status
  if (record.unreadable) {
    return {
      id: record.id,
      sender_id: record.sender_id,
      receiver_id: record.receiver_id,
      body: record.unverified ? UNVERIFIED_TEXT : UNREADABLE_TEXT,
      created_at: record.created_at,
      unreadable: true,
      ...(record.unverified ? { unverified: true } : {}),
      ...(status !== "sent" ? { status } : {}),
    }
  }
  return {
    id: record.id,
    sender_id: record.sender_id,
    receiver_id: record.receiver_id,
    body: record.body ?? "",
    created_at: record.created_at,
    format: deserializeFormat(record.format),
    ...(status !== "sent" ? { status } : {}),
  }
}

/**
 * ADR 0015 receive order:
 * 1. Decrypt the wire row.
 * 2. Write to the local store.
 * 3. Only if the local write succeeded, stamp `delivered_at` on the server.
 * If the local write fails, nothing is stamped so the message stays on the server.
 */
export async function receiveAndStoreMessage(
  input: { me: string; friendId: string; wire: WireRow; readKey: ReadKey },
  deps: {
    store: Pick<HistoryStore, "put">
    stampDelivered?: (id: string) => Promise<void>
  },
): Promise<{ message: MessageRow; stored: boolean }> {
  const message = await readWireRow(input.wire, input.readKey)
  const record = toHistoryRecord(input.me, input.friendId, message, {
    status: "sent",
    senderPublicKey: input.wire.sender_public_key ?? null,
  })
  let stored = false
  try {
    stored = await deps.store.put(input.me, record)
  } catch {
    stored = false
  }
  if (stored && input.wire.sender_id === input.friendId && deps.stampDelivered) {
    await deps.stampDelivered(input.wire.id).catch(() => undefined)
  }
  return { message, stored }
}

/**
 * ADR 0015 send state machine:
 * 1. Write the outgoing message to the local store as `"sending"`.
 * 2. Send the encrypted row to the server (same id, ADR 0005).
 * 3. Mark the local row `"sent"` on success, or `"failed"` on rejection.
 */
export async function sendWithHistory(
  input: { me: string; friendId: string; row: MessageRow; senderPublicKey?: string | null },
  deps: {
    store: Pick<HistoryStore, "put" | "setStatus">
    send: () => Promise<SendOutcome>
  },
): Promise<SendOutcome> {
  const record = toHistoryRecord(input.me, input.friendId, input.row, {
    status: "sending",
    senderPublicKey: input.senderPublicKey ?? null,
  })
  await deps.store.put(input.me, record).catch(() => false)
  const outcome = await deps.send()
  await deps.store
    .setStatus(input.me, input.friendId, input.row.id, outcome.ok ? "sent" : "failed")
    .catch(() => false)
  return outcome
}

/** Best-effort caches decrypted history rows into the local store (ADR 0015 Step 1). */
export async function cacheHistoryRows(
  me: string,
  friendId: string,
  wireRows: readonly WireRow[],
  decryptedRows: readonly MessageRow[],
  store: Pick<HistoryStore, "put">,
): Promise<void> {
  const pubKeyById = new Map<string, string | null>()
  for (const w of wireRows) pubKeyById.set(w.id, w.sender_public_key ?? null)
  await Promise.all(
    decryptedRows.map((row) =>
      store
        .put(
          me,
          toHistoryRecord(me, friendId, row, {
            status: "sent",
            senderPublicKey: pubKeyById.get(row.id) ?? null,
          }),
        )
        .catch(() => false),
    ),
  )
}

/**
 * Pages older messages (`F3`) from both the local SQLCipher store and the server,
 * keeping the newest `limit` rows strictly before `before` so `earlierCursor` never
 * skips unpaged messages and older on-device history still loads after server purge (ADR 0015).
 */
export async function loadEarlierWithHistory(
  input: {
    me: string
    friendId: string
    before: string | null
    limit: number
    readKey: ReadKey
  },
  deps: {
    store: Pick<HistoryStore, "list" | "put">
    fetchServerEarlier: (before: string | null) => Promise<WireRow[]>
    ensureTrust?: () => Promise<unknown>
  },
): Promise<{ ok: true; messages: MessageRow[] } | { ok: false }> {
  const localRecords = await deps.store
    .list(input.me, input.friendId, input.before, input.limit)
    .catch(() => [] as HistoryMessageRecord[])
  const localRows = localRecords.map(fromHistoryRecord)

  let serverRows: MessageRow[] | null = null
  try {
    const [wireRows] = await Promise.all([
      deps.fetchServerEarlier(input.before),
      input.readKey && deps.ensureTrust ? deps.ensureTrust() : Promise.resolve(),
    ])
    serverRows = await readWireRows(wireRows, input.readKey)
    void cacheHistoryRows(input.me, input.friendId, wireRows, serverRows, deps.store)
  } catch {
    serverRows = null
  }

  if (serverRows === null && localRows.length === 0) {
    return { ok: false }
  }

  const byId = new Map<string, MessageRow>()
  for (const row of localRows) byId.set(row.id, row)
  // Server rows win on id collision: a row present on the server was sent and freshly decrypted.
  if (serverRows) {
    for (const row of serverRows) byId.set(row.id, row)
  }

  const messages = [...byId.values()]
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    .slice(0, input.limit)

  return { ok: true, messages }
}
