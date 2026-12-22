import { createHash } from "node:crypto"
import {
  Agent,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
} from "node:http"
import { Agent as HttpsAgent, request as httpsRequest } from "node:https"
import { pipeline, Readable, type Duplex } from "node:stream"
import type { ReadableStream as NodeReadableStream } from "node:stream/web"
import type { ConnectionPhases } from "../schema"
import {
  describeExchange,
  nodeTlsOptions,
  openProxySocket,
  openSocket,
  setConnectionPhases,
  unbracket,
  type SentExchange,
} from "./socket"

// fetch() with the same inputs, on sockets Noodle opens itself, so the response
// carries its connection phases (connectionPhases()). Tests replace it.
export const transport = { fetch: httpFetch }

export interface TransportInit extends BunFetchRequestInit {
  // Header names as the user wrote them; Headers keeps only lowercase names.
  headerNames?: Iterable<string>
  onSend?: (exchange: SentExchange) => void
}

type Open = (signal: AbortSignal) => Promise<{
  socket: Duplex
  phases: ConnectionPhases
}>

interface ConnectOptions {
  noodleSignal?: AbortSignal
}

const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304])
const socketPhases = new WeakMap<object, ConnectionPhases>()
// One keep-alive pool per origin, proxy and TLS configuration, so a socket that
// presented a client certificate or proxy credentials serves only that setup.
// Least recently used first; bounded so old key material does not pile up.
const agents = new Map<string, Agent>()
const MAX_AGENTS = 64

export async function httpFetch(
  input: string,
  init: TransportInit = {},
): Promise<globalThis.Response> {
  const signal = init.signal ?? undefined
  signal?.throwIfAborted()
  const target = new URL(input)
  const method = (init.method ?? "GET").toUpperCase()
  const bodyless = method === "GET" || method === "HEAD"
  if (init.body != null && bodyless) {
    throw new TypeError(
      "fetch() request with GET/HEAD method cannot have body.",
    )
  }

  // Match the request fetch() put on the wire.
  const headers = new Headers(init.headers)
  // fetch() sends URL credentials as Basic auth, never in the request line.
  if (target.username || target.password) {
    if (!headers.has("authorization")) {
      const credentials = `${decodeURIComponent(target.username)}:${decodeURIComponent(target.password)}`
      headers.set(
        "authorization",
        `Basic ${Buffer.from(credentials).toString("base64")}`,
      )
    }
    target.username = ""
    target.password = ""
  }
  // The fragment stays on the client, as with fetch().
  target.hash = ""
  let body: Buffer | Blob | undefined
  if (init.body != null) {
    const encoded = new Response(init.body)
    const type = encoded.headers.get("content-type")
    if (type && !headers.has("content-type")) headers.set("content-type", type)
    body =
      init.body instanceof Blob
        ? init.body
        : Buffer.from(await encoded.arrayBuffer())
  }
  headers.delete("transfer-encoding")
  if (bodyless) headers.delete("content-length")
  else
    headers.set(
      "content-length",
      String(body instanceof Blob ? body.size : (body?.length ?? 0)),
    )
  if (!headers.has("host")) headers.set("host", target.host)
  if (!headers.has("user-agent")) headers.set("user-agent", navigator.userAgent)
  if (!headers.has("accept")) headers.set("accept", "*/*")
  if (!headers.has("connection")) headers.set("connection", "keep-alive")

  const proxy = typeof init.proxy === "string" ? new URL(init.proxy) : undefined
  const secure = target.protocol === "https:"
  // A plain-HTTP target goes to the proxy as an absolute-form request, as fetch() does.
  const forward = proxy !== undefined && !secure
  if (forward && (proxy.username || proxy.password)) {
    const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
    headers.set(
      "proxy-authorization",
      `Basic ${Buffer.from(credentials).toString("base64")}`,
    )
  }
  let agent: Agent
  if (forward) {
    agent = agentFor(["forward", proxy.href], false, async (connectSignal) => ({
      socket: await openProxySocket(proxy, connectSignal),
      phases: {},
    }))
  } else {
    const tls = secure ? await nodeTlsOptions(target, init.tls) : {}
    agent = agentFor(
      [target.origin, proxy?.href, tls],
      secure,
      (connectSignal) => openSocket(target, tls, proxy, connectSignal),
    )
  }
  const via = forward ? proxy : target
  const sentHeaders = wireHeaders(headers, init.headerNames ?? [])
  const options: RequestOptions & ConnectOptions = {
    host: unbracket(via.hostname),
    port: Number(via.port || (via.protocol === "https:" ? 443 : 80)),
    method,
    path: forward ? target.href : `${target.pathname}${target.search}`,
    headers: sentHeaders,
    agent,
    ...(signal && { noodleSignal: signal }),
  }

  // Preparation awaited above; a pooled socket would skip the connect-time check.
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    let phases: ConnectionPhases = {}
    let response: IncomingMessage | undefined
    const req: ClientRequest = (secure ? httpsRequest : httpRequest)(options)
    const onAbort = () => {
      req.destroy(signal!.reason)
      response?.destroy(signal!.reason)
      reject(signal!.reason)
    }
    const release = () => signal?.removeEventListener("abort", onAbort)
    signal?.addEventListener("abort", onAbort, { once: true })
    req.once("socket", (socket) => {
      phases = req.reusedSocket ? {} : (socketPhases.get(socket) ?? {})
      init.onSend?.(
        describeExchange(socket, secure, req.reusedSocket, sentHeaders),
      )
    })
    req.once("error", (error) => {
      release()
      reject(error)
    })
    req.once("response", (res) => {
      response = res
      res.once("close", release)
      const status = res.statusCode ?? 0
      const nullBody = method === "HEAD" || NULL_BODY_STATUS.has(status)
      if (nullBody) res.resume()
      const responseHeaders = new Headers()
      for (let i = 0; i + 1 < res.rawHeaders.length; i += 2)
        responseHeaders.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!)
      try {
        const result = new Response(
          nullBody ? null : (Readable.toWeb(res) as unknown as ReadableStream),
          {
            status,
            statusText: res.statusMessage ?? "",
            headers: responseHeaders,
          },
        )
        setConnectionPhases(result, phases)
        resolve(result)
      } catch (e) {
        res.destroy()
        reject(e)
      }
    })
    // pipeline() turns an unreadable file into a request error, not a crash.
    if (body instanceof Blob)
      pipeline(
        Readable.fromWeb(body.stream() as unknown as NodeReadableStream),
        req,
        () => {},
      )
    else req.end(body)
  })
}

function agentFor(key: unknown[], secure: boolean, open: Open): Agent {
  const id = createHash("sha256").update(JSON.stringify(key)).digest("hex")
  let agent = agents.get(id)
  if (agent) {
    agents.delete(id)
    agents.set(id, agent)
    return agent
  }
  agent = secure
    ? new HttpsAgent({ keepAlive: true })
    : new Agent({ keepAlive: true })
  Object.assign(agent, {
    createConnection(
      options: ConnectOptions,
      callback: (error: Error | null, socket?: Duplex) => void,
    ) {
      // The request's signal may abort the connect, but never the pooled socket later.
      const connecting = new AbortController()
      const signal = options.noodleSignal
      const abort = () => connecting.abort(signal?.reason)
      if (signal?.aborted) abort()
      else signal?.addEventListener("abort", abort, { once: true })
      open(connecting.signal).then(
        ({ socket, phases }) => {
          signal?.removeEventListener("abort", abort)
          socketPhases.set(socket, phases)
          callback(null, socket)
        },
        (error: Error) => {
          signal?.removeEventListener("abort", abort)
          callback(error)
        },
      )
    },
  })
  agents.set(id, agent)
  if (agents.size > MAX_AGENTS) {
    const [oldestId, oldest] = agents.entries().next().value!
    agents.delete(oldestId)
    // Requests in flight finish on their sockets, which then close; idle ones close now.
    oldest.on("free", (socket: Duplex) => socket.destroy())
    for (const sockets of Object.values(oldest.freeSockets))
      for (const socket of sockets ?? []) socket.destroy()
  }
  return agent
}

// fetch() sends names as written; Headers lowercases them, so restore the
// user's spelling and use conventional casing for the rest.
function wireHeaders(
  headers: Headers,
  names: Iterable<string>,
): Record<string, string> {
  const written = new Map<string, string>()
  for (const name of names) written.set(name.toLowerCase(), name)
  const result: Record<string, string> = {}
  headers.forEach((value, name) => {
    const original = written.get(name)
    if (original) {
      result[original] = value
      return
    }
    result[
      name.replace(/(^|-)([a-z])/g, (_, dash, c) => dash + c.toUpperCase())
    ] = value
  })
  return result
}
