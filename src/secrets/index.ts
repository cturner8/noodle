import { createHash, randomUUID } from "node:crypto"
import {
  link,
  mkdir,
  readFile,
  realpath,
  unlink,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"
import { loadSettings } from "../filestore/load"
import { saveSettings } from "../filestore/save"
import { acquireFileLock } from "../fileLock"
import { replaceFile } from "../replaceFile"
import { secretMarkerKey } from "../env/secretMarker"
import type {
  AppProxySettings,
  CollectionProxySettings,
  CollectionTlsSettings,
  ProxyCredentials,
  SecretStatus,
} from "../schema"

export const SECRET_SERVICE = "dev.noodlerest.noodle"

export interface SecretBackend {
  get(options: { service: string; name: string }): Promise<string | null>
  set(options: {
    service: string
    name: string
    value: string
    allowUnrestrictedAccess?: boolean
  }): Promise<void>
  delete(options: { service: string; name: string }): Promise<boolean>
}

let testBackend: SecretBackend | undefined

export function setSecretBackendForTests(
  backend: SecretBackend | undefined,
): void {
  testBackend = backend
}

function backend(): SecretBackend {
  const candidate = testBackend ?? Bun.secrets
  if (!candidate) {
    throw new Error("secure credential storage is unavailable on this system")
  }
  return candidate
}

function storageError(action: string, error: unknown): Error {
  const platformHint =
    process.platform === "linux"
      ? " Ensure a Secret Service provider such as GNOME Keyring or KWallet is running."
      : " Ensure the operating system credential manager is available."
  const message = error instanceof Error ? error.message : String(error)
  return new SecretStorageError(
    `secret ${action} failed: ${message}.${platformHint}`,
    {
      cause: error,
    },
  )
}

export class SecretStorageError extends Error {
  override name = "SecretStorageError"

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
  }
}

export function isSecretStorageError(
  error: unknown,
): error is SecretStorageError {
  return error instanceof SecretStorageError
}

export interface StoredSecretCleanup {
  environment: string
  key: string
  expectDeclared?: boolean
}

export interface StoredSecretWrite {
  removedCleanup: StoredSecretCleanup[]
}

async function withStoredSecretCleanup<T>(
  collectionDir: string,
  operation: (entries: StoredSecretCleanup[]) => Promise<T>,
  create = false,
): Promise<T> {
  const stateDir = join(collectionDir, ".noodle")
  const file = join(stateDir, "secret-cleanup.json")
  if (!create) {
    try {
      await readFile(file, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return operation([])
      }
      throw error
    }
  } else {
    await mkdir(stateDir, { recursive: true })
  }
  const lock = await acquireFileLock(join(stateDir, "secret-cleanup"), {
    lockTimeoutMs: 5000,
    minBackoffMs: 10,
    maxBackoffMs: 50,
  })
  try {
    let entries: StoredSecretCleanup[] = []
    try {
      const parsed: unknown = JSON.parse(await readFile(file, "utf8"))
      if (
        !Array.isArray(parsed) ||
        parsed.some(
          (entry: StoredSecretCleanup) =>
            entry === null ||
            typeof entry !== "object" ||
            typeof entry.environment !== "string" ||
            typeof entry.key !== "string" ||
            (entry.expectDeclared !== undefined &&
              typeof entry.expectDeclared !== "boolean"),
        )
      ) {
        throw new Error("invalid pending secret cleanup file")
      }
      entries = parsed
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    return await operation(entries)
  } finally {
    await lock.release()
  }
}

async function saveStoredSecretCleanup(
  collectionDir: string,
  entries: StoredSecretCleanup[],
): Promise<void> {
  const stateDir = join(collectionDir, ".noodle")
  const file = join(stateDir, "secret-cleanup.json")
  if (entries.length === 0) {
    await unlink(file).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    })
    return
  }
  const temporary = join(stateDir, `secret-cleanup.${randomUUID()}.json.tmp`)
  await writeFile(temporary, `${JSON.stringify(entries)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  })
  try {
    await replaceFile(temporary, file)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

export async function deferStoredSecretCleanup(
  collectionDir: string,
  environment: string,
  key: string,
  expectDeclared = false,
): Promise<boolean> {
  return withStoredSecretCleanup(
    collectionDir,
    async (entries) => {
      if (
        entries.some(
          (entry) =>
            entry.environment === environment &&
            entry.key === key &&
            (entry.expectDeclared ?? false) === expectDeclared,
        )
      ) {
        return false
      }
      entries.push({ environment, key, expectDeclared })
      await saveStoredSecretCleanup(collectionDir, entries)
      return true
    },
    true,
  )
}

export async function clearStoredSecretCleanup(
  collectionDir: string,
  environment: string,
  key: string,
  expectDeclared = false,
): Promise<void> {
  await withStoredSecretCleanup(collectionDir, async (entries) => {
    const remaining = entries.filter(
      (entry) =>
        entry.environment !== environment ||
        entry.key !== key ||
        (entry.expectDeclared ?? false) !== expectDeclared,
    )
    if (remaining.length !== entries.length) {
      await saveStoredSecretCleanup(collectionDir, remaining)
    }
  })
}

async function isStoredSecretDeclared(
  collectionDir: string,
  environment: string,
  key: string,
): Promise<boolean> {
  let content: string
  try {
    content = await readFile(
      join(collectionDir, ".environments", `${environment}.env`),
      "utf8",
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
  return content.split("\n").some((line) => secretMarkerKey(line) === key)
}

export async function drainStoredSecretCleanup(
  collectionDir: string,
  target?: { environment: string; key: string },
): Promise<void> {
  await withStoredSecretCleanup(collectionDir, async (entries) => {
    const candidates = entries.filter(
      (entry) =>
        target === undefined ||
        (entry.environment === target.environment && entry.key === target.key),
    )
    if (candidates.length === 0) return

    const grouped = new Map<string, StoredSecretCleanup[]>()
    for (const entry of candidates) {
      const groupKey = JSON.stringify([entry.environment, entry.key])
      const group = grouped.get(groupKey)
      if (group) group.push(entry)
      else grouped.set(groupKey, [entry])
    }

    const pending: StoredSecretCleanup[] = []
    for (const group of grouped.values()) {
      const { environment, key } = group[0]!
      const declared = await isStoredSecretDeclared(
        collectionDir,
        environment,
        key,
      )
      const actionable = group.find(
        (entry) => (entry.expectDeclared ?? false) === declared,
      )
      if (actionable) pending.push(actionable)
    }
    if (pending.length === 0) return

    const collectionId = await ensureCollectionId(collectionDir)
    for (const entry of pending) {
      try {
        await backend().delete({
          service: SECRET_SERVICE,
          name: secretAccount(collectionId, entry.environment, entry.key),
        })
      } catch (error) {
        throw storageError("delete", error)
      }
    }
    const cleanedAccounts = new Set(
      pending.map((entry) => JSON.stringify([entry.environment, entry.key])),
    )
    const remaining = entries.filter(
      (entry) =>
        !cleanedAccounts.has(JSON.stringify([entry.environment, entry.key])),
    )
    await saveStoredSecretCleanup(collectionDir, remaining)
  })
}

export function secretAccount(
  collectionId: string,
  environment: string,
  key: string,
): string {
  const digest = createHash("sha256")
    .update(environment)
    .update("\0")
    .update(key)
    .digest("hex")
  return `${collectionId}:${digest}`
}

export type AppSettingSecret =
  | "proxy:username"
  | "proxy:password"
  | "cookie-jar-key"
export type CollectionSettingSecret =
  | "proxy:username"
  | "proxy:password"
  | `tls:${string}:passphrase`

export function appSettingSecretAccount(secret: AppSettingSecret): string {
  return `app:settings:${secret}`
}

export function collectionSettingSecretAccount(
  collectionId: string,
  secret: CollectionSettingSecret,
): string {
  return `${collectionId}:settings:${secret}`
}

export function oauth2CredentialAccount(
  collectionId: string,
  credentialKey: string,
): string {
  const digest = createHash("sha256").update(credentialKey).digest("hex")
  return `${collectionId}:oauth2:${digest}`
}

async function getSecret(name: string): Promise<string | null> {
  try {
    return await backend().get({ service: SECRET_SERVICE, name })
  } catch (error) {
    throw storageError("read", error)
  }
}

async function setSecret(name: string, value: string): Promise<void> {
  if (value.length === 0) throw new Error("secret value must not be empty")
  try {
    await backend().set({
      service: SECRET_SERVICE,
      name,
      value,
      allowUnrestrictedAccess: false,
    })
  } catch (error) {
    throw storageError("write", error)
  }
}

async function deleteSecret(name: string): Promise<boolean> {
  try {
    return await backend().delete({ service: SECRET_SERVICE, name })
  } catch (error) {
    throw storageError("delete", error)
  }
}

export function getAppSettingSecret(
  secret: AppSettingSecret,
): Promise<string | null> {
  return getSecret(appSettingSecretAccount(secret))
}

export function setAppSettingSecret(
  secret: AppSettingSecret,
  value: string,
): Promise<void> {
  return setSecret(appSettingSecretAccount(secret), value)
}

export function deleteAppSettingSecret(
  secret: AppSettingSecret,
): Promise<boolean> {
  return deleteSecret(appSettingSecretAccount(secret))
}

export async function getCollectionSettingSecret(
  collectionDir: string,
  secret: CollectionSettingSecret,
): Promise<string | null> {
  return getSecret(
    collectionSettingSecretAccount(
      await ensureCollectionId(collectionDir),
      secret,
    ),
  )
}

export async function setCollectionSettingSecret(
  collectionDir: string,
  secret: CollectionSettingSecret,
  value: string,
): Promise<void> {
  return setSecret(
    collectionSettingSecretAccount(
      await ensureCollectionId(collectionDir),
      secret,
    ),
    value,
  )
}

export async function deleteCollectionSettingSecret(
  collectionDir: string,
  secret: CollectionSettingSecret,
): Promise<boolean> {
  return deleteSecret(
    collectionSettingSecretAccount(
      await ensureCollectionId(collectionDir),
      secret,
    ),
  )
}

export async function getOAuth2Credential(
  collectionDir: string,
  credentialKey: string,
): Promise<string | null> {
  return getSecret(
    oauth2CredentialAccount(
      await ensureCollectionId(collectionDir),
      credentialKey,
    ),
  )
}

export async function setOAuth2Credential(
  collectionDir: string,
  credentialKey: string,
  value: string,
): Promise<void> {
  return setSecret(
    oauth2CredentialAccount(
      await ensureCollectionId(collectionDir),
      credentialKey,
    ),
    value,
  )
}

export async function deleteOAuth2Credential(
  collectionDir: string,
  credentialKey: string,
): Promise<boolean> {
  return deleteSecret(
    oauth2CredentialAccount(
      await ensureCollectionId(collectionDir),
      credentialKey,
    ),
  )
}

export async function loadAppProxyCredentials(
  proxy: AppProxySettings | undefined,
): Promise<ProxyCredentials> {
  if (proxy?.mode !== "custom" || proxy.auth !== true) return {}
  const [username, password] = await Promise.all([
    getAppSettingSecret("proxy:username"),
    getAppSettingSecret("proxy:password"),
  ])
  return {
    username: username ?? undefined,
    password: password ?? undefined,
  }
}

export async function loadCollectionProxyCredentials(
  collectionDir: string,
  proxy: CollectionProxySettings | undefined,
): Promise<ProxyCredentials> {
  if (proxy?.mode !== "custom" || proxy.auth !== true) return {}
  const collectionId = await ensureCollectionId(collectionDir)
  const [username, password] = await Promise.all([
    getSecret(collectionSettingSecretAccount(collectionId, "proxy:username")),
    getSecret(collectionSettingSecretAccount(collectionId, "proxy:password")),
  ])
  return {
    username: username ?? undefined,
    password: password ?? undefined,
  }
}

export async function loadTlsPassphrases(
  collectionDir: string,
  tls: CollectionTlsSettings | undefined,
): Promise<Record<string, string>> {
  const ids = [
    ...new Set(
      (tls?.clientCertificates ?? [])
        .map((profile) => profile.secretId)
        .filter((id): id is string => id !== undefined),
    ),
  ]
  if (ids.length === 0) return {}
  const collectionId = await ensureCollectionId(collectionDir)
  const entries = await Promise.all(
    ids.map(
      async (id) =>
        [
          id,
          await getSecret(
            collectionSettingSecretAccount(
              collectionId,
              `tls:${id}:passphrase`,
            ),
          ),
        ] as const,
    ),
  )
  return Object.fromEntries(
    entries.filter(
      (entry): entry is readonly [string, string] => entry[1] !== null,
    ),
  )
}

export interface SecretMutation {
  get: () => Promise<string | null>
  set: (value: string) => Promise<void>
  delete: () => Promise<boolean>
  rollback?: (snapshot: string | null) => Promise<void>
  value?: string
}

export async function applySettingsSecretTransaction(
  mutations: SecretMutation[],
  persist: () => Promise<void> | void,
): Promise<void> {
  const snapshots = await Promise.all(
    mutations.map((mutation) => mutation.get()),
  )
  try {
    for (const mutation of mutations) {
      if (mutation.value) await mutation.set(mutation.value)
      else await mutation.delete()
    }
    await persist()
  } catch (error) {
    try {
      for (const [index, mutation] of mutations.entries()) {
        const snapshot = snapshots[index]
        if (mutation.rollback) {
          await mutation.rollback(snapshot)
        } else if (snapshot === null) {
          await mutation.delete()
        } else {
          await mutation.set(snapshot)
        }
      }
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        `settings secret update failed (${
          error instanceof Error ? error.message : String(error)
        }) and rollback also failed: ${
          rollbackError instanceof Error
            ? rollbackError.message
            : String(rollbackError)
        }`,
        { cause: rollbackError },
      )
    }
    throw error
  }
}

async function reserveCollectionId(collectionDir: string): Promise<string> {
  const stateDir = join(collectionDir, ".noodle")
  const reservationPath = join(stateDir, "collection-id")
  const candidate = randomUUID()
  const candidatePath = `${reservationPath}.${candidate}.tmp`
  await mkdir(stateDir, { recursive: true })
  await writeFile(candidatePath, candidate, "utf8")
  try {
    await link(candidatePath, reservationPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  } finally {
    await unlink(candidatePath).catch(() => {})
  }
  return (await readFile(reservationPath, "utf8")).trim()
}

export async function ensureCollectionId(
  collectionDir: string,
): Promise<string> {
  const settings = await loadSettings(collectionDir)
  if (settings.collectionId) return settings.collectionId
  await mkdir(collectionDir, { recursive: true })
  const directory = await realpath(collectionDir)
  const lock = await acquireFileLock(
    join(directory, ".noodle", "collection-id"),
    { lockTimeoutMs: 5000, minBackoffMs: 10, maxBackoffMs: 50 },
  )
  try {
    const settings = await loadSettings(directory)
    if (settings.collectionId) return settings.collectionId
    const reservedId = await reserveCollectionId(directory)
    const current = await loadSettings(directory)
    if (current.collectionId) return current.collectionId
    await saveSettings(directory, { ...current, collectionId: reservedId })
    return reservedId
  } finally {
    await lock.release()
  }
}

export async function getStoredSecret(
  collectionDir: string,
  environment: string,
  key: string,
): Promise<string | null> {
  await drainStoredSecretCleanup(collectionDir, { environment, key })
  const collectionId = await ensureCollectionId(collectionDir)
  try {
    return await backend().get({
      service: SECRET_SERVICE,
      name: secretAccount(collectionId, environment, key),
    })
  } catch (error) {
    throw storageError("read", error)
  }
}

export async function setStoredSecret(
  collectionDir: string,
  environment: string,
  key: string,
  value: string,
): Promise<StoredSecretWrite> {
  if (value.length === 0) throw new Error("secret value must not be empty")
  return withStoredSecretCleanup(
    collectionDir,
    async (entries) => {
      const hasPendingCleanup = entries.some(
        (entry) => entry.environment === environment && entry.key === key,
      )
      const collectionId = await ensureCollectionId(collectionDir)
      const name = secretAccount(collectionId, environment, key)
      const write = async (next: string) => {
        try {
          await backend().set({
            service: SECRET_SERVICE,
            name,
            value: next,
            allowUnrestrictedAccess: false,
          })
        } catch (error) {
          throw storageError("write", error)
        }
      }
      if (!hasPendingCleanup) {
        await write(value)
        return { removedCleanup: [] }
      }

      let previous: string | null
      try {
        previous = await backend().get({
          service: SECRET_SERVICE,
          name,
        })
      } catch (error) {
        throw storageError("read", error)
      }

      let written = false
      try {
        await write(value)
        written = true
        await saveStoredSecretCleanup(
          collectionDir,
          entries.filter(
            (entry) => entry.environment !== environment || entry.key !== key,
          ),
        )
        return {
          removedCleanup: entries.filter(
            (entry) => entry.environment === environment && entry.key === key,
          ),
        }
      } catch (error) {
        if (!written) throw error
        try {
          if (previous === null) {
            await backend().delete({
              service: SECRET_SERVICE,
              name,
            })
          } else {
            await backend().set({
              service: SECRET_SERVICE,
              name,
              value: previous,
              allowUnrestrictedAccess: false,
            })
          }
        } catch (rollbackError) {
          const publicRollbackError = storageError("rollback", rollbackError)
          throw new AggregateError(
            [error, publicRollbackError],
            `secret cleanup update failed (${
              error instanceof Error ? error.message : String(error)
            }) and rollback also failed: ${
              publicRollbackError instanceof Error
                ? publicRollbackError.message
                : String(publicRollbackError)
            }`,
            { cause: publicRollbackError },
          )
        }
        throw error
      }
    },
    true,
  )
}

export async function rollbackStoredSecretWrite(
  collectionDir: string,
  environment: string,
  key: string,
  previous: string | null,
  write: StoredSecretWrite,
): Promise<void> {
  const collectionId = await ensureCollectionId(collectionDir)
  const name = secretAccount(collectionId, environment, key)
  try {
    if (previous === null) {
      await backend().delete({
        service: SECRET_SERVICE,
        name,
      })
    } else {
      await backend().set({
        service: SECRET_SERVICE,
        name,
        value: previous,
        allowUnrestrictedAccess: false,
      })
    }
  } catch (error) {
    throw storageError(previous === null ? "delete" : "write", error)
  }

  if (write.removedCleanup.length === 0) return
  await withStoredSecretCleanup(
    collectionDir,
    async (entries) => {
      const restored = [...entries]
      let changed = false
      for (const entry of write.removedCleanup) {
        if (
          entries.some(
            (candidate) =>
              candidate.environment === entry.environment &&
              candidate.key === entry.key &&
              (candidate.expectDeclared ?? false) ===
                (entry.expectDeclared ?? false),
          )
        ) {
          continue
        }
        restored.push(entry)
        changed = true
      }
      if (changed) await saveStoredSecretCleanup(collectionDir, restored)
    },
    true,
  )
}

export async function deleteStoredSecret(
  collectionDir: string,
  environment: string,
  key: string,
): Promise<boolean> {
  await drainStoredSecretCleanup(collectionDir, { environment, key })
  const collectionId = await ensureCollectionId(collectionDir)
  try {
    return await backend().delete({
      service: SECRET_SERVICE,
      name: secretAccount(collectionId, environment, key),
    })
  } catch (error) {
    throw storageError("delete", error)
  }
}

export async function resolveStoredSecret(
  collectionDir: string,
  environment: string,
  key: string,
): Promise<{ value?: string; status: SecretStatus }> {
  const processValue = Object.hasOwn(process.env, key)
    ? process.env[key]
    : undefined
  if (processValue !== undefined) {
    return { value: processValue, status: "process" }
  }
  const stored = await getStoredSecret(collectionDir, environment, key)
  return stored ? { value: stored, status: "keychain" } : { status: "missing" }
}
