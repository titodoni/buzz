import { uploadAvatar } from "./api"
import { checkAvatar } from "../validation/profile"

const KEY_PREFIX = "buzz.pendingAvatar."

interface StoredAvatar {
  name: string
  type: string
  base64: string
}

function keyFor(userId: string): string {
  return `${KEY_PREFIX}${userId}`
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ""
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64)
  const buf = new ArrayBuffer(binary.length)
  const bytes = new Uint8Array(buf)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

/**
 * Stores a sign-up avatar locally when email confirmation delays the first
 * authenticated session, so it can be uploaded as soon as the user signs in.
 */
export async function savePendingAvatar(userId: string, file: File): Promise<void> {
  const check = checkAvatar(file)
  if (!check.ok) return
  try {
    const bytes = new Uint8Array(await file.arrayBuffer())
    const payload: StoredAvatar = {
      name: file.name,
      type: file.type,
      base64: bytesToBase64(bytes),
    }
    window.localStorage.setItem(keyFor(userId), JSON.stringify(payload))
  } catch {
    // Storage unavailable or quota exceeded; user can still set it in Profile later.
  }
}

export function clearPendingAvatar(userId: string): void {
  try {
    window.localStorage.removeItem(keyFor(userId))
  } catch {
    // Ignore storage errors.
  }
}

export function loadPendingAvatar(userId: string): File | null {
  try {
    const raw = window.localStorage.getItem(keyFor(userId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredAvatar>
    if (!parsed || typeof parsed.base64 !== "string" || typeof parsed.type !== "string") {
      clearPendingAvatar(userId)
      return null
    }
    const bytes = base64ToBytes(parsed.base64)
    return new File([bytes], parsed.name || "avatar", { type: parsed.type })
  } catch {
    clearPendingAvatar(userId)
    return null
  }
}

/** Uploads any pending sign-up avatar for `userId` and clears it once uploaded. */
export async function flushPendingAvatar(userId: string): Promise<boolean> {
  const file = loadPendingAvatar(userId)
  if (!file) return false
  const check = checkAvatar(file)
  if (!check.ok) {
    clearPendingAvatar(userId)
    return false
  }
  const res = await uploadAvatar(userId, file)
  if (!res.ok) return false
  clearPendingAvatar(userId)
  return true
}
