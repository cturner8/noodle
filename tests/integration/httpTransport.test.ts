import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Request } from "../../src/schema"
import { send } from "../../src/requests"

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
      socket.once("data", (data) => {
        heads.push(data.toString("latin1"))
        socket.end(
          "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
      })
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
          headers: { "X-API-key": { value: "k", enabled: true } },
          auth: { type: "bearer", token: "t" },
        }),
      )
    } finally {
      raw.close()
    }
    expect(heads[0]).toContain("\r\nX-API-key: k\r\n")
    expect(heads[0]).toContain("\r\nAuthorization: Bearer t\r\n")
    expect(heads[0]).toContain("\r\nAccept-Encoding: ")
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
  it.skipIf(process.platform === "win32")(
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
})
