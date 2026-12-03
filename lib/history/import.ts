import { getSupabase } from "../supabase/browser-client"
import { readWireRow, type ReadKey, type WireRow } from "../chat/wire"
import { toHistoryRecord, type HistoryStore } from "./store"

export const IMPORT_PAGE_SIZE = 200

export type ImportResult =
  | { status: "skipped"; imported: 0 }
  | { status: "already-done"; imported: 0 }
  | { status: "done"; imported: number }
  | { status: "failed"; imported: number }

export interface ImportDeps {
  store: Pick<HistoryStore, "put" | "getImportDone" | "markImportDone">
  fetchPage(before: string | null, limit: number): Promise<WireRow[]>
  /** Seeds first-sight trust for `friendId` before decrypting their messages. */
  ensureTrust?(friendId: string): Promise<void>
  now?: () => string
}

/**
 * Fetches one page of all messages involving `me` (either sent or received),
 * newest first, strictly before `before` when set.
 */
export async function fetchServerHistoryPage(
  me: string,
  before: string | null,
  limit: number = IMPORT_PAGE_SIZE,
): Promise<WireRow[]> {
  let query = getSupabase()
    .from("messages")
    .select(
      "id, sender_id, receiver_id, body, created_at, format, encrypted, cipher_receiver, cipher_sender, sender_public_key, delivered_at, read_at",
    )
    .or(`sender_id.eq.${me},receiver_id.eq.${me}`)
  if (before !== null) query = query.lt("created_at", before)
  const { data, error } = await query.order("created_at", { ascending: false }).limit(limit)
  if (error) throw error
  return data ?? []
}

/**
 * ADR 0015 Step 2: One-time import of server history into the local SQLCipher
 * Chat History store, per account and per device.
 *
 * Pages backward through `public.messages`, decrypts each row it can read
 * (storing unreadable rows as markers), writes locally, and marks the import
 * complete only after the final page succeeds.
 */
export async function importServerHistory(
  input: { me: string; readKey: ReadKey; pageSize?: number },
  deps: ImportDeps,
): Promise<ImportResult> {
  if (!input.readKey) return { status: "skipped", imported: 0 }
  const alreadyDone = await deps.store.getImportDone(input.me).catch(() => true)
  if (alreadyDone) return { status: "already-done", imported: 0 }

  const pageSize = Math.max(1, Math.floor(input.pageSize ?? IMPORT_PAGE_SIZE))
  const seededFriends = new Set<string>()
  let before: string | null = null
  let imported = 0

  try {
    while (true) {
      const page = await deps.fetchPage(before, pageSize)
      if (page.length === 0) break

      if (deps.ensureTrust) {
        for (const wire of page) {
          const friendId = wire.sender_id === input.me ? wire.receiver_id : wire.sender_id
          if (!seededFriends.has(friendId)) {
            seededFriends.add(friendId)
            await deps.ensureTrust(friendId).catch(() => undefined)
          }
        }
      }

      for (const wire of page) {
        const friendId = wire.sender_id === input.me ? wire.receiver_id : wire.sender_id
        const decrypted = await readWireRow(wire, input.readKey)
        const record = toHistoryRecord(input.me, friendId, decrypted, {
          status: "sent",
          senderPublicKey: wire.sender_public_key ?? null,
          deliveredAt: wire.delivered_at ?? null,
          readAt: wire.read_at ?? null,
        })
        const ok = await deps.store.put(input.me, record)
        if (!ok) return { status: "failed", imported }
        imported += 1
      }

      if (page.length < pageSize) break
      const oldest = page[page.length - 1].created_at
      // Guard against a stuck cursor if two pages ever return the same boundary timestamp.
      if (oldest === before) break
      before = oldest
    }

    const marked = await deps.store.markImportDone(input.me, (deps.now ?? (() => new Date().toISOString()))())
    return marked ? { status: "done", imported } : { status: "failed", imported }
  } catch {
    return { status: "failed", imported }
  }
}
