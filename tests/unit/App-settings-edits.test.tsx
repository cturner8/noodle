import { expect, it, spyOn } from "bun:test"
import { act, type ComponentProps } from "react"
import { useRenderer } from "@opentui/react"
import { KeymapProvider } from "@opentui/keymap/react"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { App } from "../../src/ui/App"
import * as inner from "../../src/ui/AppInner"
import * as hooks from "../../src/hooks/useCollectionRunner"
import * as config from "../../src/hooks/useConfig"
import * as store from "../../src/filestore"
import type { CollectionSettings } from "../../src/schema"
import { RendererProvider } from "../../src/ui/RendererContext"
import { bindingDefaults } from "../../src/ui/keybind"
import { setSecretBackendForTests } from "../../src/secrets"
import { createTestRender, waitForHookState } from "../testRender"
import { setupKeymap } from "./_helpers"

const testRender = createTestRender()

interface Opened {
  app: () => ComponentProps<typeof inner.AppInner>
  runner: () => hooks.UseCollectionRunnerResult
  render: Awaited<ReturnType<typeof testRender>>
  keymap: ReturnType<typeof setupKeymap>["keymap"]
  press: (key: string) => Promise<unknown>
  close: () => Promise<void>
  vault: Map<string, string>
  updates: Parameters<ReturnType<typeof config.useConfig>["updateConfig"]>[0][]
  first: string
  second: string
  firstSettings: CollectionSettings
  secondSettings: CollectionSettings
}

async function withApp(
  run: (opened: Opened) => Promise<void>,
  beforeSecretWrite: () => Promise<void> = async () => {},
) {
  const root = await mkdtemp(join(tmpdir(), "noodle-settings-switch-"))
  const [first, second] = [join(root, "first"), join(root, "second")]
  const settings = (name: string) => ({
    schemaVersion: 2,
    name,
    collectionId: crypto.randomUUID(),
    tls: {
      clientCertificates: [
        { host: `${name}.test`, certFile: "c.pem", keyFile: "k.pem" },
      ],
    },
  })
  const firstSettings = settings("first")
  const secondSettings = settings("second")
  for (const [dir, value] of [
    [first, firstSettings],
    [second, secondSettings],
  ] as const) {
    await store.saveRequest(dir, {
      id: "main",
      name: `${value.name} request`,
      method: "GET",
      url: "https://example.com",
      headers: {},
      params: [],
      timeout: 0,
    })
    await store.saveSettings(dir, value)
  }
  const vault = new Map<string, string>()
  setSecretBackendForTests({
    get: async ({ name }) => vault.get(name) ?? null,
    set: async ({ name, value }) => {
      await beforeSecretWrite()
      vault.set(name, value)
    },
    delete: async ({ name }) => vault.delete(name),
  })
  const updates: Opened["updates"] = []
  const appInner = inner.AppInner
  const useRunner = hooks.useCollectionRunner
  let runner!: hooks.UseCollectionRunnerResult
  let app!: ComponentProps<typeof inner.AppInner>
  const spies = [
    spyOn(config, "useConfig").mockReturnValue({
      config: {
        theme: "noodle",
        layout: "stacked",
        confirm_undo_all: false,
        collections: [first, second],
        proxy: { mode: "custom", url: "http://proxy.test" },
      },
      updateConfig: (patch) => {
        updates.push(patch)
      },
    }),
    spyOn(inner, "AppInner").mockImplementation((props) => {
      app = props
      return appInner(props)
    }),
    spyOn(hooks, "useCollectionRunner").mockImplementation((options) => {
      runner = useRunner(options)
      return runner
    }),
  ]
  const { keymap, host, cleanup } = setupKeymap()
  let render: Awaited<ReturnType<typeof testRender>> | undefined
  function Harness() {
    const renderer = useRenderer()
    return (
      <RendererProvider renderer={renderer}>
        <App
          collectionDir={first}
          envList={[]}
          initialSettings={firstSettings}
          noProxy
          systemProxy={{ bypass: [] }}
          keybinds={bindingDefaults()}
          mode="collection"
        />
      </RendererProvider>
    )
  }
  try {
    render = await act(async () =>
      testRender(
        <KeymapProvider keymap={keymap}>
          <Harness />
        </KeymapProvider>,
        { width: 110, height: 40 },
      ),
    )
    const opened = render
    await waitForHookState(
      opened,
      () => runner.requests[0]?.name === "first request",
    )
    await run({
      app: () => app,
      runner: () => runner,
      render: opened,
      keymap,
      press: (key) => act(async () => host.press(key)),
      close: async () => {
        await act(async () => opened.renderer.destroy())
        render = undefined
      },
      vault,
      updates,
      first,
      second,
      firstSettings,
      secondSettings,
    })
  } finally {
    if (render) await act(async () => render!.renderer.destroy())
    for (const spy of spies) spy.mockRestore()
    setSecretBackendForTests(undefined)
    cleanup()
    await rm(root, { recursive: true, force: true })
  }
}

it("saves an open passphrase edit to its own collection when switching", () =>
  withApp(
    async ({
      app,
      runner,
      render,
      keymap,
      press,
      close,
      vault,
      first,
      second,
      firstSettings,
      secondSettings,
    }) => {
      await press("f4")
      await press("right")
      for (let index = 0; index < 4; index++) await press("down")
      await press("tab")
      for (let index = 0; index < 8; index++) await press("down")
      await press("return")
      await waitForHookState(
        render,
        () => keymap.getData("app.text-input") === true,
      )
      await act(async () => render.mockInput.typeText("hunter2"))
      const queue = app().appCredentialQueue!
      await act(async () => app().onCollectionChange(second))
      await waitForHookState(render, () => app().activeCollectionDir === second)
      // Pending global credential saves must stay ahead of a later disable.
      expect(app().appCredentialQueue).toBe(queue)
      await waitForHookState(
        render,
        () => runner().requests[0]?.name === "second request",
      )
      await close()

      const saved = await store.loadSettings(first)
      const secretId = saved.tls?.clientCertificates?.[0]?.secretId
      expect(saved.collectionId).toBe(firstSettings.collectionId)
      expect(secretId).toBeString()
      expect(
        [...vault.keys()].filter((key) => key.includes(secretId!)),
      ).toEqual([expect.stringContaining(firstSettings.collectionId!)])
      expect(await store.loadSettings(second)).toMatchObject(secondSettings)
    },
  ))

it("keeps a proxy edit made while credentials are being removed", async () => {
  const unlocked = Promise.withResolvers<void>()
  await withApp(
    async ({ app, close, updates }) => {
      let saved!: Promise<boolean>
      await act(async () => {
        saved = app().onAppProxyCredentialsChange!({ username: "alice" })
      })
      await act(async () => {
        unlocked.resolve()
        await saved
        await app().onProxyAuthDisable!("app")
      })
      await close()
      const proxy = { mode: "custom", url: "http://edited.test" } as const
      const results = updates
        .filter((update) => typeof update === "function")
        .map((update) => update({ proxy } as Parameters<typeof update>[0]))
      expect(results).toEqual([
        { proxy: { ...proxy, auth: true } },
        { proxy: { ...proxy, auth: undefined } },
      ])
    },
    () => unlocked.promise,
  )
})
