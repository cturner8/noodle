import type { Auth, Collection, Folder, KvEntry, Request } from "../schema"
import { findFolderByPath } from "../ui/tree"

function mergeKv(
  base: Record<string, KvEntry>,
  overrides: Record<string, KvEntry>,
  requestKeys: Record<string, KvEntry>,
): Record<string, KvEntry> {
  const result: Record<string, KvEntry> = { ...base }
  for (const [key, entry] of Object.entries(overrides)) {
    if (!(key in requestKeys)) {
      result[key] = entry
    }
  }
  return result
}

export function mergeFolderOverrides(
  request: Request,
  collection: Collection,
  requestPath: string,
): Request {
  const parts = requestPath.split("/")
  const folders: Folder[] = []
  for (let i = 1; i < parts.length; i++) {
    const folder = findFolderByPath(
      collection.items,
      parts.slice(0, i).join("/"),
    )
    if (folder) folders.push(folder)
  }

  let mergedHeaders: Record<string, KvEntry> = {}
  for (const folder of folders) {
    if (folder.overrides?.headers) {
      mergedHeaders = mergeKv(
        mergedHeaders,
        folder.overrides.headers,
        request.headers,
      )
    }
  }

  // Search request, nearest folder to outermost, then collection; none stops it.
  const chain = [
    request.auth,
    ...folders.reverse().map((folder) => folder.overrides?.auth),
    collection.auth,
  ]
  const auth: Auth = chain.find(
    (item) => item !== undefined && item.type !== "inherit",
  ) ?? { type: "none" }
  if (folders.length === 0 && auth === request.auth) return request

  return {
    ...request,
    headers: { ...mergedHeaders, ...request.headers },
    auth,
  }
}
