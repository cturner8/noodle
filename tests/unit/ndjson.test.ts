import { describe, expect, it } from "bun:test"
import {
  createNdjsonParser,
  isNdjsonResponse,
  mapNdjsonStrings,
  ndjsonItemsFor,
  parseNdjsonBody,
} from "../../src/ndjson"
import { serializeCommandResult } from "../../src/app/commandResult"
import { createNdjsonView, visualSummary } from "../../src/ui/responseVisual"
import { LARGE_VALUE_LIMIT } from "../../src/ui/largeValue"

describe("NDJSON parsing", () => {
  it("recognizes both NDJSON media types", () => {
    expect(isNdjsonResponse({ "Content-Type": "application/x-ndjson" })).toBe(
      true,
    )
    expect(
      isNdjsonResponse({ "content-type": "application/ndjson; charset=utf-8" }),
    ).toBe(true)
    expect(isNdjsonResponse({ "content-type": "application/json" })).toBe(false)
    expect(isNdjsonResponse({})).toBe(false)
  })

  it("parses one value per line, marks invalid lines, and continues", () => {
    // Round-trip so preserved number literals compare as numbers.
    const items = JSON.parse(
      JSON.stringify(parseNdjsonBody('{"a":1}\r\n\nnot json\n[2]\n"tail"')),
    )
    expect(items.map((item: { line: number }) => item.line)).toEqual([
      1, 3, 4, 5,
    ])
    expect(items[0]).toEqual({ line: 1, value: { a: 1 } })
    expect(items[1]).toMatchObject({
      line: 3,
      invalid: true,
      text: "not json",
    })
    expect((items[1] as { error: string }).error).not.toBe("")
    expect(items[2]).toEqual({ line: 4, value: [2] })
    expect(items[3]).toEqual({ line: 5, value: "tail" })
  })

  it("keeps lines split across chunks and parses the tail only at the end", () => {
    const parser = createNdjsonParser()
    expect(parser.push('{"id"')).toEqual([])
    expect(JSON.stringify(parser.push(':1}\n{"id":'))).toBe(
      '[{"line":1,"value":{"id":1}}]',
    )
    expect(parser.push("2}")).toEqual([])
    expect(JSON.stringify(parser.end())).toBe('[{"line":2,"value":{"id":2}}]')
    expect(parser.end()).toEqual([])
  })

  it("skips the cut-off last line of a partial body", () => {
    expect(parseNdjsonBody('{"a":1}\n{"b"', true)).toHaveLength(1)
    expect(parseNdjsonBody('{"a":1}\n{"b"')).toHaveLength(2)
  })

  it("preserves large number literals when serialized", () => {
    const [item] = parseNdjsonBody('{"id":9007199254740993123}\n')
    expect(JSON.stringify(item)).toBe(
      '{"line":1,"value":{"id":9007199254740993123}}',
    )
  })
})

describe("NDJSON Visual view", () => {
  it("adds rows as lines arrive and marks invalid lines", () => {
    const view = createNdjsonView()
    let result = view.update('{"id":1}\n{"id"', false)
    expect(result.items).toHaveLength(1)
    if (result.visual.kind !== "success") throw new Error("expected rows")
    const root = result.visual.root
    expect(root.children.map((row) => row.label)).toEqual(["line 1"])

    result = view.update('{"id":1}\n{"id":2}\n{oops', false)
    // Appended text keeps the same rows and ids.
    expect(result.visual.kind === "success" && result.visual.root).toBe(root)
    expect(root.children.map((row) => row.label)).toEqual(["line 1", "line 2"])

    result = view.update('{"id":1}\n{"id":2}\n{oops', true)
    const invalid = root.children[2]!
    expect(invalid.invalid).toBe(true)
    expect(invalid.children.map((child) => child.label)).toEqual([
      "error",
      "text",
    ])
    expect(visualSummary(invalid.children[1]!)).toBe("{oops")
    expect(result.items).toHaveLength(3)
  })

  it("shows a large invalid line as a placeholder", () => {
    const text = `{${"x".repeat(LARGE_VALUE_LIMIT)}`
    const result = createNdjsonView().update(text, true)
    if (result.visual.kind !== "success") throw new Error("expected rows")
    const row = result.visual.root.children[0]!.children[1]!
    expect(row.large?.value).toBe(text)
    expect(visualSummary(row)).toStartWith("<string · ")
  })

  it("starts over when the body is not an extension of the previous one", () => {
    const view = createNdjsonView()
    view.update('{"secret":"abc"}\n', false)
    const result = view.update('{"secret":"[REDACTED]"}\n', true)
    expect(result.items).toEqual([{ line: 1, value: { secret: "[REDACTED]" } }])
  })

  it("drops a finished last line when the same text arrives cut off", () => {
    const view = createNdjsonView()
    expect(view.update('{"id":1}\n12', true).items).toHaveLength(2)
    const cut = view.update('{"id":1}\n12', false).items
    expect(cut.map((item) => item.line)).toEqual([1])
  })

  it("reports an empty body", () => {
    expect(createNdjsonView().update("\n\n", true).visual).toEqual({
      kind: "empty",
      message: "(no lines)",
    })
  })
})

describe("NDJSON Visual view identity", () => {
  it("returns the same result while the body does not change", () => {
    const view = createNdjsonView()
    const live = view.update('{"a":1}\n', false)
    expect(view.update('{"a":1}\n', false)).toBe(live)
    const settled = view.update('{"a":1}\n', true)
    expect(view.update('{"a":1}\n', true)).toBe(settled)
  })
})

describe("NDJSON items in JSON output", () => {
  it("maps decoded strings and keys and keeps number literals", () => {
    const items = mapNdjsonStrings(
      parseNdjsonBody(
        '{"s\\u002dk":"a\\/s\\u002dk","__proto__":{"n":12345678901234567890}}\nbad s-k\n',
      ),
      (text) => text.replaceAll("s-k", "[REDACTED]"),
    )
    expect(JSON.stringify(items[0])).toBe(
      '{"line":1,"value":{"[REDACTED]":"a/[REDACTED]","__proto__":{"n":12345678901234567890}}}',
    )
    expect(Object.getPrototypeOf((items[0] as { value: object }).value)).toBe(
      Object.prototype,
    )
    // Invalid lines are mapped too.
    expect(items[1]).toMatchObject({ invalid: true, text: "bad [REDACTED]" })
  })

  it("adds items only when a registered result is serialized", () => {
    const response = { status: 200, headers: {}, body: '{"a":1}\n' }
    ndjsonItemsFor.set(response, () => parseNdjsonBody(response.body))
    expect(Object.keys(response)).not.toContain("items")
    expect({ ...response }).not.toHaveProperty("items")
    const output = JSON.parse(
      serializeCommandResult({ data: { result: { response } } }),
    )
    expect(output.data.result.response.items).toEqual([
      { line: 1, value: { a: 1 } },
    ])
  })
})
