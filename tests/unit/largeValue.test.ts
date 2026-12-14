import { describe, expect, it } from "bun:test"
import {
  describeLargeValue,
  hiddenValueAt,
  hideLargeJsonStrings,
  largeValueBytes,
  restoreHiddenValues,
  LARGE_VALUE_LIMIT,
} from "../../src/ui/largeValue"
import { parseVisualBody, visualSummary } from "../../src/ui/responseVisual"
import { queryResponseBody } from "../../src/ui/responseQuery"
import { createResponseResolver } from "../../src/response"

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13])
// A base64 PNG longer than the limit.
const pngBase64 = Buffer.concat([
  PNG,
  Buffer.alloc(LARGE_VALUE_LIMIT, 7),
]).toString("base64")

describe("large value detection", () => {
  it("leaves strings up to the limit alone", () => {
    expect(describeLargeValue("a".repeat(LARGE_VALUE_LIMIT))).toBeUndefined()
    expect(describeLargeValue("a b".repeat(LARGE_VALUE_LIMIT))).toMatchObject({
      placeholder: "<string · 192.0KB>",
      size: 3 * LARGE_VALUE_LIMIT,
    })
  })

  it("recognizes base64 and sniffs the type from the decoded prefix", () => {
    const large = describeLargeValue(pngBase64)!
    expect(large.base64).toEqual({
      payloadStart: 0,
      mime: "image/png",
      guessed: true,
    })
    expect(large.placeholder).toMatch(/^<base64 · \d+\.\dKB · image\/png\?>$/)
    expect(largeValueBytes(large).subarray(0, PNG.length)).toEqual(
      new Uint8Array(PNG),
    )
  })

  it("uses a data URI type without guessing and decodes only the payload", () => {
    const value = `data:application/pdf;base64,${pngBase64}`
    const large = describeLargeValue(value)!
    expect(large.base64).toEqual({
      payloadStart: "data:application/pdf;base64,".length,
      mime: "application/pdf",
      guessed: false,
    })
    expect(large.placeholder).toEndWith(" · application/pdf>")
    expect(largeValueBytes(large).subarray(0, 4)).toEqual(
      new Uint8Array(PNG.subarray(0, 4)),
    )
  })

  it("keeps long hex and plain alphanumeric ids as strings", () => {
    for (const value of [
      "0123456789abcdef".repeat(LARGE_VALUE_LIMIT / 16 + 1),
      "abcd".repeat(LARGE_VALUE_LIMIT / 4 + 1),
    ]) {
      const large = describeLargeValue(value)!
      expect(large.base64).toBeUndefined()
      expect(new TextDecoder().decode(largeValueBytes(large))).toBe(value)
    }
  })

  it("sniffs a data URI that declares no type", () => {
    const large = describeLargeValue(`data:;base64,${pngBase64}`)!
    expect(large.base64?.mime).toBe("image/png")
    expect(large.base64?.guessed).toBe(true)
  })

  it("accepts unpadded base64url and saves other strings as UTF-8", () => {
    const url = describeLargeValue(`${"-_".repeat(LARGE_VALUE_LIMIT)}AB`)!
    expect(url.placeholder.startsWith("<base64 · ")).toBe(true)
    const padded = describeLargeValue(`${"-_".repeat(LARGE_VALUE_LIMIT)}A=`)!
    expect(padded.base64).toBeDefined()
    const text = describeLargeValue(`é${"x".repeat(LARGE_VALUE_LIMIT)}`)!
    expect(text.base64).toBeUndefined()
    expect(new TextDecoder().decode(largeValueBytes(text))).toBe(text.value)
  })
})

describe("large value placeholders", () => {
  const big = "q".repeat(LARGE_VALUE_LIMIT + 1)
  const body = JSON.stringify(
    { image: pngBase64, quoted: `"\\${big}`, small: "ok" },
    null,
    2,
  )

  it("replaces long JSON strings and keeps the text valid JSON", () => {
    const shown = hideLargeJsonStrings(body)
    expect(shown.values).toHaveLength(2)
    expect(shown.text.length).toBeLessThan(500)
    const parsed = JSON.parse(shown.text)
    expect(parsed.image).toMatch(/^<base64 · .* · image\/png\?>$/)
    expect(parsed.quoted).toMatch(/^<string · /)
    expect(parsed.small).toBe("ok")
    expect(shown.values[1]!.large.value).toBe(`"\\${big}`)
    // Every range points at the placeholder token in the shown text.
    for (const value of shown.values)
      expect(shown.text.slice(value.start, value.end)).toBe(
        JSON.stringify(value.large.placeholder),
      )
  })

  it("shows revealed values in full and leaves partial strings as received", () => {
    const first = hideLargeJsonStrings(body)
    const revealed = hideLargeJsonStrings(body, new Set([first.values[0]!.key]))
    expect(revealed.text).toContain(pngBase64)
    expect(revealed.values[0]!.revealed).toBe(true)
    expect(revealed.text.slice(revealed.values[1]!.start)).toStartWith(
      '"<string',
    )
    const partial = `{"a":"${big}`
    expect(hideLargeJsonStrings(partial).text).toBe(partial)
  })

  it("keeps a revealed value open when formatting reorders members", () => {
    const raw = `{"b":"${pngBase64}","1":"${big}"}`
    const key = hideLargeJsonStrings(raw).values[0]!.key
    // Formatting moves the integer-like key first.
    const formatted = JSON.stringify(JSON.parse(raw), null, 2)
    const shown = hideLargeJsonStrings(formatted, new Set([key]))
    expect(shown.values.map((value) => value.revealed)).toEqual([false, true])
    expect(shown.text).toContain(pngBase64)
  })

  it("restores original tokens in copied text", () => {
    const shown = hideLargeJsonStrings(body)
    // The whole text, then a slice that starts after the first value.
    expect(restoreHiddenValues(shown.values, shown.text, 0)).toBe(body)
    const second = shown.values[1]!
    const lineStart = shown.text.lastIndexOf("\n", second.start) + 1
    const copied = shown.text.slice(lineStart)
    expect(restoreHiddenValues(shown.values, copied, lineStart)).toBe(
      body.slice(body.lastIndexOf("\n", body.indexOf('"quoted"')) + 1),
    )
    // A selection starting inside a placeholder still restores later values.
    const fromInside = shown.text.slice(shown.values[0]!.start + 4)
    const restored = restoreHiddenValues(
      shown.values,
      fromInside,
      shown.values[0]!.start + 4,
    )
    expect(restored).toContain(shown.values[1]!.token)
    expect(restored.startsWith(fromInside.slice(0, 10))).toBe(true)
    // A placeholder cut by the selection edge stays as shown.
    const cut = shown.text.slice(0, shown.values[0]!.start + 4)
    expect(restoreHiddenValues(shown.values, cut, 0)).toBe(cut)
  })

  it("leaves a literal string that reads like a placeholder alone", () => {
    const placeholder = describeLargeValue(big)!.placeholder
    const raw = JSON.stringify({ note: placeholder, value: big })
    const shown = hideLargeJsonStrings(raw)
    expect(restoreHiddenValues(shown.values, shown.text, 0)).toBe(raw)
  })

  it("finds the value under the cursor or on its line", () => {
    const shown = hideLargeJsonStrings(body)
    const [image, quoted] = shown.values
    expect(hiddenValueAt(shown.text, shown.values, image!.start + 3)).toBe(
      image,
    )
    const lineStart = shown.text.lastIndexOf("\n", quoted!.start) + 1
    expect(hiddenValueAt(shown.text, shown.values, lineStart)).toBe(quoted)
    expect(hiddenValueAt(shown.text, shown.values, 0)).toBeUndefined()
  })

  it("shows placeholders in Visual rows while keeping the original value", () => {
    const parsed = parseVisualBody(body)
    if (parsed.kind !== "success") throw new Error(parsed.message)
    const image = parsed.root.children[0]!
    expect(visualSummary(image)).toMatch(/^<base64 /)
    expect(image.value).toBe(JSON.stringify(pngBase64))
    expect(image.large?.value).toBe(pngBase64)
  })

  it("never changes what filters, captures, and assertions read", () => {
    // Placeholders are computed from the body and never written back.
    hideLargeJsonStrings(body)
    const filtered = queryResponseBody(body, "$.image")
    expect(filtered.kind === "success" && JSON.parse(filtered.body)).toEqual([
      pngBase64,
    ])
    const resolve = createResponseResolver({
      status: 200,
      headers: { "content-type": "application/json" },
      body,
      timeMs: 1,
      bodyKind: "text",
    })
    expect(resolve("body.image")).toEqual({ kind: "value", value: pngBase64 })
  })
})
