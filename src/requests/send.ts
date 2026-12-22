import type {
  Auth,
  ConnectionPhases,
  CookiePair,
  Collection,
  Environment,
  Method,
  NetworkError,
  NetworkEvent,
  NetworkEventType,
  ParamEntry,
  Request,
  Response,
  ResponseCookie,
  SseEvent,
} from "../schema"
import { substitute, type SubstitutedRequest } from "./substitute"
import { createBodyValueResolver } from "../bodyTemplate"
import { mergeFolderOverrides } from "./mergeFolderOverrides"
import { PATH_TOKEN_RE } from "./pathParams"
import { withDefaultHttpsScheme } from "./url"
import { expandUserPath } from "../userPath"
import {
  classifyResponseBody,
  isStreamResponse,
  responseContentType,
} from "../responseBody"
import { createSseParser } from "../sse"
import {
  ACCEPT_ENCODING,
  decodeBody,
  parseContentEncoding,
} from "./contentEncoding"
import { STREAM_EVENT_LIMIT } from "../executionBounds"
import { proxyForUrl, type ProxyPolicy } from "../proxy"
import { tlsForUrl, type TlsPolicy } from "../tls"
import { clearAwsSignerHeaders, signAwsRequest } from "./awsSigV4"
import {
  createType1Message,
  createType3Message,
  getNtlmChallenge,
  type NtlmChallenge,
} from "./ntlm"
import { createNtlmConnection, type NtlmConnection } from "./ntlmConnection"
import { connectionFailureReason } from "./connectionFailure"
import { transport, type TransportInit } from "./httpTransport"
import { connectionPhases, type SentExchange } from "./socket"
import { parseResponseCookies, type CollectionCookieJar } from "../cookies"
import { signOAuth1Request, stripOAuth1Credentials } from "./oauth1"
import { resolveOAuth2Token, type OAuth2Mode } from "./oauth2"
import type { OAuthBrowserLauncher } from "./oauth2Browser"
import {
  environmentSecretValues,
  isSensitiveHeader,
  REDACTED,
  sensitiveHeaderValues,
  withTrimmed,
  type RedactionSecret,
} from "../secrets/redact"

const SENSITIVE_VALUE_CHAR = /[\p{L}\p{N}_]/u
const SENSITIVE_VALUE_DELIMITER = /[\s"'`=,:;!?&|()[\]{}<>]/u

function oauth1SensitiveRequestValues(
  url: string,
  body: BodyInit | null | undefined,
): string[] {
  const parameters = [...new URL(url).searchParams]
  if (typeof body === "string") {
    parameters.push(...new URLSearchParams(body))
  }
  return [
    ...new Set(
      parameters
        .filter(
          ([name]) => name === "oauth_signature" || name === "oauth_token",
        )
        .flatMap(([, value]) => {
          const encoded = new URLSearchParams({ value })
            .toString()
            .slice("value=".length)
          return encoded === value ? [value] : [value, encoded]
        }),
    ),
  ]
}

export interface TransportExecutionOptions {
  signal?: AbortSignal
  cancellationSignal?: AbortSignal | null
  onNetworkEvent?: (network: NetworkEvent[]) => void
  onSensitiveValues?: (values: string[]) => void
  onPreparedRequest?: (request: TransportRequest) => void
  proxyPolicy?: ProxyPolicy
  tlsPolicy?: TlsPolicy
  cookies?: CollectionCookieJar
  collectionDir?: string
  oauthMode?: OAuth2Mode
  openOAuthBrowser?: OAuthBrowserLauncher
  allowCrossOriginRedirects?: boolean
  knownSensitiveValues?: readonly RedactionSecret[]
  // A returned promise pauses body reading until it settles (stdout backpressure).
  onBodyProgress?: (progress: BodyProgress) => void | Promise<void>
  // Retained-bytes cap for stream bodies (event streams or no Content-Length).
  maxStreamBytes?: number
}

export interface BodyProgress {
  status: number
  statusText: string
  headers: Record<string, string>
  bytes: number
  chunks: number
  // Every received chunk, including bytes past the retained cap.
  chunk: Uint8Array
  truncated: boolean
  // Only in the first report, before any body bytes.
  sentHeaders?: Record<string, string>
  sentCookies?: CookiePair[]
  cookies: ResponseCookie[]
  // Newly parsed text/event-stream events in this chunk.
  events?: SseEvent[]
  // How many leading entries of events the response retains (byte or event cap).
  retainedEvents?: number
}

export interface RequestExecutionOptions extends TransportExecutionOptions {
  environment?: Environment
  collection?: Collection
  requestPath?: string
  resolveVariables?: boolean
}

export type TransportRequest = Omit<
  SubstitutedRequest,
  "scripts" | "captures" | "assertions"
>

export function interpolatePathParams(
  url: string,
  pathParams: ParamEntry[],
): string {
  let u: URL
  const isAbsolute = url.includes("://")
  try {
    u = isAbsolute ? new URL(url) : new URL(url, "https://noodle")
  } catch {
    return url
  }

  const entryByName = new Map<string, ParamEntry>()
  for (const p of pathParams) {
    entryByName.set(p.name, p)
  }

  const segments = u.pathname.split("/")
  let hasTokens = false
  for (const seg of segments) {
    if (PATH_TOKEN_RE.test(seg)) {
      hasTokens = true
      break
    }
  }
  if (!hasTokens) return url

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    segments[i] = seg.replace(PATH_TOKEN_RE, (_, name: string) => {
      const entry = entryByName.get(name)
      if (!entry || entry.value === "") {
        throw new Error(`requests.send: path parameter ":${name}" has no value`)
      }
      return encodeURIComponent(entry.value)
    })
  }

  u.pathname = segments.join("/")

  if (isAbsolute) return u.toString()
  return u.pathname + u.search
}

export async function send(
  req: Request,
  options: RequestExecutionOptions = {},
): Promise<Response> {
  const {
    environment,
    collection,
    requestPath,
    resolveVariables = true,
    ...transport
  } = options

  transport.signal?.throwIfAborted()
  transport.cancellationSignal?.throwIfAborted()
  const merged =
    collection && requestPath
      ? mergeFolderOverrides(req, collection, requestPath)
      : req
  const generatedSecrets: string[] = []
  return sendPrepared(
    substitute(
      merged,
      environment ?? { name: "", vars: {} },
      resolveVariables,
      createBodyValueResolver((value) => {
        generatedSecrets.push(value)
        transport.onSensitiveValues?.([value])
      }),
    ),
    {
      ...transport,
      knownSensitiveValues: [
        ...(transport.knownSensitiveValues ?? []),
        ...environmentSecretValues(environment),
        ...generatedSecrets,
      ],
    },
  )
}

export async function sendPrepared(
  substituted: TransportRequest,
  options: TransportExecutionOptions = {},
): Promise<Response> {
  const {
    signal: transportSignal,
    cancellationSignal,
    onNetworkEvent,
    onSensitiveValues,
    proxyPolicy,
    tlsPolicy,
    cookies,
    collectionDir,
    oauthMode = "cached-only",
    openOAuthBrowser,
    allowCrossOriginRedirects = true,
    knownSensitiveValues = [],
    onBodyProgress,
    maxStreamBytes,
  } = options

  const signal =
    transportSignal && cancellationSignal
      ? AbortSignal.any([transportSignal, cancellationSignal])
      : (transportSignal ?? cancellationSignal ?? undefined)
  signal?.throwIfAborted()

  if (
    cookies &&
    substituted.sendCookies !== false &&
    (cookies.status.state !== "unavailable" ||
      cookies.status.error.code === "lock-timeout")
  ) {
    // Storage failures are reflected by the jar status; HTTP still runs jar-less.
    await cookies.refresh().catch(() => {})
  }
  signal?.throwIfAborted()

  const headers = substituted.headers
  const params = substituted.params
  const pathParams = substituted.pathParams ?? []

  const urlWithPath = interpolatePathParams(
    withDefaultHttpsScheme(substituted.url),
    pathParams,
  )

  let finalUrl: string
  try {
    const u = new URL(urlWithPath)
    const paramKeys = new Set(params.map((e) => e.name))
    for (const key of paramKeys) {
      u.searchParams.delete(key)
    }
    for (const entry of params) {
      if (!entry.enabled) continue
      u.searchParams.append(entry.name, entry.value)
    }
    finalUrl = u.toString()
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    throw new Error(`requests.send: invalid url "${substituted.url}": ${msg}`, {
      cause: e,
    })
  }

  const authForParams = substituted.auth
  if (
    authForParams?.type === "api_key" &&
    authForParams.placement === "query"
  ) {
    const up = new URL(finalUrl)
    up.searchParams.append(authForParams.key, authForParams.value)
    finalUrl = up.toString()
  }

  const headersInst = new Headers(headers)
  const ah = authHeader(substituted.auth)
  const headerNames = [
    ...Object.keys(headers),
    ...(ah ? [ah.name] : []),
    ...(substituted.auth?.type === "oauth2"
      ? [substituted.auth.token_header]
      : []),
  ]
  if (ah) {
    headersInst.set(ah.name, ah.value)
  }
  if (substituted.auth?.type === "ntlm") {
    headersInst.delete("authorization")
  }

  let effectiveSignal = signal
  let timeoutSignal: AbortSignal | undefined
  if (substituted.timeout > 0) {
    timeoutSignal = AbortSignal.timeout(substituted.timeout)
    effectiveSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal
  }
  const checkAbort = (cause: unknown, abortSignal: AbortSignal | undefined) => {
    if (
      !(cause instanceof DOMException) ||
      !["AbortError", "TimeoutError"].includes(cause.name)
    )
      return
    if (
      (timeoutSignal?.aborted &&
        abortSignal?.reason === timeoutSignal.reason) ||
      (cause.name === "TimeoutError" &&
        (!abortSignal?.aborted ||
          (cancellationSignal !== undefined &&
            transportSignal?.aborted &&
            transportSignal !== cancellationSignal &&
            abortSignal?.reason === transportSignal.reason &&
            abortSignal?.reason !== cancellationSignal?.reason)))
    ) {
      const error = new DOMException("Request timed out", "TimeoutError")
      recordNetworkEvent(network, start, "error", error.message, onNetworkEvent)
      throw Object.assign(error, { network })
    }
    const error = new DOMException("Request cancelled", "AbortError")
    recordNetworkEvent(network, start, "error", error.message, onNetworkEvent)
    throw Object.assign(error, { network })
  }

  if (
    substituted.auth?.type === "aws_sigv4" &&
    substituted.bodyType === "multipart"
  ) {
    throw new Error(
      "requests.send: AWS SigV4 does not support multipart bodies",
    )
  }

  let substitutedBody = await bodyForSend(substituted, headersInst)
  if (
    substituted.auth?.type === "aws_sigv4" &&
    substitutedBody instanceof Blob
  ) {
    substitutedBody = Buffer.from(await substitutedBody.arrayBuffer())
  }
  const init: RequestInit = {
    method: substituted.method,
    headers: headersInst,
    body: substitutedBody,
    signal: effectiveSignal,
  }

  const start = performance.now()
  const network: NetworkEvent[] = []
  let oauth2Token: string | undefined
  if (substituted.auth?.type === "oauth2") {
    if (
      substituted.auth.token_placement === "header" &&
      !substituted.auth.token_header.trim()
    ) {
      throw new Error("requests.send: OAuth 2 token_header must not be empty")
    }
    if (
      substituted.auth.token_placement === "query" &&
      !substituted.auth.token_query_key.trim()
    ) {
      throw new Error(
        "requests.send: OAuth 2 token_query_key must not be empty",
      )
    }
    try {
      oauth2Token = (
        await resolveOAuth2Token(substituted.auth, {
          collectionDir,
          mode: oauthMode,
          // Browser authorization owns its five-minute timeout. The request
          // timeout still applies to each token/resource HTTP call.
          signal,
          proxyPolicy,
          tlsPolicy,
          openBrowser: openOAuthBrowser,
          onAuthEvent: (message) =>
            recordNetworkEvent(network, start, "auth", message, onNetworkEvent),
        })
      ).token
    } catch (e) {
      // The token transport already classifies its own timeout errors.
      checkAbort(e, e === signal?.reason ? signal : undefined)
      throw networkFailure(
        `requests.send: ${e instanceof Error ? e.message : String(e)}`,
        e,
        network,
        start,
        onNetworkEvent,
      )
    }
  }
  let res: globalThis.Response
  let currentUrl = finalUrl
  let currentInit: RequestInit = { ...init, redirect: "manual" }
  let redirectCount = 0
  let awsSigningEnabled = substituted.auth?.type === "aws_sigv4"
  let ntlmEnabled = substituted.auth?.type === "ntlm"
  let oauth1SigningEnabled = substituted.auth?.type === "oauth1"
  let oauth2Enabled = substituted.auth?.type === "oauth2"
  let sentCookies: CookiePair[] = []
  let sentHeaders: Record<string, string> | undefined
  const legs: ({ status: number; ttfbMs: number } & ConnectionPhases)[] = []
  let headersAt = start
  const maxRedirects = substituted.maxRedirects ?? 5
  const followRedirects = substituted.followRedirects ?? true

  while (true) {
    let proxyRoute
    try {
      proxyRoute = proxyPolicy
        ? proxyForUrl(proxyPolicy, currentUrl)
        : undefined
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      throw networkFailure(
        `requests.send: ${msg}`,
        e,
        network,
        start,
        onNetworkEvent,
      )
    }
    if (proxyRoute) {
      recordNetworkEvent(
        network,
        start,
        "proxy",
        proxyRoute.kind === "proxy"
          ? `Proxy: ${proxyRoute.source}`
          : proxyRoute.reason === "bypass"
            ? "Proxy: bypassed"
            : proxyRoute.reason === "cli"
              ? "Proxy: disabled by --noproxy"
              : proxyRoute.reason === "off"
                ? "Proxy: off"
                : "Proxy: direct",
        onNetworkEvent,
      )
    }
    let resolvedTls
    try {
      resolvedTls = await tlsForUrl(substituted, currentUrl, tlsPolicy)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      throw networkFailure(
        `requests.send: ${msg}`,
        e,
        network,
        start,
        onNetworkEvent,
      )
    }
    for (const message of resolvedTls.messages) {
      recordNetworkEvent(network, start, "tls", message, onNetworkEvent)
    }
    let ntlmConnection: NtlmConnection | undefined
    const fetchOnce = async (authorization?: string) => {
      const legHeaders = new Headers(currentInit.headers)
      let requestUrl = currentUrl
      if (ntlmEnabled) {
        if (authorization) legHeaders.set("authorization", authorization)
        else legHeaders.delete("authorization")
      }
      if (oauth2Enabled && oauth2Token && substituted.auth?.type === "oauth2") {
        if (substituted.auth.token_placement === "header") {
          legHeaders.set(
            substituted.auth.token_header,
            substituted.auth.token_prefix
              ? `${substituted.auth.token_prefix} ${oauth2Token}`
              : oauth2Token,
          )
        } else {
          const tokenUrl = new URL(currentUrl)
          tokenUrl.searchParams.set(
            substituted.auth.token_query_key,
            oauth2Token,
          )
          requestUrl = tokenUrl.toString()
        }
      }
      if (cookies && substituted.sendCookies !== false) {
        const jarHeader = cookies.cookieHeaderFor(currentUrl)
        if (options.onPreparedRequest)
          onSensitiveValues?.(
            parseCookieHeader(jarHeader).map((cookie) => cookie.value),
          )
        if (jarHeader) {
          const existing = legHeaders.get("cookie")
          legHeaders.set(
            "cookie",
            existing ? mergeCookieHeader(existing, jarHeader) : jarHeader,
          )
        }
      }
      const legInit: RequestInit = {
        ...currentInit,
        headers: legHeaders,
        ...(ntlmEnabled ? { keepalive: true } : {}),
      }
      sentCookies = parseCookieHeader(legHeaders.get("cookie"))
      recordNetworkEvent(
        network,
        start,
        "request",
        `${legInit.method ?? substituted.method} ${networkUrl(currentUrl)}`,
        onNetworkEvent,
      )
      const proxied = proxyRoute?.kind === "proxy"
      const hiddenHost = isSecretHost(currentUrl, knownSensitiveValues)
      const onSend = (exchange: SentExchange) => {
        sentHeaders = hiddenHost
          ? Object.fromEntries(
              Object.entries(exchange.headers).map(([name, value]) => [
                name,
                name.toLowerCase() === "host" ? REDACTED : value,
              ]),
            )
          : exchange.headers
        // A proxy's own address stays private, like its URL.
        const peer = proxied
          ? " through the proxy"
          : exchange.address && !hiddenHost
            ? ` to ${exchange.address}`
            : ""
        recordNetworkEvent(
          network,
          start,
          "connection",
          `${exchange.reused ? "Reused connection" : "Connected"}${peer}`,
          onNetworkEvent,
        )
        if (exchange.tls)
          recordNetworkEvent(
            network,
            start,
            "tls",
            [
              exchange.tls.protocol,
              // A self-signed certificate names its own host as the issuer.
              ...(exchange.tls.issuer && !hiddenHost
                ? [`certificate issued by ${exchange.tls.issuer}`]
                : []),
              ...exchange.tls.certificate,
            ].join(" · "),
            onNetworkEvent,
          )
      }
      let response: globalThis.Response
      let legStart = 0
      try {
        let signedInit =
          awsSigningEnabled && substituted.auth?.type === "aws_sigv4"
            ? signAwsRequest(currentUrl, legInit, substituted.auth)
            : legInit
        if (oauth1SigningEnabled && substituted.auth?.type === "oauth1") {
          const signed = await signOAuth1Request(
            currentUrl,
            signedInit,
            substituted.auth,
            collectionDir,
          )
          requestUrl = signed.url
          signedInit = signed.init
        }
        onSensitiveValues?.([
          ...sensitiveHeaderValues(
            headersToObject(new Headers(signedInit.headers)),
          ),
          ...(oauth1SigningEnabled
            ? oauth1SensitiveRequestValues(requestUrl, signedInit.body)
            : []),
          ...(oauth2Token ? [oauth2Token] : []),
        ])
        options.onPreparedRequest?.({
          ...substituted,
          url: requestUrl,
          method: (signedInit.method ?? substituted.method) as Method,
          headers: headersToObject(new Headers(signedInit.headers)),
          params: [...new URL(requestUrl).searchParams].map(
            ([name, value]) => ({ name, value, enabled: true }),
          ),
          ...(signedInit.body == null
            ? {
                body: undefined,
                bodyType: "none",
                formData: undefined,
                filePath: undefined,
              }
            : typeof signedInit.body === "string" &&
                substituted.bodyType !== "urlencoded"
              ? { body: signedInit.body }
              : { body: undefined }),
        })
        legStart = performance.now()
        if (ntlmEnabled) {
          ntlmConnection ??= await createNtlmConnection(
            currentUrl,
            signedInit,
            proxyRoute?.kind === "proxy" ? proxyRoute.url : undefined,
            resolvedTls.options,
          )
          response = await ntlmConnection.request(
            legHeaders,
            () => {
              headersAt = performance.now()
            },
            onSend,
          )
        } else {
          // decompress: false exposes the wire bytes, but Bun then stops
          // sending Accept-Encoding. Added after signing, so it stays unsigned.
          const wireHeaders = new Headers(signedInit.headers)
          if (!wireHeaders.has("accept-encoding"))
            wireHeaders.set("accept-encoding", ACCEPT_ENCODING)
          const fetchInit: TransportInit = {
            ...signedInit,
            headers: wireHeaders,
            decompress: false,
            onSend,
            headerNames,
          }
          if (proxyRoute?.kind === "proxy") fetchInit.proxy = proxyRoute.url
          if (resolvedTls.options) fetchInit.tls = resolvedTls.options
          response = await transport.fetch(requestUrl, fetchInit)
          headersAt = performance.now()
        }
      } catch (e) {
        checkAbort(e, effectiveSignal)
        const reason = connectionFailureReason(
          e,
          currentUrl,
          proxied,
          hiddenHost,
        )
        throw networkFailure(
          `requests.send: fetch failed${reason ? `: ${reason}` : ""}`,
          e,
          network,
          start,
          onNetworkEvent,
          reason && reason[0]!.toUpperCase() + reason.slice(1),
        )
      }
      legs.push({
        status: response.status,
        ttfbMs: headersAt - legStart,
        ...connectionPhases(response),
      })
      recordNetworkEvent(
        network,
        start,
        "response",
        `${response.status} ${response.statusText || "Response"} - ${[...response.headers].length} headers`,
        onNetworkEvent,
      )
      if (cookies) {
        cookies.storeResponseCookies(currentUrl, response.headers)
      }
      if (options.onPreparedRequest)
        onSensitiveValues?.(
          parseResponseCookies(response.headers).map((cookie) => cookie.value),
        )
      return response
    }

    const challengeFor = (response: globalThis.Response): NtlmChallenge => {
      try {
        return getNtlmChallenge(response.headers.get("www-authenticate"))
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        throw networkFailure(
          `requests.send: invalid NTLM challenge: ${message}`,
          e,
          network,
          start,
          onNetworkEvent,
        )
      }
    }

    const consumeChallenge = async (response: globalThis.Response) => {
      try {
        await response.arrayBuffer()
      } catch (e) {
        checkAbort(e, effectiveSignal)
        throw networkFailure(
          "requests.send: failed to consume NTLM challenge response",
          e,
          network,
          start,
          onNetworkEvent,
        )
      }
    }

    try {
      res = await fetchOnce()
      if (
        ntlmEnabled &&
        substituted.auth?.type === "ntlm" &&
        res.status === 401
      ) {
        let challenge = challengeFor(res)
        let type1: Buffer | undefined

        if (
          challenge.kind === "offer" ||
          (challenge.kind === "type2" && challenge.message.requiresMic)
        ) {
          await consumeChallenge(res)
          type1 = createType1Message()
          const scheme = challenge.scheme
          res = await fetchOnce(`${scheme} ${type1.toString("base64")}`)
          challenge = res.status === 401 ? challengeFor(res) : { kind: "none" }
        }

        if (challenge.kind === "type2") {
          await consumeChallenge(res)
          const type3 = createType3Message(
            challenge.message,
            substituted.auth,
            { type1 },
          )
          res = await fetchOnce(
            `${challenge.scheme} ${type3.toString("base64")}`,
          )
        }
      }
    } finally {
      ntlmConnection?.close()
    }

    if (!followRedirects || ![301, 302, 303, 307, 308].includes(res.status)) {
      break
    }

    const loc = res.headers.get("location")
    if (!loc) break
    // Nothing reads a followed redirect's body; release its connection.
    void res.body?.cancel().catch(() => {})

    if (redirectCount >= maxRedirects) {
      throw networkFailure(
        `requests.send: max redirects (${maxRedirects}) exceeded`,
        undefined,
        network,
        start,
        onNetworkEvent,
      )
    }
    redirectCount++

    const previousUrl = new URL(currentUrl)
    let nextUrl: URL
    try {
      nextUrl = new URL(loc, previousUrl)
    } catch (e) {
      throw networkFailure(
        "requests.send: invalid redirect location",
        e,
        network,
        start,
        onNetworkEvent,
      )
    }
    if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
      throw networkFailure(
        `requests.send: redirect URL uses unsupported scheme "${nextUrl.protocol}"`,
        undefined,
        network,
        start,
        onNetworkEvent,
      )
    }
    if (previousUrl.protocol === "https:" && nextUrl.protocol === "http:") {
      throw networkFailure(
        "requests.send: refusing HTTPS to HTTP redirect downgrade",
        undefined,
        network,
        start,
        onNetworkEvent,
      )
    }
    const changes: string[] = []
    const dropsBody =
      res.status === 303 ||
      ((res.status === 301 || res.status === 302) &&
        currentInit.method === "POST")
    const previousHeaders = [...new Headers(currentInit.headers).keys()]
    if (previousUrl.origin !== nextUrl.origin) {
      if (!allowCrossOriginRedirects) {
        throw networkFailure(
          "requests.send: refusing a cross-origin redirect for a credential-bearing request",
          undefined,
          network,
          start,
          onNetworkEvent,
        )
      }
      if (
        !dropsBody &&
        bodyContainsKnownSensitiveValue(
          currentInit.body,
          substituted.bodyType,
          knownSensitiveValues,
        )
      ) {
        throw networkFailure(
          "requests.send: refusing a cross-origin redirect that would forward a credential-bearing request body",
          undefined,
          network,
          start,
          onNetworkEvent,
        )
      }
      if (
        awsSigningEnabled ||
        ntlmEnabled ||
        oauth1SigningEnabled ||
        oauth2Enabled
      )
        changes.push("auth not forwarded")
      awsSigningEnabled = false
      ntlmEnabled = false
      oauth1SigningEnabled = false
      oauth2Enabled = false
      nextUrl = new URL(stripOAuth1Credentials(nextUrl.toString()))
      if (substituted.auth?.type === "oauth2") {
        nextUrl.searchParams.delete(substituted.auth.token_query_key)
      }
      const keptHeaders = clearAwsSignerHeaders(
        stripCrossOriginCredentials(
          currentInit.headers,
          substituted.auth?.type === "oauth2"
            ? substituted.auth.token_header
            : ah?.name,
          knownSensitiveValues,
        ),
      )
      currentInit = { ...currentInit, headers: keptHeaders }
    }
    currentUrl = nextUrl.toString()

    if (dropsBody) {
      if (currentInit.body != null) changes.unshift("body dropped")
      if (currentInit.method !== "GET")
        changes.unshift(`${currentInit.method} became GET`)
      const newHeaders = new Headers(currentInit.headers)
      newHeaders.delete("content-type")
      newHeaders.delete("content-length")

      currentInit = {
        ...currentInit,
        method: "GET",
        body: undefined,
        headers: newHeaders,
      }
    }
    const kept = new Headers(currentInit.headers)
    // The user's spelling, so a name that is a secret still gets redacted.
    const removed = previousHeaders
      .filter((name) => !kept.has(name))
      .map((name) => headerNames.find((n) => n.toLowerCase() === name) ?? name)
    if (removed.length) changes.push(`removed ${removed.join(", ")}`)
    recordNetworkEvent(
      network,
      start,
      "redirect",
      [`${res.status} -> ${networkUrl(currentUrl)}`, ...changes].join(" · "),
      onNetworkEvent,
    )
  }

  // NTLM bodies arrive here already buffered in memory, so they report one chunk.
  const responseHeaders = headersToObject(res.headers)
  const eventStream =
    responseContentType(responseHeaders) === "text/event-stream"
  const cap =
    maxStreamBytes !== undefined && isStreamResponse(responseHeaders)
      ? maxStreamBytes
      : Infinity
  const retainedChunks: Uint8Array[] = []
  const events: SseEvent[] = []
  // Capped streams also cap retained events, since tiny events cost far more than their bytes.
  const eventCap = cap === Infinity ? Infinity : STREAM_EVENT_LIMIT
  const sse = eventStream
    ? { parser: createSseParser(cap), decoder: new TextDecoder() }
    : undefined
  const responseCookies = parseResponseCookies(res.headers)
  const contentEncoding = res.headers.get("content-encoding") ?? ""
  const encodings = parseContentEncoding(contentEncoding)
  let wireBytes = 0
  let lastByteAt = headersAt
  let received = 0
  let retained = 0
  let chunkCount = 0
  let truncated = false
  const reportProgress = (
    chunk: Uint8Array,
    newEvents?: SseEvent[],
    retainedEvents = 0,
  ) =>
    onBodyProgress?.({
      status: res.status,
      statusText: res.statusText,
      headers: responseHeaders,
      bytes: received,
      chunks: chunkCount,
      chunk,
      truncated,
      ...(chunkCount === 0 && sentHeaders && { sentHeaders }),
      sentCookies,
      cookies: responseCookies,
      ...(newEvents && { events: newEvents, retainedEvents }),
    })
  // A pending progress promise (a slow consumer) must not outlive cancellation
  // or the request timeout, so it is raced against the abort signal.
  const untilProgressed = (pending: void | Promise<void>) => {
    const abortSignal = effectiveSignal
    if (!pending || !abortSignal) return pending
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(abortSignal.reason)
      // Handle the progress promise first, so a later rejection is never unhandled.
      pending
        .then(resolve, reject)
        .finally(() => abortSignal.removeEventListener("abort", onAbort))
      if (abortSignal.aborted) return onAbort()
      abortSignal.addEventListener("abort", onAbort, { once: true })
    })
  }
  // partial: the retained bytes are a stream prefix (truncated or cancelled),
  // so they are classified like the live view classifies them.
  const buildResponse = (partial = truncated): Response => {
    const bodyBytes = new Uint8Array(retained)
    let offset = 0
    for (const chunk of retainedChunks) {
      bodyBytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    const bodyKind = classifyResponseBody(bodyBytes, responseHeaders, partial)
    const encoded = wireBytes > 0 && encodings?.length !== 0
    const response: Response = {
      status: res.status,
      statusText: res.statusText,
      headers: responseHeaders,
      body: bodyKind === "text" ? new TextDecoder().decode(bodyBytes) : "",
      bodyKind,
      timeMs: performance.now() - start,
      timings: {
        ttfbMs: headersAt - start,
        downloadMs: lastByteAt - headersAt,
        ...phasesOf(legs.at(-1)),
        ...(legs.length > 1 && { legs }),
      },
      transfer: {
        wireBytes,
        decodedBytes: received,
        ...(encoded && { encoding: contentEncoding }),
        ...(encoded && !encodings && { undecoded: true as const }),
      },
      network,
      ...(sentHeaders && { sentHeaders }),
      sentCookies,
      cookies: responseCookies,
      ...(sse && { events }),
      ...(truncated && { bodyTruncated: true, receivedBytes: received }),
    }
    // Keep raw payloads out of object diagnostics, including React's prop profiler.
    return Object.defineProperty(response, "bodyBytes", { value: bodyBytes })
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const readWire = async function* () {
    while (reader) {
      const { done, value } = await reader.read()
      if (done) break
      wireBytes += value.byteLength
      lastByteAt = performance.now()
      yield value
    }
  }
  try {
    reader = res.body?.getReader()
    await untilProgressed(
      reportProgress(new Uint8Array(), sse ? [] : undefined),
    )
    const chunks = encodings?.length
      ? decodeBody(readWire(), encodings)
      : readWire()
    for await (const value of chunks) {
      // Decoding can outlast the network read, which no longer sees the abort.
      if (encodings?.length) effectiveSignal?.throwIfAborted()
      received += value.byteLength
      chunkCount++
      const room: number = truncated ? 0 : cap - retained
      const crossesCap: boolean = value.byteLength > room
      let newEvents: SseEvent[] | undefined
      // Events completed within the retained bytes; parsing the chunk in two
      // parts keeps retention independent of network chunk boundaries.
      let retainable: SseEvent[] | undefined
      if (sse) {
        const timeMs = performance.now() - start
        const parse = (bytes: Uint8Array) =>
          sse.parser
            .push(sse.decoder.decode(bytes, { stream: true }))
            .map((event) => ({ ...event, timeMs }))
        if (truncated || !crossesCap) newEvents = retainable = parse(value)
        else {
          retainable = parse(value.subarray(0, room))
          newEvents = [...retainable, ...parse(value.subarray(room))]
        }
      }
      const eventsBefore = events.length
      if (!truncated) {
        const kept = crossesCap ? value.slice(0, room) : value
        retainedChunks.push(kept)
        retained += kept.byteLength
        // A loop, not push(...spread): about 1M spread arguments throw RangeError. Bun chunks stay below that today.
        if (retainable)
          for (const event of retainable.slice(0, eventCap - events.length))
            events.push(event)
        truncated =
          crossesCap || (retainable !== undefined && events.length >= eventCap)
      }
      await untilProgressed(
        reportProgress(value, newEvents, events.length - eventsBefore),
      )
    }
    if (sse) {
      const tail = sse.parser.push(sse.decoder.decode()).map((event) => ({
        ...event,
        timeMs: performance.now() - start,
      }))
      const eventsBefore = events.length
      if (!truncated)
        for (const event of tail.slice(0, eventCap - events.length))
          events.push(event)
      if (tail.length)
        await untilProgressed(
          reportProgress(new Uint8Array(), tail, events.length - eventsBefore),
        )
    }
  } catch (e) {
    // Release the connection when a progress callback fails or the read stops early.
    void reader?.cancel().catch(() => {})
    const msg = e instanceof Error ? e.message : String(e)
    try {
      checkAbort(e, effectiveSignal)
    } catch (abort) {
      // Caller cancellation keeps the bytes received so far; timeouts do not.
      if (abort instanceof DOMException && abort.name === "AbortError")
        Object.assign(abort, { partialResponse: buildResponse(true) })
      throw abort
    }
    throw networkFailure(
      `requests.send: failed to read response body: ${msg}`,
      e,
      network,
      start,
      onNetworkEvent,
    )
  }

  if (wireBytes > 0 && !encodings)
    recordNetworkEvent(
      network,
      start,
      "body",
      `Unknown Content-Encoding "${contentEncoding}" - kept the raw bytes`,
      onNetworkEvent,
    )
  recordNetworkEvent(
    network,
    start,
    "body",
    truncated
      ? `Body received - ${received} bytes (retained first ${retained} bytes)`
      : `Body received - ${received} bytes`,
    onNetworkEvent,
  )
  recordNetworkEvent(
    network,
    start,
    "complete",
    `Completed in ${Math.round(performance.now() - start)}ms`,
    onNetworkEvent,
  )

  return buildResponse()
}

function phasesOf(leg: ConnectionPhases | undefined): ConnectionPhases {
  return {
    ...(leg?.dnsMs !== undefined && { dnsMs: leg.dnsMs }),
    ...(leg?.connectMs !== undefined && { connectMs: leg.connectMs }),
    ...(leg?.tlsMs !== undefined && { tlsMs: leg.tlsMs }),
  }
}

function parseCookieHeader(header: string | null): CookiePair[] {
  if (!header) return []
  return header.split(";").flatMap((part) => {
    const separator = part.indexOf("=")
    const name = part.slice(0, separator).trim()
    if (separator < 1 || name === "") return []
    return [{ name, value: part.slice(separator + 1).trim() }]
  })
}

function stripCrossOriginCredentials(
  headers: HeadersInit | undefined,
  authHeaderName: string | undefined,
  knownSensitiveValues: readonly RedactionSecret[],
): Headers {
  const result = new Headers(headers)
  for (const [name, value] of [...result]) {
    if (
      isSensitiveHeader(name) ||
      containsKnownSensitiveValue(value, knownSensitiveValues)
    ) {
      result.delete(name)
    }
  }
  for (const name of [
    "authorization",
    "proxy-authorization",
    "cookie",
    "cookie2",
    "host",
    authHeaderName,
  ]) {
    if (name) result.delete(name)
  }
  return result
}

function bodyContainsKnownSensitiveValue(
  body: BodyInit | null | undefined,
  bodyType: Request["bodyType"],
  knownSensitiveValues: readonly RedactionSecret[],
): boolean {
  const contains = (input: string) =>
    knownSensitiveValues.some((secret) => {
      const value = typeof secret === "string" ? secret : secret.value
      return value !== "" && input.includes(value)
    })
  const entriesContain = (entries: Iterable<[string, string]>) =>
    [...entries].some(([name, value]) => contains(name) || contains(value))

  if (typeof body === "string") {
    return bodyType === "urlencoded"
      ? entriesContain(new URLSearchParams(body))
      : contains(body)
  }
  if (body instanceof URLSearchParams) {
    return entriesContain(body)
  }
  if (body instanceof FormData) {
    return [...body].some(
      ([name, value]) =>
        contains(name) ||
        contains(typeof value === "string" ? value : value.name),
    )
  }
  return false
}

// A secret can hold a whole URL. Its host alone would not match the secret, so
// the places that name the host or its address hide it.
function isSecretHost(
  url: string,
  knownSensitiveValues: readonly RedactionSecret[],
): boolean {
  const { hostname } = new URL(url)
  return knownSensitiveValues.some((secret) => {
    const value = (typeof secret === "string" ? secret : secret.value).trim()
    const secretUrl = URL.parse(
      /^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `https://${value}`,
    )
    return (
      secretUrl?.hostname === hostname && /^https?:$/.test(secretUrl.protocol)
    )
  })
}

function containsKnownSensitiveValue(
  input: string,
  knownSensitiveValues: readonly RedactionSecret[],
): boolean {
  return knownSensitiveValues.flatMap(withTrimmed).some((secret) => {
    const value = typeof secret === "string" ? secret : secret.value
    if (!value) return false
    const wordLikeValue = SENSITIVE_VALUE_CHAR.test(value)
    for (
      let index = input.indexOf(value);
      index >= 0;
      index = input.indexOf(value, index + 1)
    ) {
      const before = input[index - 1]
      const after = input[index + value.length]
      if (
        hasSensitiveValueBoundary(before, wordLikeValue) &&
        hasSensitiveValueBoundary(after, wordLikeValue)
      ) {
        return true
      }
    }
    return false
  })
}

function hasSensitiveValueBoundary(
  neighbor: string | undefined,
  wordLikeValue: boolean,
): boolean {
  if (neighbor === undefined) return true
  return wordLikeValue
    ? !SENSITIVE_VALUE_CHAR.test(neighbor)
    : SENSITIVE_VALUE_DELIMITER.test(neighbor)
}

// User-authored Cookie header entries win; jar cookies fill missing names.
function mergeCookieHeader(userHeader: string, jarHeader: string): string {
  const names = new Set(
    userHeader
      .split(";")
      .map((part) => part.split("=")[0]?.trim())
      .filter(Boolean),
  )
  const extras = jarHeader
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part && !names.has(part.split("=")[0]?.trim()))
  return [userHeader, ...extras].join("; ")
}

function recordNetworkEvent(
  network: NetworkEvent[],
  start: number,
  type: NetworkEventType,
  message: string,
  onNetworkEvent?: (network: NetworkEvent[]) => void,
): void {
  network.push({ timeMs: performance.now() - start, type, message })
  onNetworkEvent?.(network.map((event) => ({ ...event })))
}

function networkFailure(
  message: string,
  cause: unknown,
  network: NetworkEvent[],
  start: number,
  onNetworkEvent?: (network: NetworkEvent[]) => void,
  eventMessage = message,
): NetworkError {
  recordNetworkEvent(network, start, "error", eventMessage, onNetworkEvent)
  const error = new Error(message, cause === undefined ? undefined : { cause })
  ;(error as NetworkError).network = network
  return error as NetworkError
}

function networkUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}${parsed.search ? "?..." : ""}`
  } catch {
    return url
  }
}

type BodyRequest = Pick<Request, "body" | "bodyType" | "formData" | "filePath">

export async function bodyForSend(
  req: BodyRequest,
  headers: Headers,
): Promise<BodyInit | undefined> {
  if (req.bodyType === "none") return undefined

  if (req.bodyType === "json" && req.body !== undefined) {
    headers.set("content-type", "application/json")
    return req.body
  }

  if (req.bodyType === "xml" && req.body !== undefined) {
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/xml")
    }
    return req.body
  }

  if (req.bodyType === "urlencoded" && req.formData) {
    headers.set("content-type", "application/x-www-form-urlencoded")
    const params = new URLSearchParams()
    for (const entry of req.formData) {
      if (entry.enabled) params.append(entry.name, entry.value)
    }
    return params.toString()
  }

  if (req.bodyType === "multipart" && req.formData) {
    headers.delete("content-type")
    const fd = new FormData()
    for (const entry of req.formData) {
      if (!entry.enabled) continue
      if (entry.type === "file") {
        const filePath = expandUserPath(entry.value)
        if (!(await Bun.file(filePath).exists())) {
          throw new Error(`file not found: ${entry.value}`)
        }
        fd.append(entry.name, Bun.file(filePath))
      } else {
        fd.append(entry.name, entry.value)
      }
    }
    return fd as unknown as BodyInit
  }

  if (req.bodyType === "binary") {
    if (req.filePath) {
      const filePath = expandUserPath(req.filePath)
      if (!(await Bun.file(filePath).exists())) {
        throw new Error(`file not found: ${req.filePath}`)
      }
      headers.set("content-type", "application/octet-stream")
      return Bun.file(filePath) as unknown as BodyInit
    }
    return undefined
  }

  return req.body
}

function headersToObject(h: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  h.forEach((v, k) => {
    out[k] = v
  })
  return out
}

function authHeader(
  auth: Auth | undefined,
): { name: string; value: string } | null {
  if (auth === undefined || auth.type === "none") return null
  if (auth.type === "bearer") {
    return { name: "Authorization", value: `Bearer ${auth.token}` }
  }
  if (auth.type === "basic") {
    const encoded = Buffer.from(`${auth.user}:${auth.pass}`).toString("base64")
    return { name: "Authorization", value: `Basic ${encoded}` }
  }
  if (auth.type === "api_key" && auth.placement === "header") {
    return { name: auth.key, value: auth.value }
  }
  return null
}
