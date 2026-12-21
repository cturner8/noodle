import type { NetworkEvent, Response } from "../schema"
import type { ScrollBoxRenderable } from "@opentui/core"
import type { RefObject } from "react"
import { useTheme } from "./theme"
import {
  formatPhase,
  responseMetricRows,
  timingWaterfall,
  type WaterfallRow,
} from "./format"

const WATERFALL_TRACK = 24

function phaseColor(
  label: WaterfallRow["label"],
  theme: ReturnType<typeof useTheme>,
): string {
  if (label === "DNS") return theme.info
  if (label === "Connect") return theme.warning
  if (label === "TLS") return theme.accent
  if (label === "Wait") return theme.primary
  if (label === "Download") return theme.success
  return theme.textMuted
}

function eventColor(event: NetworkEvent, theme: ReturnType<typeof useTheme>) {
  if (event.type === "error") return theme.error
  if (event.type === "redirect") return theme.warning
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
  const waterfall = response ? timingWaterfall(response, WATERFALL_TRACK) : []
  const rows = events?.map((event, index) => (
    <box key={index} style={{ flexDirection: "row", gap: 1 }}>
      <text fg={theme.textMuted} style={{ width: 7 }}>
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
            <box style={{ flexDirection: "column", marginBottom: 1 }}>
              {metrics.map(({ label, value }) => (
                <box key={label} style={{ flexDirection: "row", gap: 1 }}>
                  <text fg={theme.textMuted} style={{ width: 8 }}>
                    {label}
                  </text>
                  <text fg={theme.text}>{value}</text>
                </box>
              ))}
              {waterfall.map(({ label, ms, offset, width }) => (
                // Label and duration keep their columns; a narrow pane clips the bar.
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
                    fg={ms === undefined ? theme.textMuted : theme.text}
                    wrapMode="none"
                    style={{ width: 13, flexShrink: 0 }}
                  >
                    {formatPhase(ms)}
                  </text>
                  <text
                    fg={phaseColor(label, theme)}
                    wrapMode="none"
                    style={{
                      width: WATERFALL_TRACK,
                      flexShrink: 1,
                      minWidth: 0,
                    }}
                  >
                    {" ".repeat(offset) + "█".repeat(width)}
                  </text>
                </box>
              ))}
            </box>
          ) : null}
          {rows}
        </scrollbox>
      )}
    </box>
  )
}
