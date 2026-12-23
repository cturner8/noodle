import { randomUUID } from "node:crypto"
import { chmod, readFile, stat, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import * as yaml from "../yaml"
import { lang } from "../lang"
import { replaceFile } from "../replaceFile"
import type { CollectionItem } from "../schema"
import { loadCollection, loadSettings, parseCollectionSettings } from "./load"
import { saveFolder, saveRequest, saveSettings } from "./save"

export const AUTH_INHERITANCE_VERSION = 2

// Version 1 collections treated missing request auth as none and skipped
// folder auth none. Rewrite them once so every request keeps its auth.
// Returns false when it did not migrate, so callers that parsed items before
// another process migrated can parse them again.
export async function migrateAuthInheritance(
  dir: string,
  items: CollectionItem[],
): Promise<boolean> {
  const settings = await loadSettings(dir)
  if ((settings.schemaVersion ?? 1) >= AUTH_INHERITANCE_VERSION) return false
  const visit = async (
    entries: CollectionItem[],
    inherited: boolean,
  ): Promise<void> => {
    for (const entry of entries) {
      if (entry.type === "folder") {
        const folder = entry.data
        const auth = folder.overrides?.auth
        if (auth?.type === "none") {
          folder.overrides = { ...folder.overrides, auth: undefined }
          const path = join(dir, folder.path, "folder.yml")
          const raw = await readFile(path, "utf8")
          // Drop only the top-level auth block to keep comments and layout.
          const lines = raw.split("\n")
          const start = lines.findIndex((line) => /^auth\s*:/.test(line))
          const length = lines
            .slice(start + 1)
            .findIndex((line) => !/^[ \t]+\S/.test(line))
          const end = length === -1 ? lines.length : start + 1 + length
          const next = [...lines.slice(0, start), ...lines.slice(end)].join(
            "\n",
          )
          const expected = lang.parseFolder(raw)
          expected.overrides = expected.overrides?.headers
            ? { headers: expected.overrides.headers }
            : undefined
          if (
            start !== -1 &&
            valid(
              () =>
                JSON.stringify(lang.parseFolder(next)) ===
                JSON.stringify(expected),
            )
          )
            await writeFile(path, next, "utf8")
          else await saveFolder(dir, folder)
        }
        await visit(
          folder.children,
          inherited || (auth !== undefined && auth.type !== "none"),
        )
        continue
      }
      const request = entry.data
      if (!inherited || request.auth?.type !== "inherit") continue
      const path = join(dir, `${request.id}.yml`)
      const raw = await readFile(path, "utf8")
      const parsed = yaml.load(raw)
      if (
        parsed &&
        typeof parsed === "object" &&
        Object.hasOwn(parsed, "auth")
      ) {
        // Another load may have migrated this file since it was parsed.
        request.auth = lang.parseRequest(request.id, raw).auth
        continue
      }
      request.auth = { type: "none" }
      const newline = raw.includes("\r\n") ? "\r\n" : "\n"
      const separator = raw && !raw.endsWith("\n") ? newline : ""
      const next = `${raw}${separator}auth:${newline}  type: none${newline}`
      if (
        valid(() => lang.parseRequest(request.id, next).auth?.type === "none")
      )
        await writeFile(path, next, "utf8")
      else await saveRequest(dir, request)
    }
  }
  await visit(items, false)
  const path = join(dir, "settings.yml")
  const raw = await readFile(path, "utf8").catch((e: unknown) => {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return ""
    throw e
  })
  const marker = `schema_version: ${AUTH_INHERITANCE_VERSION}\n`
  const next = raw.trim() && raw.trim() !== "{}" ? marker + raw : marker
  if (
    valid(
      () =>
        parseCollectionSettings(yaml.load(next)).schemaVersion ===
        AUTH_INHERITANCE_VERSION,
    )
  ) {
    const temporaryPath = join(dir, `.settings.${randomUUID()}.tmp`)
    try {
      // Keep the original mode: settings.yml can hold collection auth.
      const mode = await stat(path).then(
        (info) => info.mode & 0o777,
        () => undefined,
      )
      await writeFile(temporaryPath, next, { encoding: "utf8", mode: 0o600 })
      if (mode !== undefined) await chmod(temporaryPath, mode)
      await replaceFile(temporaryPath, path)
    } catch (e) {
      await unlink(temporaryPath).catch(() => {})
      throw e
    }
  } else
    await saveSettings(dir, {
      ...settings,
      schemaVersion: AUTH_INHERITANCE_VERSION,
    })
  return true
}

// Migrate a collection before a command writes into it without loading it.
// Throws when an older collection cannot load, so writes never skip migration.
export async function ensureAuthInheritance(dir: string): Promise<void> {
  const settings = await loadSettings(dir)
  if ((settings.schemaVersion ?? 1) >= AUTH_INHERITANCE_VERSION) return
  await loadCollection(dir, { loadScripts: false })
}

function valid(check: () => boolean): boolean {
  try {
    return check()
  } catch {
    return false
  }
}
