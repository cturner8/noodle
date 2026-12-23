import type {
  CookiePair,
  NetworkEvent,
  Request,
  Response,
  ResponseCookie,
  SseEvent,
} from "../schema"
import { STREAM_RETAIN_LIMIT } from "../executionBounds"
import type { ResponseExecutionResults } from "../executionResults"

// Live body progress after response headers arrive; text is set only for textual content types.
export interface SendStream {
  status: number
  statusText: string
  headers: Record<string, string>
  bytes: number
  text?: string
  events?: SseEvent[]
  truncated: boolean
  sentHeaders?: Record<string, string>
  sentCookies?: CookiePair[]
  cookies?: ResponseCookie[]
}

export type SendState =
  | { status: "idle" }
  | {
      status: "sending"
      request: Request
      network: NetworkEvent[]
      stream?: SendStream
    }
  | {
      status: "done"
      requestId?: string
      response: Response
      execution?: ResponseExecutionResults
      cancelled?: true
    }
  | {
      status: "error"
      request: Request
      error: Error
      execution?: ResponseExecutionResults
    }

// A live text stream is shown and gated like a done response until the send settles.
export function responseView(state: SendState): SendState {
  const stream = state.status === "sending" ? state.stream : undefined
  if (stream?.text === undefined) return state
  return {
    status: "done",
    response: {
      status: stream.status,
      statusText: stream.statusText,
      headers: stream.headers,
      body: stream.text,
      bodyKind: "text",
      timeMs: 0,
      sentHeaders: stream.sentHeaders,
      sentCookies: stream.sentCookies,
      cookies: stream.cookies,
      ...(stream.events && { events: stream.events }),
      ...(stream.truncated && { bodyTruncated: true }),
      // Live text also stops at the retain limit when the transport keeps the
      // whole body, so the pane shows the same notice until the send settles.
      ...((stream.truncated || stream.bytes > STREAM_RETAIN_LIMIT) && {
        receivedBytes: stream.bytes,
      }),
    },
  }
}

export function startSend(state: SendState, req: Request): SendState {
  if (state.status === "sending") return state
  return { status: "sending", request: req, network: [] }
}

export function finishSend(
  _state: SendState,
  req: Request,
  res: Response,
  execution?: ResponseExecutionResults,
): SendState {
  return { status: "done", requestId: req.id, response: res, execution }
}

export function failSend(
  _state: SendState,
  req: Request,
  error: Error,
  execution?: ResponseExecutionResults,
): SendState {
  return { status: "error", request: req, error, execution }
}
