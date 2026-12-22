import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { connect, createServer, type AddressInfo } from "node:net"
import { createServer as createHttpServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Request } from "../../src/schema"
import { send } from "../../src/requests"
import { httpFetch } from "../../src/requests/httpTransport"

// Echoes what reached the server, so the tests see the request on the wire.
let server: ReturnType<typeof Bun.serve>
let dir: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "noodle-transport-"))
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path === "/empty") return new Response(null, { status: 204 })
      const body = Buffer.from(await req.arrayBuffer())
      return Response.json({
        method: req.method,
        headers: Object.fromEntries(req.headers),
        body: body.toString("base64"),
      })
    },
  })
})

afterAll(async () => {
  server.stop(true)
  await rm(dir, { recursive: true, force: true })
})

function request(over: Partial<Request>): Request {
  return {
    id: "transport",
    name: "Transport",
    method: "POST",
    url: `http://127.0.0.1:${server.port}/echo`,
    timeout: 5_000,
    headers: {},
    params: [],
    followRedirects: true,
    maxRedirects: 5,
    auth: { type: "none" },
    ...over,
  }
}

async function echo(over: Partial<Request>) {
  const response = await send(request(over))
  const data = JSON.parse(response.body) as {
    method: string
    headers: Record<string, string>
    body: string
  }
  return { ...data, body: Buffer.from(data.body, "base64") }
}

describe("HTTP transport", () => {
  it("sends fetch's default headers and keeps user values", async () => {
    const sent = await echo({
      method: "GET",
      headers: { "X-Api-Key": { value: "k", enabled: true } },
    })
    expect(sent.headers["user-agent"]).toBe(navigator.userAgent)
    expect(sent.headers.accept).toBe("*/*")
    expect(sent.headers.host).toBe(`127.0.0.1:${server.port}`)
    expect(sent.headers["x-api-key"]).toBe("k")
    expect(sent.headers["content-length"]).toBeUndefined()

    const custom = await echo({
      method: "GET",
      headers: {
        "User-Agent": { value: "noodle-test", enabled: true },
        Accept: { value: "application/json", enabled: true },
      },
    })
    expect(custom.headers["user-agent"]).toBe("noodle-test")
    expect(custom.headers.accept).toBe("application/json")
  })

  it("keeps the header names the user wrote", async () => {
    const heads: string[] = []
    const raw = createServer((socket) => {
      // The head can arrive in several segments; answer once it is complete.
      let head = ""
      const onData = (data: Buffer) => {
        head += data.toString("latin1")
        if (!head.includes("\r\n\r\n")) return
        socket.off("data", onData)
        heads.push(head)
        socket.end(
          "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
      }
      socket.on("data", onData)
    })
    await new Promise<void>((resolve) =>
      raw.listen(0, "127.0.0.1", () => resolve()),
    )
    try {
      const { port } = raw.address() as AddressInfo
      await send(
        request({
          method: "GET",
          url: `http://127.0.0.1:${port}/`,
          headers: {
            "X-API-key": { value: "k", enabled: true },
            Connection: { value: "close", enabled: true },
          },
          auth: { type: "bearer", token: "t" },
        }),
      )
    } finally {
      raw.close()
    }
    expect(heads[0]).toContain("\r\nX-API-key: k\r\n")
    expect(heads[0]).toContain("\r\nAuthorization: Bearer t\r\n")
    expect(heads[0]).toContain("\r\nAccept-Encoding: ")
    expect(heads[0]).toContain("\r\nConnection: close\r\n")
    expect(heads[0]).not.toContain("keep-alive")
  })

  it("sends an empty POST with a zero content length", async () => {
    const sent = await echo({ bodyType: "none" })
    expect(sent.method).toBe("POST")
    expect(sent.headers["content-length"]).toBe("0")
    expect(sent.body.byteLength).toBe(0)
  })

  it("streams a binary file body with its length", async () => {
    const bytes = Buffer.from(
      Array.from({ length: 300_000 }, (_, index) => index % 256),
    )
    const filePath = join(dir, "upload.bin")
    await writeFile(filePath, bytes)
    const sent = await echo({ bodyType: "binary", filePath })
    expect(sent.headers["content-type"]).toBe("application/octet-stream")
    expect(sent.headers["content-length"]).toBe(String(bytes.byteLength))
    expect(sent.body.equals(bytes)).toBe(true)
  })

  // chmod cannot make a file unreadable on Windows.
  // Mode bits do not stop root, so the file would stay readable.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "fails the request when the body file cannot be read",
    async () => {
      const filePath = join(dir, "unreadable.bin")
      await writeFile(filePath, "secret")
      await chmod(filePath, 0o000)
      try {
        await expect(
          send(request({ bodyType: "binary", filePath })),
        ).rejects.toThrow("requests.send: fetch failed")
      } finally {
        await chmod(filePath, 0o600)
      }
    },
  )

  it("sends multipart and urlencoded bodies like fetch", async () => {
    const filePath = join(dir, "note.txt")
    await writeFile(filePath, "file contents")
    const multipart = await echo({
      bodyType: "multipart",
      formData: [
        { name: "field", value: "value", enabled: true, type: "text" },
        { name: "file", value: filePath, enabled: true, type: "file" },
      ],
    })
    expect(multipart.headers["content-type"]).toStartWith(
      "multipart/form-data; boundary=",
    )
    expect(multipart.headers["content-length"]).toBe(
      String(multipart.body.byteLength),
    )
    expect(multipart.body.toString()).toContain("file contents")
    expect(multipart.body.toString()).toContain('name="field"')

    const form = await echo({
      bodyType: "urlencoded",
      formData: [{ name: "a b", value: "c&d", enabled: true, type: "text" }],
    })
    expect(form.headers["content-type"]).toBe(
      "application/x-www-form-urlencoded",
    )
    expect(form.body.toString()).toBe("a+b=c%26d")
  })

  it("rejects a GET body before sending, as fetch does", async () => {
    await expect(
      send(request({ method: "GET", bodyType: "json", body: "{}" })),
    ).rejects.toThrow("requests.send: fetch failed")
  })

  it("returns empty bodies for HEAD and 204 responses", async () => {
    const head = await send(request({ method: "HEAD" }))
    expect(head.status).toBe(200)
    expect(head.body).toBe("")
    const empty = await send(
      request({ url: `http://127.0.0.1:${server.port}/empty` }),
    )
    expect(empty.status).toBe(204)
    expect(empty.body).toBe("")
  })

  it("does not send a request cancelled while it is being prepared", async () => {
    let received = 0
    const counting = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        received++
        return new Response("ok")
      },
    })
    try {
      const url = `http://127.0.0.1:${counting.port}/`
      // Warm the pool, so the cancelled request would reuse a socket.
      await (await httpFetch(url)).text()
      const controller = new AbortController()
      const pending = httpFetch(url, {
        method: "POST",
        body: "late",
        signal: controller.signal,
      })
      controller.abort()
      await expect(pending).rejects.toMatchObject({ name: "AbortError" })
      await (await httpFetch(url)).text()
      expect(received).toBe(2)
    } finally {
      counting.stop(true)
    }
  })

  it("fails when a proxy never ends its CONNECT response head", async () => {
    const endless = createServer((socket) => {
      socket.once("data", () => {
        socket.write("HTTP/1.1 200 OK\r\nX-Fill: ")
        socket.write("a".repeat(128 * 1024))
      })
      socket.on("error", () => {})
    })
    await new Promise<void>((resolve) =>
      endless.listen(0, "127.0.0.1", () => resolve()),
    )
    try {
      const { port } = endless.address() as AddressInfo
      await expect(
        httpFetch("https://example.invalid/", {
          proxy: `http://127.0.0.1:${port}`,
        }),
      ).rejects.toThrow("HTTP response head too large")
    } finally {
      endless.close()
    }
  })

  it("fails when a complete CONNECT response head is over the limit", async () => {
    const large = createServer((socket) => {
      socket.once("data", () =>
        socket.write(
          `HTTP/1.1 200 OK\r\nX-Fill: ${"a".repeat(64 * 1024)}\r\n\r\n`,
        ),
      )
      socket.on("error", () => {})
    })
    await new Promise<void>((resolve) =>
      large.listen(0, "127.0.0.1", () => resolve()),
    )
    try {
      const { port } = large.address() as AddressInfo
      await expect(
        httpFetch("https://example.invalid/", {
          proxy: `http://127.0.0.1:${port}`,
        }),
      ).rejects.toThrow("HTTP response head too large")
    } finally {
      large.close()
    }
  })

  it("rejects a malformed proxy credential escape before connecting", async () => {
    let accepted = 0
    const proxy = createServer((socket) => {
      accepted++
      socket.end("x")
    })
    await new Promise<void>((resolve) =>
      proxy.listen(0, "127.0.0.1", () => resolve()),
    )
    try {
      const { port } = proxy.address() as AddressInfo
      await expect(
        httpFetch("https://example.invalid/", {
          proxy: `http://100%zz:pw@127.0.0.1:${port}`,
        }),
      ).rejects.toThrow(URIError)
      // Accepts are ordered: once this probe gets its reply, any earlier
      // connection has been counted too.
      await new Promise<void>((resolve, reject) => {
        connect(port, "127.0.0.1")
          .once("data", () => resolve())
          .once("error", reject)
      })
      expect(accepted).toBe(1)
    } finally {
      proxy.close()
    }
  })

  it("closes a retired pool's socket once its request finishes", async () => {
    let release!: () => void
    const released = new Promise<void>((resolve) => (release = resolve))
    let closed!: () => void
    const socketClosed = new Promise<void>((resolve) => (closed = resolve))
    const slow = createHttpServer(async (_req, res) => {
      await released
      res.end("done")
    })
    slow.on("connection", (socket) => socket.once("close", () => closed()))
    await new Promise<void>((resolve) =>
      slow.listen(0, "127.0.0.1", () => resolve()),
    )
    const extra = Array.from({ length: 64 }, () =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response("ok"),
      }),
    )
    try {
      const { port } = slow.address() as AddressInfo
      const pending = httpFetch(`http://127.0.0.1:${port}/`)
      // Wait until the slow request holds its socket, then evict its pool.
      await new Promise<void>((resolve) =>
        slow.once("request", () => resolve()),
      )
      for (const other of extra)
        await (await httpFetch(`http://127.0.0.1:${other.port}/`)).text()
      release()
      expect(await (await pending).text()).toBe("done")
      await socketClosed
    } finally {
      // Unblock the slow handler even when an earlier step failed.
      release()
      for (const other of extra) other.stop(true)
      slow.closeAllConnections()
      slow.close()
    }
  })

  it("retires the least recently used connection pool", async () => {
    const extra = Array.from({ length: 64 }, () =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response("ok"),
      }),
    )
    try {
      const first = `http://127.0.0.1:${extra[0]!.port}/`
      const opened = await send(request({ method: "GET", url: first }))
      expect(opened.timings?.connectMs).toEqual(expect.any(Number))
      for (const other of extra.slice(1))
        await send(
          request({ method: "GET", url: `http://127.0.0.1:${other.port}/` }),
        )
      // The echo server's pool also exists, so the first origin is now past
      // the 64-pool limit and needs a new connection.
      await send(
        request({ method: "GET", url: `http://127.0.0.1:${server.port}/echo` }),
      )
      const again = await send(request({ method: "GET", url: first }))
      expect(again.body).toBe("ok")
      expect(again.timings?.connectMs).toEqual(expect.any(Number))
    } finally {
      for (const other of extra) other.stop(true)
    }
  })
})
