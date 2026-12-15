import { responseImageFormat } from "../responseBody"
import { formatSize } from "./format"

// Strings longer than this many characters are shown as a placeholder. 64 Ki
// characters are about 800 rows of an 80-column pane on one line: nobody reads
// that inline, and highlighting, measuring, and searching it cost more than the
// rest of a typical body. Tokens, ids, and prose stay far below it, while any
// embedded file over 48 KiB crosses it once base64-encoded. It sits well under
// the 5 MiB render guard, so a rendered body can still hide several values.
export const LARGE_VALUE_LIMIT = 64 * 1024

export interface LargeValue {
  // The original string, kept for expand, copy, and save.
  value: string
  placeholder: string
  // UTF-8 bytes of value.
  size: number
  // Set when value is base64; payloadStart skips a data URI prefix.
  base64?: { payloadStart: number; mime?: string; guessed: boolean }
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/
const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/
const DATA_URI = /^data:([^;,]*)(?:;[^;,]*)*?;base64,/i

function sniffMime(payload: string): string | undefined {
  const head = Buffer.from(payload.slice(0, 32), "base64")
  const image = responseImageFormat(head)
  if (image) return `image/${image}`
  const ascii = head.subarray(0, 4).toString("latin1")
  if (ascii === "%PDF") return "application/pdf"
  if (ascii === "PK\x03\x04") return "application/zip"
  if (head[0] === 0x1f && head[1] === 0x8b) return "application/gzip"
  return undefined
}

// Cheap checks only: one regex pass and a decode of the first 24 bytes. A
// string counts as base64 when it has a data URI prefix, uses a base64-only
// character (+ / = - _), or decodes to a known file signature, so long hex or
// alphanumeric ids stay plain strings and are saved as text.
export function describeLargeValue(value: string): LargeValue | undefined {
  if (value.length <= LARGE_VALUE_LIMIT) return undefined
  const size = Buffer.byteLength(value, "utf8")
  const dataUri = DATA_URI.exec(value.slice(0, 256))
  const payloadStart = dataUri?.[0].length ?? 0
  const payload = value.slice(payloadStart)
  const alphabet =
    (payload.length % 4 === 0 && BASE64.test(payload)) ||
    (payload.length % 4 !== 1 && BASE64URL.test(payload))
  const declared = dataUri?.[1]?.trim().toLowerCase() || undefined
  // A declared data URI type wins; otherwise the decoded bytes name it.
  const sniffed = alphabet && !declared ? sniffMime(payload) : undefined
  if (!alphabet || (!dataUri && !sniffed && !/[+/=_-]/.test(payload)))
    return { value, size, placeholder: `<string · ${formatSize(size)}>` }
  const mime = declared ?? sniffed
  const guessed = !declared && mime !== undefined
  return {
    value,
    size,
    base64: { payloadStart, mime, guessed },
    placeholder: `<base64 · ${formatSize(size)}${mime ? ` · ${mime}${guessed ? "?" : ""}` : ""}>`,
  }
}

// Saving a base64 value writes the decoded bytes; any other string is saved as UTF-8.
export function largeValueBytes(large: LargeValue): Uint8Array {
  return large.base64
    ? new Uint8Array(
        Buffer.from(large.value.slice(large.base64.payloadStart), "base64"),
      )
    : new TextEncoder().encode(large.value)
}

export interface HiddenValue {
  // The value itself identifies it, so it stays the same when live text grows
  // or is formatted (and possibly reordered) once the stream settles.
  key: string
  // The original token as it appears in the source text.
  token: string
  // Range of the shown token in the returned text.
  start: number
  end: number
  large: LargeValue
  revealed: boolean
}

// Replaces long JSON string tokens with quoted placeholders, so the text stays
// valid JSON for highlighting and folding. The source text is never changed.
export function hideLargeJsonStrings(
  text: string,
  revealed: ReadonlySet<string> = new Set(),
): { text: string; values: HiddenValue[] } {
  const parts: string[] = []
  const values: HiddenValue[] = []
  let copied = 0
  let shift = 0
  let open = text.indexOf('"')
  while (open >= 0) {
    let close = text.indexOf('"', open + 1)
    for (;;) {
      if (close < 0) break
      let backslashes = 0
      while (text.charCodeAt(close - 1 - backslashes) === 92) backslashes++
      if (backslashes % 2 === 0) break
      close = text.indexOf('"', close + 1)
    }
    // An unterminated tail (a partial stream) stays as received.
    if (close < 0) break
    if (close - open - 1 > LARGE_VALUE_LIMIT) {
      const token = text.slice(open, close + 1)
      let value: unknown
      try {
        value = JSON.parse(token)
      } catch {
        // Not a JSON string literal (for example, it spans a raw newline).
      }
      const large =
        typeof value === "string" ? describeLargeValue(value) : undefined
      if (large) {
        const key = large.value
        const show = revealed.has(key)
          ? token
          : JSON.stringify(large.placeholder)
        parts.push(text.slice(copied, open), show)
        copied = close + 1
        values.push({
          key,
          token,
          start: open + shift,
          end: open + shift + show.length,
          large,
          revealed: revealed.has(key),
        })
        shift += show.length - token.length
      }
    }
    open = text.indexOf('"', close + 1)
  }
  if (!values.length) return { text, values }
  parts.push(text.slice(copied))
  return { text: parts.join(""), values }
}

// The value whose token holds offset, else the first one on the same line.
export function hiddenValueAt(
  text: string,
  values: readonly HiddenValue[],
  offset: number,
): HiddenValue | undefined {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1
  const newline = text.indexOf("\n", offset)
  const lineEnd = newline < 0 ? text.length : newline
  return (
    values.find((value) => value.start <= offset && offset <= value.end) ??
    values.find((value) => value.start >= lineStart && value.start <= lineEnd)
  )
}

// Puts the original tokens back into text copied from the shown text, which
// starts at shownStart. A placeholder cut by the selection edge stays as shown.
export function restoreHiddenValues(
  values: readonly HiddenValue[],
  copied: string,
  shownStart: number,
): string {
  const parts: string[] = []
  let position = 0
  for (const value of values) {
    // A value cut by the start of the selection stays as shown.
    if (value.revealed || value.start < shownStart) continue
    const placeholder = JSON.stringify(value.large.placeholder)
    // Copied text is a contiguous slice of the shown text (folded rows copy
    // their whole block), so only the exact offset is a hidden value: a
    // literal string that reads like a placeholder elsewhere stays as is.
    const index = value.start - shownStart
    if (index < position || !copied.startsWith(placeholder, index)) continue
    parts.push(copied.slice(position, index), value.token)
    position = index + placeholder.length
  }
  if (!parts.length) return copied
  parts.push(copied.slice(position))
  return parts.join("")
}
