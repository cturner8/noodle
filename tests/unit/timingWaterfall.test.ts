import { describe, expect, it } from "bun:test"
import {
  formatConnectionPhases,
  formatPhase,
  timingWaterfall,
} from "../../src/ui/format"

describe("timingWaterfall", () => {
  it("lays the final exchange's phases on one time axis", () => {
    const rows = timingWaterfall(
      {
        timeMs: 130,
        timings: {
          ttfbMs: 85,
          downloadMs: 40,
          dnsMs: 5,
          connectMs: 8,
          legs: [
            { status: 302, ttfbMs: 12 },
            { status: 200, ttfbMs: 73, dnsMs: 5, connectMs: 8 },
          ],
        },
      },
      24,
    )
    expect(rows).toEqual([
      { label: "Earlier", ms: 12, offset: 0, width: 2 },
      { label: "DNS", ms: 5, offset: 2, width: 1 },
      { label: "Connect", ms: 8, offset: 3, width: 1 },
      { label: "TLS", offset: 0, width: 0 },
      { label: "Wait", ms: 60, offset: 5, width: 11 },
      { label: "Download", ms: 40, offset: 16, width: 7 },
    ])
  })

  it("keeps tiny phases visible inside the track", () => {
    const rows = timingWaterfall(
      {
        timeMs: 1000,
        timings: { ttfbMs: 999.9, downloadMs: 0.1, tlsMs: 0.2 },
      },
      10,
    )
    for (const row of rows.filter((row) => row.ms !== undefined)) {
      expect(row.width).toBeGreaterThanOrEqual(1)
      expect(row.offset + row.width).toBeLessThanOrEqual(10)
    }
    expect(rows.map((row) => row.label)).toEqual([
      "DNS",
      "Connect",
      "TLS",
      "Wait",
      "Download",
    ])
  })

  it("treats invalid stored values as unmeasured", () => {
    const rows = timingWaterfall(
      {
        timeMs: 10,
        timings: { ttfbMs: 10, downloadMs: Number.NaN, dnsMs: -50 },
      },
      24,
    )
    expect(rows.find((row) => row.label === "DNS")?.ms).toBeUndefined()
    expect(rows.find((row) => row.label === "Download")?.ms).toBeUndefined()
    for (const row of rows) {
      expect(row.offset).toBeGreaterThanOrEqual(0)
      expect(row.offset + row.width).toBeLessThanOrEqual(24)
    }
  })

  it("returns nothing without timings", () => {
    expect(timingWaterfall({ timeMs: 10 }, 24)).toEqual([])
  })
})

describe("formatPhase", () => {
  it("never shows an unmeasured or tiny phase as 0", () => {
    expect(formatPhase(undefined)).toBe("not available")
    expect(formatPhase(0.04)).toBe("<0.1ms")
    expect(formatPhase(0.23)).toBe("0.2ms")
    expect(formatPhase(3)).toBe("3ms")
    expect(formatPhase(9.96)).toBe("10ms")
    expect(formatPhase(12.4)).toBe("12ms")
    expect(
      formatConnectionPhases({ ttfbMs: 1, downloadMs: 1, connectMs: 3 }),
    ).toBe("DNS not available · Connect 3ms · TLS not available · Download 1ms")
  })
})
