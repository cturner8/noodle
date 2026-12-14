import { parseJsonPreservingNumbers } from "./lang/formatJson"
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

export function parseNdjsonBody(text: string): NdjsonItem[] {
  const parser = createNdjsonParser()
  return [...parser.push(text), ...parser.end()]
}
