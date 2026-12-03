import { describe, expect, it } from "vitest"
import { readableNotes } from "../updates"

describe("readableNotes", () => {
  it("turns Markdown into plain lines", () => {
    expect(readableNotes("## New\n- **Feedback** form\n* Updates")).toBe("New\n\u2022 Feedback form\n\u2022 Updates")
  })
  it("falls back when the release has no notes", () => {
    expect(readableNotes("  ")).toBe("Bug fixes and improvements.")
    expect(readableNotes(null)).toBe("Bug fixes and improvements.")
  })
})
