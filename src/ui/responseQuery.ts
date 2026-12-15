import { JSONPath } from "jsonpath-plus"
import { parseResponseBody } from "../response"
import type { LargeValue } from "./largeValue"

export type ResponseQueryResult =
  | { kind: "success"; body: string; matchCount: number }
  | { kind: "invalid-json"; message: string }
  | { kind: "invalid-expression"; message: string }

/** Whether the Body filter is closed, or open with focus in its input or results. */
export type ResponseQueryState = "closed" | "input" | "results"

export interface ResponseQueryController {
  canOpen: () => boolean
  isOpen: () => boolean
  open: () => boolean
  canToggleView?: () => boolean
  toggleView?: () => void
  // The large value under the Source cursor or on the selected Visual row.
  largeValue?: () => LargeValue | undefined
}

export function queryResponseBody(
  body: string,
  expression: string,
): ResponseQueryResult {
  const parsed = parseResponseBody(body)
  if (parsed.kind === "invalid-json") return parsed
  return queryParsedResponseBody(parsed.value, expression)
}

export { parseResponseBody }

export function queryParsedResponseBody(
  value: unknown,
  expression: string,
): Exclude<ResponseQueryResult, { kind: "invalid-json" }> {
  try {
    const matches = JSONPath({
      path: expression,
      json: value as never,
      wrap: true,
    })
    return {
      kind: "success",
      body: JSON.stringify(matches, null, 2),
      matchCount: Array.isArray(matches) ? matches.length : 0,
    }
  } catch (error) {
    return {
      kind: "invalid-expression",
      message: `Invalid JSONPath: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
