import { createScriptSourceResolver } from "../scriptSourceResolver"
import { useCallback, useEffect, useRef, useState } from "react"
import type { Dispatch, SetStateAction } from "react"
import type {
  Collection,
  Environment,
  NetworkEvent,
  Request,
  Response,
} from "../schema"
import type { ProxyPolicy } from "../proxy"
import type { TlsPolicy } from "../tls"
import type { CollectionCookieJar } from "../cookies"
import { startSend, type SendState, type SendStream } from "../ui/sendState"
import type { BodyProgress } from "../requests/send"
import type { SseEvent } from "../schema"
import { STREAM_EVENT_LIMIT, STREAM_RETAIN_LIMIT } from "../executionBounds"
import {
  classifyResponseBody,
  parsedResponseContentType,
} from "../responseBody"
import type { ResponseExecutionResults } from "../executionResults"
import { RunScope } from "../runScope"
import { persistResponseCaptures, persistScriptChanges } from "../app/services"
import type { RedactionSecret } from "../secrets/redact"
import { executeRequestLifecycle } from "../requestLifecycle"

// Live flushes start at 100 ms and slow to 1 s as the text grows, bounding re-render cost.
const STREAM_PUBLISH_MS = 100
const streamPublishMs = (stream: SendStream) =>
  Math.min(
    1000,
    STREAM_PUBLISH_MS + Math.floor((stream.text?.length ?? 0) / 10_000),
  )

type CachedResult =
  | {
      status: "done"
      requestId: string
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

export type SendCompleteResult =
  | {
      status: "done"
      response: Response
      execution?: ResponseExecutionResults
    }
  | {
      status: "error"
      request: Request
      error: Error
      execution?: ResponseExecutionResults
    }
  | {
      status: "cancelled"
      request: Request
      error: Error
      response?: Response
      execution?: ResponseExecutionResults
    }

export interface UseResponseResult {
  state: SendState
  trySend: () => void
  cancelSend: () => void
}

export function useResponse(
  selectedRequest: Request | null,
  env?: Environment | null,
  onComplete?: (
    req: Request,
    result: SendCompleteResult,
    dispatchEnvironment?: Environment,
    runSecretValues?: RedactionSecret[],
    prepared?: boolean,
  ) => void,
  collection?: Collection,
  requestPath?: string,
  proxyPolicy?: ProxyPolicy,
  tlsPolicy?: TlsPolicy,
  cookies?: CollectionCookieJar | null,
  collectionDir?: string,
  onEnvironmentPersisted?: () => Promise<void>,
): UseResponseResult {
  const [state, setState] = useState<SendState>({ status: "idle" })
  const cacheRef = useRef<Map<string, CachedResult>>(new Map())
  const abortRef = useRef<AbortController | null>(null)
  const latestSignalsRef = useRef<Map<string, AbortSignal>>(new Map())
  const visibleSignalRef = useRef<AbortSignal | null>(null)
  const selectedRequestIdRef = useRef(selectedRequest?.id)

  useEffect(() => {
    if (selectedRequestIdRef.current !== selectedRequest?.id)
      visibleSignalRef.current = null
    selectedRequestIdRef.current = selectedRequest?.id
    if (!selectedRequest) {
      setState({ status: "idle" })
      return
    }
    const cached = cacheRef.current.get(selectedRequest.id)
    if (cached) {
      if (cached.status === "done") {
        setState(cached)
      } else {
        setState(cached)
      }
    } else {
      setState({ status: "idle" })
    }
  }, [selectedRequest?.id])

  const onCompleteRef = useRef(onComplete)
  useEffect(() => {
    onCompleteRef.current = onComplete
  }, [onComplete])

  const trySend = useCallback(() => {
    const req = selectedRequest
    if (req === null || visibleSignalRef.current) return
    const controller = new AbortController()
    abortRef.current = controller
    latestSignalsRef.current.set(req.id, controller.signal)
    visibleSignalRef.current = controller.signal
    setState((prev) => startSend(prev, req))
    void runSend(
      req,
      env ?? undefined,
      controller.signal,
      setState,
      cacheRef,
      abortRef,
      latestSignalsRef,
      visibleSignalRef,
      selectedRequestIdRef,
      onCompleteRef,
      collection,
      requestPath,
      proxyPolicy,
      tlsPolicy,
      cookies,
      collectionDir,
      onEnvironmentPersisted,
    )
  }, [
    selectedRequest,
    env,
    collection,
    requestPath,
    proxyPolicy,
    tlsPolicy,
    cookies,
    collectionDir,
    onEnvironmentPersisted,
  ])

  const cancelSend = useCallback(() => {
    abortRef.current?.abort()
  }, [])

  return { state, trySend, cancelSend }
}

async function runSend(
  req: Request,
  env: Environment | undefined,
  signal: AbortSignal,
  setState: Dispatch<SetStateAction<SendState>>,
  cacheRef: React.RefObject<Map<string, CachedResult>>,
  abortRef: React.RefObject<AbortController | null>,
  latestSignalsRef: React.RefObject<Map<string, AbortSignal>>,
  visibleSignalRef: React.RefObject<AbortSignal | null>,
  selectedRequestIdRef: React.RefObject<string | undefined>,
  onCompleteRef: React.RefObject<
    | ((
        req: Request,
        result: SendCompleteResult,
        dispatchEnvironment?: Environment,
        runSecretValues?: RedactionSecret[],
        prepared?: boolean,
      ) => void)
    | undefined
  >,
  collection?: Collection,
  requestPath?: string,
  proxyPolicy?: ProxyPolicy,
  tlsPolicy?: TlsPolicy,
  cookies?: CollectionCookieJar | null,
  collectionDir?: string,
  onEnvironmentPersisted?: () => Promise<void>,
): Promise<void> {
  const runScope = new RunScope()
  const publishResult = (result: CachedResult) => {
    if (latestSignalsRef.current.get(req.id) !== signal) return
    cacheRef.current.set(req.id, result)
    setState((prev) =>
      latestSignalsRef.current.get(req.id) === signal &&
      selectedRequestIdRef.current === req.id
        ? result
        : prev,
    )
  }
  const resetCancelled = () => {
    if (latestSignalsRef.current.get(req.id) !== signal) return
    setState((prev) =>
      latestSignalsRef.current.get(req.id) === signal &&
      selectedRequestIdRef.current === req.id &&
      prev.status === "sending" &&
      prev.request.id === req.id
        ? { status: "idle" }
        : prev,
    )
  }
  // Throttled live body: publish at most every STREAM_PUBLISH_MS, always including the latest progress.
  let streamTimer: ReturnType<typeof setTimeout> | undefined
  let streamDirty = false
  let stream: SendStream | undefined
  let decoder: TextDecoder | undefined
  let textDecided = false
  const events: SseEvent[] = []
  const flushStream = () => {
    if (!stream || latestSignalsRef.current.get(req.id) !== signal) return
    const next = { ...stream, ...(stream.events && { events: [...events] }) }
    setState((prev) =>
      latestSignalsRef.current.get(req.id) === signal &&
      selectedRequestIdRef.current === req.id &&
      prev.status === "sending" &&
      prev.request.id === req.id
        ? { ...prev, stream: next }
        : prev,
    )
  }
  const publishStream = () => {
    if (streamTimer) {
      streamDirty = true
      return
    }
    flushStream()
    streamTimer = setTimeout(
      () => {
        streamTimer = undefined
        if (!streamDirty) return
        streamDirty = false
        publishStream()
      },
      stream ? streamPublishMs(stream) : STREAM_PUBLISH_MS,
    )
  }
  const onBodyProgress = (progress: BodyProgress) => {
    if (signal.aborted || latestSignalsRef.current.get(req.id) !== signal)
      return
    if (!stream)
      stream = {
        status: progress.status,
        statusText: progress.statusText,
        headers: progress.headers,
        bytes: 0,
        truncated: false,
        sentHeaders: progress.sentHeaders,
        sentCookies: progress.sentCookies,
        cookies: progress.cookies,
        ...(progress.events && { events }),
      }
    // Classify like the settled response: by a usable Content-Type at once,
    // otherwise by sniffing the first bytes as a stream prefix.
    if (
      !textDecided &&
      (progress.chunk.byteLength || parsedResponseContentType(progress.headers))
    ) {
      textDecided = true
      if (
        classifyResponseBody(progress.chunk, progress.headers, true) === "text"
      ) {
        decoder = new TextDecoder()
        stream.text = ""
      }
    }
    // Live text keeps at most STREAM_RETAIN_LIMIT bytes, also for responses the
    // transport does not cap (with Content-Length). The settled response replaces it.
    const room =
      STREAM_RETAIN_LIMIT - (progress.bytes - progress.chunk.byteLength)
    if (decoder && !stream.truncated && room > 0) {
      const chunk = progress.chunk.subarray(0, room)
      if (chunk.byteLength)
        stream.text += decoder.decode(chunk, { stream: true })
      // Retention ends here, so bytes held for an incomplete sequence are flushed.
      if (progress.truncated || progress.chunk.byteLength >= room)
        stream.text += decoder.decode()
    }
    // A chunk that reaches a cap also reports events the response does not retain.
    if (progress.events && !stream.truncated)
      for (const event of progress.events.slice(
        0,
        Math.min(
          progress.retainedEvents ?? progress.events.length,
          STREAM_EVENT_LIMIT - events.length,
        ),
      ))
        events.push(event)
    stream.bytes = progress.bytes
    stream.truncated = progress.truncated
    publishStream()
  }
  try {
    const lifecycle = await executeRequestLifecycle({
      scriptSources: createScriptSourceResolver(collectionDir, true),
      consoleTiming: true,
      request: req,
      runScope,
      environment: env,
      collection,
      requestPath,
      persistScriptChanges: (intents) =>
        persistScriptChanges(intents, env?.name, collectionDir),
      persistCaptures: (prepared, rawCaptures, execution) =>
        persistResponseCaptures(
          prepared,
          rawCaptures,
          execution,
          env?.name,
          collectionDir,
        ),
      onEnvironmentPersisted,
      transport: {
        signal,
        onNetworkEvent: (network: NetworkEvent[]) => {
          if (latestSignalsRef.current.get(req.id) !== signal) return
          setState((prev) =>
            latestSignalsRef.current.get(req.id) === signal &&
            selectedRequestIdRef.current === req.id &&
            prev.status === "sending" &&
            prev.request.id === req.id
              ? { ...prev, network }
              : prev,
          )
        },
        onBodyProgress,
        maxStreamBytes: STREAM_RETAIN_LIMIT,
        proxyPolicy,
        tlsPolicy,
        collectionDir,
        oauthMode: "interactive",
        ...(cookies ? { cookies } : {}),
      },
    })
    clearTimeout(streamTimer)

    if (lifecycle.status === "error") {
      const result = {
        status: "error" as const,
        request: lifecycle.request,
        error: lifecycle.error,
        execution: lifecycle.execution,
      }
      publishResult(result)
      onCompleteRef.current?.(
        lifecycle.request,
        result,
        env,
        lifecycle.secretValues,
        lifecycle.prepared !== undefined,
      )
      return
    }

    if (lifecycle.status === "cancelled") {
      if (lifecycle.response) {
        publishResult({
          status: "done",
          requestId: req.id,
          response: lifecycle.response,
          execution: lifecycle.execution,
          cancelled: true,
        })
      } else {
        resetCancelled()
      }
      onCompleteRef.current?.(
        lifecycle.request,
        {
          status: "cancelled",
          request: lifecycle.request,
          error: lifecycle.error,
          response: lifecycle.response,
          execution: lifecycle.execution,
        },
        env,
        lifecycle.secretValues,
        lifecycle.prepared !== undefined,
      )
      return
    }

    const response = lifecycle.response
    const execution = lifecycle.execution
    const result = {
      status: "done" as const,
      response,
      execution,
    }
    publishResult({ ...result, requestId: req.id })
    onCompleteRef.current?.(
      lifecycle.request,
      result,
      env,
      lifecycle.secretValues,
      true,
    )
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") {
      resetCancelled()
      return
    }
    const err = e instanceof Error ? e : new Error(String(e), { cause: e })
    const result = {
      status: "error" as const,
      request: req,
      error: err,
    }
    publishResult(result)
    onCompleteRef.current?.(req, result, env, undefined, false)
  } finally {
    clearTimeout(streamTimer)
    if (visibleSignalRef.current === signal) visibleSignalRef.current = null
    if (abortRef.current?.signal === signal) abortRef.current = null
  }
}
