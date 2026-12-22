import { connect as netConnect, isIP, type Socket } from "node:net"
import {
  connect as tlsConnect,
  TLSSocket,
  type ConnectionOptions,
} from "node:tls"
import type { Duplex } from "node:stream"
import type { ConnectionPhases } from "../schema"

// Phases of connections Noodle opened itself, keyed by the response that used them.
const responsePhases = new WeakMap<globalThis.Response, ConnectionPhases>()

export function connectionPhases(
  response: globalThis.Response,
): ConnectionPhases | undefined {
  return responsePhases.get(response)
}

export function setConnectionPhases(
  response: globalThis.Response,
  phases: ConnectionPhases,
): void {
  responsePhases.set(response, phases)
}

// One exchange, reported when its connection is ready and before it is sent.
export interface SentExchange {
  reused: boolean
  // The peer's address; through a proxy, that is the proxy's.
  address?: string
  // The target's TLS session, absent for HTTP.
  tls?: { protocol: string; issuer?: string; certificate: string[] }
  headers: Record<string, string>
}

export function describeExchange(
  socket: Duplex,
  secure: boolean,
  reused: boolean,
  headers: Record<string, string>,
): SentExchange {
  const { remoteAddress, remotePort } = socket as Socket
  return {
    reused,
    ...(remoteAddress && {
      address: `${isIP(remoteAddress) === 6 ? `[${remoteAddress}]` : remoteAddress}:${remotePort}`,
    }),
    ...(secure && socket instanceof TLSSocket && { tls: describeTls(socket) }),
    headers,
  }
}

function describeTls(socket: TLSSocket): NonNullable<SentExchange["tls"]> {
  const parts: string[] = []
  const certificate = socket.getPeerCertificate()
  const name = certificate?.issuer?.CN ?? certificate?.issuer?.O
  // The server chooses this text, so keep it short and printable.
  const issuer = String(name ?? "")
    .replace(/\p{C}/gu, "")
    .slice(0, 80)
  const expires = new Date(certificate?.valid_to ?? Number.NaN)
  if (!Number.isNaN(expires.getTime()))
    parts.push(
      `${expires.getTime() < Date.now() ? "expired" : "expires"} ${expires.toISOString().slice(0, 10)}`,
    )
  if (!socket.authorized) parts.push("not verified")
  return {
    protocol: (socket.getProtocol() ?? "TLS").replace("TLSv", "TLS "),
    ...(issuer && { issuer }),
    certificate: parts,
  }
}

// A proxy or server that never ends its head must not grow memory without bound.
const MAX_HEAD_BYTES = 64 * 1024

export async function readResponseHead(reader: SocketReader): Promise<{
  status: number
  statusText: string
  headers: Headers
}> {
  const raw = (
    await reader.readThrough(Buffer.from("\r\n\r\n"), MAX_HEAD_BYTES)
  ).toString("latin1")
  const lines = raw.slice(0, -4).split("\r\n")
  const status = lines.shift()?.match(/^HTTP\/1\.[01] (\d{3})(?: (.*))?$/)
  if (!status) throw new Error("invalid HTTP response status line")
  const headers = new Headers()
  for (const line of lines) {
    const separator = line.indexOf(":")
    if (separator < 1) throw new Error("invalid HTTP response header")
    headers.append(line.slice(0, separator), line.slice(separator + 1).trim())
  }
  return {
    status: Number(status[1]),
    statusText: status[2] ?? "",
    headers,
  }
}

export interface OpenedSocket {
  socket: Duplex
  // Phases of this request's own connection to the target. Through a proxy,
  // DNS and connect belong to the proxy, so only the target TLS is kept.
  phases: ConnectionPhases
}

export async function openSocket(
  target: URL,
  tls: ConnectionOptions,
  proxy: URL | undefined,
  signal: AbortSignal | null | undefined,
): Promise<OpenedSocket> {
  if (proxy) return openTunnel(target, proxy, tls, signal)
  const phases: ConnectionPhases = {}
  const socket =
    target.protocol === "https:"
      ? await connectTls(target, tls, signal, phases)
      : await connectTcp(
          target.hostname,
          Number(target.port || 80),
          signal,
          phases,
        )
  return { socket, phases }
}

// A plain connection to an HTTP or HTTPS proxy, for absolute-form requests.
export function openProxySocket(
  proxy: URL,
  signal: AbortSignal | null | undefined,
): Promise<Duplex> {
  assertProxyProtocol(proxy)
  return proxy.protocol === "https:"
    ? connectTls(proxy, proxyTlsOptions(proxy), signal)
    : connectTcp(proxy.hostname, Number(proxy.port || 80), signal)
}

function assertProxyProtocol(proxy: URL): void {
  if (proxy.protocol !== "http:" && proxy.protocol !== "https:") {
    throw new Error(`unsupported proxy protocol: ${proxy.protocol}`)
  }
}

async function openTunnel(
  target: URL,
  proxy: URL,
  tls: ConnectionOptions,
  signal: AbortSignal | null | undefined,
): Promise<OpenedSocket> {
  // Build the request first: a malformed credential escape throws before any socket opens.
  const targetPort =
    target.port || (target.protocol === "https:" ? "443" : "80")
  const authority = `${target.hostname}:${targetPort}`
  const headers = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`]
  if (proxy.username || proxy.password) {
    const username = decodeURIComponent(proxy.username)
    const password = decodeURIComponent(proxy.password)
    headers.push(
      `Proxy-Authorization: Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
    )
  }
  const proxySocket = await openProxySocket(proxy, signal)
  const proxyReader = new SocketReader(proxySocket)
  try {
    await write(proxySocket, Buffer.from(`${headers.join("\r\n")}\r\n\r\n`))
    const response = await readResponseHead(proxyReader)
    if (response.status !== 200) {
      throw new Error(`proxy CONNECT failed with ${response.status}`)
    }
  } catch (e) {
    proxySocket.destroy()
    throw e
  }
  proxyReader.release()
  if (target.protocol !== "https:") return { socket: proxySocket, phases: {} }

  const phases: ConnectionPhases = {}
  try {
    const socket = await connectTlsOverSocket(
      proxySocket,
      target,
      tls,
      signal,
      phases,
    )
    return { socket, phases }
  } catch (e) {
    proxySocket.destroy()
    throw e
  }
}

function connectTcp(
  hostname: string,
  port: number,
  signal: AbortSignal | null | undefined,
  phases?: ConnectionPhases,
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: unbracket(hostname), port }, () =>
      resolve(socket),
    )
    if (phases) recordPhases(socket, phases)
    bindAbort(socket, signal)
    socket.once("error", reject)
  })
}

function connectTls(
  target: URL,
  options: ConnectionOptions,
  signal: AbortSignal | null | undefined,
  phases?: ConnectionPhases,
): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect(
      {
        ...options,
        host: unbracket(target.hostname),
        port: Number(target.port || 443),
      },
      () => resolve(socket),
    )
    if (phases) recordPhases(socket, phases)
    bindAbort(socket, signal)
    socket.once("error", reject)
  })
}

function connectTlsOverSocket(
  socket: Duplex,
  target: URL,
  options: ConnectionOptions,
  signal: AbortSignal | null | undefined,
  phases: ConnectionPhases,
): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    // Without host, the certificate of an IP target is checked against the
    // proxy's hostname, which the tunnel socket carries.
    const secure = tlsConnect(
      { ...options, socket, host: unbracket(target.hostname) },
      () => {
        phases.tlsMs = performance.now() - started
        resolve(secure)
      },
    )
    bindAbort(secure, signal)
    secure.once("error", reject)
  })
}

// A phase is set only when its event fires, so an IP literal has no DNS time.
function recordPhases(socket: Socket, phases: ConnectionPhases): void {
  const started = performance.now()
  let mark = started
  socket.once("lookup", () => {
    const now = performance.now()
    phases.dnsMs = now - mark
    mark = now
  })
  socket.once("connect", () => {
    const now = performance.now()
    phases.connectMs = now - mark
    mark = now
  })
  socket.once("secureConnect", () => {
    phases.tlsMs = performance.now() - mark
  })
}

function proxyTlsOptions(proxy: URL): ConnectionOptions {
  const hostname = unbracket(proxy.hostname)
  return isIP(hostname) ? {} : { servername: hostname }
}

function bindAbort(
  socket: Duplex,
  signal: AbortSignal | null | undefined,
): void {
  if (!signal) return
  const abort = () => socket.destroy(abortError())
  if (signal.aborted) abort()
  else signal.addEventListener("abort", abort, { once: true })
  socket.once("close", () => signal.removeEventListener("abort", abort))
}

export function abortError(): DOMException {
  return new DOMException("The operation was aborted", "AbortError")
}

export function write(socket: Duplex, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(data, (error) => (error ? reject(error) : resolve()))
  })
}

export class SocketReader {
  private buffer: Buffer = Buffer.alloc(0)
  // Received chunks are joined once per read, not once per chunk, so long
  // bodies stay linear.
  private pending: Buffer[] = []
  private pendingBytes = 0
  private ended = false
  private error: Error | undefined
  private wake: (() => void) | undefined

  constructor(private readonly socket: Duplex) {
    socket.on("data", this.onData)
    socket.once("end", this.onEnd)
    socket.once("error", this.onError)
  }

  async readThrough(delimiter: Buffer, limit = Infinity): Promise<Buffer> {
    let searched = 0
    while (true) {
      const buffer = this.joined()
      const offset = buffer.indexOf(
        delimiter,
        Math.max(0, searched - delimiter.length + 1),
      )
      const end = offset >= 0 ? offset + delimiter.length : buffer.length
      if (end > limit) throw new Error("HTTP response head too large")
      if (offset >= 0) return this.take(end)
      searched = buffer.length
      await this.more()
    }
  }

  async readExact(length: number): Promise<Buffer> {
    while (this.buffer.length + this.pendingBytes < length) await this.more()
    return this.take(length)
  }

  async readToEnd(): Promise<Buffer> {
    while (!this.ended && !this.error) await this.more()
    if (this.error) throw this.error
    return this.take(this.buffer.length + this.pendingBytes)
  }

  release(): void {
    this.socket.off("data", this.onData)
    this.socket.off("end", this.onEnd)
    this.socket.off("error", this.onError)
    const rest = this.joined()
    if (rest.length > 0 && "unshift" in this.socket) {
      ;(this.socket as Socket).unshift(rest)
    }
    this.buffer = Buffer.alloc(0)
  }

  private joined(): Buffer {
    if (this.pending.length > 0) {
      this.buffer = Buffer.concat([this.buffer, ...this.pending])
      this.pending = []
      this.pendingBytes = 0
    }
    return this.buffer
  }

  private take(length: number): Buffer {
    const buffer = this.joined()
    const value = buffer.subarray(0, length)
    this.buffer = buffer.subarray(length)
    return value
  }

  private async more(): Promise<void> {
    if (this.error) throw this.error
    if (this.ended)
      throw new Error("HTTP connection closed before response completed")
    await new Promise<void>((resolve) => {
      this.wake = resolve
    })
  }

  private onData = (chunk: Buffer) => {
    this.pending.push(Buffer.from(chunk))
    this.pendingBytes += chunk.length
    this.resume()
  }

  private onEnd = () => {
    this.ended = true
    this.resume()
  }

  private onError = (error: Error) => {
    this.error = error
    this.resume()
  }

  private resume(): void {
    const wake = this.wake
    this.wake = undefined
    wake?.()
  }
}

export async function nodeTlsOptions(
  target: URL,
  options: BunFetchRequestInitTLS | undefined,
): Promise<ConnectionOptions> {
  const result: ConnectionOptions = { ALPNProtocols: ["http/1.1"] }
  const servername = unbracket(options?.serverName ?? target.hostname)
  if (!isIP(servername)) result.servername = servername
  if (options?.rejectUnauthorized !== undefined) {
    result.rejectUnauthorized = options.rejectUnauthorized
  }
  if (options?.passphrase !== undefined) result.passphrase = options.passphrase
  if (options?.checkServerIdentity !== undefined) {
    result.checkServerIdentity = options.checkServerIdentity
  }
  if (options?.ciphers !== undefined) result.ciphers = options.ciphers
  if (options?.secureOptions !== undefined) {
    result.secureOptions = options.secureOptions
  }
  if (options?.ca !== undefined) result.ca = await tlsValue(options.ca)
  if (options?.cert !== undefined) result.cert = await tlsValue(options.cert)
  if (options?.key !== undefined) result.key = await tlsValue(options.key)
  return result
}

type TlsValue = NonNullable<Bun.TLSOptions["ca"]>
type TlsScalar = Exclude<TlsValue, unknown[]>

async function tlsValue(
  value: TlsValue,
): Promise<string | Buffer | (string | Buffer)[]> {
  if (Array.isArray(value)) return Promise.all(value.map(tlsScalar))
  return tlsScalar(value)
}

async function tlsScalar(value: TlsScalar): Promise<string | Buffer> {
  if (typeof value === "string") return value
  if (value instanceof Blob) return Buffer.from(await value.arrayBuffer())
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  }
  return Buffer.from(new Uint8Array(value))
}

export function unbracket(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname
}
