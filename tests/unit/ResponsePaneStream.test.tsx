import { describe, expect, it } from "bun:test"
import { extend } from "@opentui/react"
import { KeymapProvider } from "@opentui/keymap/react"
import { createTestKeymap } from "@opentui/keymap/testing"
import { act, useMemo, useRef, useState } from "react"
import { createTestRender } from "../testRender"
import { ThemeProvider } from "../../src/ui/theme"
import { ResponsePane } from "../../src/ui/ResponsePane"
import {
  CodeEditorRenderable,
  CodeEditorScrollBarRenderable,
} from "../../src/ui/editor/CodeEditor"
import type { SendState } from "../../src/ui/sendState"
import type { Request } from "../../src/schema"
import { sseVisualBody } from "../../src/ui/responseVisual"
import {
  ResponseVisualBody,
  type VisualSession,
} from "../../src/ui/ResponseVisualBody"

extend({
  "code-editor": CodeEditorRenderable,
  "code-editor-scrollbar": CodeEditorScrollBarRenderable,
})

const testRender = createTestRender()
const request: Request = {
  id: "stream",
  name: "Stream",
  method: "GET",
  url: "https://example.com/stream",
  headers: {},
  params: [],
  timeout: 0,
}
const sseHeaders = { "content-type": "text/event-stream" }

async function frame(
  state: SendState,
  bodyView: "source" | "visual" = "source",
  width = 100,
  initialTab?: "cookies" | "network" | "headers",
  height = 14,
) {
  const { keymap, cleanup } = createTestKeymap()
  keymap.setData("app.overlay", "none")
  const render = await testRender(
    <KeymapProvider
      keymap={
        keymap as unknown as Parameters<typeof KeymapProvider>[0]["keymap"]
      }
    >
      <ThemeProvider activeIndex={0} previewIndex={null}>
        <ResponsePane
          state={state}
          bodyView={bodyView}
          initialTab={initialTab}
        />
      </ThemeProvider>
    </KeymapProvider>,
    { width, height },
  )
  await render.renderOnce()
  await render.renderOnce()
  await render.renderOnce()
  const text = render.captureCharFrame()
  cleanup()
  return text
}

describe("ResponsePane streaming", () => {
  it("shows connecting before response headers arrive", async () => {
    const text = await frame({ status: "sending", request, network: [] })
    expect(text).toContain("connecting")
    expect(text).toContain("Sending")
  })

  it("renders live text with a streaming indicator", async () => {
    const text = await frame({
      status: "sending",
      request,
      network: [],
      stream: {
        status: 200,
        statusText: "OK",
        headers: { "content-type": "text/plain" },
        bytes: 2048,
        text: "first line\nsecond line",
        truncated: false,
      },
    })
    expect(text).toContain("streaming · 2.0KB")
    expect(text).toContain("second line")
    expect(text).toContain("200 OK")
  })

  it("lists received cookies while the stream is open", async () => {
    const text = await frame(
      {
        status: "sending",
        request,
        network: [],
        stream: {
          status: 200,
          statusText: "OK",
          headers: { "content-type": "text/plain" },
          bytes: 4,
          text: "live",
          truncated: false,
          cookies: [
            {
              name: "session",
              value: "abc",
              expires: null,
              secure: false,
              httpOnly: true,
            },
          ],
        },
      },
      "source",
      100,
      "cookies",
    )
    expect(text).toContain("session")
    expect(text).not.toContain("No cookies")
  })

  it("shows received bytes and headers for a non-text stream", async () => {
    const state: SendState = {
      status: "sending",
      request,
      network: [],
      stream: {
        status: 200,
        statusText: "OK",
        headers: { "content-type": "application/octet-stream" },
        bytes: 10,
        truncated: false,
        sentHeaders: { Host: "example.com" },
      },
    }
    expect(await frame(state)).toContain("Receiving 10B")
    expect(await frame(state, "source", 100, "headers", 16)).toMatch(
      /Received[\s\S]+octet-stream[\s\S]+Sent[\s\S]+Host +example\.com/,
    )
  })

  it("warns when the stream stopped retaining bytes", async () => {
    const text = await frame({
      status: "sending",
      request,
      network: [],
      stream: {
        status: 200,
        statusText: "OK",
        headers: { "content-type": "text/plain" },
        bytes: 70 * 1024 * 1024,
        text: "kept",
        truncated: true,
      },
    })
    expect(text).toContain(
      "Stopped retaining after 64.0MB: 6.0MB of 70.0MB not shown.",
    )
  })

  it("warns when the live preview of an uncapped body stops", async () => {
    const text = await frame({
      status: "sending",
      request,
      network: [],
      stream: {
        status: 200,
        statusText: "OK",
        headers: {
          "content-type": "text/plain",
          "content-length": String(80 * 1024 * 1024),
        },
        bytes: 70 * 1024 * 1024,
        text: "kept",
        truncated: false,
      },
    })
    expect(text).toContain(
      "Stopped retaining after 64.0MB: 6.0MB of 70.0MB not shown.",
    )
    expect(text).toContain("streaming")
  })

  it("names the event limit when it stopped retention", async () => {
    const text = await frame({
      status: "done",
      response: {
        status: 200,
        statusText: "OK",
        headers: sseHeaders,
        body: "data: x\n\n",
        timeMs: 5,
        events: Array.from({ length: 100_000 }, () => ({
          event: "message",
          id: "",
          data: "x",
          timeMs: 1,
        })),
        bodyTruncated: true,
        receivedBytes: 2 * 1024 * 1024,
      },
    })
    expect(text).toContain("Stopped retaining after 100,000 events")
  })

  it("labels closed, cancelled, and failed streams", async () => {
    const response = {
      status: 200,
      statusText: "OK",
      headers: sseHeaders,
      body: "data: x\n\n",
      timeMs: 5,
    }
    expect(await frame({ status: "done", response })).toContain("closed")
    expect(
      await frame({ status: "done", response, cancelled: true }),
    ).toContain("cancelled")
    expect(
      await frame({
        status: "done",
        response: { ...response, headers: { "content-length": "9" } },
      }),
    ).not.toMatch(/closed|cancelled/)
    expect(
      await frame({
        status: "error",
        request,
        error: Object.assign(new Error("connection reset"), {
          network: [{ timeMs: 1, type: "response", message: "200 OK" }],
        }),
      }),
    ).toMatch(/error[\s\S]*connection reset/)
  })

  const compressed: Extract<SendState, { status: "done" }> = {
    status: "done",
    response: {
      status: 200,
      statusText: "OK",
      headers: { "content-type": "text/plain", "content-encoding": "gzip" },
      body: "x".repeat(4300),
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
      transfer: { wireBytes: 1126, decodedBytes: 4300, encoding: "gzip" },
      network: [{ timeMs: 1, type: "request", message: "GET example.com" }],
    },
  }

  it("shows compression in the header and drops it on narrow panes", async () => {
    const header = async (width: number) =>
      (await frame(compressed, "source", width)).split("\n")[0]!
    expect(await header(100)).toContain("gzip 3.8:1 · 1.1KB→4.2KB in 130ms")
    const medium = await header(50)
    expect(medium).toContain("1.1KB→4.2KB in 130ms")
    expect(medium).not.toContain("gzip")
    const narrow = await header(38)
    expect(narrow).toContain("4.2KB in 130ms")
    expect(narrow).not.toContain("→")
  })

  it("omits the ratio when nothing was decoded before cancelling", async () => {
    const text = await frame({
      ...compressed,
      cancelled: true,
      response: {
        ...compressed.response,
        body: "",
        transfer: { wireBytes: 10, decodedBytes: 0, encoding: "gzip" },
      },
    })
    expect(text).toContain("gzip · 10B→0B in 130ms")
  })

  it("summarizes timings and sizes in the Network tab", async () => {
    const text = await frame(compressed, "source", 100, "network", 18)
    expect(text).toContain("Time        130ms · TTFB 85ms")
    expect(text).toContain("302 12ms → 200 73ms")
    expect(text).toContain("Wire 1.1KB · Decoded 4.2KB · gzip 3.8:1")
    expect(text).toContain("GET example.com")
    // Waterfall rows: label, duration, then the bar at its offset on a
    // track that fills the pane. Unmeasured phases have no row.
    expect(text).toMatch(/│ Earlier {5}12ms {5}━{7}─{67} /)
    expect(text).toMatch(/│ DNS {9}5ms {6}─{7}━{3}─{64} /)
    expect(text).toMatch(/│ Connect {5}8ms {6}─{10}━{5}─{59} /)
    expect(text).not.toMatch(/TLS|not available/)
    expect(text).toMatch(/│ Wait {8}60ms {5}─{14}━{34}─{26} /)
    expect(text).toMatch(/│ Download {4}40ms {5}─{48}━{23}─{3} /)
  })

  it("keeps waterfall labels and durations readable in narrow panes", async () => {
    const text = await frame(compressed, "source", 30, "network", 18)
    expect(text).not.toMatch(/TLS|not available/)
    expect(text).toMatch(/│ Wait {8}60ms /)
    expect(text).toMatch(/│ Download {4}40ms /)
  })

  it("lists sent headers below the received ones", async () => {
    const withSent = {
      ...compressed,
      response: {
        ...compressed.response,
        sentHeaders: { Host: "example.com", Authorization: "[REDACTED]" },
      },
    }
    expect(await frame(withSent, "source", 100, "headers", 16)).toMatch(
      /Received[\s\S]+content-type[\s\S]+Sent \(final request\)[\s\S]+Authorization +\[REDACTED\][\s\S]+Host +example\.com/,
    )
    expect(await frame(compressed, "source", 100, "headers", 16)).not.toMatch(
      /Received|Sent/,
    )
    const live = await frame(
      {
        status: "sending",
        request,
        network: [],
        stream: {
          status: 200,
          statusText: "OK",
          headers: { "content-type": "text/plain" },
          bytes: 4,
          text: "live",
          truncated: false,
          sentHeaders: { Host: "example.com" },
        },
      },
      "source",
      100,
      "headers",
      16,
    )
    expect(live).toMatch(/Received[\s\S]+Sent[\s\S]+Host +example\.com/)
  })

  it("drops lower-priority header badges on narrow panes", async () => {
    const state: SendState = {
      status: "done",
      cancelled: true,
      response: {
        status: 200,
        statusText: "OK",
        headers: sseHeaders,
        body: "data: x\n\n",
        timeMs: 5234,
      },
    }
    const wide = (await frame(state)).split("\n")[0]!
    expect(wide).toContain("Response")
    expect(wide).toContain("in 5234ms")
    const narrow = (await frame(state, "source", 30)).split("\n")[0]!
    expect(narrow.startsWith("┌")).toBe(true)
    expect(narrow).toContain("cancelled")
    expect(narrow).toContain("200 OK")
    expect(narrow).not.toContain("Response")
    expect(narrow).not.toContain("5234ms")
  })

  it("shows one Visual row per SSE event while streaming", async () => {
    const text = await frame(
      {
        status: "sending",
        request,
        network: [],
        stream: {
          status: 200,
          statusText: "OK",
          headers: sseHeaders,
          bytes: 40,
          text: "event: tick\nid: 4\ndata: hello\n\n",
          events: [{ event: "tick", id: "4", data: "hello", timeMs: 12 }],
          truncated: false,
        },
      },
      "visual",
    )
    expect(text).toContain("+12ms")
    expect(text).toMatch(/event: tick · id: 4 · data: hello/)
  })
})

describe("live SSE Visual state", () => {
  it("keeps an expanded event open when later events arrive", async () => {
    const { keymap, cleanup } = createTestKeymap()
    keymap.setData("app.overlay", "none")
    const event = (n: number) => ({
      event: "tick",
      id: String(n),
      data: `payload ${n}`,
      timeMs: n * 10,
    })
    const live = (count: number): SendState => ({
      status: "sending",
      request,
      network: [],
      stream: {
        status: 200,
        statusText: "OK",
        headers: sseHeaders,
        bytes: count * 30,
        text: "x",
        events: Array.from({ length: count }, (_, index) => event(index + 1)),
        truncated: false,
      },
    })
    let push!: (state: SendState) => void
    function Harness() {
      const [state, setState] = useState(live(2))
      push = setState
      return <ResponsePane state={state} bodyView="visual" focused />
    }
    const render = await testRender(
      <KeymapProvider
        keymap={
          keymap as unknown as Parameters<typeof KeymapProvider>[0]["keymap"]
        }
      >
        <ThemeProvider activeIndex={0} previewIndex={null}>
          <Harness />
        </ThemeProvider>
      </KeymapProvider>,
      { width: 100, height: 16 },
    )
    await render.renderOnce()
    await act(async () => render.mockMouse.click(10, 4))
    await render.renderOnce()
    await render.renderOnce()
    const expanded = render.captureCharFrame()
    expect(expanded).toMatch(/data\s+payload 1/)
    await act(async () => push(live(3)))
    await render.renderOnce()
    await render.renderOnce()
    const after = render.captureCharFrame()
    expect(after).toMatch(/data\s+payload 1/)
    expect(after).toContain("+30ms")
    // The settled response continues the live one, so expansion survives the close.
    await act(async () =>
      push({
        status: "done",
        response: {
          status: 200,
          statusText: "OK",
          headers: sseHeaders,
          body: "x",
          timeMs: 40,
          events: Array.from({ length: 3 }, (_, index) => event(index + 1)),
        },
      }),
    )
    await render.renderOnce()
    await render.renderOnce()
    expect(render.captureCharFrame()).toMatch(/data\s+payload 1/)
    cleanup()
  })
})

describe("live JSON Visual view", () => {
  it("keeps an expanded node open when more text arrives", async () => {
    const { keymap, cleanup } = createTestKeymap()
    keymap.setData("app.overlay", "none")
    const live = (text: string): SendState => ({
      status: "sending",
      request,
      network: [],
      stream: {
        status: 200,
        statusText: "OK",
        headers: { "content-type": "application/json" },
        bytes: text.length,
        text,
        truncated: false,
      },
    })
    let push!: (state: SendState) => void
    function Harness() {
      const [state, setState] = useState(live('{"user":{"name":"first"}}'))
      push = setState
      return <ResponsePane state={state} bodyView="visual" focused />
    }
    const render = await testRender(
      <KeymapProvider
        keymap={
          keymap as unknown as Parameters<typeof KeymapProvider>[0]["keymap"]
        }
      >
        <ThemeProvider activeIndex={0} previewIndex={null}>
          <Harness />
        </ThemeProvider>
      </KeymapProvider>,
      { width: 100, height: 16 },
    )
    await render.renderOnce()
    await act(async () => render.mockMouse.click(10, 4))
    await render.renderOnce()
    await render.renderOnce()
    const expanded = render.captureCharFrame()
    expect(expanded).toMatch(/name\s+"first"/)
    await act(async () => push(live('{"user":{"name":"first"},"more":1}')))
    await render.renderOnce()
    await render.renderOnce()
    const after = render.captureCharFrame()
    expect(after).toContain("more")
    expect(after).toMatch(/name\s+"first"/)
    cleanup()
  })
})

describe("live SSE Visual session", () => {
  it("restores expansion after the view remounts with newer events", async () => {
    const { keymap, cleanup } = createTestKeymap()
    keymap.setData("app.overlay", "none")
    const event = (n: number) => ({
      event: "tick",
      id: String(n),
      data: `payload ${n}`,
      timeMs: n * 10,
    })
    let setShown!: (shown: boolean) => void
    let setCount!: (count: number) => void
    function Harness() {
      const [shown, show] = useState(true)
      const [count, grow] = useState(2)
      setShown = show
      setCount = grow
      const sessionRef = useMemo(
        () => ({ current: null as VisualSession | null }),
        [],
      )
      const searchRef = useRef(null)
      const parsed = useMemo(
        () =>
          sseVisualBody(
            Array.from({ length: count }, (_, index) => event(index + 1)),
          ),
        [count],
      )
      return shown ? (
        <ResponseVisualBody
          parsed={parsed}
          resetKey="live"
          focused
          searchRef={searchRef}
          sessionRef={sessionRef}
          onSearchFocusChange={() => {}}
        />
      ) : (
        <text>hidden</text>
      )
    }
    const render = await testRender(
      <KeymapProvider
        keymap={
          keymap as unknown as Parameters<typeof KeymapProvider>[0]["keymap"]
        }
      >
        <ThemeProvider activeIndex={0} previewIndex={null}>
          <Harness />
        </ThemeProvider>
      </KeymapProvider>,
      { width: 100, height: 16 },
    )
    await render.renderOnce()
    const before = render.captureCharFrame()
    const row = before.split("\n").findIndex((line) => line.includes("+10ms"))
    await act(async () => render.mockMouse.click(10, row))
    await render.renderOnce()
    await render.renderOnce()
    expect(render.captureCharFrame()).toMatch(/data\s+payload 1/)
    await act(async () => setShown(false))
    await act(async () => setCount(3))
    await act(async () => setShown(true))
    await render.renderOnce()
    await render.renderOnce()
    const after = render.captureCharFrame()
    expect(after).toContain("+30ms")
    expect(after).toMatch(/data\s+payload 1/)
    cleanup()
  })
})

describe("sseVisualBody", () => {
  it("builds labelled records and an empty state", () => {
    expect(sseVisualBody([])).toEqual({ kind: "empty", message: "(no events)" })
    const parsed = sseVisualBody([
      { event: "message", id: "", data: "a\nb" },
      { event: "tick", id: "2", data: "c", timeMs: 3.6 },
    ])
    if (parsed.kind !== "success") throw new Error("expected success")
    expect(parsed.root.children.map((child) => child.label)).toEqual([
      "#1",
      "+4ms",
    ])
    expect(
      parsed.root.children[0]!.children.map((child) => [
        child.label,
        child.value,
      ]),
    ).toEqual([
      ["event", "message"],
      ["id", ""],
      ["data", "a\nb"],
    ])
  })

  it("shows a retry value when the event has one", () => {
    const parsed = sseVisualBody([
      { event: "message", id: "", data: "a", retry: 5000 },
    ])
    if (parsed.kind !== "success") throw new Error("expected success")
    expect(parsed.root.children[0]!.children.at(-1)).toMatchObject({
      label: "retry",
      value: "5000",
    })
  })
})
