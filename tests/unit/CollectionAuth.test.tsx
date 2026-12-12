import { describe, expect, it } from "bun:test"
import { KeymapProvider } from "@opentui/keymap/react"
import { act, useState } from "react"
import { createTestRender } from "../testRender"
import type { Auth } from "../../src/schema"
import { ThemeProvider } from "../../src/ui/theme"
import { CollectionAuth } from "../../src/ui/settings/CollectionAuth"
import { setupKeymap } from "./_helpers"

const testRender = createTestRender()

describe("CollectionAuth", () => {
  it("selects an auth type and edits its fields from the keyboard", async () => {
    const { keymap, host, cleanup } = setupKeymap()
    const changes: (Auth | undefined)[] = []
    let exits = 0
    function Harness() {
      const [auth, setAuth] = useState<Auth | undefined>()
      return (
        <CollectionAuth
          auth={auth}
          focused
          onExit={() => exits++}
          onFocus={() => {}}
          onChange={(next) => {
            changes.push(next)
            setAuth(next)
            return true
          }}
        />
      )
    }
    const { renderOnce, captureCharFrame, mockInput } = await testRender(
      <KeymapProvider keymap={keymap}>
        <ThemeProvider activeIndex={0} previewIndex={null}>
          <Harness />
        </ThemeProvider>
      </KeymapProvider>,
      { width: 90, height: 24 },
    )
    await renderOnce()
    expect(captureCharFrame()).toContain("None")
    expect(captureCharFrame()).not.toContain("Inherit")

    await act(async () => host.press("return"))
    await act(async () => host.press("down"))
    await act(async () => host.press("return"))
    await renderOnce()
    expect(changes).toEqual([{ type: "bearer", token: "" }])

    await act(async () => host.press("down"))
    await act(async () => host.press("return"))
    await act(async () => mockInput.typeText("$TOKEN"))
    await act(async () => host.press("return"))
    await renderOnce()
    expect(changes.at(-1)).toEqual({ type: "bearer", token: "$TOKEN" })

    await act(async () => host.press("return"))
    await act(async () => mockInput.typeText("X"))
    await act(async () => host.press("escape"))
    await renderOnce()
    expect(changes.at(-1)).toEqual({ type: "bearer", token: "$TOKEN" })

    await act(async () => host.press("return"))
    await act(async () => mockInput.typeText("2"))
    await act(async () => host.press("tab"))
    await renderOnce()
    expect(changes.at(-1)).toEqual({ type: "bearer", token: "2$TOKEN" })
    expect(exits).toBe(1)
    cleanup()
  })

  it("saves the open field when focus leaves or the editor unmounts", async () => {
    const { keymap, host, cleanup } = setupKeymap()
    const changes: (Auth | undefined)[] = []
    let setFocused: (focused: boolean) => void = () => {}
    let setShown: (shown: boolean) => void = () => {}
    function Harness() {
      const [auth, setAuth] = useState<Auth | undefined>({
        type: "bearer",
        token: "",
      })
      const [focused, setFocusedState] = useState(true)
      const [shown, setShownState] = useState(true)
      setFocused = setFocusedState
      setShown = setShownState
      if (!shown) return null
      return (
        <CollectionAuth
          auth={auth}
          focused={focused}
          onExit={() => {}}
          onFocus={() => {}}
          onChange={(next) => {
            changes.push(next)
            setAuth(next)
            return true
          }}
        />
      )
    }
    const { renderOnce, mockInput } = await testRender(
      <KeymapProvider keymap={keymap}>
        <ThemeProvider activeIndex={0} previewIndex={null}>
          <Harness />
        </ThemeProvider>
      </KeymapProvider>,
      { width: 90, height: 24 },
    )
    await renderOnce()
    await act(async () => host.press("down"))
    await act(async () => host.press("return"))
    await act(async () => mockInput.typeText("A"))
    await act(async () => setFocused(false))
    await renderOnce()
    expect(changes).toEqual([{ type: "bearer", token: "A" }])

    await act(async () => setFocused(true))
    await act(async () => host.press("return"))
    await act(async () => mockInput.typeText("B"))
    await act(async () => setShown(false))
    await renderOnce()
    expect(changes.at(-1)).toEqual({ type: "bearer", token: "BA" })
    cleanup()
  })
})
