"use client"

import { useCallback, useEffect, useRef } from "react"
import { openLiveChannel, sendOnce, type LiveChannel } from "@/lib/realtime/liveChannel"
import { pairKey } from "@/lib/friends/search"
import type { WireRow } from "@/lib/chat/wire"
import type { TypingSignal } from "@/lib/typing/broadcast"

export interface ReceiptUpdate {
  id: string
  delivered_at: string | null
  read_at: string | null
}

export interface ChatChannelOptions {
  me: string
  friendId: string
  /** A stored row, still encrypted when it is an Encrypted Message; the window reads it. */
  onMessage: (message: WireRow) => void
  /** A receipt update (`delivered_at` / `read_at`) on a message I sent (ADR 0015). */
  onReceipt?: (receipt: ReceiptUpdate) => void
  /** A typing broadcast from the friend; `at` is the local receive time (ms). */
  onTyping: (signal: TypingSignal, at: number) => void
  onNudge: () => void
  /** Called after a reconnect so the caller can reload history. */
  onReconnect?: () => void
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null
}

function isWireRow(v: unknown): v is WireRow {
  if (!isRecord(v)) return false
  const r = v
  return (
    typeof r.id === "string" &&
    typeof r.sender_id === "string" &&
    typeof r.receiver_id === "string" &&
    (typeof r.body === "string" || r.body === null) &&
    typeof r.created_at === "string"
  )
}

function senderOf(payload: unknown): string | null {
  if (!isRecord(payload)) return null
  return typeof payload.sender === "string" ? payload.sender : null
}

/** A missing or malformed `stopped` counts as still typing. */
function stoppedOf(payload: unknown): boolean {
  return isRecord(payload) && payload.stopped === true
}

/**
 * One Realtime channel per chat window: new messages from the friend
 * (postgres_changes), plus `typing` and `nudge` broadcasts. Presence is not
 * joined here; the Buddy List window owns it.
 */
export function useChatChannel(options: ChatChannelOptions): {
  /** `stopped: true` is sent once right after a message, to clear the indicator. */
  sendTyping: (stopped: boolean) => void
  sendNudge: () => Promise<boolean>
} {
  const { me, friendId } = options
  const handlers = useRef(options)
  useEffect(() => {
    handlers.current = options
  })
  const liveRef = useRef<LiveChannel | null>(null)

  useEffect(() => {
    // Two listeners, because a filter takes one column: messages to me, and
    // my own sends from another instance. Only rows of this pair are kept;
    // the conversation reducer dedupes by id.
    const onInsert = (payload: { new: unknown }) => {
      const row = payload.new
      if (!isWireRow(row)) return
      const fromFriend = row.sender_id === friendId && row.receiver_id === me
      const fromMe = row.sender_id === me && row.receiver_id === friendId
      if (fromFriend || fromMe) handlers.current.onMessage(row)
    }
    const onUpdate = (payload: { new: unknown }) => {
      const row = payload.new
      if (!isRecord(row)) return
      if (typeof row.id !== "string" || row.sender_id !== me || row.receiver_id !== friendId) return
      handlers.current.onReceipt?.({
        id: row.id,
        delivered_at: typeof row.delivered_at === "string" ? row.delivered_at : null,
        read_at: typeof row.read_at === "string" ? row.read_at : null,
      })
    }
    const live = openLiveChannel({
      topic: `chat:${pairKey(me, friendId)}`,
      options: { config: { private: true, broadcast: { ack: true, self: false } } },
      bind: (channel) => {
        channel
          .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages", filter: `receiver_id=eq.${me}` }, onInsert)
          .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages", filter: `sender_id=eq.${me}` }, onInsert)
          .on("postgres_changes", { event: "UPDATE", schema: "public", table: "messages", filter: `sender_id=eq.${me}` }, onUpdate)
          .on("broadcast", { event: "typing" }, ({ payload }) => {
            if (senderOf(payload) === friendId) {
              handlers.current.onTyping({ stopped: stoppedOf(payload) }, Date.now())
            }
          })
          .on("broadcast", { event: "nudge" }, ({ payload }) => {
            if (senderOf(payload) === friendId) handlers.current.onNudge()
          })
      },
      // Messages are the source of truth: catch up after a drop or after sleep.
      onJoined: (_channel, rejoin) => {
        if (rejoin) handlers.current.onReconnect?.()
      },
      onWake: () => handlers.current.onReconnect?.(),
    })
    liveRef.current = live
    return () => {
      liveRef.current = null
      void live.close()
    }
  }, [me, friendId])

  const sendTyping = useCallback(
    (stopped: boolean) => {
      void liveRef.current?.current()?.send({ type: "broadcast", event: "typing", payload: { sender: me, stopped } })
    },
    [me],
  )

  const sendNudge = useCallback(async () => {
    const ch = liveRef.current?.current()
    if (!ch) return false
    try {
      const res = await ch.send({ type: "broadcast", event: "nudge", payload: { sender: me } })
      return res === "ok"
    } catch {
      return false
    }
  }, [me])

  return { sendTyping, sendNudge }
}

/**
 * Sends a Nudge on the pair's chat channel without a subscription, so a
 * window that is already open shakes. Used by "Nudge back" from the Buddy List,
 * which has no chat channel of its own. Resolves true when the server took it.
 */
export function sendNudgeToChat(me: string, friendId: string): Promise<boolean> {
  return sendOnce(`chat:${pairKey(me, friendId)}`, { config: { private: true } }, async (channel) => {
    const res = await channel.httpSend("nudge", { sender: me })
    return res.success
  })
}
