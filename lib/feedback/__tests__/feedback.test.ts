import { describe, expect, it } from "vitest"
import { cleanMessage, FEEDBACK_MAX, platformName } from "../feedback"

describe("feedback", () => {
  it("trims and rejects empty or oversized text", () => {
    expect(cleanMessage("  hi  ")).toBe("hi")
    expect(cleanMessage("   ")).toBeNull()
    expect(cleanMessage("x".repeat(FEEDBACK_MAX))).not.toBeNull()
    expect(cleanMessage("x".repeat(FEEDBACK_MAX + 1))).toBeNull()
  })
  it("names the system", () => {
    expect(platformName("Mozilla/5.0 (Windows NT 10.0; Win64)")).toBe("Windows")
    expect(platformName("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)")).toBe("macOS")
    expect(platformName("Mozilla/5.0 (X11; Linux x86_64)")).toBe("Linux")
    expect(platformName("")).toBe("Unknown")
  })
})
