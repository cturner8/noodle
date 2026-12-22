import type { NetworkEvent, Response } from "../schema"
import type { BoxRenderable, ScrollBoxRenderable } from "@opentui/core"
import { useRef, useState, type RefObject } from "react"
import { useTheme } from "./theme"
import { formatPhase, responseMetricRows, timingWaterfall } from "./format"

// Label (8), duration (8), their gaps, and a column before the scrollbar.
const WATERFALL_RESERVED = 19
// Lines up summary values and event messages with durations such as "0.5ms".
const LABEL_WIDTH = 11

function eventColor(event: NetworkEvent, theme: ReturnType<typeof useTheme>) {
  if (event.type === "error") return theme.error
  if (
    event.type === "redirect" ||
    event.message?.startsWith("TLS verification disabled")
  )
    return theme.warning
  if (event.type === "response" || event.type === "complete")
    return theme.success
  if (event.type === "request") return theme.primary
  if (event.type === "proxy" || event.type === "auth") return theme.info
  return theme.textMuted
}

export function NetworkTab({
  events,
  response,
  emptyMessage = "Send a request to see network activity.",
  height,
  scrollRef,
}: {
  events?: NetworkEvent[]
  response?: Pick<Response, "timeMs" | "timings" | "transfer">
  emptyMessage?: string
  height?: number
  scrollRef?: RefObject<ScrollBoxRenderable | null>
}) {
  const theme = useTheme()
  const metrics = response ? responseMetricRows(response) : []
  const metricsRef = useRef<BoxRenderable>(null)
  // Bars appear once the panel has been measured.
  const [width, setWidth] = useState(0)
  const track = Math.max(0, width - WATERFALL_RESERVED)
  const waterfall = response ? timingWaterfall(response, track) : []
  const measured = waterfall.filter((row) => row.ms !== undefined)
  const unmeasured = waterfall
    .filter((row) => row.ms === undefined)
    .map((row) => row.label)
  const rows = events?.map((event, index) => (
    <box key={index} style={{ flexDirection: "row", gap: 1 }}>
      <text
        fg={theme.textMuted}
        wrapMode="none"
        style={{ width: LABEL_WIDTH, flexShrink: 0 }}
      >
        {`${Math.round(event.timeMs)}ms`}
      </text>
      <text fg={eventColor(event, theme)}>{event.message}</text>
    </box>
  ))

  return (
    <box
      style={{
        flexDirection: "column",
        flexGrow: height === undefined ? 1 : 0,
        minHeight: 0,
        ...(height !== undefined && { height }),
      }}
    >
      {!events?.length ? (
        <text fg={theme.textMuted}>{emptyMessage}</text>
      ) : (
        <scrollbox
          id="network-tab-scrollbox"
          ref={scrollRef}
          scrollY
          contentOptions={{ flexDirection: "column" }}
          verticalScrollbarOptions={{
            trackOptions: {
              backgroundColor: theme.background,
              foregroundColor: theme.borderActive,
            },
          }}
          style={{
            flexGrow: 1,
            minHeight: 0,
            flexBasis: 0,
          }}
        >
          {metrics.length ? (
            <box
              ref={metricsRef}
              onSizeChange={() => setWidth(metricsRef.current?.width ?? 0)}
              style={{ flexDirection: "column", marginBottom: 1 }}
            >
              {metrics.map(({ label, value }) => (
                <box key={label} style={{ flexDirection: "row", gap: 1 }}>
                  <text
                    fg={theme.textMuted}
                    wrapMode="none"
                    style={{ width: LABEL_WIDTH, flexShrink: 0 }}
                  >
                    {label}
                  </text>
                  <text fg={theme.textMuted}>{value}</text>
                </box>
              ))}
              {waterfall.length ? (
                <box style={{ flexDirection: "column", marginTop: 1 }}>
                  {measured.map(({ label, ms, offset, width }, index) => (
                    // Label and duration keep their columns; the bar takes the rest.
                    // Two alternating colors differ in every theme; five do not.
                    <box
                      key={`phase-${label}`}
                      style={{ flexDirection: "row", gap: 1 }}
                    >
                      <text
                        fg={theme.textMuted}
                        wrapMode="none"
                        style={{ width: 8, flexShrink: 0 }}
                      >
                        {label}
                      </text>
                      <text
                        fg={theme.text}
                        wrapMode="none"
                        style={{ minWidth: 8, flexShrink: 0 }}
                      >
                        {formatPhase(ms).padStart(8)}
                      </text>
                      <text
                        fg={theme.borderSubtle}
                        wrapMode="none"
                        style={{
                          flexGrow: 1,
                          flexBasis: 0,
                          minWidth: 0,
                        }}
                      >
                        {"─".repeat(offset)}
                        <span fg={index % 2 ? theme.success : theme.info}>
                          {"━".repeat(width)}
                        </span>
                        {"─".repeat(track - offset - width)}
                      </text>
                    </box>
                  ))}
                  {unmeasured.length ? (
                    <text fg={theme.textMuted}>
                      {`${unmeasured.join(", ")} ${formatPhase(undefined)}`}
                    </text>
                  ) : null}
                </box>
              ) : null}
            </box>
          ) : null}
          {rows}
        </scrollbox>
      )}
    </box>
  )
}
