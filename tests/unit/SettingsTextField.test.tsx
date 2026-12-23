import { describe, expect, it } from "bun:test"
import { act, useState } from "react"
import { KeymapProvider } from "@opentui/keymap/react"
import { createTestRender } from "../testRender"
import { ScriptAuthoringContext } from "../../src/ui/editor/ScriptEditor"
import { SettingsTextField } from "../../src/ui/settings/SettingsTextField"
import { ThemeProvider } from "../../src/ui/theme"
import { setupKeymap } from "./_helpers"

const testRender = createTestRender()

describe("SettingsTextField", () => {
  it("commits a dirty draft when directly unmounted", async () => {
    const { keymap, host, cleanup } = setupKeymap()
    const commits: string[] = []
    let hide = () => {}

    function Harness() {
      const [visible, setVisible] = useState(true)
      hide = () => setVisible(false)
      return visible ? (
        <SettingsTextField
          title="Token"
          secret
          active
          placeholder="secret"
          onFocus={() => {}}
          onCommit={async (value) => {
            commits.push(value)
            return true
          }}
        />
      ) : null
    }

    const { renderOnce, mockInput } = await testRender(
      <KeymapProvider keymap={keymap}>
        <ThemeProvider activeIndex={0} previewIndex={null}>
          <Harness />
        </ThemeProvider>
      </KeymapProvider>,
      { width: 30, height: 3 },
    )
    await renderOnce()
    await act(async () => host.press("return"))
    await act(async () => mockInput.typeText("secret"))
    await act(async () => hide())
    await Promise.resolve()
    expect(commits).toEqual(["secret"])
    cleanup()
  })

  it("does not commit after Escape and unmount", async () => {
    const { keymap, host, cleanup } = setupKeymap()
    const commits: string[] = []
    let hide = () => {}

    function Harness() {
      const [visible, setVisible] = useState(true)
      hide = () => setVisible(false)
      return visible ? (
        <SettingsTextField
          title="Token"
          secret
          active
          placeholder="secret"
          onFocus={() => {}}
          onCommit={async (value) => {
            commits.push(value)
            return true
          }}
        />
      ) : null
    }

    const { renderOnce, mockInput } = await testRender(
      <KeymapProvider keymap={keymap}>
        <ThemeProvider activeIndex={0} previewIndex={null}>
          <Harness />
        </ThemeProvider>
      </KeymapProvider>,
      { width: 30, height: 3 },
    )
    await renderOnce()
    await act(async () => host.press("return"))
    await act(async () => mockInput.typeText("secret"))
    await act(async () => host.press("escape"))
    await act(async () => hide())
    await Promise.resolve()
    expect(commits).toEqual([])
    cleanup()
  })

  it("does not commit twice when Return is followed by unmount", async () => {
    const { keymap, host, cleanup } = setupKeymap()
    const commits: string[] = []
    let hide = () => {}

    function Harness() {
      const [visible, setVisible] = useState(true)
      hide = () => setVisible(false)
      return visible ? (
        <SettingsTextField
          title="Token"
          secret
          active
          placeholder="secret"
          onFocus={() => {}}
          onCommit={async (value) => {
            commits.push(value)
            return true
          }}
        />
      ) : null
    }

    const { renderOnce, mockInput } = await testRender(
      <KeymapProvider keymap={keymap}>
        <ThemeProvider activeIndex={0} previewIndex={null}>
          <Harness />
        </ThemeProvider>
      </KeymapProvider>,
      { width: 30, height: 3 },
    )
    await renderOnce()
    await act(async () => host.press("return"))
    await act(async () => mockInput.typeText("secret"))
    await act(async () => host.press("return"))
    await act(async () => hide())
    await Promise.resolve()
    expect(commits).toEqual(["secret"])
    cleanup()
  })

  it("does not revert a save that finishes while the field is reopened", async () => {
    const { keymap, host, cleanup } = setupKeymap()
    const commits: string[] = []
    const saving = Promise.withResolvers<boolean>()
    let finish = () => {}

    function Harness() {
      const [value, setValue] = useState("old")
      finish = () => {
        setValue("oldNEW")
        saving.resolve(true)
      }
      return (
        <SettingsTextField
          title="Token"
          secret
          active
          value={value}
          placeholder="secret"
          onFocus={() => {}}
          onCommit={(next) => {
            commits.push(next)
            return saving.promise
          }}
        />
      )
    }

    const { mockInput } = await testRender(
      <KeymapProvider keymap={keymap}>
        <ThemeProvider activeIndex={0} previewIndex={null}>
          <Harness />
        </ThemeProvider>
      </KeymapProvider>,
      { width: 30, height: 3 },
    )
    await act(async () => host.press("return"))
    await act(async () => mockInput.typeText("NEW"))
    await act(async () => host.press("return"))
    await act(async () => host.press("return"))
    await act(async () => finish())
    await act(async () => host.press("return"))
    expect(commits).toEqual(["oldNEW"])
    cleanup()
  })

  it("takes typing again after an overlay closes", async () => {
    const { keymap, host, cleanup } = setupKeymap()
    let setOverlay: (active: boolean) => void = () => {}

    function Harness() {
      const [overlayActive, setOverlayActive] = useState(false)
      setOverlay = setOverlayActive
      return (
        <ScriptAuthoringContext.Provider
          value={{
            collectionDir: "/tmp",
            collection: null,
            overlayActive,
            confirm: () => {},
            setActive: () => {},
          }}
        >
          <SettingsTextField
            id="token"
            title="Token"
            active
            placeholder="value"
            onFocus={() => {}}
            onCommit={() => true}
          />
          {overlayActive && <input focused />}
        </ScriptAuthoringContext.Provider>
      )
    }

    const { mockInput, renderOnce, captureCharFrame } = await testRender(
      <KeymapProvider keymap={keymap}>
        <ThemeProvider activeIndex={0} previewIndex={null}>
          <Harness />
        </ThemeProvider>
      </KeymapProvider>,
      { width: 30, height: 4 },
    )
    await act(async () => host.press("return"))
    await act(async () => mockInput.typeText("ab"))
    await act(async () => setOverlay(true))
    await act(async () => mockInput.typeText("zz"))
    await act(async () => setOverlay(false))
    await act(async () => mockInput.typeText("cd"))
    await renderOnce()
    expect(captureCharFrame()).toContain("Token: abcd")
    cleanup()
  })
})
