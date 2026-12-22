import type { Duplex } from "node:stream"
import {
  abortError,
  describeExchange,
  nodeTlsOptions,
  openSocket,
  readResponseHead,
  setConnectionPhases,
  SocketReader,
  write,
  type SentExchange,
} from "./socket"

export interface NtlmConnection {
  // The returned body is buffered and still content-encoded.
  request(
    headers: Headers,
    onHeaders?: () => void,
    onSend?: (exchange: SentExchange) => void,
  ): Promise<Response>
  close(): void
}

export async function createNtlmConnection(
  url: string,
  init: RequestInit,
  proxyUrl?: string,
  tls?: BunFetchRequestInitTLS,
): Promise<NtlmConnection> {
  const target = new URL(url)
  if (init.signal?.aborted) throw abortError()
  const serialized = new Request(url, { ...init, signal: undefined })
  const body =
    init.body === undefined || init.body === null
      ? undefined
      : Buffer.from(await serialized.arrayBuffer())
  const baseHeaders = new Headers(serialized.headers)
  baseHeaders.set("host", target.host)
  baseHeaders.set("connection", "keep-alive")
  baseHeaders.delete("proxy-authorization")
  baseHeaders.delete("transfer-encoding")
  if (body === undefined) baseHeaders.delete("content-length")
  else baseHeaders.set("content-length", String(body.length))

  const tlsOptions = await nodeTlsOptions(target, tls)
  const opened = await openSocket(
    target,
    tlsOptions,
    proxyUrl ? new URL(proxyUrl) : undefined,
    init.signal,
  )
  const { socket } = opened
  const reader = new SocketReader(socket)
  // Only the first exchange opened the connection; later ones reuse it.
  let phases = opened.phases
  let reused = false
  let pending: Promise<unknown> = Promise.resolve()

  return {
    request(headers, onHeaders, onSend) {
      const requestHeaders = new Headers(baseHeaders)
      headers.forEach((value, name) => requestHeaders.set(name, value))
      requestHeaders.set("host", target.host)
      requestHeaders.set("connection", "keep-alive")
      requestHeaders.delete("proxy-authorization")
      requestHeaders.delete("transfer-encoding")
      if (body === undefined) requestHeaders.delete("content-length")
      else requestHeaders.set("content-length", String(body.length))
      const response = pending.then(() => {
        onSend?.(
          describeExchange(
            socket,
            target.protocol === "https:",
            reused,
            Object.fromEntries(requestHeaders),
          ),
        )
        reused = true
        return requestOnSocket(
          socket,
          reader,
          target,
          init.method ?? "GET",
          requestHeaders,
          body,
          onHeaders,
        ).then((response) => {
          setConnectionPhases(response, phases)
          phases = {}
          return response
        })
      })
      pending = response
      return response
    },
    close() {
      socket.destroy()
    },
  }
}

async function requestOnSocket(
  socket: Duplex,
  reader: SocketReader,
  target: URL,
  method: string,
  headers: Headers,
  body: Buffer | undefined,
  onHeaders?: () => void,
): Promise<Response> {
  const lines = [`${method} ${target.pathname}${target.search} HTTP/1.1`]
  headers.forEach((value, name) => lines.push(`${name}: ${value}`))
  const head = Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1")
  await write(socket, body === undefined ? head : Buffer.concat([head, body]))
  return readResponse(reader, method, onHeaders)
}

async function readResponse(
  reader: SocketReader,
  method: string,
  onHeaders?: () => void,
): Promise<Response> {
  let parsed = await readResponseHead(reader)
  while (parsed.status >= 100 && parsed.status < 200 && parsed.status !== 101) {
    parsed = await readResponseHead(reader)
  }

  onHeaders?.()

  let body: Buffer
  if (
    method === "HEAD" ||
    (parsed.status >= 100 && parsed.status < 200) ||
    parsed.status === 204 ||
    parsed.status === 304
  ) {
    body = Buffer.alloc(0)
  } else if (hasChunkedEncoding(parsed.headers)) {
    body = await readChunkedBody(reader)
  } else {
    const contentLength = parsed.headers.get("content-length")
    body =
      contentLength === null
        ? await reader.readToEnd()
        : await reader.readExact(parseContentLength(contentLength))
  }

  return new Response(body.length === 0 ? null : new Uint8Array(body), {
    status: parsed.status,
    statusText: parsed.statusText,
    headers: parsed.headers,
  })
}

function hasChunkedEncoding(headers: Headers): boolean {
  return (headers.get("transfer-encoding") ?? "")
    .split(",")
    .some((value) => value.trim().toLowerCase() === "chunked")
}

function parseContentLength(value: string): number {
  if (!/^\d+$/.test(value)) throw new Error("invalid HTTP content length")
  const length = Number(value)
  if (!Number.isSafeInteger(length))
    throw new Error("invalid HTTP content length")
  return length
}

async function readChunkedBody(reader: SocketReader): Promise<Buffer> {
  const chunks: Buffer[] = []
  while (true) {
    const line = (await reader.readThrough(Buffer.from("\r\n")))
      .subarray(0, -2)
      .toString("ascii")
    const sizeText = line.split(";", 1)[0]!
    if (!/^[0-9a-f]+$/i.test(sizeText)) {
      throw new Error("invalid HTTP chunk size")
    }
    const size = Number.parseInt(sizeText, 16)
    if (size === 0) {
      while ((await reader.readThrough(Buffer.from("\r\n"))).length > 2) {
        // Consume trailers.
      }
      return Buffer.concat(chunks)
    }
    chunks.push(await reader.readExact(size))
    if (!(await reader.readExact(2)).equals(Buffer.from("\r\n"))) {
      throw new Error("invalid HTTP chunk terminator")
    }
  }
}
