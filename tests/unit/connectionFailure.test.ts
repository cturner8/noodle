import { describe, expect, it } from "bun:test"
import { connectionFailureReason } from "../../src/requests/connectionFailure"

const failure = (code?: string, message = "raw /home/me/secret") =>
  Object.assign(new Error(message), code === undefined ? {} : { code })
const reason = (error: unknown, proxied = false) =>
  connectionFailureReason(error, "https://api.example.com/v1", proxied)

describe("connectionFailureReason", () => {
  it("explains common failures from their code", () => {
    expect(reason(failure("ECONNREFUSED"))).toBe(
      "connection refused by api.example.com:443 (ECONNREFUSED)",
    )
    expect(reason(failure("ENOTFOUND"))).toBe(
      "host not found: api.example.com (ENOTFOUND)",
    )
    expect(reason(failure("ENOTFOUND"), true)).toBe(
      "proxy host not found (ENOTFOUND)",
    )
    expect(reason(failure("CERT_HAS_EXPIRED"))).toBe(
      "the server certificate has expired (CERT_HAS_EXPIRED)",
    )
  })

  it("does not blame the server for a proxy's certificate or name a secret host", () => {
    expect(reason(failure("CERT_HAS_EXPIRED"), true)).toBe(
      "the proxy or server certificate has expired (CERT_HAS_EXPIRED)",
    )
    const hidden = (code: string) =>
      connectionFailureReason(failure(code), "https://a.test", false, true)
    expect(hidden("ECONNREFUSED")).toBe(
      "connection refused by the server (ECONNREFUSED)",
    )
    expect(hidden("ENOTFOUND")).toBe("host not found (ENOTFOUND)")
  })

  it("reads the code of a failure on every address", () => {
    expect(
      reason(new AggregateError([failure("ECONNREFUSED")], "all failed")),
    ).toContain("connection refused by api.example.com:443")
  })

  it("never repeats a raw error message", () => {
    expect(reason(failure("ESOMETHING"))).toBe("request failed (ESOMETHING)")
    expect(reason(failure())).toBeUndefined()
    expect(reason(new DOMException("x", "AbortError"))).toBeUndefined()
    expect(reason("text")).toBeUndefined()
    expect(reason(failure(undefined, "proxy CONNECT failed with 407"))).toBe(
      "proxy CONNECT failed with 407",
    )
  })
})
