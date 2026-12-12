import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  filestore,
  loadSettings,
  parseCollectionSettings,
  saveSettings,
} from "../src/filestore"
import { lang } from "../src/lang"
import { migrateAuthInheritance } from "../src/filestore/migrate"
import {
  collectionAudit,
  collectionInspect,
  requestCreate,
} from "../src/app/services"
import { mergeFolderOverrides } from "../src/requests/mergeFolderOverrides"
import type { Request } from "../src/schema"

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "noodle-collection-auth-"))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const request = "name: R\nmethod: GET\nurl: https://example.com\n"

function find(items: Awaited<ReturnType<typeof filestore.loadCollection>>) {
  const all: Request[] = []
  const visit = (entries: typeof items.items) => {
    for (const entry of entries) {
      if (entry.type === "folder") visit(entry.data.children)
      else all.push(entry.data)
    }
  }
  visit(items.items)
  return (id: string) => all.find((item) => item.id === id)!
}

describe("collection auth settings", () => {
  it("parses and saves collection auth, rejecting inherit", async () => {
    expect(
      parseCollectionSettings({ auth: { type: "bearer", token: "$TOKEN" } })
        .auth,
    ).toEqual({ type: "bearer", token: "$TOKEN" })
    expect(parseCollectionSettings({ auth: { type: "none" } }).auth).toBe(
      undefined,
    )
    expect(() =>
      parseCollectionSettings({ auth: { type: "inherit" } }),
    ).toThrow('settings.yml: invalid auth.type "inherit"')
    await saveSettings(dir, { auth: { type: "bearer", token: "$TOKEN" } })
    expect(await readFile(join(dir, "settings.yml"), "utf8")).toContain(
      "auth:\n  type: bearer\n  token: $TOKEN\n",
    )
  })

  it("keeps the migration marker when stale settings are saved", async () => {
    await writeFile(join(dir, "settings.yml"), "schema_version: 2\n")
    await saveSettings(dir, { environment: "dev" })
    expect((await loadSettings(dir)).schemaVersion).toBe(2)
  })

  it("loads collection auth for root requests", async () => {
    await writeFile(
      join(dir, "settings.yml"),
      "schema_version: 2\nauth:\n  type: bearer\n  token: col\n",
    )
    await writeFile(join(dir, "root.yml"), request)
    const collection = await filestore.loadCollection(dir)
    const root = find(collection)("root")
    expect(root.auth).toEqual({ type: "inherit" })
    expect(mergeFolderOverrides(root, collection, root.id).auth).toEqual({
      type: "bearer",
      token: "col",
    })
  })
})

describe("folder auth language", () => {
  it("treats folder inherit as no override and omits it when saving", () => {
    const folder = lang.parseFolder("auth:\n  type: inherit\n")
    expect(folder.overrides?.auth).toBeUndefined()
    expect(
      lang.serializeFolder({
        id: "f",
        name: "f",
        path: "f",
        children: [],
        overrides: { auth: { type: "inherit" } },
      }),
    ).not.toContain("auth")
  })
})

describe("auth inheritance migration", () => {
  async function legacy() {
    await writeFile(join(dir, "settings.yml"), "# keep\nenvironment: dev\n")
    await writeFile(join(dir, "root.yml"), request)
    await mkdir(join(dir, "secure", "open"), { recursive: true })
    await writeFile(
      join(dir, "secure", "folder.yml"),
      "auth:\n  type: bearer\n  token: tok\n",
    )
    await writeFile(join(dir, "secure", "plain.yml"), request)
    await writeFile(
      join(dir, "secure", "inherited.yml"),
      `${request}auth:\n  type: inherit\n`,
    )
    await writeFile(
      join(dir, "secure", "open", "folder.yml"),
      "# folder comment\nmeta:\n  seq: 1\nauth:\n  type: none\ntags:\n  - x\n",
    )
    await writeFile(join(dir, "secure", "open", "deep.yml"), request)
  }

  it("rewrites legacy collections once without changing effective auth", async () => {
    await legacy()
    const collection = await filestore.loadCollection(dir)
    const get = find(collection)
    const effective = (id: string) =>
      mergeFolderOverrides(get(id), collection, id).auth

    expect(effective("root")).toEqual({ type: "none" })
    expect(effective("secure/plain")).toEqual({ type: "none" })
    expect(effective("secure/inherited")).toEqual({
      type: "bearer",
      token: "tok",
    })
    expect(effective("secure/open/deep")).toEqual({ type: "none" })

    expect(await readFile(join(dir, "secure", "plain.yml"), "utf8")).toBe(
      `${request}auth:\n  type: none\n`,
    )
    expect(
      await readFile(join(dir, "secure", "open", "deep.yml"), "utf8"),
    ).toBe(`${request}auth:\n  type: none\n`)
    expect(await readFile(join(dir, "root.yml"), "utf8")).toBe(request)
    expect(
      await readFile(join(dir, "secure", "open", "folder.yml"), "utf8"),
    ).toBe("# folder comment\nmeta:\n  seq: 1\ntags:\n  - x\n")
    expect(await readFile(join(dir, "settings.yml"), "utf8")).toBe(
      "schema_version: 2\n# keep\nenvironment: dev\n",
    )

    // A request added after migration inherits instead of being rewritten.
    await writeFile(join(dir, "secure", "new.yml"), request)
    const reloaded = await filestore.loadCollection(dir)
    expect(await readFile(join(dir, "secure", "new.yml"), "utf8")).toBe(request)
    expect(
      mergeFolderOverrides(find(reloaded)("secure/new"), reloaded, "secure/new")
        .auth,
    ).toEqual({ type: "bearer", token: "tok" })
  })

  it("keeps inspect read-only and hides collection auth", async () => {
    await legacy()
    await writeFile(
      join(dir, "settings.yml"),
      "auth:\n  type: bearer\n  token: literal-secret\n",
    )
    const result = await collectionInspect(dir)
    expect(JSON.stringify(result)).not.toContain("literal-secret")
    expect(await readFile(join(dir, "secure", "plain.yml"), "utf8")).toBe(
      request,
    )
  })

  it("skips migration for read-only previews and tolerant loads", async () => {
    await legacy()
    await filestore.loadCollection(dir, { migrate: false })
    await filestore.loadCollection(dir, { tolerant: true })
    expect(await readFile(join(dir, "secure", "plain.yml"), "utf8")).toBe(
      request,
    )
    expect((await loadSettings(dir)).schemaVersion).toBeUndefined()
  })

  it("migrates before CLI commands write requests", async () => {
    await legacy()
    await requestCreate("secure/created", "https://example.com", "GET", dir)
    expect((await loadSettings(dir)).schemaVersion).toBe(2)
    expect(await readFile(join(dir, "secure", "plain.yml"), "utf8")).toBe(
      `${request}auth:\n  type: none\n`,
    )
    const collection = await filestore.loadCollection(dir)
    expect(
      mergeFolderOverrides(
        find(collection)("secure/created"),
        collection,
        "secure/created",
      ).auth,
    ).toEqual({ type: "bearer", token: "tok" })
  })

  it("does not fix files when audit cannot migrate a legacy collection", async () => {
    await legacy()
    await writeFile(join(dir, "broken.yml"), "method: [")
    const result = await collectionAudit(dir, true)
    expect(result.valid).toBe(false)
    expect(result.issues.some((issue) => issue.fixed)).toBe(false)
    expect(await readFile(join(dir, "secure", "plain.yml"), "utf8")).toBe(
      request,
    )
  })

  it("keeps the settings file mode when it adds the marker", async () => {
    if (process.platform === "win32") return
    await legacy()
    await chmod(join(dir, "settings.yml"), 0o600)
    await filestore.loadCollection(dir)
    expect((await stat(join(dir, "settings.yml"))).mode & 0o777).toBe(0o600)
  })

  it("does not treat an unreadable marker as a finished upgrade", async () => {
    await writeFile(join(dir, "plain.yml"), request)
    await mkdir(join(dir, "settings.yml"))
    await expect(
      filestore.loadCollection(dir, { loadScripts: false }),
    ).rejects.toThrow("filestore.loadSettings")
  })

  it("refreshes requests that another load migrated first", async () => {
    await legacy()
    const stale = await filestore.loadCollection(dir, { migrate: false })
    expect(find(stale)("secure/plain").auth).toEqual({ type: "inherit" })
    await writeFile(
      join(dir, "secure", "plain.yml"),
      `${request}auth:\n  type: none\n`,
    )
    expect(await migrateAuthInheritance(dir, stale.items)).toBe(true)
    expect(find(stale)("secure/plain").auth).toEqual({ type: "none" })
  })
})
