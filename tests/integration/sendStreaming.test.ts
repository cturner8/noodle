import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { requestRun } from "../../src/app/services"
import { lang } from "../../src/lang"
import { sendPrepared, type BodyProgress } from "../../src/requests/send"
import { executeRequestLifecycle } from "../../src/requestLifecycle"
import { RunScope } from "../../src/runScope"
import type { Request } from "../../src/schema"
import type { TransportRequest } from "../../src/requests/send"

const encoder = new TextEncoder()
const sessionCookie = "session-cookie-value-0123456789"
let server: ReturnType<typeof Bun.serve>
let release: PromiseWithResolvers<void>
let cancelled: PromiseWithResolvers<void>

const request = (path: string): Request => ({
  id: "stream",
  name: "Stream",
  method: "GET",
  url: `http://127.0.0.1:${server.port}${path}`,
  headers: {},
  params: [],
  timeout: 0,
})
const transportRequest = (path: string) =>
  ({ ...request(path), bodyType: "none" }) as unknown as TransportRequest

function stream(first: string, rest?: string, close = true) {
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode(first))
      await release.promise
      if (rest !== undefined) controller.enqueue(encoder.encode(rest))
      if (close) controller.close()
    },
  })
}

beforeEach(() => {
  release = Promise.withResolvers<void>()
  cancelled = Promise.withResolvers<void>()
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === "/sse")
        return new Response(
          stream(
            "id: 1\ndata: one\n\n",
            "event: tick\ndata: two\ndata: lines\n\n",
          ),
          { headers: { "Content-Type": "text/event-stream" } },
        )
      if (path === "/chunked")
        return new Response(stream("01234567", "89abcdef"), {
          headers: { "Content-Type": "text/plain" },
        })
      if (path === "/fixed")
        return new Response("0123456789abcdef", {
          headers: { "Content-Type": "text/plain" },
        })
      if (path === "/many-events")
        return new Response(stream("data: x\n\n".repeat(100_005)), {
          headers: { "Content-Type": "text/event-stream" },
        })
      if (path === "/open")
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode("first"))
            },
            cancel() {
              cancelled.resolve()
            },
          }),
          { headers: { "Content-Type": "text/plain" } },
        )
      if (path === "/cookie-sse")
        return new Response(stream(`data: ${sessionCookie}\n\n`), {
          headers: {
            "Content-Type": "text/event-stream",
            "Set-Cookie": `session=${sessionCookie}`,
          },
        })
      if (path === "/cookie-encoding")
        return new Response("raw", {
          headers: {
            "Content-Type": "text/plain",
            "Content-Encoding": `x-${sessionCookie}`,
            "Set-Cookie": `session=${sessionCookie}`,
          },
        })
      if (path === "/two-events")
        return new Response(stream("data: a\n\ndata: b\n\n"), {
          headers: { "Content-Type": "text/event-stream" },
        })
      if (path === "/cookie-hold")
        return new Response(stream("partial", undefined, false), {
          headers: {
            "Content-Type": "text/plain",
            "Set-Cookie": `session=${sessionCookie}`,
          },
        })
      if (path === "/split-hold")
        // No Content-Type; the body stops inside the three-byte "€".
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode("h€").subarray(0, 2))
            },
          }),
        )
      if (path === "/hold")
        return new Response(stream("partial", undefined, false), {
          headers: { "Content-Type": "text/plain" },
        })
      return new Response("not found", { status: 404 })
    },
  })
})

afterEach(() => {
  release.resolve()
  server.stop(true)
})

describe("incremental body reading", () => {
  it("reports SSE progress before the stream completes", async () => {
    const progress: BodyProgress[] = []
    const firstEvent = Promise.withResolvers<void>()
    const sending = sendPrepared(transportRequest("/sse"), {
      onBodyProgress: (update) => {
        progress.push(update)
        if (update.events?.length) firstEvent.resolve()
      },
    })
    await firstEvent.promise
    expect(progress[0]).toMatchObject({ status: 200, bytes: 0, chunks: 0 })
    expect(progress.flatMap((update) => update.events ?? [])).toMatchObject([
      { event: "message", data: "one", id: "1" },
    ])
    release.resolve()
    const response = await sending
    const body = "id: 1\ndata: one\n\nevent: tick\ndata: two\ndata: lines\n\n"
    expect(response.body).toBe(body)
    expect(response.bodyBytes).toEqual(encoder.encode(body))
    expect(Object.keys(response)).not.toContain("bodyBytes")
    expect(response.bodyTruncated).toBeUndefined()
    expect(response.events).toMatchObject([
      { event: "message", data: "one", id: "1" },
      { event: "tick", data: "two\nlines", id: "1" },
    ])
    expect(response.events?.every((event) => event.timeMs! >= 0)).toBe(true)
  })

  it("starts SSE progress with an empty event list", async () => {
    release.resolve()
    const first: BodyProgress[] = []
    await sendPrepared(transportRequest("/sse"), {
      onBodyProgress: (update) => {
        if (!first.length) first.push(update)
      },
    })
    expect(first[0]).toMatchObject({ bytes: 0, events: [] })
  })

  it("pauses body reading while a progress promise is pending", async () => {
    release.resolve()
    const gate = Promise.withResolvers<void>()
    const gated = Promise.withResolvers<void>()
    const order: string[] = []
    const sending = sendPrepared(transportRequest("/many-events"), {
      onBodyProgress: (update) => {
        order.push("progress")
        if (update.bytes > 0 && order.length === 2) {
          gated.resolve()
          return gate.promise
        }
      },
    })
    await gated.promise
    order.push("released")
    gate.resolve()
    await sending
    expect(order.slice(0, 3)).toEqual(["progress", "progress", "released"])
  })

  it("stops retaining SSE events at the event limit for capped streams", async () => {
    release.resolve()
    const response = await sendPrepared(transportRequest("/many-events"), {
      maxStreamBytes: 64 * 1024 * 1024,
    })
    expect(response.events).toHaveLength(100_000)
    expect(response.bodyTruncated).toBe(true)
  })

  it("keeps the response shape for buffered callers", async () => {
    release.resolve()
    const response = await sendPrepared(transportRequest("/fixed"))
    expect(response.body).toBe("0123456789abcdef")
    expect(response.events).toBeUndefined()
    expect(response.bodyTruncated).toBeUndefined()
    expect(response.network?.find((e) => e.type === "body")?.message).toBe(
      "Body received - 16 bytes",
    )
  })

  it("caps stream bodies but keeps reading and reporting every chunk", async () => {
    const chunks: Uint8Array[] = []
    const response = await sendPrepared(transportRequest("/chunked"), {
      maxStreamBytes: 10,
      onBodyProgress: (update) => {
        chunks.push(update.chunk)
        if (update.bytes > 0) release.resolve()
      },
    })
    expect(response.body).toBe("0123456789")
    expect(response.bodyBytes?.byteLength).toBe(10)
    expect(response).toMatchObject({ bodyTruncated: true, receivedBytes: 16 })
    expect(Buffer.concat(chunks).toString()).toBe("0123456789abcdef")
    expect(response.network?.find((e) => e.type === "body")?.message).toBe(
      "Body received - 16 bytes (retained first 10 bytes)",
    )
  })

  it("does not cap bodies with a declared Content-Length", async () => {
    release.resolve()
    const response = await sendPrepared(transportRequest("/fixed"), {
      maxStreamBytes: 10,
    })
    expect(response.body).toBe("0123456789abcdef")
    expect(response.bodyTruncated).toBeUndefined()
  })

  it("releases the connection when a progress callback fails", async () => {
    await expect(
      sendPrepared(transportRequest("/open"), {
        onBodyProgress: (update) => {
          if (update.bytes > 0) throw new Error("stdout closed")
        },
      }),
    ).rejects.toThrow("failed to read response body: stdout closed")
    await cancelled.promise
  })

  it("keeps received bytes when the caller cancels mid-stream", async () => {
    const controller = new AbortController()
    const received = Promise.withResolvers<void>()
    const running = executeRequestLifecycle({
      request: request("/hold"),
      runScope: new RunScope(),
      transport: {
        signal: controller.signal,
        proxyPolicy: { kind: "direct", source: "cli" },
        onBodyProgress: (update) => {
          if (update.bytes > 0) received.resolve()
        },
      },
    })
    await received.promise
    controller.abort()
    const result = await running
    expect(result.status).toBe("cancelled")
    if (result.status !== "cancelled") return
    expect(result.response?.body).toBe("partial")
    expect(result.response?.bodyBytes).toEqual(encoder.encode("partial"))
    expect(result.execution.assertions?.evaluated ?? false).toBe(false)
  })

  it("redacts received cookie values in live SSE events", async () => {
    release.resolve()
    const live: string[] = []
    const result = await executeRequestLifecycle({
      request: request("/cookie-sse"),
      runScope: new RunScope(),
      transport: {
        proxyPolicy: { kind: "direct", source: "cli" },
        onBodyProgress: (update) => {
          for (const event of update.events ?? []) live.push(event.data)
        },
      },
    })
    expect(result.status).toBe("done")
    expect(live).toHaveLength(1)
    expect(live[0]).not.toContain(sessionCookie)
  })

  it("redacts known secrets in an unknown content encoding", async () => {
    const result = await executeRequestLifecycle({
      request: request("/cookie-encoding"),
      runScope: new RunScope(),
      transport: { proxyPolicy: { kind: "direct", source: "cli" } },
    })
    expect(result.status).toBe("done")
    if (result.status !== "done") return
    expect(result.response.transfer).toMatchObject({
      encoding: "x-[REDACTED]",
      undecoded: true,
    })
    expect(JSON.stringify(result.response.network)).not.toContain(sessionCookie)
  })

  it("writes no output file when request run is cancelled mid-body", async () => {
    const dir = await mkdtemp(join(tmpdir(), "noodle-stream-cancel-"))
    try {
      await writeFile(join(dir, "settings.yml"), "cookies:\n  enabled: false\n")
      await writeFile(
        join(dir, "stream.yml"),
        lang.serializeRequest(request("/hold")),
      )
      const controller = new AbortController()
      const { result } = await requestRun(
        "stream",
        dir,
        undefined,
        undefined,
        true,
        undefined,
        false,
        join(dir, "out", "body.txt"),
        {
          signal: controller.signal,
          stream: {
            onBodyProgress: (update) => {
              if (update.bytes > 0) controller.abort()
            },
          },
        },
      )
      expect(result.cancelled).toBe(true)
      expect(result.response?.outputFile).toBeUndefined()
      expect(await readdir(join(dir, "out")).catch(() => [])).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("retains only events completed within the byte cap", async () => {
    release.resolve()
    const reported: string[] = []
    const retained: string[] = []
    const response = await sendPrepared(transportRequest("/two-events"), {
      maxStreamBytes: 10,
      onBodyProgress: (update) => {
        const events = update.events ?? []
        for (const event of events) reported.push(event.data)
        // Each update retains a prefix of its own events, whatever the chunking.
        for (const event of events.slice(0, update.retainedEvents ?? 0))
          retained.push(event.data)
      },
    })
    expect(response.body).toBe("data: a\n\nd")
    expect(response.events?.map((event) => event.data)).toEqual(["a"])
    expect(reported).toEqual(["a", "b"])
    // Progress tells live views that only the first event is retained.
    expect(retained).toEqual(["a"])
  })

  it("redacts received cookie values in pre-script logs of a cancelled send", async () => {
    const controller = new AbortController()
    const received = Promise.withResolvers<void>()
    const running = executeRequestLifecycle({
      request: {
        ...request("/cookie-hold"),
        scripts: { pre: `console.log("${sessionCookie}")` },
      },
      runScope: new RunScope(),
      transport: {
        signal: controller.signal,
        proxyPolicy: { kind: "direct", source: "cli" },
        onBodyProgress: (update) => {
          if (update.bytes > 0) received.resolve()
        },
      },
    })
    await received.promise
    controller.abort()
    const result = await running
    expect(result.status).toBe("cancelled")
    expect(JSON.stringify(result.execution)).not.toContain(sessionCookie)
  })

  it("classifies a cancelled prefix that ends inside a character as text", async () => {
    const controller = new AbortController()
    const received = Promise.withResolvers<void>()
    const running = executeRequestLifecycle({
      request: request("/split-hold"),
      runScope: new RunScope(),
      transport: {
        signal: controller.signal,
        proxyPolicy: { kind: "direct", source: "cli" },
        onBodyProgress: (update) => {
          if (update.bytes > 0) received.resolve()
        },
      },
    })
    await received.promise
    controller.abort()
    const result = await running
    expect(result.status).toBe("cancelled")
    if (result.status !== "cancelled") return
    expect(result.response?.bodyKind).toBe("text")
  })

  it("cancels while a progress promise is still pending", async () => {
    const controller = new AbortController()
    const received = Promise.withResolvers<void>()
    const running = executeRequestLifecycle({
      request: request("/hold"),
      runScope: new RunScope(),
      transport: {
        signal: controller.signal,
        proxyPolicy: { kind: "direct", source: "cli" },
        // A consumer that never drains, like a stalled stdout reader.
        onBodyProgress: (update) => {
          if (update.bytes === 0) return
          received.resolve()
          return new Promise<void>(() => {})
        },
      },
    })
    await received.promise
    controller.abort()
    const result = await running
    expect(result.status).toBe("cancelled")
    if (result.status !== "cancelled") return
    expect(result.response?.body).toBe("partial")
  })
})
