import { afterEach, describe, expect, it, setSystemTime } from "bun:test"
import { replaceFile } from "../../src/replaceFile"

const failure = (code: string) => Object.assign(new Error(code), { code })

function mover(codes: string[]) {
  const calls: unknown[][] = []
  return {
    calls,
    move: async (...args: unknown[]) => {
      calls.push(args)
      const code = codes[calls.length - 1]
      if (code) throw failure(code)
    },
  }
}

describe("replaceFile", () => {
  afterEach(() => setSystemTime())

  it("retries on Windows while another process has the target open", async () => {
    const { calls, move } = mover(["EPERM", "EACCES", "EBUSY"])
    await replaceFile("from", "to", move, "win32")
    expect(calls).toEqual(Array(4).fill(["from", "to"]))
  })

  it("does not retry other errors or other platforms", async () => {
    for (const [code, platform] of [
      ["ENOENT", "win32"],
      ["EPERM", "linux"],
    ] as const) {
      const { calls, move } = mover([code])
      await expect(replaceFile("from", "to", move, platform)).rejects.toThrow(
        code,
      )
      expect(calls).toHaveLength(1)
    }
  })

  it("reports a refusal that does not clear", async () => {
    const started = Date.now()
    const { calls, move } = mover(["EPERM", "EPERM"])
    const refuse = async () => {
      if (calls.length === 1) setSystemTime(started + 5000)
      await move()
    }
    await expect(replaceFile("from", "to", refuse, "win32")).rejects.toThrow(
      "EPERM",
    )
    expect(calls).toHaveLength(2)
  })
})
