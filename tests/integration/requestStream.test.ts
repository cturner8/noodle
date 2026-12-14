import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { closeSync, existsSync, openSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const command = process.env.NOODLE_TEST_BINARY
  ? [process.env.NOODLE_TEST_BINARY]
  : [process.execPath, "src/app/cli.ts"]
const encoder = new TextEncoder()
const sseBody =
  ": hello\nid: 1\ndata: one known-stream-secret\n\nevent: tick\ndata: two\ndata: lines\n\n"
const ndjsonBody =
  '{"id":1,"token":"known-stream-secret"}\nnot json\n{"id":9007199254740993123}\n{"echo":"known\\u002dstream-secret"}'
let dir: string
let server: ReturnType<typeof Bun.serve>
let hits: number
let entered: PromiseWithResolvers<void>
let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined

async function cli(...args: string[]) {
  const proc = Bun.spawn([...command, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, code }
}
const run = (...args: string[]) =>
  cli("request", "run", "get", "--collection", dir, "--noproxy", ...args)
const save = (path: string) =>
  writeFile(
    join(dir, "get.yml"),
    `name: Get\nmethod: GET\nurl: http://127.0.0.1:${server.port}${path}\ntimeout: 0\nauth:\n  type: bearer\n  token: known-stream-secret\n`,
  )

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "noodle-request-stream-"))
  await writeFile(join(dir, "settings.yml"), "cookies:\n  enabled: false\n")
  hits = 0
  entered = Promise.withResolvers<void>()
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      hits++
      const path = new URL(req.url).pathname
      if (path === "/sse")
        return new Response(sseBody, {
          headers: { "Content-Type": "text/event-stream" },
        })
      if (path === "/text")
        return new Response("raw known-stream-secret\u0000bytes", {
          headers: { "Content-Type": "application/octet-stream" },
        })
      if (path === "/ndjson")
        return new Response(ndjsonBody, {
          headers: { "Content-Type": "application/x-ndjson" },
        })
      if (path === "/missing") return new Response("gone", { status: 404 })
      if (path === "/endless") {
        let timer: ReturnType<typeof setInterval> | undefined
        return new Response(
          new ReadableStream({
            start(controller) {
              timer = setInterval(
                () => controller.enqueue(encoder.encode("tick\n")),
                5,
              )
            },
            cancel() {
              clearInterval(timer)
            },
          }),
          { headers: { "Content-Type": "text/plain" } },
        )
      }
      if (path === "/flood")
        return new Response(
          new ReadableStream({
            start(controller) {
              // More than a pipe buffer holds, then the response never ends.
              controller.enqueue(new Uint8Array(4 * 1024 * 1024).fill(120))
            },
          }),
          { headers: { "Content-Type": "application/octet-stream" } },
        )
      if (path === "/hold")
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode("partial\n"))
              entered.resolve()
            },
          }),
          { headers: { "Content-Type": "text/plain" } },
        )
      return new Response("not found", { status: 404 })
    },
  })
})

afterEach(async () => {
  if (child && child.exitCode === null) {
    child.kill()
    await child.exited
  }
  child = undefined
  server.stop(true)
  await rm(dir, { recursive: true, force: true })
})

describe("request run --stream", () => {
  it("writes raw body bytes to stdout without a summary", async () => {
    await save("/text")
    const result = await run("--stream")
    expect(result.code).toBe(0)
    expect(result.stdout).toBe("raw known-stream-secret\u0000bytes")
  })

  it("writes NDJSON lines unchanged and parses them into items in --json", async () => {
    await save("/ndjson")
    const streamed = await run("--stream")
    expect(streamed.code).toBe(0)
    expect(streamed.stdout).toBe(ndjsonBody)
    const result = await run("--json")
    expect(result.code).toBe(0)
    const response = JSON.parse(result.stdout).data.result.response
    expect(response.items).toEqual([
      { line: 1, value: { id: 1, token: "[REDACTED]" } },
      {
        line: 2,
        invalid: true,
        error: expect.any(String),
        text: "not json",
      },
      { line: 3, value: { id: expect.any(Number) } },
      // An escaped secret is redacted after decoding, too.
      { line: 4, value: { echo: "[REDACTED]" } },
    ])
    // Large integers keep their exact digits.
    expect(result.stdout).toContain('"value":{"id":9007199254740993123}')
    expect(result.stdout).not.toContain("known-stream-secret")
    const collection = await cli(
      "collection",
      "run",
      dir,
      "--json",
      "--noproxy",
    )
    const [execution] = JSON.parse(collection.stdout).data.results
    expect(execution.response.items).toHaveLength(4)
    const human = await run()
    expect(human.stdout).not.toContain("items")
  })

  it("writes one redacted NDJSON object per SSE event", async () => {
    await save("/sse")
    const result = await run("--stream")
    expect(result.code).toBe(0)
    const events = result.stdout
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line))
    expect(events).toMatchObject([
      { event: "message", id: "1", data: "one [REDACTED]" },
      { event: "tick", id: "1", data: "two\nlines" },
    ])
    expect(events.every((event) => typeof event.timeMs === "number")).toBe(true)
    expect(result.stdout).not.toContain("known-stream-secret")
    const collection = await cli(
      "collection",
      "run",
      dir,
      "--json",
      "--noproxy",
    )
    const [execution] = JSON.parse(collection.stdout).data.results
    expect(execution.response.items).toHaveLength(4)
    const human = await run()
    expect(human.stdout).not.toContain("items")
  })

  it.skipIf(!existsSync("/dev/full"))(
    "exits 1 when stdout fails with ENOSPC",
    async () => {
      await save("/text")
      // Every write to /dev/full fails with ENOSPC.
      const full = openSync("/dev/full", "w")
      try {
        const proc = Bun.spawn(
          [
            ...command,
            "request",
            "run",
            "get",
            "--collection",
            dir,
            "--noproxy",
            "--stream",
          ],
          { stdout: full, stderr: "pipe", stdin: "ignore" },
        )
        const [code, stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stderr).text(),
        ])
        expect(code).toBe(1)
        expect(stderr).toMatch(/ENOSPC|no space/i)
      } finally {
        closeSync(full)
      }
    },
  )

  it("reports failures on stderr and exits 1", async () => {
    await save("/missing")
    const result = await run("--stream")
    expect(result.code).toBe(1)
    expect(result.stdout).toBe("gone")
    expect(result.stderr).toContain("404")
  })

  for (const extra of [
    ["--json"],
    ["--output", "out.bin"],
    ["--body"],
    ["--headers"],
    ["--cookies"],
  ])
    it(`rejects --stream with ${extra[0]} before sending`, async () => {
      await save("/text")
      const result = await run("--stream", ...extra)
      expect(result.code).toBe(2)
      expect(hits).toBe(0)
      const message =
        "--stream cannot be combined with --json, --output, --body, --headers, or --cookies"
      if (extra[0] === "--json")
        expect(JSON.parse(result.stdout).errors).toEqual([message])
      else expect(result.stderr).toContain(message)
    })

  it.skipIf(process.platform === "win32")(
    "ends cleanly on SIGINT and exits 130",
    async () => {
      await save("/hold")
      child = Bun.spawn(
        [
          ...command,
          "request",
          "run",
          "get",
          "--collection",
          dir,
          "--noproxy",
          "--stream",
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          stdin: "ignore",
        },
      )
      const reader = child.stdout.getReader()
      // Chunk boundaries are not line boundaries, so read the whole held prefix.
      const decoder = new TextDecoder()
      let first = ""
      while (!first.includes("\n")) {
        const next = await reader.read()
        if (next.done) break
        first += decoder.decode(next.value, { stream: true })
      }
      expect(first).toBe("partial\n")
      child.kill("SIGINT")
      expect(await child.exited).toBe(130)
      let rest = ""
      for (
        let next = await reader.read();
        !next.done;
        next = await reader.read()
      )
        rest += new TextDecoder().decode(next.value)
      expect(rest).toBe("")
    },
  )
})

describe("request run --stream with a closed reader", () => {
  it.skipIf(process.platform === "win32")(
    "stops the stream and exits 141 when stdout closes",
    async () => {
      await save("/endless")
      child = Bun.spawn(
        [
          ...command,
          "request",
          "run",
          "get",
          "--collection",
          dir,
          "--noproxy",
          "--stream",
        ],
        { stdout: "pipe", stderr: "pipe", stdin: "ignore" },
      )
      const reader = child.stdout.getReader()
      await reader.read()
      await reader.cancel()
      const [code, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ])
      expect(code).toBe(141)
      expect(stderr).not.toContain("EPIPE")
      expect(stderr).toContain("error: stdout closed during --stream")
    },
  )
})

describe("request run --stream with a stalled reader", () => {
  it.skipIf(process.platform === "win32")(
    "exits 1 after a timeout while stdout is not read",
    async () => {
      await writeFile(
        join(dir, "get.yml"),
        `name: Get\nmethod: GET\nurl: http://127.0.0.1:${server.port}/flood\ntimeout: 500\n`,
      )
      const fifo = join(dir, "stdout.fifo")
      Bun.spawnSync(["mkfifo", fifo])
      // Read-write open does not block, and nothing ever reads the FIFO.
      const fd = openSync(fifo, "r+")
      try {
        child = Bun.spawn(
          [
            ...command,
            "request",
            "run",
            "get",
            "--collection",
            dir,
            "--noproxy",
            "--stream",
          ],
          { stdout: fd, stderr: "pipe", stdin: "ignore" },
        ) as unknown as Bun.Subprocess<"ignore", "pipe", "pipe">
        const [code, stderr] = await Promise.all([
          child.exited,
          new Response(child.stderr).text(),
        ])
        expect(code).toBe(1)
        expect(stderr).toMatch(/timed out|timeout/i)
      } finally {
        closeSync(fd)
      }
    },
  )
})

describe("request run --json SSE", () => {
  it("adds redacted parsed events to the buffered result", async () => {
    await save("/sse")
    const result = await run("--json")
    expect(result.code).toBe(0)
    const response = JSON.parse(result.stdout).data.result.response
    expect(response.body).toBe(
      sseBody.replace("known-stream-secret", "[REDACTED]"),
    )
    expect(response.events).toMatchObject([
      { event: "message", id: "1", data: "one [REDACTED]" },
      { event: "tick", id: "1", data: "two\nlines" },
    ])
  })

  it.skipIf(process.platform === "win32")(
    "returns a cancelled envelope and exits 130 on SIGINT",
    async () => {
      await save("/hold")
      child = Bun.spawn(
        [
          ...command,
          "request",
          "run",
          "get",
          "--collection",
          dir,
          "--noproxy",
          "--json",
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
          stdin: "ignore",
        },
      )
      await entered.promise
      child.kill("SIGINT")
      const [stdout, code] = await Promise.all([
        new Response(child.stdout).text(),
        child.exited,
      ])
      expect(code).toBe(130)
      const envelope = JSON.parse(stdout)
      expect(envelope).toMatchObject({
        status: "error",
        errors: ["Request cancelled"],
        data: { result: { cancelled: true } },
      })
    },
  )
})
