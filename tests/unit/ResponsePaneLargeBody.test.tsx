import { describe, expect, it } from "bun:test"
import { extend } from "@opentui/react"
import { KeymapProvider } from "@opentui/keymap/react"
import { createTestKeymap } from "@opentui/keymap/testing"
import { act, createRef, useState } from "react"
import { createTestRender, waitForHookState } from "../testRender"
import { bindingDefaults, displayKey } from "../../src/ui/keybind"
import { ThemeProvider } from "../../src/ui/theme"
import { ResponsePane } from "../../src/ui/ResponsePane"
import {
  CodeEditorRenderable,
  CodeEditorScrollBarRenderable,
} from "../../src/ui/editor/CodeEditor"
import type { SendState } from "../../src/ui/sendState"
import type { Response } from "../../src/schema"
import type { ResponseQueryController } from "../../src/ui/responseQuery"
import { LARGE_VALUE_LIMIT } from "../../src/ui/largeValue"
import { ResponseFileContext } from "../../src/ui/responseFileContext"

extend({
  "code-editor": CodeEditorRenderable,
  "code-editor-scrollbar": CodeEditorScrollBarRenderable,
})

const testRender = createTestRender()

function done(body: string, headers: Record<string, string>): SendState {
  return {
    status: "done",
    response: {
      status: 200,
      statusText: "OK",
      headers,
      body,
      bodyKind: "text",
      timeMs: 3,
    },
  }
}

async function frame(
  state: SendState,
  options: {
    bodyView?: "source" | "visual"
    width?: number
    focused?: boolean
    queryRef?: { current: ResponseQueryController | null }
    copyRef?: { current: string | null }
    fileActions?: Parameters<typeof ResponseFileContext.Provider>[0]["value"]
  } = {},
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
        <ResponseFileContext.Provider value={options.fileActions ?? null}>
          <ResponsePane
            state={state}
            bodyView={options.bodyView ?? "source"}
            focused={options.focused ?? false}
            responseKey="r"
            responseQueryRef={options.queryRef}
            responseBodyForCopyRef={options.copyRef}
          />
        </ResponseFileContext.Provider>
      </ThemeProvider>
    </KeymapProvider>,
    { width: options.width ?? 140, height: 16 },
  )
  await render.renderOnce()
  await render.renderOnce()
  await render.renderOnce()
  return { render, text: render.captureCharFrame(), cleanup }
}

const big = "AB+/".repeat(LARGE_VALUE_LIMIT / 4 + 1)
const json = { "content-type": "application/json" }

describe("ResponsePane large values", () => {
  it("shows placeholders while copy keeps the original body", async () => {
    const body = JSON.stringify({ file: big, name: "kept" })
    const copyRef = { current: null as string | null }
    const { text, cleanup } = await frame(done(body, json), { copyRef })
    cleanup()
    expect(text).toContain('"file": "<base64 · 64.0KB>"')
    expect(text).toContain('"name": "kept"')
    expect(text).toContain("1 large value (64.0KB) shown as placeholder")
    expect(text).not.toContain("AB+/AB+/AB+/")
    expect(copyRef.current).toBe(body)
  })

  it("expands, then hides, the value on the cursor line with Enter", async () => {
    const queryRef = createRef<ResponseQueryController>() as {
      current: ResponseQueryController | null
    }
    const body = JSON.stringify(big)
    const { render, text, cleanup } = await frame(done(body, json), {
      focused: true,
      queryRef,
    })
    expect(text).toContain('"<base64 · 64.0KB>"')
    expect(queryRef.current?.largeValue?.()?.value).toBe(big)
    await act(async () => {
      render.mockInput.pressEnter()
      await render.renderOnce()
    })
    await render.renderOnce()
    expect(render.captureCharFrame()).toContain("AB+/AB+/AB+/")
    await act(async () => {
      render.mockInput.pressEnter()
      await render.renderOnce()
    })
    await render.renderOnce()
    expect(render.captureCharFrame()).toContain('"<base64 · 64.0KB>"')
    cleanup()
  })

  it("keeps the cursor on a multi-line body's value line after Enter", async () => {
    const fields = Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => [`k${index}`, index]),
    )
    const body = JSON.stringify({ ...fields, file: big }, null, 2)
    const { render, cleanup } = await frame(done(body, json), {
      focused: true,
    })
    const editor = render.renderer.root.findDescendantById(
      "response-body-editor",
    ) as CodeEditorRenderable
    for (let line = 0; line < 31; line++)
      await act(async () => {
        render.mockInput.pressArrow("down")
        await render.renderOnce()
      })
    expect(editor.logicalCursor.row).toBe(31)
    const scrollY = editor.scrollY
    await act(async () => {
      render.mockInput.pressEnter()
      await render.renderOnce()
    })
    await render.renderOnce()
    expect(editor.plainText).toContain(big)
    expect(editor.logicalCursor.row).toBe(31)
    expect(editor.scrollY).toBe(scrollY)
    // Enter on the same line hides the value again.
    await act(async () => {
      render.mockInput.pressEnter()
      await render.renderOnce()
    })
    expect(editor.plainText).not.toContain(big)
    cleanup()
  })

  it("keeps the cursor on the chosen copy of a repeated value", async () => {
    const body = JSON.stringify({ a: big, b: big }, null, 2)
    const { render, cleanup } = await frame(done(body, json), {
      focused: true,
    })
    const editor = render.renderer.root.findDescendantById(
      "response-body-editor",
    ) as CodeEditorRenderable
    for (let line = 0; line < 2; line++)
      await act(async () => {
        render.mockInput.pressArrow("down")
        await render.renderOnce()
      })
    await act(async () => {
      render.mockInput.pressEnter()
      await render.renderOnce()
    })
    await render.renderOnce()
    expect(editor.plainText).toContain(big)
    expect(editor.logicalCursor.row).toBe(2)
    cleanup()
  })

  it("copies selected text with the original values", async () => {
    const body = JSON.stringify({ file: big, name: "kept" }, null, 2)
    const { render, cleanup } = await frame(done(body, json), {
      focused: true,
    })
    const editor = render.renderer.root.findDescendantById(
      "response-body-editor",
    ) as CodeEditorRenderable
    await act(async () => {
      editor.selectAll()
      await render.renderOnce()
    })
    expect(editor.getSelectedText()).toBe(body)
    cleanup()
  })

  it("collapses expanded values when the same request is sent again", async () => {
    const body = JSON.stringify(big)
    const keymap = createTestKeymap()
    keymap.keymap.setData("app.overlay", "none")
    let setState: (state: SendState) => void = () => {}
    function Harness() {
      const [state, update] = useState<SendState>(done(body, json))
      setState = update
      return <ResponsePane state={state} focused responseKey="r" />
    }
    const render = await testRender(
      <KeymapProvider
        keymap={
          keymap.keymap as unknown as Parameters<
            typeof KeymapProvider
          >[0]["keymap"]
        }
      >
        <ThemeProvider activeIndex={0} previewIndex={null}>
          <Harness />
        </ThemeProvider>
      </KeymapProvider>,
      { width: 140, height: 16 },
    )
    await render.renderOnce()
    await render.renderOnce()
    await render.renderOnce()
    await act(async () => {
      render.mockInput.pressEnter()
      await render.renderOnce()
    })
    await render.renderOnce()
    expect(render.captureCharFrame()).toContain("AB+/AB+/AB+/")
    await act(async () => {
      setState({
        status: "sending",
        request: {
          id: "r",
          name: "R",
          method: "GET",
          url: "http://x",
          headers: {},
          params: [],
          timeout: 0,
        },
        network: [],
      })
      await render.renderOnce()
    })
    await act(async () => {
      setState(done(body, json))
      await render.renderOnce()
    })
    await render.renderOnce()
    expect(render.captureCharFrame()).toContain('"<base64 · 64.0KB>"')
    keymap.cleanup()
  })

  it("does not render a body over the guard on Ctrl+Alt+V", async () => {
    const body = "x".repeat(5 * 1024 * 1024 + 1)
    const { render, cleanup } = await frame(
      done(body, { "content-type": "text/plain" }),
      { focused: true, width: 200 },
    )
    await act(async () => {
      render.mockInput.pressKey("v", { ctrl: true, meta: true })
      await render.renderOnce()
    })
    expect(render.captureCharFrame()).toContain("over the 5.0MB render limit")
    cleanup()
  })

  it("leaves non-JSON text unchanged", async () => {
    const body = `"${big}"`
    const { text, cleanup } = await frame(
      done(body, { "content-type": "text/plain" }),
    )
    cleanup()
    expect(text).toContain("AB+/AB+/AB+/")
    expect(text).not.toContain("large value")
  })

  it("explains Visual placeholders for JSON sent as plain text", async () => {
    const { text, cleanup } = await frame(
      done(JSON.stringify({ file: big }), { "content-type": "text/plain" }),
      { bodyView: "visual" },
    )
    cleanup()
    expect(text).toContain("<base64 · 64.0KB>")
    expect(text).toContain("1 large value (64.0KB) shown as placeholder")
  })

  it("shows placeholders in Visual rows", async () => {
    const { text, cleanup } = await frame(
      done(JSON.stringify({ file: big }), json),
      { bodyView: "visual" },
    )
    cleanup()
    expect(text).toContain("<base64 · 64.0KB>")
    expect(text).toContain("On its row, Enter expands")
  })
})

describe("ResponsePane NDJSON", () => {
  const ndjson = { "content-type": "application/x-ndjson" }
  const body = '{"id":1,"name":"a"}\nnot json\n{"id":3,"name":"c"}\n'

  it("shows one row per line and marks invalid lines in Visual", async () => {
    const { text, cleanup } = await frame(done(body, ndjson), {
      bodyView: "visual",
    })
    cleanup()
    expect(text).toContain("line 1")
    expect(text).toContain("INVALID")
    expect(text).toContain("line 3")
    expect(text).toContain("1 invalid NDJSON line (first: line 2)")
  })

  it("does not call the partial last line of a cut-off body invalid", async () => {
    const state = done('{"id":1}\n{"id":2', ndjson)
    if (state.status === "done") {
      state.response.bodyTruncated = true
      state.response.receivedBytes = 1024
    }
    const { text, cleanup } = await frame(state, { bodyView: "visual" })
    cleanup()
    expect(text).toContain("line 1")
    expect(text).not.toContain("INVALID")
    expect(text).not.toContain("invalid NDJSON")
  })

  it("filters NDJSON over the render guard without rendering it", async () => {
    const line = `{"id":1,"pad":"${"p".repeat(1000)}"}\n`
    const large = line.repeat(Math.ceil((5 * 1024 * 1024) / line.length) + 1)
    const queryRef = { current: null as ResponseQueryController | null }
    const { render, cleanup } = await frame(done(large, ndjson), {
      focused: true,
      queryRef,
      width: 200,
    })
    await act(async () => {
      queryRef.current?.open()
      await render.renderOnce()
    })
    await act(async () => {
      await render.mockInput.typeText("$[0].id")
      await render.renderOnce()
    })
    await waitForHookState(render, () =>
      render.captureCharFrame().includes("1 match"),
    )
    // The small result is shown in place of the render-guard notice.
    await render.renderOnce()
    expect(render.captureCharFrame()).not.toContain("none of it is shown")
    cleanup()
  })

  it("explains placeholders in a filter result over the render guard", async () => {
    const large = JSON.stringify(Array.from({ length: 90 }, () => ({ big })))
    const queryRef = { current: null as ResponseQueryController | null }
    const { render, cleanup } = await frame(done(large, json), {
      focused: true,
      queryRef,
      width: 200,
    })
    await act(async () => {
      queryRef.current?.open()
      await render.renderOnce()
    })
    await act(async () => {
      await render.mockInput.typeText("$[0]")
      await render.renderOnce()
    })
    await waitForHookState(render, () =>
      render.captureCharFrame().includes("1 large value"),
    )
    expect(render.captureCharFrame()).not.toContain("none of it is shown")
    cleanup()
  })

  it("keeps one value per line in Source and filters valid lines", async () => {
    const queryRef = { current: null as ResponseQueryController | null }
    const copyRef = { current: null as string | null }
    const { render, text, cleanup } = await frame(done(body, ndjson), {
      focused: true,
      queryRef,
      copyRef,
    })
    expect(text).toContain('{"id":1,"name":"a"}')
    expect(text).toContain("m shows each error in Visual")
    await act(async () => {
      queryRef.current?.open()
      await render.renderOnce()
    })
    await act(async () => {
      await render.mockInput.typeText("$[*].id")
      await render.renderOnce()
    })
    // The filter settles after a short debounce.
    await waitForHookState(render, () =>
      render.captureCharFrame().includes("2 matches"),
    )
    expect(JSON.parse(copyRef.current!)).toEqual([1, 3])
    cleanup()
  })
})

describe("ResponsePane truncation marks", () => {
  it("says how much the render guard hides and how to see it", async () => {
    const body = "x".repeat(5 * 1024 * 1024 + 1)
    const { text, cleanup } = await frame(
      done(body, { "content-type": "text/plain" }),
      { width: 200 },
    )
    cleanup()
    expect(text).toContain(
      `Body is 5.0MB, over the 5.0MB render limit, so none of it is shown. Press v to render it or ${displayKey(bindingDefaults().response_copy_body)} to copy it.`,
    )
  })

  it("says how much the retention cap hides and how to get it", async () => {
    const state = done("partial", { "content-type": "text/plain" })
    if (state.status === "done") {
      state.response.bodyTruncated = true
      state.response.receivedBytes = 3 * 1024 * 1024
    }
    const { text, cleanup } = await frame(state, { width: 200 })
    cleanup()
    expect(text).toContain("Stopped retaining after 7B: 3.0MB of 3.0MB")
    expect(text).toContain("noodle request run --output")
  })
})

describe("ResponsePane binary actions", () => {
  it("offers base64 and metadata copy next to Save", async () => {
    const response: Response = {
      status: 200,
      statusText: "OK",
      headers: { "content-type": "application/octet-stream" },
      body: "",
      bodyKind: "binary",
      timeMs: 1,
    }
    Object.defineProperty(response, "bodyBytes", {
      value: new Uint8Array([1, 2, 3]),
    })
    let copied = ""
    const { render, text, cleanup } = await frame(
      { status: "done", response },
      {
        width: 160,
        fileActions: {
          save: () => true,
          open: () => true,
          copyBase64: () => {
            copied = "base64"
            return true
          },
          copyMetadata: () => true,
        },
      },
    )
    expect(text).toContain("Copy base64")
    expect(text).toContain("Copy metadata")
    const lines = text.split("\n")
    const row = lines.findIndex((line) => line.includes("Copy base64"))
    await act(async () => {
      await render.mockMouse.click(lines[row]!.indexOf("Copy base64") + 2, row)
      await render.renderOnce()
    })
    expect(copied).toBe("base64")
    cleanup()
  })
})
