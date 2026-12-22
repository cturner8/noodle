import { unbracket } from "./socket"

const TARGET_REASONS: Record<string, (host: string) => string> = {
  ECONNREFUSED: (host) => `connection refused by ${host}`,
  ECONNRESET: (host) => `connection closed by ${host}`,
  ETIMEDOUT: (host) => `connection to ${host} timed out`,
  EHOSTUNREACH: (host) => `no route to ${host}`,
  ENETUNREACH: (host) => `network unreachable for ${host}`,
}

const REASONS: Record<string, string> = {
  ENOENT: "a file in the request was not found",
  CERT_HAS_EXPIRED: "the server certificate has expired",
  CERT_NOT_YET_VALID: "the server certificate is not valid yet",
  DEPTH_ZERO_SELF_SIGNED_CERT: "the server certificate is self-signed",
  SELF_SIGNED_CERT_IN_CHAIN:
    "the server certificate chain has an untrusted root",
  UNABLE_TO_GET_ISSUER_CERT: "the server certificate issuer is not trusted",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY:
    "the server certificate issuer is not trusted",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE:
    "the server certificate issuer is not trusted",
  ERR_TLS_CERT_ALTNAME_INVALID:
    "the server certificate does not match the host name",
  ERR_SSL_WRONG_VERSION_NUMBER: "the server did not answer with TLS",
  EPROTO: "the TLS handshake failed",
}

// Built from the error code only: raw messages can hold local paths or proxy
// credentials. Undefined when the error has no recognizable cause.
export function connectionFailureReason(
  error: unknown,
  url: string,
  proxied: boolean,
  hiddenHost = false,
): string | undefined {
  if (!(error instanceof Error)) return undefined
  const proxyReply = /^proxy CONNECT failed with \d{3}$/.exec(error.message)
  if (proxyReply) return proxyReply[0]
  const code = errorCode(error)
  if (!code) return undefined
  const target = new URL(url)
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    const reason = proxied
      ? "proxy host not found"
      : hiddenHost
        ? "host not found"
        : `host not found: ${unbracket(target.hostname)}`
    return `${reason} (${code})`
  }
  const port = target.port || (target.protocol === "https:" ? "443" : "80")
  const host = proxied
    ? "the proxy"
    : hiddenHost
      ? "the server"
      : `${target.hostname}:${port}`
  // An HTTPS proxy has a certificate too, and the code cannot tell them apart.
  const reason =
    TARGET_REASONS[code]?.(host) ??
    REASONS[code]?.replace(
      "the server",
      proxied ? "the proxy or server" : "$&",
    ) ??
    "request failed"
  return `${reason} (${code})`
}

// Connecting to a name with several addresses fails with an AggregateError.
function errorCode(error: Error): string | undefined {
  const candidates: unknown[] = [
    error,
    ...(error instanceof AggregateError ? error.errors : []),
  ]
  for (const candidate of candidates) {
    const code = (candidate as { code?: unknown } | undefined)?.code
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]+$/.test(code)) return code
  }
  return undefined
}
