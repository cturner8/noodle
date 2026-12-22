import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { requestRun } from "../../src/app/services"
import { env } from "../../src/env"
import { executor } from "../../src/requests"
import { setSecretBackendForTests } from "../../src/secrets"

const key = "NOODLE_AUTOMATION_MISSING_SECRET"
const send = executor.send
const previousValue = process.env[key]
let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "noodle-declared-secret-"))
  await writeFile(
    join(dir, "settings.yml"),
    "environment: development\ncookies:\n  enabled: false\n",
  )
  await env.saveEnvironment(join(dir, ".environments"), {
    name: "development",
    vars: {},
    secretVars: { [key]: "missing" },
  })
  await writeFile(
    join(dir, "request.yml"),
    `name: Request\nmethod: GET\nurl: https://example.com/$${key}\n`,
  )
  setSecretBackendForTests({
    async get() {
      throw new Error("backend unavailable")
    },
    async set() {
      throw new Error("backend unavailable")
    },
    async delete() {
      throw new Error("backend unavailable")
    },
  })
  delete process.env[key]
})

afterEach(async () => {
  executor.send = send
  setSecretBackendForTests(undefined)
  if (previousValue === undefined) delete process.env[key]
  else process.env[key] = previousValue
  await rm(dir, { recursive: true, force: true })
})

describe("declared environment secrets", () => {
  it("reports an unavailable value by name before sending", async () => {
    let calls = 0
    executor.send = async () => {
      calls++
      return {
        status: 200,
        statusText: "OK",
        headers: {},
        body: "{}",
        timeMs: 1,
      }
    }

    const missing = await requestRun("request", dir)
    expect(missing.failed).toBe(true)
    expect(missing.result.error).toContain(
      `unresolved variable "${key}" in url`,
    )
    expect(calls).toBe(0)

    process.env[key] = "process-value"
    const resolved = await requestRun("request", dir)
    expect(resolved.failed).toBe(false)
    expect(calls).toBe(1)
  })
})
