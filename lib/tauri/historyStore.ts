"use client"

import { invoke } from "@tauri-apps/api/core"
import type { MessageStatus } from "../chat/conversation"
import type { HistoryMessageRecord, HistoryStore } from "../history/store"
import { isTauri } from "./windows"

/**
 * Tauri SQLCipher implementation of `HistoryStore` (ADR 0015).
 * In a plain browser (or when the OS keychain is unavailable), operations fail
 * softly so the app keeps working against the server in Step 1.
 */
export const tauriHistoryStore: HistoryStore = {
  async put(account: string, message: HistoryMessageRecord): Promise<boolean> {
    if (!isTauri()) return false
    try {
      await invoke("history_put_message", { account, message })
      return true
    } catch {
      return false
    }
  },

  async setStatus(account: string, friendId: string, id: string, status: MessageStatus): Promise<boolean> {
    if (!isTauri()) return false
    try {
      await invoke("history_set_status", { account, friendId, id, status })
      return true
    } catch {
      return false
    }
  },

  async updateReceipts(
    account: string,
    friendId: string,
    id: string,
    deliveredAt: string | null,
    readAt: string | null,
  ): Promise<boolean> {
    if (!isTauri()) return false
    try {
      await invoke("history_update_receipts", { account, friendId, id, deliveredAt, readAt })
      return true
    } catch {
      return false
    }
  },

  async list(account: string, friendId: string, before: string | null, limit: number): Promise<HistoryMessageRecord[]> {
    if (!isTauri()) return []
    try {
      return await invoke<HistoryMessageRecord[]>("history_list_messages", {
        account,
        friendId,
        before,
        limit,
      })
    } catch {
      return []
    }
  },

  async getImportDone(account: string): Promise<boolean> {
    if (!isTauri()) return true
    try {
      return await invoke<boolean>("history_get_import_done", { account })
    } catch {
      return true
    }
  },

  async markImportDone(account: string, at: string): Promise<boolean> {
    if (!isTauri()) return false
    try {
      await invoke("history_mark_import_done", { account, at })
      return true
    } catch {
      return false
    }
  },

  async close(account: string): Promise<void> {
    if (!isTauri()) return
    try {
      await invoke("history_close", { account })
    } catch {
      // Ignore on sign-out.
    }
  },
}
