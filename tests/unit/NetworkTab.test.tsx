import { describe, expect, it } from "bun:test"
import { RGBA } from "@opentui/core"
import { act } from "react"
import { testRender } from "@opentui/react/test-utils"
import type { NetworkEvent } from "../../src/schema"
import { NetworkTab } from "../../src/ui/NetworkTab"
import { ThemeProvider } from "../../src/ui/theme"
import { THEMES } from "../../src/ui/theme-data"
import { tlsForUrl } from "../../src/tls"

describe("NetworkTab waterfall", () => {
  it("fits the bars to the panel width and follows resizes", async () => {
    const view = await testRender(
      <ThemeProvider activeIndex={0} previewIndex={null}>
        <NetworkTab
          events={[{ timeMs: 0, type: "proxy", message: "Proxy: off" }]}
          response={{
            timeMs: 100,
            timings: { ttfbMs: 75, downloadMs: 25, connectMs: 25 },
          }}
        />
      </ThemeProvider>,
      { width: 102, height: 12 },
    )
    const bars = async () => {
      // Layout reports the new size, then React redraws the bars with it.
      for (let i = 0; i < 3; i++) await act(async () => view.renderOnce())
      const text = view.captureCharFrame()
      return ["Connect", "Wait", "Download"].map(
        (label) =>
          text
            .split("\n")
            .find((line) => line.startsWith(label))!
            .match(/[━─]+/)?.[0],
      )
    }
    const expected = (quarter: number) => [
      "━".repeat(quarter) + "─".repeat(quarter * 3),
      "─".repeat(quarter) + "━".repeat(quarter * 2) + "─".repeat(quarter),
      "─".repeat(quarter * 3) + "━".repeat(quarter),
    ]
    try {
      expect(await bars()).toEqual(expected(20))
      for (const [width, quarter] of [
        [42, 5],
        [142, 30],
      ] as const) {
        await act(async () => view.resize(width, 12))
        expect(await bars()).toEqual(expected(quarter))
      }
      // No room for bars: labels and durations stay.
      await act(async () => view.resize(21, 12))
      expect(await bars()).toEqual([undefined, undefined, undefined])
      expect(view.captureCharFrame()).toMatch(/Wait +50ms/)
    } finally {
      await act(async () => view.renderer.destroy())
    }
  })
})

describe("NetworkTab layout", () => {
  it("separates the waterfall, aligns columns, and warns about disabled TLS checks", async () => {
    const { messages } = await tlsForUrl(
      { tls: { verify: false } },
      "https://localhost",
      undefined,
    )
    const view = await testRender(
      <ThemeProvider activeIndex={0} previewIndex={null}>
        <NetworkTab
          events={[
            { timeMs: 0, type: "tls", message: messages[0]! },
            {
              timeMs: 14,
              type: "tls",
              message: "TLS custom CA bundle enabled",
            },
          ]}
          response={{
            timeMs: 15,
            timings: { ttfbMs: 14, downloadMs: 0.4, connectMs: 0.9, tlsMs: 3 },
            transfer: { wireBytes: 240, decodedBytes: 240 },
          }}
        />
      </ThemeProvider>,
      { width: 60, height: 14 },
    )
    try {
      for (let i = 0; i < 3; i++) await act(async () => view.renderOnce())
      const lines = view
        .captureCharFrame()
        .split("\n")
        .map((line) => line.replace(/ *[━─]+ *$/, "").trimEnd())
      expect(lines.slice(0, 10)).toEqual([
        "Time        15ms · TTFB 14ms",
        "Size        240B · not compressed",
        "",
        "Connect     0.9ms",
        "TLS         3ms",
        "Wait        10ms",
        "Download    0.4ms",
        "",
        "0ms         TLS verification disabled by request",
        "14ms        TLS custom CA bundle enabled",
      ])
      const spans = view.captureSpans().lines.flatMap((line) => line.spans)
      const color = (text: string) =>
        spans.find((span) => span.text.includes(text))!.fg.toInts()
      const hex = (value: string) => RGBA.fromHex(value).toInts()
      const theme = THEMES[0]!
      expect(color("verification disabled")).toEqual(hex(theme.warning))
      expect(color("not compressed")).toEqual(hex(theme.textMuted))
      expect(color("custom CA")).toEqual(hex(theme.textMuted))
      // Neighboring bars never share a color, even when a phase is missing.
      expect(
        spans
          .filter((span) => span.text.includes("━"))
          .map((span) => span.fg.toInts()),
      ).toEqual([theme.info, theme.success, theme.info, theme.success].map(hex))
    } finally {
      await act(async () => view.renderer.destroy())
    }
  })

  it("renders damaged history entries and very long durations", async () => {
    const view = await testRender(
      <ThemeProvider activeIndex={0} previewIndex={null}>
        <NetworkTab
          events={[{ timeMs: 0, type: "proxy" } as NetworkEvent]}
          response={{
            timeMs: Number.NaN,
            timings: {
              connectMs: 3,
              ttfbMs: "85" as unknown as number,
              downloadMs: 1_234_567,
            },
          }}
        />
      </ThemeProvider>,
      { width: 60, height: 12 },
    )
    try {
      for (let i = 0; i < 3; i++) await act(async () => view.renderOnce())
      const text = view.captureCharFrame()
      expect(text).toContain("Time        not available · TTFB not available")
      expect(text).toMatch(/Download {4}1234567ms ━/)
      const starts = text
        .split("\n")
        .map((line) => line.search(/[━─]/))
        .filter((start) => start >= 0)
      expect(starts.length).toBeGreaterThan(1)
      expect(new Set(starts).size).toBe(1)
      expect(text).toMatch(/^0ms/m)
    } finally {
      await act(async () => view.renderer.destroy())
    }
  })

  it("uses bar colors that differ in every theme", () => {
    for (const theme of THEMES)
      expect(theme.info.toLowerCase(), theme.name).not.toBe(
        theme.success.toLowerCase(),
      )
  })
})
