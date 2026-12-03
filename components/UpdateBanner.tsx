"use client"

import { useState } from "react"
import type { AvailableUpdate } from "@/lib/updates/updates"

/**
 * Slim yellow notification bar at the top of the Buddy List when a newer signed
 * Buzz build is available (docs/adr/0014). Dismissible for the current session.
 */
export function UpdateBanner({
  update,
  onDismiss,
}: {
  update: AvailableUpdate
  onDismiss: () => void
}) {
  const [installing, setInstalling] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)
  const [showNotes, setShowNotes] = useState(false)
  const [failed, setFailed] = useState(false)

  async function install() {
    setInstalling(true)
    setFailed(false)
    setProgress(0)
    try {
      await update.install(setProgress)
    } catch {
      setInstalling(false)
      setFailed(true)
    }
  }

  return (
    <section
      aria-label={`Buzz ${update.version} update available`}
      role="status"
      aria-live="polite"
      className="ym-notice"
    >
      <div className="flex items-center justify-between gap-1">
        <span className="font-bold">Buzz {update.version} is available</span>
        {!installing ? (
          <button
            type="button"
            aria-label="Dismiss update notice"
            onClick={onDismiss}
            className="cursor-pointer border-0 bg-transparent px-1 text-xs leading-none"
            style={{ color: "inherit" }}
          >
            &times;
          </button>
        ) : null}
      </div>
      {showNotes ? <p className="m-0 mt-1 whitespace-pre-wrap text-xs">{update.notes}</p> : null}
      <div className="mt-1 flex flex-wrap items-center gap-1">
        <button type="button" className="ym-button" disabled={installing} onClick={() => void install()}>
          {installing
            ? typeof progress === "number"
              ? `Downloading ${progress}%`
              : "Downloading..."
            : "Update & Restart"}
        </button>
        {!installing ? (
          <button
            type="button"
            className="ym-button"
            aria-expanded={showNotes}
            onClick={() => setShowNotes((v) => !v)}
          >
            {showNotes ? "Hide notes" : "What's new"}
          </button>
        ) : null}
      </div>
      {failed ? (
        <p role="alert" className="m-0 mt-1 text-xs" style={{ color: "var(--buzz-red)" }}>
          Couldn&apos;t install the update. Try again or use Preferences &gt; Updates.
        </p>
      ) : null}
    </section>
  )
}
