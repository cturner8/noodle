import { isRawJsonNumber, parseJsonPreservingNumbers } from "./lang/formatJson"
import { parsedResponseContentType } from "./responseBody"

// line is the 1-based physical line in the body, so it matches Source line numbers.
export type NdjsonItem =
  | { line: number; value: unknown }
  | { line: number; invalid: true; error: string; text: string }

export interface NdjsonParser {
  // Complete lines in text; the unterminated tail waits for more text or end().
  push(text: string): NdjsonItem[]
  // The final line, which NDJSON allows to end without a newline.
  end(): NdjsonItem[]
}

export function isNdjsonResponse(headers: Record<string, string>): boolean {
  const mime = parsedResponseContentType(headers)
  return mime === "application/x-ndjson" || mime === "application/ndjson"
}

// Blank lines are skipped. Work is linear: each push scans only its own text.
export function createNdjsonParser(): NdjsonParser {
  let pending = ""
  let line = 0
  const parseLine = (raw: string, items: NdjsonItem[]) => {
    line++
    const text = raw.endsWith("\r") ? raw.slice(0, -1) : raw
    if (!text.trim()) return
    try {
      items.push({ line, value: parseJsonPreservingNumbers(text) })
    } catch (error) {
      items.push({
        line,
        invalid: true,
        error: error instanceof Error ? error.message : String(error),
        text,
      })
    }
  }
  return {
    push(text) {
      const items: NdjsonItem[] = []
      let start = 0
      for (
        let end = text.indexOf("\n");
        end >= 0;
        end = text.indexOf("\n", start)
      ) {
        parseLine(pending + text.slice(start, end), items)
        pending = ""
        start = end + 1
      }
      pending += text.slice(start)
      return items
    },
    end() {
      const items: NdjsonItem[] = []
      if (pending) parseLine(pending, items)
      pending = ""
      return items
    },
  }
}

// partial: the body is a cut-off prefix, so its unterminated last line is skipped.
export function parseNdjsonBody(text: string, partial = false): NdjsonItem[] {
  const parser = createNdjsonParser()
  const items = parser.push(text)
  return partial ? items : [...items, ...parser.end()]
}

// Result objects whose NDJSON items are built only when they are serialized as
// JSON, so human output, downloads, and retained Runner results never hold them.
export const ndjsonItemsFor = new WeakMap<object, () => NdjsonItem[]>()

// Redacts decoded strings and keys: a body can hold a secret behind an escape
// (such as "\/") that text redaction does not match.
export function mapNdjsonStrings(
  items: NdjsonItem[],
  map: (text: string) => string,
): NdjsonItem[] {
  const pending: unknown[] = []
  const copy = (value: unknown): unknown => {
    if (typeof value === "string") return map(value)
    if (value === null || typeof value !== "object" || isRawJsonNumber(value))
      return value
    const target: unknown[] | Record<string, unknown> = Array.isArray(value)
      ? []
      : {}
    pending.push([value, target])
    return target
  }
  const result = items.map((item) =>
    "invalid" in item
      ? { ...item, error: map(item.error), text: map(item.text) }
      : { line: item.line, value: copy(item.value) },
  )
  while (pending.length) {
    const [source, target] = pending.pop() as [
      Record<string, unknown>,
      Record<string, unknown>,
    ]
    for (const [key, value] of Object.entries(source))
      Object.defineProperty(target, Array.isArray(source) ? key : map(key), {
        value: copy(value),
        enumerable: true,
        writable: true,
        configurable: true,
      })
  }
  return result
}
