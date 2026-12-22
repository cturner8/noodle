import { describe, expect, it } from "bun:test"
import { act } from "react"
import { testRender } from "@opentui/react/test-utils"
import { NetworkTab } from "../../src/ui/NetworkTab"
import { ThemeProvider } from "../../src/ui/theme"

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
      { width: 99, height: 12 },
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
        [39, 5],
        [139, 30],
      ] as const) {
        await act(async () => view.resize(width, 12))
        expect(await bars()).toEqual(expected(quarter))
      }
      // No room for bars: labels and durations stay.
      await act(async () => view.resize(18, 12))
      expect(await bars()).toEqual([undefined, undefined, undefined])
      expect(view.captureCharFrame()).toMatch(/Wait +50ms/)
    } finally {
      await act(async () => view.renderer.destroy())
    }
  })
})
