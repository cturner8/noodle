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

  it("saves an unchanged draft again when the pending save failed", async () => {
    const { keymap, host, cleanup } = setupKeymap()
    const commits: string[] = []
    const saving = Promise.withResolvers<boolean>()

    function Harness() {
      const [value, setValue] = useState("")
      return (
        <SettingsTextField
          title="Token"
          active
          value={value}
          placeholder="value"
          onFocus={() => {}}
          onCommit={(next) => {
            commits.push(next)
            setValue(next)
            return commits.length === 1 ? saving.promise : true
          }}
        />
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
    await act(async () => mockInput.typeText("bob"))
    await act(async () => host.press("return"))
    await act(async () => host.press("return"))
    await act(async () => saving.resolve(false))
    await renderOnce()
    expect(captureCharFrame()).toContain("Could not save")
    await act(async () => host.press("return"))
    expect(commits).toEqual(["bob", "bob"])
    cleanup()
  })

  it("keeps a rejected draft and its error after leaving the row", async () => {
    const { keymap, host, cleanup } = setupKeymap()
    const saved: string[] = []
    const saving = Promise.withResolvers<boolean>()
    let setActive: (active: boolean) => void = () => {}

    function Harness() {
      const [active, setFieldActive] = useState(true)
      setActive = setFieldActive
      return (
        <SettingsTextField
          title="Limit"
          active={active}
          value="5"
          placeholder="50"
          onFocus={() => {}}
          onCommit={(next) => {
            if (next.endsWith("x")) return "Must be a number"
            saved.push(next)
            return saving.promise
          }}
        />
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
    await act(async () => mockInput.typeText("0"))
    await act(async () => host.press("return"))
    await act(async () => host.press("return"))
    await act(async () => mockInput.typeText("x"))
    await act(async () => setActive(false))
    // The earlier save finishing must not hide the newer error.
    await act(async () => saving.resolve(true))
    await renderOnce()
    expect(captureCharFrame()).toContain("Limit: 5x")
    expect(captureCharFrame()).toContain("Must be a number")

    await act(async () => setActive(true))
    await act(async () => mockInput.pressBackspace())
    await act(async () => mockInput.typeText("7"))
    await act(async () => host.press("return"))
    expect(saved).toEqual(["50", "57"])
    cleanup()
  })
})
