import { describe, expect, it } from "vitest"
import { dismissUpdate, isUpdateDismissed, readableNotes } from "../updates"

describe("readableNotes", () => {
  it("turns Markdown into plain lines", () => {
    expect(readableNotes("## New\n- **Feedback** form\n* Updates")).toBe("New\n\u2022 Feedback form\n\u2022 Updates")
  })
  it("falls back when the release has no notes", () => {
    expect(readableNotes("  ")).toBe("Bug fixes and improvements.")
    expect(readableNotes(null)).toBe("Bug fixes and improvements.")
  })
})

describe("update banner dismissal", () => {
  function memoryStore() {
    const map = new Map<string, string>()
    return {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v)
      },
    }
  }

  it("remembers the dismissed version for the session without hiding newer versions", () => {
    const store = memoryStore()
    expect(isUpdateDismissed("0.1.7", store)).toBe(false)
    dismissUpdate("0.1.7", store)
    expect(isUpdateDismissed("0.1.7", store)).toBe(true)
    expect(isUpdateDismissed("0.1.8", store)).toBe(false)
  })

  it("handles missing or throwing storage without crashing", () => {
    expect(isUpdateDismissed("0.1.7", null)).toBe(false)
    const broken = {
      getItem: () => {
        throw new Error("blocked")
      },
      setItem: () => {
        throw new Error("blocked")
      },
    }
    expect(() => dismissUpdate("0.1.7", broken)).not.toThrow()
    expect(isUpdateDismissed("0.1.7", broken)).toBe(false)
  })
})
