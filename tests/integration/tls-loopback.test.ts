import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { createServer, connect, type Socket } from "node:net"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import type { CollectionTlsSettings, Request } from "../../src/schema"
import { send } from "../../src/requests"

const FIXTURES = join(import.meta.dir, "..", "fixtures", "tls")

function request(url: string): Request {
  return {
    id: "loopback",
    name: "Loopback TLS",
    method: "GET",
    url,
    timeout: 5_000,
    headers: {},
    params: [],
    followRedirects: true,
    maxRedirects: 5,
    auth: { type: "none" },
  }
}

async function startTlsServer(requireClientCertificate = false) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: {
      cert: Bun.file(join(FIXTURES, "server.pem")),
      key: Bun.file(join(FIXTURES, "server-key.pem")),
      ...(requireClientCertificate
        ? {
            ca: Bun.file(join(FIXTURES, "ca.pem")),
            requestCert: true,
            rejectUnauthorized: true,
          }
        : {}),
    },
    fetch() {
      return new Response(requireClientCertificate ? "mutual" : "secure", {
        headers: { connection: "close" },
      })
    },
  })
  return { port: server.port, server }
}

async function startConnectProxy(): Promise<{
  port: number
  connections: () => number
  heads: string[]
  close: () => Promise<void>
}> {
  let connectionCount = 0
  const heads: string[] = []
  const sockets = new Set<Socket>()
  const server = createServer((client) => {
    sockets.add(client)
    client.on("close", () => sockets.delete(client))
    client.on("error", () => {})
    let buffered = Buffer.alloc(0)
    const onHead = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      const headEnd = buffered.indexOf("\r\n\r\n")
      if (headEnd < 0) return
      client.off("data", onHead)
      client.pause()
      const head = buffered.subarray(0, headEnd + 4).toString("latin1")
      heads.push(head)
      const remainder = buffered.subarray(headEnd + 4)
      const firstLine = head.split("\r\n", 1)[0] ?? ""
      if (firstLine.startsWith("GET http://")) {
        // Absolute-form request for a plain-HTTP target: answer as the proxy.
        client.end(
          "HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\nforwarded",
        )
        return
      }
      const match = firstLine.match(/^CONNECT ([^:]+):(\d+) HTTP\/1\.[01]$/)
      if (!match) {
        client.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
        return
      }
      connectionCount++
      const upstream = connect(Number(match[2]), match[1], () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        if (remainder.length > 0) client.unshift(remainder)
        client.pipe(upstream)
        upstream.pipe(client)
        client.resume()
      })
      sockets.add(upstream)
      upstream.on("close", () => sockets.delete(upstream))
      upstream.on("error", () => client.destroy())
    }
    client.on("data", onHead)
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connectionCount,
    heads,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function tlsPolicy(
  settings?: CollectionTlsSettings,
  insecure = false,
  passphrases?: Record<string, string>,
) {
  return { collectionDir: FIXTURES, settings, insecure, passphrases }
}

describe("TLS loopback integration", () => {
  let tlsServer: Awaited<ReturnType<typeof startTlsServer>>
  let mtlsServer: Awaited<ReturnType<typeof startTlsServer>>
  let proxy: Awaited<ReturnType<typeof startConnectProxy>>

  beforeAll(async () => {
    tlsServer = await startTlsServer()
    mtlsServer = await startTlsServer(true)
    proxy = await startConnectProxy()
  })

  afterAll(async () => {
    tlsServer?.server.stop(true)
    mtlsServer?.server.stop(true)
    await proxy?.close()
  })

  it("trusts a configured CA bundle and rejects an untrusted issuer", async () => {
    const url = `https://localhost:${tlsServer.port}`
    const response = await send(request(url), {
      tlsPolicy: tlsPolicy({ caBundle: "ca.pem" }),
    })
    expect(response.body).toBe("secure")

    await expect(
      send(request(url), { tlsPolicy: tlsPolicy() }),
    ).rejects.toThrow("requests.send: fetch failed")
  })

  it("enforces hostname verification and lets --insecure override trust", async () => {
    const mismatchedUrl = `https://127.0.0.1:${tlsServer.port}`
    await expect(
      send(request(mismatchedUrl), {
        tlsPolicy: tlsPolicy({ caBundle: "ca.pem" }),
      }),
    ).rejects.toThrow("requests.send: fetch failed")

    const response = await send(request(mismatchedUrl), {
      tlsPolicy: tlsPolicy(undefined, true),
    })
    expect(response.body).toBe("secure")
    expect(
      response.network
        ?.filter((event) => event.type === "tls")
        .map((event) => event.message),
    ).toEqual([
      "TLS verification disabled by --insecure",
      expect.stringMatching(
        /^TLS 1\.3 · certificate issued by .+ · expires \d{4}-\d\d-\d\d · not verified$/,
      ),
    ])
  })

  it("uses an encrypted client key for mTLS and rejects missing credentials", async () => {
    const url = `https://localhost:${mtlsServer.port}`
    await expect(
      send(request(url), {
        tlsPolicy: tlsPolicy({ caBundle: "ca.pem" }),
      }),
    ).rejects.toThrow("requests.send: fetch failed")

    const secretId = "123e4567-e89b-42d3-a456-426614174000"
    const response = await send(request(url), {
      tlsPolicy: tlsPolicy(
        {
          caBundle: "ca.pem",
          clientCertificates: [
            {
              host: "localhost",
              port: mtlsServer.port,
              certFile: "client.pem",
              keyFile: "client-encrypted-key.pem",
              secretId,
            },
          ],
        },
        false,
        { [secretId]: "test-passphrase" },
      ),
    })
    expect(response.body).toBe("mutual")
  })

  it("leaves out the certificate issuer when the host is secret", async () => {
    const url = `https://localhost:${tlsServer.port}`
    const live: string[] = []
    const response = await send(request(url), {
      tlsPolicy: tlsPolicy(undefined, true),
      knownSensitiveValues: [`${url}/T000`],
      onNetworkEvent: (network) => {
        live.push(JSON.stringify(network))
      },
    })
    expect(live.join()).toContain("not verified")
    expect(live.join()).not.toContain("issued by")
    expect(
      response.network?.filter((event) => event.type === "tls").at(-1)?.message,
    ).toMatch(/^TLS 1\.3 · expires \d{4}-\d\d-\d\d · not verified$/)
  })

  it("composes a CONNECT proxy with custom CA verification", async () => {
    const response = await send(
      request(`https://localhost:${tlsServer.port}/through-proxy`),
      {
        proxyPolicy: {
          kind: "custom",
          source: "collection",
          url: `http://127.0.0.1:${proxy.port}`,
          bypass: [],
        },
        tlsPolicy: tlsPolicy({ caBundle: "ca.pem" }),
      },
    )
    expect(response.body).toBe("secure")
    expect(proxy.connections()).toBeGreaterThan(0)
    // The TLS session is the target's; the proxy's own address stays out.
    const details = response.network
      ?.filter((event) => ["connection", "tls"].includes(event.type))
      .map((event) => event.message)
      .slice(-2)
    expect(details?.[0]).toBe("Connected through the proxy")
    expect(details?.[1]).toMatch(/^TLS 1\.3 · certificate issued by /)
    expect(details?.[1]).not.toContain("not verified")
  })
})

describe("connection phases", () => {
  let tlsServer: Awaited<ReturnType<typeof startTlsServer>>
  let mtlsServer: Awaited<ReturnType<typeof startTlsServer>>
  let proxy: Awaited<ReturnType<typeof startConnectProxy>>
  // Pooled connections outlive a test, so each test gets its own origin.
  const plainServers: ReturnType<typeof Bun.serve>[] = []
  const plainServer = () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/redirect")
          return new Response("moved", {
            status: 302,
            // Closing makes the next leg's new connection deterministic.
            headers: { location: "/final", connection: "close" },
          })
        return new Response("plain")
      },
    })
    plainServers.push(server)
    return `http://127.0.0.1:${server.port}`
  }

  beforeAll(async () => {
    tlsServer = await startTlsServer()
    mtlsServer = await startTlsServer(true)
    proxy = await startConnectProxy()
  })

  afterAll(async () => {
    tlsServer?.server.stop(true)
    mtlsServer?.server.stop(true)
    for (const server of plainServers) server.stop(true)
    await proxy?.close()
  })

  const proxyPolicy = (url: string) => ({
    kind: "custom" as const,
    source: "collection" as const,
    url,
    bypass: [],
  })

  it("measures DNS, connect, and TLS for a new HTTPS connection", async () => {
    const response = await send(
      request(`https://localhost:${tlsServer.port}`),
      {
        tlsPolicy: tlsPolicy({ caBundle: "ca.pem" }),
      },
    )
    expect(response.timings).toMatchObject({
      dnsMs: expect.any(Number),
      connectMs: expect.any(Number),
      tlsMs: expect.any(Number),
    })
  })

  it("has no DNS phase for an IP literal and no TLS phase for HTTP", async () => {
    const response = await send(request(`${plainServer()}/ip`))
    expect(response.body).toBe("plain")
    expect(response.timings?.connectMs).toEqual(expect.any(Number))
    expect(response.timings).not.toHaveProperty("dnsMs")
    expect(response.timings).not.toHaveProperty("tlsMs")
  })

  it("omits every phase when a request reuses a connection", async () => {
    const url = `${plainServer()}/reuse`
    // An aborted signal from a finished request must not close the pooled socket.
    const controller = new AbortController()
    await send(request(url), { signal: controller.signal })
    controller.abort()
    const reused = await send(request(url))
    expect(reused.body).toBe("plain")
    expect(reused.timings).not.toHaveProperty("dnsMs")
    expect(reused.timings).not.toHaveProperty("connectMs")
    expect(reused.timings).not.toHaveProperty("tlsMs")
  })

  it("records phases for each redirect leg", async () => {
    const response = await send(request(`${plainServer()}/redirect`))
    expect(response.body).toBe("plain")
    // The unread redirect body is released, so the next leg connects again.
    expect(response.timings?.legs).toEqual([
      {
        status: 302,
        ttfbMs: expect.any(Number),
        connectMs: expect.any(Number),
      },
      {
        status: 200,
        ttfbMs: expect.any(Number),
        connectMs: expect.any(Number),
      },
    ])
    expect(response.timings?.connectMs).toEqual(expect.any(Number))
  })

  it("measures every phase of an mTLS connection", async () => {
    const secretId = "123e4567-e89b-42d3-a456-426614174000"
    const response = await send(
      request(`https://localhost:${mtlsServer.port}`),
      {
        tlsPolicy: tlsPolicy(
          {
            caBundle: "ca.pem",
            clientCertificates: [
              {
                host: "localhost",
                port: mtlsServer.port,
                certFile: "client.pem",
                keyFile: "client-encrypted-key.pem",
                secretId,
              },
            ],
          },
          false,
          { [secretId]: "test-passphrase" },
        ),
      },
    )
    expect(response.body).toBe("mutual")
    expect(response.timings).toMatchObject({
      dnsMs: expect.any(Number),
      connectMs: expect.any(Number),
      tlsMs: expect.any(Number),
    })
  })

  it("keeps only the target TLS phase through an authenticated CONNECT proxy", async () => {
    const response = await send(
      request(`https://localhost:${tlsServer.port}/tunnel`),
      {
        proxyPolicy: proxyPolicy(`http://ada:s%3Acret@127.0.0.1:${proxy.port}`),
        tlsPolicy: tlsPolicy({ caBundle: "ca.pem" }),
      },
    )
    expect(response.body).toBe("secure")
    expect(response.timings?.tlsMs).toEqual(expect.any(Number))
    expect(response.timings).not.toHaveProperty("dnsMs")
    expect(response.timings).not.toHaveProperty("connectMs")
    expect(proxy.heads.at(-1)).toContain(
      `Proxy-Authorization: Basic ${Buffer.from("ada:s:cret").toString("base64")}`,
    )
  })

  it("sends plain HTTP through a proxy in absolute form without phases", async () => {
    const response = await send(
      request("http://example.invalid/forward?q=1#client-only"),
      {
        proxyPolicy: proxyPolicy(`http://ada:pw@127.0.0.1:${proxy.port}`),
      },
    )
    expect(response.body).toBe("forwarded")
    const head = proxy.heads.at(-1)!
    expect(head).toStartWith("GET http://example.invalid/forward?q=1 HTTP/1.1")
    expect(head).toContain("Host: example.invalid")
    expect(head).toContain(
      `Proxy-Authorization: Basic ${Buffer.from("ada:pw").toString("base64")}`,
    )
    expect(response.timings).not.toHaveProperty("dnsMs")
    expect(response.timings).not.toHaveProperty("connectMs")
    expect(response.timings).not.toHaveProperty("tlsMs")
  })

  it("checks an IP target's certificate against the target through a named proxy", async () => {
    // The certificate names only localhost; a tunnel must not borrow the proxy's name.
    await expect(
      send(request(`https://127.0.0.1:${tlsServer.port}/ip-tunnel`), {
        proxyPolicy: proxyPolicy(`http://localhost:${proxy.port}`),
        tlsPolicy: tlsPolicy({ caBundle: "ca.pem" }),
      }),
    ).rejects.toThrow("requests.send: fetch failed")
  })

  it("sends URL credentials as Basic auth, never in the proxy request line", async () => {
    const response = await send(
      request("http://alice:s3cret@example.invalid/userinfo"),
      { proxyPolicy: proxyPolicy(`http://127.0.0.1:${proxy.port}`) },
    )
    expect(response.body).toBe("forwarded")
    const head = proxy.heads.at(-1)!
    expect(head).toStartWith("GET http://example.invalid/userinfo HTTP/1.1")
    expect(head).toContain(
      `Authorization: Basic ${Buffer.from("alice:s3cret").toString("base64")}`,
    )
  })
})
