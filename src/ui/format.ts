import type {
  BodyType,
  KvEntry,
  Response,
  ResponseTimings,
  ResponseTransfer,
} from "../schema"
import { formatJson } from "../lang/formatJson"
import type { Theme } from "./theme"
import { stringWidth } from "bun"

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

export function truncateToWidth(
  text: string,
  maxWidth: number,
  withEllipsis = true,
): string {
  if (stringWidth(text) <= maxWidth) return text
  if (maxWidth <= 0) return ""

  let result = ""
  let width = 0
  const suffixWidth = withEllipsis ? 1 : 0
  for (const { segment } of graphemes.segment(text)) {
    const segmentWidth = stringWidth(segment)
    if (width + segmentWidth > maxWidth - suffixWidth) break
    result += segment
    width += segmentWidth
  }
  return withEllipsis ? `${result}…` : result
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

const isCompressed = (transfer?: ResponseTransfer) =>
  transfer?.encoding !== undefined && !transfer.undecoded

// "wire→decoded" for a compressed body, otherwise the plain body size.
export function formatTransferSize(
  size: number,
  transfer?: ResponseTransfer,
): string {
  return isCompressed(transfer)
    ? `${formatSize(transfer!.wireBytes)}→${formatSize(transfer!.decodedBytes)}`
    : formatSize(size)
}

// Encoding and ratio of a compressed body, for example "gzip 3.8:1".
export function formatCompression(transfer?: ResponseTransfer): string {
  if (!isCompressed(transfer)) return ""
  const { encoding, wireBytes, decodedBytes } = transfer!
  // A cancelled body can stop before the decoder produced anything.
  return decodedBytes > 0
    ? `${encoding} ${(decodedBytes / wireBytes).toFixed(1)}:1`
    : encoding!
}

export function responseMetricRows({
  timeMs,
  timings,
  transfer,
}: Pick<Response, "timeMs" | "timings" | "transfer">): {
  label: string
  value: string
}[] {
  const ms = formatPhase
  const rows: { label: string; value: string }[] = []
  if (timings) {
    rows.push({
      label: "Time",
      value: `${ms(timeMs)} · TTFB ${ms(timings.ttfbMs)}`,
    })
    if (timings.legs)
      rows.push({
        label: "Legs",
        value: timings.legs
          .map((leg) => `${leg.status} ${ms(leg.ttfbMs)}`)
          .join(" → "),
      })
  }
  if (transfer) {
    const { wireBytes, decodedBytes, encoding, undecoded } = transfer
    rows.push({
      label: "Size",
      value: isCompressed(transfer)
        ? `Wire ${formatSize(wireBytes)} · Decoded ${formatSize(decodedBytes)} · ${formatCompression(transfer)}`
        : `${formatSize(wireBytes)} · ${undecoded ? `unknown encoding "${encoding}", raw bytes kept` : "not compressed"}`,
    })
  }
  return rows
}

// A measured phase never reads as 0; an unmeasured one says so.
export function formatPhase(ms: number | undefined): string {
  // History files are not validated; a bad value counts as unmeasured.
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0)
    return "not available"
  // One decimal below 10ms, so equal labels mean equal waterfall bars.
  return ms < 0.1 ? "<0.1ms" : `${Number(ms.toFixed(ms < 10 ? 1 : 0))}ms`
}

// Measured phases of the final exchange, for one-line output.
export function formatConnectionPhases(timings: ResponseTimings): string {
  return `DNS ${formatPhase(timings.dnsMs)} · Connect ${formatPhase(timings.connectMs)} · TLS ${formatPhase(timings.tlsMs)} · Download ${formatPhase(timings.downloadMs)}`
}

export interface WaterfallRow {
  label: "Earlier" | "DNS" | "Connect" | "TLS" | "Wait" | "Download"
  // Absent when the phase was not measured.
  ms?: number
  // Bar position within the track, in columns.
  offset: number
  width: number
}

// Phases of the final exchange laid out on one time axis. Earlier covers the
// exchanges before it (redirects and auth); Wait is the rest of its TTFB.
export function timingWaterfall(
  { timeMs, timings }: Pick<Response, "timeMs" | "timings">,
  track: number,
): WaterfallRow[] {
  if (!timings) return []
  // History files are not validated; a bad value counts as unmeasured.
  const time = (ms: number | undefined) =>
    ms !== undefined && Number.isFinite(ms) && ms >= 0 ? ms : undefined
  const ttfbMs = time(timings.ttfbMs) ?? 0
  const finalLeg = timings.legs?.at(-1)
  const legTtfb = time(finalLeg?.ttfbMs) ?? ttfbMs
  const dnsMs = time(timings.dnsMs)
  const connectMs = time(timings.connectMs)
  const tlsMs = time(timings.tlsMs)
  const downloadMs = time(timings.downloadMs)
  const setup = (dnsMs ?? 0) + (connectMs ?? 0) + (tlsMs ?? 0)
  type Segment = [WaterfallRow["label"], number | undefined]
  const earlier: Segment[] = finalLeg
    ? [["Earlier", Math.max(0, ttfbMs - legTtfb)]]
    : []
  const segments: Segment[] = [
    ...earlier,
    ["DNS", dnsMs],
    ["Connect", connectMs],
    ["TLS", tlsMs],
    ["Wait", Math.max(0, legTtfb - setup)],
    ["Download", downloadMs],
  ]
  const total = Math.max(time(timeMs) ?? 0, ttfbMs + (downloadMs ?? 0))
  const column = (ms: number) =>
    total > 0 ? Math.round((ms / total) * track) : 0
  const clamp = (value: number, min: number, max: number) =>
    Math.max(min, Math.min(max, value))
  let elapsed = 0
  return segments.map(([label, ms]) => {
    if (ms === undefined || track < 1) return { label, ms, offset: 0, width: 0 }
    const offset = clamp(column(elapsed), 0, track - 1)
    elapsed += ms
    return { label, ms, offset, width: clamp(column(ms), 1, track - offset) }
  })
}

export function statusColor(status: number, theme: Theme): string {
  if (status >= 200 && status <= 299) return theme.success
  if (status >= 300 && status <= 399) return theme.info
  if (status >= 400 && status <= 599) return theme.error
  return theme.textMuted
}

export function formatStatusLine(res: Response): string {
  const ms = Math.round(res.timeMs)
  if (res.statusText === "") return `HTTP ${res.status} · ${ms}ms`
  return `HTTP ${res.status} ${res.statusText} · ${ms}ms`
}

export interface HeaderEntry {
  key: string
  value: string
}

export function formatHeaders(res: Pick<Response, "headers">): HeaderEntry[] {
  const entries = Object.entries(res.headers)
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return entries.map(([key, value]) => ({ key, value }))
}

export function formatBody(res: Response): string {
  if (res.body === "") return ""
  const jsonParseError = formatJsonParseErrorBody(res.body)
  if (jsonParseError !== null) return jsonParseError
  return formatJson(res.body)
}

export function bodyFiletype(
  headers: Record<string, string | KvEntry>,
  bodyType?: BodyType,
): "json" | "xml" {
  const contentType = Object.entries(headers).find(
    ([name]) => name.toLowerCase() === "content-type",
  )?.[1]
  const value =
    typeof contentType === "string"
      ? contentType
      : contentType?.enabled
        ? contentType.value
        : undefined
  const mimeType = value?.split(";", 1)[0]?.trim().toLowerCase()
  return bodyType === "xml" ||
    mimeType === "application/xml" ||
    mimeType === "text/xml" ||
    mimeType?.endsWith("+xml")
    ? "xml"
    : "json"
}

function formatJsonParseErrorBody(body: string): string | null {
  if (
    !body.includes("body-parser/lib/types/json") ||
    !body.includes("SyntaxError:")
  ) {
    return null
  }

  const detail = body.match(/SyntaxError:\s*([^\r\n]+)/)?.[1]?.trim()
  return [
    "The server rejected the request because the submitted JSON is invalid.",
    detail ? `Details: ${detail}` : null,
  ]
    .filter((line): line is string => line !== null)
    .join("\n")
}
