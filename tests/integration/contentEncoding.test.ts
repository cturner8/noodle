import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { createServer, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import {
  brotliCompressSync,
  constants,
  createBrotliCompress,
  createDeflate,
  createGzip,
  createZstdCompress,
  deflateRawSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from "node:zlib"
import {
  sendPrepared,
  type BodyProgress,
  type TransportExecutionOptions,
  type TransportRequest,
} from "../../src/requests/send"
import type { NetworkError, Response } from "../../src/schema"

const text = "hello noodle ".repeat(20_000)
const compressed = {
  gzip: gzipSync(text),
  deflate: deflateSync(text),
  br: brotliCompressSync(text),
  zstd: zstdCompressSync(text),
}
const encodings = Object.keys(compressed) as (keyof typeof compressed)[]
const streams = {
  gzip: [createGzip, constants.Z_SYNC_FLUSH],
  deflate: [createDeflate, constants.Z_SYNC_FLUSH],
  br: [createBrotliCompress, constants.BROTLI_OPERATION_FLUSH],
  zstd: [createZstdCompress, constants.ZSTD_e_flush],
} as const

const fixtures: Record<string, [encoding: string, body: Uint8Array]> = {
  ...Object.fromEntries(
    encodings.map((name) => [name, [name, compressed[name]]]),
  ),
  "x-gzip": ["x-gzip, identity", compressed.gzip],
  "raw-deflate": ["deflate", deflateRawSync(text)],
  // Raw deflate whose first byte looks like a zlib header byte.
  "raw-deflate-8": ["deflate", Buffer.from("080100feff61010100feff62", "hex")],
  multiple: ["gzip, br", brotliCompressSync(compressed.gzip)],
  padded: ["gzip", Buffer.concat([compressed.gzip, Buffer.alloc(8)])],
  junk: ["gzip", Buffer.concat([compressed.gzip, Buffer.from("junk")])],
  members: ["gzip", Buffer.concat([gzipSync("one "), gzipSync("two")])],
  empty: ["gzip", new Uint8Array()],
  unknown: ["utf-8", Buffer.from("plain text")],
  "too-many": ["gzip, ".repeat(6), Buffer.from("plain text")],
  corrupt: ["gzip", Buffer.from("not gzip")],
  "binary-gzip": ["gzip", gzipSync(new Uint8Array([0, 255, 1, 254]))],
}
for (const name of encodings)
  fixtures[`cut-${name}`] = [
    name,
    compressed[name].subarray(0, compressed[name].length - 6),
  ]

let server: Server
let base: string
let acceptEncoding: string | undefined
let finish: (() => void) | undefined

function stream(name: keyof typeof streams, response: ServerResponse) {
  const [create, flush] = streams[name]
  const encoder = create()
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Content-Encoding": name,
  })
  encoder.pipe(response)
  encoder.write("data: one\n\n")
  encoder.flush(flush)
  finish = () => encoder.end("data: two\n\n")
}

beforeAll(async () => {
  server = createServer((request, response) => {
    acceptEncoding = request.headers["accept-encoding"]
    const [, kind, name = ""] = request.url!.split("/")
    if (kind === "sse") return stream(name as keyof typeof streams, response)
    if (kind === "redirect") {
      response.writeHead(302, { Location: `/body/${name}` })
      response.end("moved")
      return
    }
    const [encoding, body] = fixtures[name] ?? ["", Buffer.from(text)]
    response.writeHead(200, {
      "Content-Type": name.startsWith("binary")
        ? "application/octet-stream"
        : "text/plain",
      ...(encoding && { "Content-Encoding": encoding }),
      ...(kind === "sized" && { "Content-Length": body.byteLength }),
    })
    response.end(body)
  })
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  )
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(() => {
  server.closeAllConnections()
  server.close()
})

const send = (
  path: string,
  options: TransportExecutionOptions = {},
  request: Partial<TransportRequest> = {},
) =>
  sendPrepared(
    {
      id: "r",
      name: "R",
      method: "GET",
      url: `${base}${path}`,
      headers: {},
      params: [],
      timeout: 0,
      bodyType: "none",
      ...request,
    } as TransportRequest,
    options,
  )

describe("response content encoding", () => {
  for (const name of encodings) {
    it(`decodes ${name} and reports wire and decoded sizes`, async () => {
      const response = await send(`/sized/${name}`)
      expect(response.body).toBe(text)
      expect(response.bodyBytes?.byteLength).toBe(text.length)
      expect(response.headers["content-encoding"]).toBe(name)
      expect(response.transfer).toEqual({
        wireBytes: compressed[name].byteLength,
        decodedBytes: text.length,
        encoding: name,
      })
    })

    it(`decodes ${name} events while the stream is open`, async () => {
      const seen: string[] = []
      const response = await send(`/sse/${name}`, {
        onBodyProgress: ({ events }) => {
          for (const event of events ?? []) seen.push(event.data)
          // The server sends the rest only after the first event was decoded.
          if (events?.[0]?.data === "one") finish?.()
        },
      })
      expect(seen).toEqual(["one", "two"])
      expect(response.events?.map((event) => event.data)).toEqual([
        "one",
        "two",
      ])
    })

    it(`fails when a ${name} body is cut off`, async () => {
      const error = await send(`/body/cut-${name}`).catch((e) => e)
      expect((error as Error).message).toContain("failed to read response body")
      expect((error as NetworkError).network?.at(-1)?.type).toBe("error")
    })
  }

  it.each([
    ["x-gzip", text],
    ["raw-deflate", text],
    ["raw-deflate-8", "ab"],
    ["multiple", text],
    ["padded", text],
    ["members", "one two"],
    ["empty", ""],
  ])("accepts %s bodies", async (name, body) => {
    const response = await send(`/body/${name}`)
    expect(response.body).toBe(body)
    expect(response.transfer?.wireBytes).toBe(fixtures[name]![1].byteLength)
    expect(response.transfer?.decodedBytes).toBe(body.length)
  })

  it("omits the encoding when there is no body to decode", async () => {
    const expected = { wireBytes: 0, decodedBytes: 0 }
    expect((await send("/body/empty")).transfer).toEqual(expected)
    const head = await send("/sized/gzip", {}, { method: "HEAD" as never })
    expect(head.transfer).toEqual(expected)
  })

  it("reports equal sizes for identity bodies", async () => {
    expect((await send("/body/identity")).transfer).toEqual({
      wireBytes: text.length,
      decodedBytes: text.length,
    })
  })

  it("keeps original bytes of compressed binary bodies decoded", async () => {
    const response = await send("/body/binary-gzip")
    expect(response.bodyKind).toBe("binary")
    expect([...response.bodyBytes!]).toEqual([0, 255, 1, 254])
  })

  it.each(["unknown", "too-many"])(
    "keeps the raw bytes for %s encodings and says so",
    async (name) => {
      const response = await send(`/body/${name}`)
      expect(response.body).toBe("plain text")
      expect(response.transfer).toMatchObject({
        wireBytes: 10,
        decodedBytes: 10,
        undecoded: true,
      })
      expect(
        response.network?.some((event) =>
          event.message.includes("kept the raw bytes"),
        ),
      ).toBe(true)
    },
  )

  it.each(["corrupt", "junk"])("fails on %s data", async (name) => {
    await expect(send(`/body/${name}`)).rejects.toThrow(
      "failed to read response body",
    )
  })

  it("sends Accept-Encoding unless the request sets it", async () => {
    await send("/body/identity")
    expect(acceptEncoding).toBe("gzip, deflate, br, zstd")
    await send(
      "/body/identity",
      {},
      { headers: { "Accept-Encoding": "identity" } as never },
    )
    expect(acceptEncoding).toBe("identity")
  })

  it("caps retained decoded bytes and counts the whole body", async () => {
    const progress: BodyProgress[] = []
    const response = await send("/body/gzip", {
      maxStreamBytes: 100,
      onBodyProgress: (value) => void progress.push(value),
    })
    expect(response.body).toBe(text.slice(0, 100))
    expect(response.bodyTruncated).toBe(true)
    expect(response.receivedBytes).toBe(text.length)
    expect(response.transfer).toEqual({
      wireBytes: compressed.gzip.byteLength,
      decodedBytes: text.length,
      encoding: "gzip",
    })
    expect(progress.at(-1)?.bytes).toBe(text.length)
  })

  it("keeps decoded bytes when a compressed stream is cancelled", async () => {
    const controller = new AbortController()
    const error = await send("/sse/gzip", {
      cancellationSignal: controller.signal,
      onBodyProgress: ({ events }) => {
        if (events?.length) controller.abort()
      },
    }).catch((e) => e)
    expect(error.name).toBe("AbortError")
    const partial = error.partialResponse as Response
    expect(partial.body).toBe("data: one\n\n")
    expect(partial.transfer?.encoding).toBe("gzip")
  })

  it("cancels while a progress callback holds a compressed stream", async () => {
    const controller = new AbortController()
    const error = await send("/sse/br", {
      cancellationSignal: controller.signal,
      onBodyProgress: ({ events }) => {
        if (!events?.length) return
        queueMicrotask(() => controller.abort())
        return new Promise<void>(() => {})
      },
    }).catch((e) => e)
    expect(error.name).toBe("AbortError")
  })

  it("lets cancellation interrupt a highly compressed zstd body", async () => {
    const encoder = createZstdCompress()
    const chunks: Buffer[] = []
    encoder.on("data", (chunk: Buffer) => chunks.push(chunk))
    const ended = new Promise((resolve) => encoder.on("end", resolve))
    const zeros = Buffer.alloc(1024 * 1024)
    for (let i = 0; i < 1024; i++) encoder.write(zeros)
    encoder.end()
    await ended
    fixtures.bomb = ["zstd", Buffer.concat(chunks)]

    const controller = new AbortController()
    let scheduled = false
    const error = await send("/body/bomb", {
      cancellationSignal: controller.signal,
      maxStreamBytes: 1024,
      onBodyProgress: ({ bytes }) => {
        if (!bytes || scheduled) return
        scheduled = true
        // Runs only if decoding yields to the event loop.
        setImmediate(() => controller.abort())
      },
    }).catch((e) => e)
    expect(error.name).toBe("AbortError")
  })

  it("fails the request when a progress callback throws", async () => {
    await expect(
      send("/sse/zstd", {
        onBodyProgress: ({ events }) => {
          if (events?.length) throw new Error("consumer failed")
        },
      }),
    ).rejects.toThrow("consumer failed")
  })

  it("times out a stalled compressed stream", async () => {
    const error = await send("/sse/gzip", {}, { timeout: 50 }).catch((e) => e)
    expect(error.name).toBe("TimeoutError")
  })
})

describe("response timings", () => {
  it("measures time to first byte and download", async () => {
    const response = await send("/body/gzip")
    const { ttfbMs, downloadMs } = response.timings!
    expect(ttfbMs).toBeGreaterThan(0)
    expect(downloadMs).toBeGreaterThanOrEqual(0)
    expect(ttfbMs + downloadMs).toBeLessThanOrEqual(response.timeMs)
    expect(response.timings).not.toHaveProperty("legs")
    expect(response.timings).not.toHaveProperty("dnsMs")
  })

  it("measures every redirect leg", async () => {
    const response = await send("/redirect/gzip")
    const { ttfbMs, legs } = response.timings!
    expect(legs?.map((leg) => leg.status)).toEqual([302, 200])
    expect(legs!.every((leg) => leg.ttfbMs > 0)).toBe(true)
    expect(legs![0]!.ttfbMs + legs![1]!.ttfbMs).toBeLessThanOrEqual(ttfbMs)
    expect(response.transfer?.wireBytes).toBe(compressed.gzip.byteLength)
  })
})
