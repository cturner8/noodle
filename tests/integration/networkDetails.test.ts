import { afterEach, describe, expect, it } from "bun:test"
import { createServer, type AddressInfo } from "node:net"
import { executeRequestLifecycle } from "../../src/requestLifecycle"
import { send } from "../../src/requests"
import type { BodyProgress } from "../../src/requests/send"
import { RunScope } from "../../src/runScope"
import type { NetworkError, NetworkEvent, Request } from "../../src/schema"
import { buildTimelineEntry } from "../../src/timelineEntry"

const servers: ReturnType<typeof Bun.serve>[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop(true)))
})

function serve(handler: (req: globalThis.Request) => Response): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler })
  servers.push(server)
  return server.port!
}

function request(url: string, over: Partial<Request> = {}): Request {
  return {
    id: "details",
    name: "Details",
    method: "GET",
    url,
    timeout: 5_000,
    headers: {},
    params: [],
    followRedirects: true,
    maxRedirects: 5,
    auth: { type: "none" },
    ...over,
  }
}

// A port that was free a moment ago, so connecting to it is refused.
async function closedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

const messages = (network: NetworkEvent[] | undefined, type: string) =>
  network?.filter((event) => event.type === type).map((event) => event.message)

describe("network details", () => {
  it("says why a connection failed, without naming a proxy", async () => {
    const port = await closedPort()
    const error = (await send(request(`http://127.0.0.1:${port}/`)).catch(
      (e) => e,
    )) as NetworkError
    expect(error.message).toBe(
      `requests.send: fetch failed: connection refused by 127.0.0.1:${port} (ECONNREFUSED)`,
    )
    expect(error.network?.at(-1)?.message).toBe(
      `Connection refused by 127.0.0.1:${port} (ECONNREFUSED)`,
    )

    const proxied = (await send(request("http://example.test/"), {
      proxyPolicy: {
        kind: "custom",
        source: "collection",
        url: `http://127.0.0.1:${port}`,
        bypass: [],
        auth: true,
        credentials: { username: "proxy-user", password: "proxy-pass" },
      },
    }).catch((e) => e)) as NetworkError
    expect(proxied.message).toBe(
      "requests.send: fetch failed: connection refused by the proxy (ECONNREFUSED)",
    )
    expect(JSON.stringify(proxied.network)).not.toMatch(
      new RegExp(`proxy-pass|proxy-user|${port}`),
    )
  })

  it("reports new and reused connections and the headers on the wire", async () => {
    let received: Record<string, string> = {}
    const port = serve((req) => {
      received = Object.fromEntries(req.headers)
      return new Response("ok")
    })
    const url = `http://127.0.0.1:${port}/`
    const first = await send(
      request(url, { headers: { "X-Mine": { value: "1", enabled: true } } }),
    )
    expect(messages(first.network, "connection")).toEqual([
      `Connected to 127.0.0.1:${port}`,
    ])
    expect(
      Object.fromEntries(
        Object.entries(first.sentHeaders!).map(([name, value]) => [
          name.toLowerCase(),
          value,
        ]),
      ),
    ).toEqual(received)
    expect(Object.keys(first.sentHeaders!)).toContain("X-Mine")

    const second = await send(request(url))
    expect(messages(second.network, "connection")).toEqual([
      `Reused connection to 127.0.0.1:${port}`,
    ])
  })

  it("explains what a redirect changed", async () => {
    const target = serve(() => new Response("ok"))
    const port = serve((req) =>
      new URL(req.url).pathname === "/same"
        ? new Response(null, { status: 307, headers: { location: "/away" } })
        : new Response(null, {
            status: 302,
            headers: { location: `http://127.0.0.1:${target}/final` },
          }),
    )
    const response = await send(
      request(`http://127.0.0.1:${port}/same`, {
        method: "POST",
        bodyType: "json",
        body: "{}",
        auth: { type: "bearer", token: "bearer-secret" },
      }),
    )
    expect(messages(response.network, "redirect")).toEqual([
      `307 -> http://127.0.0.1:${port}/away`,
      `302 -> http://127.0.0.1:${target}/final · POST became GET · body dropped · removed Authorization, content-type`,
    ])
    expect(JSON.stringify(response.network)).not.toContain("bearer-secret")
    expect(response.sentHeaders).not.toHaveProperty("Authorization")

    const sameOrigin = serve((req) =>
      new URL(req.url).pathname === "/start"
        ? new Response(null, { status: 302, headers: { location: "/end" } })
        : new Response("ok"),
    )
    const stayed = await send(
      request(`http://127.0.0.1:${sameOrigin}/start`, {
        method: "POST",
        bodyType: "json",
        body: "{}",
      }),
    )
    expect(messages(stayed.network, "redirect")).toEqual([
      `302 -> http://127.0.0.1:${sameOrigin}/end · POST became GET · body dropped · removed content-type`,
    ])
  })

  it("sends requests when an unrelated secret holds another kind of URL", async () => {
    const port = serve(() => new Response("ok"))
    const result = await executeRequestLifecycle({
      request: request(`http://127.0.0.1:${port}/`),
      runScope: new RunScope(),
      environment: {
        name: "test",
        vars: { DB: "postgres://user:pass@127.0.0.1/app" },
        secretVars: { DB: "keychain" },
      },
    })
    if (result.status !== "done") throw new Error(result.status)
    expect(messages(result.response.network, "connection")).toEqual([
      `Connected to 127.0.0.1:${port}`,
    ])
  })

  it("hides secrets in sent headers from the UI and history", async () => {
    const port = serve(() => new Response("ok"))
    const req = request(`http://127.0.0.1:${port}/`, {
      auth: { type: "bearer", token: "bearer-secret" },
      headers: { "X-Trace": { value: "id-$SECRET", enabled: true } },
    })
    const live: BodyProgress[] = []
    const result = await executeRequestLifecycle({
      request: req,
      transport: {
        onBodyProgress: (progress) => {
          live.push(progress)
        },
      },
      runScope: new RunScope(),
      environment: {
        name: "test",
        vars: { SECRET: "env-secret" },
        secretVars: { SECRET: "keychain" },
      },
    })
    if (result.status !== "done") throw new Error(result.status)
    const expected = {
      Authorization: "[REDACTED]",
      "X-Trace": "id-[REDACTED]",
      "Accept-Encoding": "gzip, deflate, br, zstd",
    }
    expect(result.response.sentHeaders).toMatchObject(expected)
    expect(live[0]?.sentHeaders).toMatchObject(expected)
    expect(JSON.stringify(live)).not.toMatch(/bearer-secret|env-secret/)
    // The entry builder redacts on its own, from an unredacted response too.
    const entry = buildTimelineEntry(
      req,
      {
        status: "done",
        response: {
          ...result.response,
          sentHeaders: {
            Authorization: "Bearer bearer-secret",
            "X-Trace": "id-env-secret",
            "Accept-Encoding": "gzip, deflate, br, zstd",
          },
        },
      },
      "test",
      undefined,
      result.secretValues,
    )
    expect(entry.response?.sentHeaders).toEqual(expected)
  })

  it("hides a secret header name and a received cookie that was also sent", async () => {
    const port = serve(
      () =>
        new Response("ok", { headers: { "set-cookie": "sid=session-value" } }),
    )
    const target = serve(() => new Response("ok"))
    const away = serve(() =>
      Response.redirect(`http://127.0.0.1:${target}/`, 302),
    )
    const live: BodyProgress[] = []
    const run = (to: number) =>
      executeRequestLifecycle({
        request: request(`http://127.0.0.1:${to}/`, {
          auth: {
            type: "api_key",
            key: "$HEADER",
            value: "key-value",
            placement: "header",
          },
          headers: { "X-Trace": { value: "session-value", enabled: true } },
        }),
        transport: {
          onBodyProgress: (progress) => {
            live.push(progress)
          },
        },
        runScope: new RunScope(),
        environment: {
          name: "test",
          vars: { HEADER: "X-Hidden-Name" },
          secretVars: { HEADER: "keychain" },
        },
      })
    const result = await run(port)
    if (result.status !== "done") throw new Error(result.status)
    for (const sent of [live[0]?.sentHeaders, result.response.sentHeaders]) {
      expect(sent).toMatchObject({ "X-Trace": "[REDACTED]" })
      expect(sent).toHaveProperty(["[REDACTED]"])
      expect(JSON.stringify(sent)).not.toMatch(/hidden-name/i)
    }
    const redirected = await run(away)
    if (redirected.status !== "done") throw new Error(redirected.status)
    expect(messages(redirected.response.network, "redirect")?.[0]).toContain(
      "removed [REDACTED]",
    )
  })

  it("hides and withholds secrets that have whitespace around them", async () => {
    const received: Headers[] = []
    const target = serve((req) => {
      received.push(req.headers)
      return new Response("ok")
    })
    const port = serve((req) => {
      received.push(req.headers)
      return new Response(null, {
        status: 302,
        headers: { location: `http://127.0.0.1:${target}/` },
      })
    })
    const environment = {
      name: "test",
      vars: { SECRET: "padded-secret " },
      secretVars: { SECRET: "keychain" as const },
    }
    const run = (over: Partial<Request>) =>
      executeRequestLifecycle({
        request: request(`http://127.0.0.1:${port}/`, {
          headers: { "X-Auth": { value: "$SECRET", enabled: true } },
          ...over,
        }),
        runScope: new RunScope(),
        environment,
      })
    const direct = await run({ followRedirects: false })
    if (direct.status !== "done") throw new Error(direct.status)
    expect(received[0]?.get("x-auth")).toBe("padded-secret")
    expect(direct.response.sentHeaders?.["X-Auth"]).toBe("[REDACTED]")

    await run({})
    // The other origin never receives it.
    expect(received).toHaveLength(3)
    expect(received[2]?.has("x-auth")).toBe(false)
  })

  it("hides the host and address when a secret holds the URL", async () => {
    const port = serve(() => new Response("ok"))
    const run = async (base: string) =>
      executeRequestLifecycle({
        request: request("$BASE/x"),
        runScope: new RunScope(),
        environment: {
          name: "test",
          vars: { BASE: base },
          secretVars: { BASE: "keychain" },
        },
      })
    const ok = await run(`http://127.0.0.1:${port}/T000`)
    if (ok.status !== "done") throw new Error(ok.status)
    expect(messages(ok.response.network, "connection")).toEqual(["Connected"])
    expect(ok.response.sentHeaders?.Host).toBe("[REDACTED]")

    const failed = await run(`http://127.0.0.1:${await closedPort()}/T000`)
    if (failed.status !== "error") throw new Error(failed.status)
    expect(failed.error.message).toBe(
      "requests.send: fetch failed: connection refused by the server (ECONNREFUSED)",
    )
    expect(
      JSON.stringify((failed.error as NetworkError).network),
    ).not.toContain("127.0.0.1")
  })
})
