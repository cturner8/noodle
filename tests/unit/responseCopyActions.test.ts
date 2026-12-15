import { describe, expect, it } from "bun:test"
import type { CliRenderer } from "@opentui/core"
import type { Response } from "../../src/schema"
import type { SendState } from "../../src/ui/sendState"
import {
  BINARY_COPY_LIMIT,
  beginLargeValueSave,
  copyLargeValue,
  copyResponseBase64,
  copyResponseMetadata,
  responseBase64,
  responseMetadataText,
  type CommandActionsConfig,
} from "../../src/ui/commandActions"
import { describeLargeValue, LARGE_VALUE_LIMIT } from "../../src/ui/largeValue"
import type { ResponseFilePending } from "../../src/ui/useOverlayState"
import { suggestedResponseFilename } from "../../src/responseBody"

function binary(bytes: Uint8Array, extra: Partial<Response> = {}): Response {
  const response: Response = {
    status: 200,
    statusText: "OK",
    headers: {
      "content-type": "application/pdf",
      "content-disposition": 'attachment; filename="report.pdf"',
    },
    body: "",
    bodyKind: "binary",
    timeMs: 4,
    ...extra,
  }
  return Object.defineProperty(response, "bodyBytes", { value: bytes })
}

// Only paths that stop before the clipboard run here, so tests never touch it.
function config(state: SendState): CommandActionsConfig {
  return {
    renderer: {
      copyToClipboardOSC52: () => {
        throw new Error("Must not copy")
      },
    } as unknown as CliRenderer,
    responseStateRef: { current: state },
    draftRef: { current: { draft: { name: "Report" } } },
    responseQueryRef: { current: null },
  } as unknown as CommandActionsConfig
}

describe("binary response copy", () => {
  it("formats status, content type, size, and filename", () => {
    expect(responseMetadataText(binary(new Uint8Array(2048)), "Report")).toBe(
      [
        "Status: 200 OK",
        "Content-Type: application/pdf",
        "Size: 2.0KB (2048 bytes)",
        "Filename: report.pdf",
      ].join("\n"),
    )
    expect(
      responseMetadataText(
        binary(new Uint8Array(3), {
          headers: {},
          statusText: "",
          bodyTruncated: true,
          receivedBytes: 10,
        }),
        "Raw",
      ),
    ).toBe(
      [
        "Status: 200",
        "Content-Type: application/octet-stream",
        "Size: 3B (3 bytes)",
        "Filename: Raw.bin",
        "Received: 10 bytes (body truncated)",
      ].join("\n"),
    )
  })

  it("encodes small complete bodies as base64", () => {
    expect(
      responseBase64({
        status: "done",
        response: binary(new Uint8Array([0, 255, 16])),
      }),
    ).toEqual({ text: "AP8Q" })
  })

  it("refuses bodies over the limit or received only in part", () => {
    expect(
      responseBase64({
        status: "done",
        response: binary(new Uint8Array(BINARY_COPY_LIMIT)),
      }),
    ).toHaveProperty("text")
    const large: SendState = {
      status: "done",
      response: binary(new Uint8Array(BINARY_COPY_LIMIT + 1)),
    }
    expect(responseBase64(large)).toEqual({
      error:
        "Body is 1.0MB; base64 copy is limited to 1.0MB. Save it as a file instead.",
    })
    expect(copyResponseBase64(config(large))).toBe(false)
    for (const state of [
      {
        status: "done",
        cancelled: true,
        response: binary(new Uint8Array(1)),
      },
      {
        status: "done",
        response: binary(new Uint8Array(1), { bodyTruncated: true }),
      },
    ] as SendState[])
      expect(responseBase64(state)).toHaveProperty("error")
  })

  it("does nothing for text or unfinished responses", () => {
    const text: SendState = {
      status: "done",
      response: {
        status: 200,
        statusText: "OK",
        headers: {},
        body: "hi",
        bodyKind: "text",
        timeMs: 1,
      },
    }
    expect(responseBase64(text)).toBeUndefined()
    expect(copyResponseMetadata(config(text))).toBe(false)
    expect(copyResponseBase64(config({ status: "idle" }))).toBe(false)
  })
})

describe("large value actions", () => {
  it("saves the decoded bytes with the sniffed type", () => {
    const png = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]),
      Buffer.alloc(LARGE_VALUE_LIMIT),
    ])
    const large = describeLargeValue(png.toString("base64"))!
    let pending: ResponseFilePending | undefined
    expect(
      beginLargeValueSave(large, "Avatar", (value) => {
        pending = value
      }),
    ).toBe(true)
    expect(pending!.response.bodyBytes).toEqual(new Uint8Array(png))
    expect(
      suggestedResponseFilename(pending!.response, pending!.requestName),
    ).toBe("Avatar-value.png")
    expect(beginLargeValueSave(undefined, "Avatar", () => {})).toBe(false)
  })

  it("copies nothing without a value at the cursor", () => {
    expect(copyLargeValue(config({ status: "idle" }))).toBe(false)
  })
})
