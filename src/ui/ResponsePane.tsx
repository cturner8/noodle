import { ScriptConsole, scriptConsoleEntries } from "./ScriptConsole"
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useLayoutEffect,
  useState,
} from "react"
import { useKeyboard } from "@opentui/react"
import { stringWidth } from "bun"
import { useKeymap } from "@opentui/keymap/react"
import {
  MouseButton,
  type InputRenderable,
  type LineNumberRenderable,
  type BoxRenderable,
  type ScrollBoxRenderable,
} from "@opentui/core"
import type { RefObject } from "react"
import { responseView, type SendState } from "./sendState"
import type {
  NetworkError,
  Response,
  SseEvent,
  ResponseCookie,
  TimelineEntry,
} from "../schema"
import {
  bodyFiletype,
  formatHeaders,
  formatBody,
  formatCompression,
  formatSize,
  formatTransferSize,
  statusColor,
} from "./format"
import { Tabs, type TabDef } from "./Tabs"
import { useTheme } from "./theme"
import { RESPONSE_TAB_HINTS } from "./useJumpMode"
import { FullBorder, LeftBar } from "./borders"
import { CodeEditorRenderable } from "./editor/CodeEditor"
import {
  RESERVED_FOLD_SIGN,
  syncCodeEditorGutter,
} from "./editor/codeEditorGutter"
import { Tips } from "./Tips"
import { Frame } from "./Frame"
import {
  parseResponseBody,
  queryParsedResponseBody,
  type ResponseQueryController,
  type ResponseQueryState,
} from "./responseQuery"

import { HeaderTable } from "./HeaderTable"
import { TimelineTab } from "./timeline/TimelineTab"
import { NetworkTab } from "./NetworkTab"
import { Badge } from "./Badge"
import type { ResponseTabKind } from "./tabs/uiState"
import { CookieRow, cookieDetails, cookieNameWidth } from "./CookieRow"
import { ResponseFilter } from "./ResponseFilter"
import { ResponseResults } from "./ResponseResults"
import {
  ResponseVisualBody,
  type VisualSearchController,
  type VisualSession,
} from "./ResponseVisualBody"
import {
  createNdjsonView,
  parseVisualBody,
  sseVisualBody,
} from "./responseVisual"
import { parseSseBody } from "../sse"
import { isNdjsonResponse, parseNdjsonBody } from "../ndjson"
import {
  hiddenValueAt,
  hideLargeJsonStrings,
  restoreHiddenValues,
  type LargeValue,
} from "./largeValue"
import { base64CopyError } from "./commandActions"
import { STREAM_EVENT_LIMIT, STREAM_RETAIN_LIMIT } from "../executionBounds"
import { scriptExecutionSucceeded } from "../preRequestScript"
import {
  parsedResponseContentType,
  responseByteSize,
  responseContentType,
} from "../responseBody"
import { ResponseBinaryBody } from "./ResponseBinaryBody"
import { ResponseFileContext } from "./responseFileContext"
import { ActionButton } from "./ActionButton"
import { bindingDefaults, displayKey, type Keybinds } from "./keybind"

const NO_REVEALED_VALUES: ReadonlySet<string> = new Set()
const sameScope = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((value, index) => value === b[index])
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
const AUTO_RENDER_LIMIT = 5 * 1024 * 1024
const RESULTS_SYMBOLS = { success: "✓", error: "✗", warning: "–" } as const
const TAB_DEFS: TabDef[] = [
  { id: "body", label: "Body" },
  { id: "headers", label: "Headers" },
  { id: "network", label: "Network" },
  { id: "timeline", label: "Timeline" },
  { id: "cookies", label: "Cookies" },
  { id: "results", label: "Results" },
  { id: "console", label: "Console" },
]

function responseResultsStatus(
  state: SendState,
): keyof typeof RESULTS_SYMBOLS | null {
  if (state.status !== "done" && state.status !== "error") return null
  const tests = state.execution?.tests
  const scripts = state.execution?.scripts
  const assertions = state.execution?.assertions
  const captures = state.execution?.captures
  if (!scripts && !assertions && !captures && !tests) return null
  if (
    (tests?.evaluated &&
      (tests.error ||
        tests.errors?.length ||
        tests.results.some((result) => !result.passed))) ||
    (scripts?.evaluated &&
      scripts.results.some(
        (result) => !result.cancelled && !scriptExecutionSucceeded(result),
      )) ||
    (assertions?.evaluated &&
      assertions.results.some((result) => !result.passed)) ||
    (captures?.evaluated && captures.results.some((result) => !result.success))
  ) {
    return "error"
  }
  if (
    tests?.cancelled ||
    scripts?.results.some((result) => result.cancelled) ||
    tests?.evaluated === false ||
    scripts?.evaluated === false ||
    assertions?.evaluated === false ||
    captures?.evaluated === false
  ) {
    return "warning"
  }
  return "success"
}

export function hasResponseResults(state: SendState): boolean {
  return responseResultsStatus(state) !== null
}

function isDeletedCookie(cookie: ResponseCookie): boolean {
  if (cookie.expires === null) return false
  const expires = Date.parse(cookie.expires)
  return !Number.isNaN(expires) && expires <= Date.now()
}

type CookieTimelineRow =
  | { kind: "sent"; name: string; value: string }
  | {
      kind: "received"
      name: string
      value: string
      cookie: ResponseCookie
      deleted: boolean
    }

export function ResponsePane({
  keybinds = bindingDefaults(),
  state: sendState,
  requestName = "response",
  visible = true,
  focused = false,
  timelineEntries,
  initialTab,
  onTabChange,
  onOpenTimelineEntry,
  responseKey,
  responseQueryRef,
  responseBodyForCopyRef,
  layout,
  expanded,
  jumpMode = false,
  onQueryStateChange,
  overlayActive = false,
  onBodyEditorAvailableChange,
  onPaneFocus,
  bodyView: controlledBodyView,
  onBodyViewChange,
}: {
  keybinds?: Keybinds
  state: SendState
  requestName?: string
  visible?: boolean
  focused?: boolean
  timelineEntries?: TimelineEntry[]
  initialTab?: ResponseTabKind
  onTabChange?: (tab: ResponseTabKind) => void
  onOpenTimelineEntry?: (entry: TimelineEntry) => void
  responseKey?: string | null
  responseQueryRef?: RefObject<ResponseQueryController | null>
  responseBodyForCopyRef?: RefObject<string | null>
  layout?: "stacked" | "side-by-side"
  expanded?: "request" | "response" | null
  jumpMode?: boolean
  onQueryStateChange?: (state: ResponseQueryState) => void
  overlayActive?: boolean
  onBodyEditorAvailableChange?: (available: boolean) => void
  onPaneFocus?: () => void
  bodyView?: "source" | "visual"
  onBodyViewChange?: (view: "source" | "visual") => void
}) {
  const theme = useTheme()
  // A live text stream renders through the done-response views until the send settles.
  const liveStream =
    sendState.status === "sending" ? sendState.stream : undefined
  const state = useMemo(() => responseView(sendState), [sendState])
  const liveResponse =
    state !== sendState && state.status === "done" ? state.response : undefined
  const fileActions = useContext(ResponseFileContext)
  const keymap = useKeymap()
  const focusedRef = useRef(focused)
  focusedRef.current = focused
  const isActiveRef = useRef(state.status !== "idle")
  isActiveRef.current = state.status !== "idle"

  const [activeTab, setActiveTab] = useState<ResponseTabKind>(
    initialTab ?? "body",
  )
  const consoleExecution =
    state.status === "done" || state.status === "error"
      ? state.execution
      : undefined
  const hasConsole = scriptConsoleEntries(consoleExecution).length > 0
  const resultsStatus = responseResultsStatus(state)
  const tabs = useMemo(() => {
    return TAB_DEFS.filter((tab) => tab.id !== "console" || hasConsole).map(
      (tab) => ({
        ...tab,
        indicator:
          tab.id === "results" && resultsStatus
            ? {
                symbol: RESULTS_SYMBOLS[resultsStatus],
              }
            : undefined,
        jumpHint: jumpMode
          ? RESPONSE_TAB_HINTS[tab.id as ResponseTabKind]
          : undefined,
      }),
    )
  }, [jumpMode, resultsStatus, hasConsole])
  useEffect(() => {
    if (activeTab === "console" && !hasConsole) setActiveTab("body")
  }, [activeTab, hasConsole])
  const [spinnerIdx, setSpinnerIdx] = useState(0)
  // The title row spans the content width (frame minus borders and padding).
  const contentRef = useRef<BoxRenderable | null>(null)
  const [headerWidth, setHeaderWidth] = useState(Number.POSITIVE_INFINITY)
  const [queryVisible, setQueryVisible] = useState(false)
  // The filter can stay visible while focus moves into the filtered body.
  const [queryEditing, setQueryEditing] = useState(false)
  const [localBodyView, setLocalBodyView] = useState<"source" | "visual">(
    "source",
  )
  const bodyView = controlledBodyView ?? localBodyView
  const setBodyView = useCallback(
    (view: "source" | "visual") => {
      setLocalBodyView(view)
      onBodyViewChange?.(view)
    },
    [onBodyViewChange],
  )
  const [visualSearchState, setVisualSearchState] =
    useState<ResponseQueryState>("closed")
  const visualSearchFocused = visualSearchState === "input"
  const visualSearchRef = useRef<VisualSearchController | null>(null)
  const [query, setQuery] = useState("")
  const [hoveringRawBody, setHoveringRawBody] = useState(false)
  const [settledQuery, setSettledQuery] = useState("")
  const [showLargeBody, setShowLargeBody] = useState(false)
  // Positions (HiddenValue.key) of large values the reader expanded in place.
  const revealRestore = useRef<{ index: number; scrollY: number } | null>(null)
  // The set applies only to the response view it was made in, so a new
  // response or filter starts collapsed on its first render.
  const [revealed, setRevealed] = useState<{
    scope: readonly unknown[]
    keys: ReadonlySet<string>
  }>({ scope: [], keys: new Set() })
  const isDone = state.status === "done"
  const isBinary = isDone && state.response.bodyKind === "binary"
  const binaryIdentity = useRef({ response: null as Response | null, key: 0 })
  if (isDone && binaryIdentity.current.response !== state.response) {
    binaryIdentity.current = {
      response: state.response,
      key: binaryIdentity.current.key + 1,
    }
  }
  // Live updates keep one identity so filters, scroll, and Visual state survive
  // each flush. The response that settles a live stream keeps it too.
  const settledLive = useRef<{
    key?: string | null
    live?: boolean
    response?: Response
  }>({})
  if (liveResponse) settledLive.current = { key: responseKey, live: true }
  else if (!isDone) settledLive.current = {}
  else if (settledLive.current.live && settledLive.current.key === responseKey)
    settledLive.current = { response: state.response }
  const bodyIdentity =
    liveResponse || (isDone && settledLive.current.response === state.response)
      ? "\u0000live"
      : isDone
        ? state.response.body
        : null
  const visualSessionRef = useMemo<RefObject<VisualSession | null>>(
    () => ({ current: null }),
    [responseKey, state.status, bodyIdentity],
  )
  const sentCookies = isDone ? (state.response.sentCookies ?? []) : []
  const responseCookies = isDone ? (state.response.cookies ?? []) : []
  const cookieRows: CookieTimelineRow[] = [
    ...sentCookies.map(({ name, value }) => ({
      kind: "sent" as const,
      name,
      value,
    })),
    ...responseCookies.map((cookie) => ({
      kind: "received" as const,
      name: cookie.name,
      value: cookie.value,
      cookie,
      deleted: isDeletedCookie(cookie),
    })),
  ]
  const cookieNameColumnWidth =
    cookieRows.length === 0 ? 0 : cookieNameWidth(cookieRows)
  const [selectedCookieIdx, setSelectedCookieIdx] = useState(0)
  const [expandedCookieIdx, setExpandedCookieIdx] = useState<number | null>(
    null,
  )
  const [hoveredCookieIdx, setHoveredCookieIdx] = useState<number | null>(null)
  const scrollRef = useRef<ScrollBoxRenderable | null>(null)
  const queryInputRef = useRef<InputRenderable | null>(null)
  const bodyEditorRef = useRef<CodeEditorRenderable | null>(null)
  const lineNumberRef = useRef<LineNumberRenderable | null>(null)
  const onBodyEditorAvailableChangeRef = useRef(onBodyEditorAvailableChange)

  useEffect(() => {
    if (activeTab !== "cookies" || cookieRows.length === 0) return
    scrollRef.current?.scrollChildIntoView(
      `response-cookie-${selectedCookieIdx}`,
    )
  }, [activeTab, cookieRows.length, selectedCookieIdx])
  onBodyEditorAvailableChangeRef.current = onBodyEditorAvailableChange
  const [bodyEditor, setBodyEditor] = useState<CodeEditorRenderable | null>(
    null,
  )

  const syncFoldSigns = useCallback(() => {
    const editor = bodyEditorRef.current
    const lineNumber = lineNumberRef.current
    if (!editor || !lineNumber) return
    syncCodeEditorGutter(lineNumber, editor)
  }, [])

  const setBodyEditorRef = useCallback(
    (editor: CodeEditorRenderable | null) => {
      bodyEditorRef.current = editor
      setBodyEditor(editor)
      onBodyEditorAvailableChangeRef.current?.(editor !== null)
      if (editor) syncFoldSigns()
    },
    [syncFoldSigns],
  )

  useEffect(() => {
    if (!bodyEditorRef.current) onBodyEditorAvailableChangeRef.current?.(false)
  }, [])

  const setLineNumberRef = useCallback(
    (lineNumber: LineNumberRenderable | null) => {
      lineNumberRef.current = lineNumber
      if (lineNumber) syncFoldSigns()
    },
    [syncFoldSigns],
  )

  const onQueryStateChangeRef = useRef(onQueryStateChange)
  onQueryStateChangeRef.current = onQueryStateChange

  useEffect(() => {
    onQueryStateChangeRef.current?.(
      isBinary
        ? "closed"
        : bodyView === "visual"
          ? visualSearchState
          : !queryVisible
            ? "closed"
            : queryEditing
              ? "input"
              : "results",
    )
  }, [queryVisible, queryEditing, bodyView, visualSearchState, isBinary])

  useEffect(() => {
    setSelectedCookieIdx(0)
    setExpandedCookieIdx(null)
    setHoveredCookieIdx(null)
  }, [activeTab, responseKey, state.status])

  useKeyboard((key) => {
    if (!focusedRef.current) return
    if (!isActiveRef.current) return
    if (keymap.getData("app.overlay") !== "none") return
    if (bodyView === "visual" ? visualSearchFocused : queryEditing) return
    if (!key.shift && key.name === "left") {
      key.preventDefault()
      setActiveTab((prev) => {
        const ids = tabs.map((tab) => tab.id as ResponseTabKind)
        const idx = ids.indexOf(prev)
        return ids[(Math.max(0, idx) - 1 + ids.length) % ids.length]!
      })
    } else if (!key.shift && key.name === "right") {
      key.preventDefault()
      setActiveTab((prev) => {
        const ids = tabs.map((tab) => tab.id as ResponseTabKind)
        const idx = ids.indexOf(prev)
        return ids[(Math.max(0, idx) + 1) % ids.length]!
      })
    } else if (
      key.name === "v" &&
      !key.ctrl &&
      !key.meta &&
      activeTab === "body"
    ) {
      setShowLargeBody(true)
    } else if (
      activeTab === "timeline" ||
      activeTab === "results" ||
      activeTab === "console"
    ) {
      return
    } else if (activeTab === "cookies") {
      if (cookieRows.length === 0) return
      if (key.name === "up" || key.name === "down") {
        key.preventDefault()
        setSelectedCookieIdx((prev) => {
          const next =
            key.name === "up"
              ? prev <= 0
                ? cookieRows.length - 1
                : prev - 1
              : prev >= cookieRows.length - 1
                ? 0
                : prev + 1
          return next
        })
      } else if (key.name === "return") {
        key.preventDefault()
        setExpandedCookieIdx((prev) =>
          prev === selectedCookieIdx ? null : selectedCookieIdx,
        )
        queueMicrotask(() =>
          scrollRef.current?.scrollChildIntoView(
            `response-cookie-${selectedCookieIdx}`,
          ),
        )
      } else if (key.name === "pagedown") {
        scrollRef.current?.scrollBy(1, "viewport")
      } else if (key.name === "pageup") {
        scrollRef.current?.scrollBy(-1, "viewport")
      } else if (key.name === "home") {
        key.preventDefault()
        setSelectedCookieIdx(0)
        scrollRef.current?.scrollTo(0)
      } else if (key.name === "end") {
        key.preventDefault()
        setSelectedCookieIdx(Math.max(0, cookieRows.length - 1))
        scrollRef.current?.scrollTo(
          Math.max(
            0,
            scrollRef.current.scrollHeight - scrollRef.current.height,
          ),
        )
      }
      return
    } else if (activeTab === "body" && bodyView === "visual") {
      return
    } else if (activeTab === "body" && bodyEditorRef.current) {
      if (key.name === "return" && !key.ctrl && !key.meta && !key.shift) {
        const target = largeValueRef.current()
        if (target && "key" in target) {
          key.preventDefault()
          // The value keeps its position among the values; an equal value
          // earlier in the text may expand too, so its new start is read later.
          revealRestore.current = {
            index: shownBodyRef.current.values.indexOf(target),
            scrollY: bodyEditorRef.current.scrollY,
          }
          setRevealed((previous) => {
            const scope = revealScopeRef.current
            const next = new Set(
              sameScope(previous.scope, scope) ? previous.keys : [],
            )
            if (!next.delete(target.key)) next.add(target.key)
            return { scope, keys: next }
          })
        }
        return
      }
      if (key.shift && bodyEditorRef.current.handleKeyPress(key)) {
        key.preventDefault()
        key.stopPropagation()
      }
      return
    } else if (key.name === "down") {
      scrollRef.current?.scrollBy(1)
    } else if (key.name === "up") {
      scrollRef.current?.scrollBy(-1)
    } else if (key.name === "pagedown") {
      scrollRef.current?.scrollBy(1, "viewport")
    } else if (key.name === "pageup") {
      scrollRef.current?.scrollBy(-1, "viewport")
    } else if (key.name === "home") {
      key.preventDefault()
      scrollRef.current?.scrollTo(0)
    } else if (key.name === "end") {
      key.preventDefault()
      scrollRef.current?.scrollTo(
        Math.max(0, scrollRef.current.scrollHeight - scrollRef.current.height),
      )
    }
  })

  useEffect(() => {
    if (
      !queryVisible ||
      bodyView !== "source" ||
      !focused ||
      activeTab !== "body"
    )
      return
    const dispose = keymap.intercept(
      "key",
      (ctx) => {
        if (
          keymap.getData("app.overlay") !== "none" ||
          keymap.getData("app.jump") === "active"
        )
          return
        const key = ctx.event
        if (
          key.name === "tab" &&
          !key.ctrl &&
          !key.meta &&
          !key.option &&
          bodyEditorRef.current
        ) {
          // Tab and Shift+Tab switch between the filter and its results.
          key.preventDefault()
          key.stopPropagation()
          setQueryEditing((editing) => !editing)
          return
        }
        if (key.name !== "escape") return
        key.preventDefault()
        key.stopPropagation()
        setQueryVisible(false)
        setQueryEditing(false)
        setQuery("")
        setSettledQuery("")
        if (responseBodyForCopyRef) {
          responseBodyForCopyRef.current = isDone ? state.response.body : null
        }
      },
      { priority: 100 },
    )
    return dispose
  }, [
    keymap,
    bodyView,
    focused,
    activeTab,
    queryVisible,
    queryEditing,
    responseBodyForCopyRef,
    isDone,
    isDone ? state.response.body : null,
  ])

  // Sync activeTab when initialTab prop changes (request switch)
  const activeTabRef = useRef(activeTab)
  activeTabRef.current = activeTab
  const syncVersionRef = useRef(0)

  useEffect(() => {
    const next = initialTab ?? "body"
    if (next !== activeTabRef.current) {
      syncVersionRef.current += 1
    }
    setActiveTab(next)
  }, [initialTab])

  // Notify parent on tab changes from user interaction (skip first render + sync)
  const isFirstTabRender = useRef(true)
  const lastAppliedSyncVersionRef = useRef(0)
  useEffect(() => {
    if (isFirstTabRender.current) {
      isFirstTabRender.current = false
      return
    }
    if (syncVersionRef.current !== lastAppliedSyncVersionRef.current) {
      lastAppliedSyncVersionRef.current = syncVersionRef.current
      return
    }
    onTabChange?.(activeTab)
  }, [activeTab, onTabChange])

  // Spinner animation tick
  useEffect(() => {
    if (sendState.status !== "sending") return
    const id = setInterval(() => {
      setSpinnerIdx((i) => (i + 1) % SPINNER_FRAMES.length)
    }, 80)
    return () => clearInterval(id)
  }, [sendState.status])

  useEffect(() => {
    setQueryVisible(false)
    setQueryEditing(false)
    setQuery("")
    setSettledQuery("")
    setShowLargeBody(false)
  }, [responseKey, state.status, isBinary, bodyIdentity])

  useEffect(() => {
    if (
      !queryEditing ||
      bodyView !== "source" ||
      !focused ||
      activeTab !== "body"
    )
      return
    queryInputRef.current?.focus()
  }, [queryEditing, bodyView, focused, activeTab])

  useEffect(() => {
    if (!queryVisible) return
    const nextQuery = query.trim()
    if (nextQuery === settledQuery) return
    const timer = setTimeout(() => setSettledQuery(nextQuery), 150)
    return () => clearTimeout(timer)
  }, [query, queryVisible, settledQuery])

  const borderColor = focused ? theme.primary : theme.borderSubtle

  // Headers are known before a binary download ends, unlike its body.
  const headerSource = isDone ? state.response : liveStream
  const responseHeaders = headerSource ? formatHeaders(headerSource) : []
  const sentHeaders = headerSource?.sentHeaders
    ? formatHeaders({ headers: headerSource.sentHeaders })
    : undefined
  const networkEvents =
    sendState.status === "sending"
      ? sendState.network
      : isDone
        ? state.response.network
        : state.status === "error"
          ? (state.error as NetworkError).network
          : undefined

  const bodySize = useMemo(() => {
    if (liveStream) return Math.min(liveStream.bytes, STREAM_RETAIN_LIMIT)
    if (state.status !== "done") return 0
    return responseByteSize(state.response)
  }, [
    liveStream,
    state.status,
    state.status === "done" ? state.response : null,
  ])
  const eventStream =
    isDone &&
    responseContentType(state.response.headers) === "text/event-stream"
  const ndjson = isDone && isNdjsonResponse(state.response.headers)
  const bodyRendered =
    isDone && (bodySize <= AUTO_RENDER_LIMIT || showLargeBody)

  // A cut-off body's last line is partial, not invalid.
  const ndjsonFinal =
    isDone &&
    !liveResponse &&
    !state.response.bodyTruncated &&
    !(state.status === "done" && state.cancelled)
  // NDJSON parses incrementally: a live flush only parses its new lines.
  const ndjsonViewRef = useRef<ReturnType<typeof createNdjsonView> | null>(null)
  const ndjsonView = useMemo(() => {
    if (!ndjson || !bodyRendered || activeTab !== "body" || !visible)
      return null
    ndjsonViewRef.current ??= createNdjsonView()
    return ndjsonViewRef.current.update(state.response.body, ndjsonFinal)
  }, [
    ndjson,
    bodyRendered,
    activeTab,
    visible,
    ndjsonFinal,
    isDone ? state.response.body : null,
  ])
  const invalidNdjson = useMemo(
    () => ndjsonView?.items.filter((item) => "invalid" in item) ?? [],
    [ndjsonView],
  )

  const formattedBody = useMemo(() => {
    if (state.status !== "done") return ""
    if (bodySize > AUTO_RENDER_LIMIT) {
      return showLargeBody ? state.response.body : ""
    }
    // Partial bodies are shown as received; formatting runs once the stream
    // settles. NDJSON keeps one value per line.
    return liveResponse || ndjson
      ? state.response.body
      : formatBody(state.response)
  }, [
    liveResponse !== undefined,
    ndjson,
    state.status,
    state.status === "done" ? state.response.body : null,
    bodySize,
    showLargeBody,
  ])

  const parsedResponseBody = useMemo(() => {
    if (!isDone || !queryVisible || bodyView !== "source") return null
    // JSONPath sees NDJSON as an array of its valid values, with plain
    // numbers like any other parsed body. A body over the render guard is
    // parsed here, so filtering does not require rendering it.
    if (ndjson)
      return {
        kind: "success" as const,
        value: JSON.parse(
          JSON.stringify(
            (
              ndjsonView?.items ??
              parseNdjsonBody(state.response.body, !ndjsonFinal)
            ).flatMap((item) => ("invalid" in item ? [] : [item.value])),
          ),
        ) as unknown,
      }
    return parseResponseBody(state.response.body)
  }, [
    isDone,
    queryVisible,
    bodyView,
    ndjson,
    ndjsonView,
    ndjsonFinal,
    isDone ? state.response.body : null,
  ])

  const visualCache = useRef<{
    body: string
    events?: SseEvent[]
    parsed: ReturnType<typeof parseVisualBody>
  } | null>(null)
  const visualBody = useMemo(() => {
    if (
      !isDone ||
      bodyView !== "visual" ||
      activeTab !== "body" ||
      !visible ||
      !bodyRendered
    )
      return null
    if (ndjsonView) return ndjsonView.visual
    const body = state.response.body
    const events = state.response.events
    if (
      visualCache.current?.body !== body ||
      visualCache.current.events !== events
    )
      visualCache.current = {
        body,
        events,
        parsed: eventStream
          ? sseVisualBody(state.response.events ?? parseSseBody(body))
          : parseVisualBody(body),
      }
    return visualCache.current.parsed
  }, [
    isDone,
    bodyView,
    activeTab,
    visible,
    bodyRendered,
    ndjsonView,
    eventStream,
    isDone ? state.response.body : null,
    isDone ? state.response.events : null,
  ])

  const queryResult = useMemo(() => {
    if (settledQuery === "" || parsedResponseBody?.kind !== "success")
      return null
    return queryParsedResponseBody(parsedResponseBody.value, settledQuery)
  }, [parsedResponseBody, settledQuery])

  const displayedBody =
    queryResult?.kind === "success" ? queryResult.body : formattedBody
  // A filter result under the render guard is shown even when the body is not.
  const overRenderLimit =
    isDone &&
    !showLargeBody &&
    bodySize > AUTO_RENDER_LIMIT &&
    !(
      queryResult?.kind === "success" &&
      Buffer.byteLength(queryResult.body) <= AUTO_RENDER_LIMIT
    )
  const displayedBodyFiletype =
    queryResult?.kind === "success"
      ? "json"
      : isDone
        ? bodyFiletype(state.response.headers)
        : "json"
  // Placeholders apply only to JSON text, so a quote pair in other text never hides it.
  const responseMime = isDone
    ? parsedResponseContentType(state.response.headers)
    : undefined
  const jsonText =
    queryResult?.kind === "success" ||
    (displayedBodyFiletype === "json" &&
      (responseMime
        ? /[/+](?:x-)?(?:nd)?json$/.test(responseMime)
        : /^\s*[[{]/.test(displayedBody)))
  const revealScope = [responseKey, state.status, bodyIdentity, settledQuery]
  const revealScopeRef = useRef(revealScope)
  revealScopeRef.current = revealScope
  const inRevealScope = sameScope(revealed.scope, revealScope)
  // Leaving the scope forgets it, so a later response never reopens values.
  if (!inRevealScope && revealed.keys.size)
    setRevealed({ scope: revealScope, keys: NO_REVEALED_VALUES })
  const revealedValues = inRevealScope ? revealed.keys : NO_REVEALED_VALUES
  const shownBody = useMemo(
    () =>
      jsonText
        ? hideLargeJsonStrings(displayedBody, revealedValues)
        : { text: displayedBody, values: [] },
    [jsonText, displayedBody, revealedValues],
  )
  const shownBodyRef = useRef(shownBody)
  shownBodyRef.current = shownBody
  // Copied selections hold the original values, not their placeholders.
  useEffect(() => {
    if (!bodyEditor) return
    const values = shownBody.values
    bodyEditor.selectedTextTransform = values.length
      ? (text, start) => restoreHiddenValues(values, text, start)
      : undefined
  }, [bodyEditor, shownBody])
  // Expanding or hiding a value replaces the editor text, which resets its
  // cursor and scroll; put the reader back on the value's line.
  useLayoutEffect(() => {
    const restore = revealRestore.current
    const editor = bodyEditorRef.current
    revealRestore.current = null
    const value = restore && shownBody.values[restore.index]
    if (!restore || !editor || !value) return
    editor.cursorOffset = editor.editBuffer.stringIndexToCellOffset(value.start)
    editor.scrollTo(restore.scrollY)
  }, [shownBody])
  // Visual parses any JSON body, so its placeholders are counted from its rows.
  const visualLargeValues = useMemo(() => {
    if (visualBody?.kind !== "success") return []
    const found: { large: LargeValue }[] = []
    const pending = [visualBody.root]
    while (pending.length) {
      const node = pending.pop()!
      if (node.large) found.push({ large: node.large })
      for (const child of node.children) pending.push(child)
    }
    return found
  }, [visualBody])
  // The large value under the Source cursor or on the selected Visual row.
  const largeValueAtCursor = () => {
    if (activeTab !== "body") return undefined
    if (bodyView === "visual")
      return visualSearchRef.current?.selected?.()?.large
    const editor = bodyEditorRef.current
    return editor
      ? hiddenValueAt(
          shownBody.text,
          shownBody.values,
          editor.sourceCursorIndex,
        )
      : undefined
  }
  const largeValueRef = useRef(largeValueAtCursor)
  largeValueRef.current = largeValueAtCursor

  // Live flushes and the final body after a stream keep the reader's scroll position.
  const streamedRef = useRef(false)
  useEffect(() => {
    if (liveResponse) {
      streamedRef.current = true
      return
    }
    if (streamedRef.current) {
      streamedRef.current = false
      return
    }
    if (displayedBody) bodyEditorRef.current?.scrollTo(0)
  }, [displayedBody, liveResponse])

  useEffect(() => {
    const editor = bodyEditor
    if (!editor) return
    if (focused && activeTab === "body" && !queryEditing && displayedBody) {
      // Wait for overlays to close; this effect reruns when they do.
      if (!overlayActive) editor.focus()
    } else {
      editor.blur()
    }
  }, [
    overlayActive,
    bodyEditor,
    focused,
    activeTab,
    queryEditing,
    displayedBody,
  ])

  useEffect(() => {
    if (!responseBodyForCopyRef) return
    responseBodyForCopyRef.current =
      bodyView === "source" && queryResult?.kind === "success"
        ? queryResult.body
        : isDone
          ? state.response.body
          : null
  }, [
    responseBodyForCopyRef,
    queryResult,
    bodyView,
    isDone,
    isDone ? state.response.body : null,
  ])

  useEffect(() => {
    if (!responseQueryRef) return
    responseQueryRef.current = {
      canOpen: () =>
        isDone &&
        !isBinary &&
        activeTab === "body" &&
        (bodyView === "visual"
          ? visualSearchRef.current !== null && !visualSearchFocused
          : !queryEditing),
      isOpen: () =>
        !isBinary &&
        focused &&
        activeTab === "body" &&
        (bodyView === "visual" ? visualSearchFocused : queryEditing),
      open: () => {
        if (!isDone || isBinary || activeTab !== "body") return false
        if (bodyView === "visual") visualSearchRef.current?.focus()
        else {
          setQueryVisible(true)
          setQueryEditing(true)
        }
        return true
      },
      canToggleView: () => isDone && !isBinary && activeTab === "body",
      largeValue: () => {
        const target = largeValueRef.current()
        return target && "key" in target ? target.large : target
      },
      toggleView: () => {
        if (!isBinary) setBodyView(bodyView === "source" ? "visual" : "source")
      },
    }
    return () => {
      responseQueryRef.current = null
    }
  }, [
    responseQueryRef,
    isDone,
    activeTab,
    queryEditing,
    isBinary,
    bodyView,
    visualSearchFocused,
    focused,
    setBodyView,
  ])

  // The event cap can stop retention long before the byte cap.
  const retentionLimit =
    isDone && (state.response.events?.length ?? 0) >= STREAM_EVENT_LIMIT
      ? `${STREAM_EVENT_LIMIT.toLocaleString("en-US")} events`
      : formatSize(bodySize)
  const truncationNotice =
    isDone && state.response.receivedBytes !== undefined ? (
      <text fg={theme.warning}>
        {`Stopped retaining after ${retentionLimit}: ${formatSize(Math.max(0, state.response.receivedBytes - bodySize))} of ${formatSize(state.response.receivedBytes)} not shown. Save the whole body with \`noodle request run --output\`.`}
      </text>
    ) : null
  const hiddenValues =
    bodyView === "visual"
      ? visualLargeValues
      : shownBody.values.filter((value) => !value.revealed)
  // Any shown text counts, including a filter result over the render guard.
  const largeValueNotice =
    isDone && !overRenderLimit && hiddenValues.length ? (
      <text fg={theme.warning}>
        {`${hiddenValues.length} large value${hiddenValues.length === 1 ? "" : "s"} (${formatSize(hiddenValues.reduce((total, value) => total + value.large.size, 0))}) shown as placeholder${hiddenValues.length === 1 ? "" : "s"}. On its ${bodyView === "visual" ? "row" : "line"}, Enter expands, ${displayKey(keybinds.response_value_copy)} copies, ${displayKey(keybinds.response_value_save)} saves.`}
      </text>
    ) : null
  const ndjsonNotice = invalidNdjson.length ? (
    <text fg={theme.warning}>
      {`${invalidNdjson.length} invalid NDJSON line${invalidNdjson.length === 1 ? "" : "s"} (first: line ${invalidNdjson[0]!.line}); the other lines still parse.${bodyView === "visual" ? "" : ` ${displayKey(keybinds.response_body_view)} shows each error in Visual.`}`}
    </text>
  ) : null
  const streamIndicator =
    sendState.status === "sending"
      ? sendState.stream
        ? {
            label: `${SPINNER_FRAMES[spinnerIdx]} streaming · ${formatSize(sendState.stream.bytes)}`,
            color: theme.info,
          }
        : {
            label: `${SPINNER_FRAMES[spinnerIdx]} connecting`,
            color: theme.info,
          }
      : sendState.status === "done"
        ? sendState.cancelled
          ? { label: "cancelled", color: theme.warning }
          : responseContentType(sendState.response.headers) ===
                "text/event-stream" ||
              sendState.response.receivedBytes !== undefined
            ? { label: "closed", color: theme.textMuted }
            : null
        : sendState.status === "error" &&
            (sendState.error as NetworkError).network?.some(
              (event) => event.type === "response",
            )
          ? { label: "error", color: theme.error }
          : null
  const statusText = isDone
    ? (() => {
        const rawText = state.response.statusText
        const truncatedStatusText =
          rawText.length > 13 ? `${rawText.slice(0, 13)}…` : rawText
        return `${state.response.status}${truncatedStatusText !== "" ? ` ${truncatedStatusText}` : ""}`
      })()
    : null
  // Narrow panes drop the label, then size and time, then the stream indicator.
  const badgeWidth = (text: string | null | undefined) =>
    text ? stringWidth(text) + 2 : 0
  const fitsHeader = (...texts: (string | null | undefined)[]) =>
    texts.reduce((total, text) => total + badgeWidth(text), 0) <= headerWidth
  const label = jumpMode ? null : "Response"
  const sizeText = (() => {
    if (!isDone || liveResponse) return null
    const { timeMs, transfer } = state.response
    const time = `in ${Math.round(timeMs)}ms`
    const plain = `${formatSize(bodySize)} ${time}`
    const wire = `${formatTransferSize(bodySize, transfer)} ${time}`
    const compression = formatCompression(transfer)
    const full = compression ? `${compression} · ${wire}` : wire
    // Compression details go first, before anything narrow panes already drop.
    return (
      [full, wire].find((text) =>
        fitsHeader(label, streamIndicator?.label, text, statusText),
      ) ?? plain
    )
  })()
  const showLabel = fitsHeader(
    label,
    streamIndicator?.label,
    sizeText,
    statusText,
  )
  const showSize = fitsHeader(streamIndicator?.label, sizeText, statusText)
  const showIndicator = fitsHeader(streamIndicator?.label, statusText)
  const headerRight = (
    <box style={{ flexDirection: "row" }}>
      {label && showLabel ? (
        <Badge
          bg={theme.backgroundPanel}
          fg={focused ? theme.primary : theme.textMuted}
        >
          {label}
        </Badge>
      ) : null}
      {streamIndicator && showIndicator ? (
        <Badge bg={theme.backgroundElement} fg={streamIndicator.color}>
          {streamIndicator.label}
        </Badge>
      ) : null}
      {sizeText && showSize ? (
        <Badge
          bg={theme.backgroundElement}
          fg={focused ? theme.text : theme.textMuted}
        >
          {sizeText}
        </Badge>
      ) : null}
      {isDone && statusText ? (
        <Badge
          bg={statusColor(state.response.status, theme)}
          fg={theme.backgroundPanel}
        >
          {statusText}
        </Badge>
      ) : null}
    </box>
  )

  return (
    <Frame
      visible={visible}
      style={{
        flexGrow: 1,
        flexDirection: "column",
        paddingLeft: 1,
        paddingRight: 1,
        flexBasis: 0,
        minHeight: 0,
        backgroundColor: theme.backgroundPanel,
      }}
      border={[...FullBorder.border]}
      customBorderChars={FullBorder.customBorderChars}
      borderColor={borderColor}
      titleRight={headerRight}
      onPaneFocus={onPaneFocus}
      onMouseDrag={(event) => {
        bodyEditorRef.current?.handleSelectionDrag(event.x, event.y)
      }}
      onMouseUp={() => {
        bodyEditorRef.current?.finishSelectionDrag()
      }}
    >
      <box
        ref={contentRef}
        onSizeChange={() =>
          setHeaderWidth(contentRef.current?.width ?? Number.POSITIVE_INFINITY)
        }
        style={{ flexDirection: "column", flexGrow: 1, minHeight: 0 }}
      >
        <Tabs
          tabs={tabs}
          activeId={activeTab}
          onChange={(tab) => {
            onPaneFocus?.()
            setActiveTab(tab as ResponseTabKind)
          }}
        >
          {activeTab === "network" ? (
            <NetworkTab
              events={networkEvents}
              response={isDone ? state.response : undefined}
              scrollRef={scrollRef}
              emptyMessage={
                state.status === "error"
                  ? "Request did not reach the network."
                  : undefined
              }
            />
          ) : state.status === "sending" &&
            !(activeTab === "headers" && liveStream) ? (
            <box
              style={{
                flexGrow: 1,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <box style={{ flexDirection: "row", gap: 1 }}>
                <text fg={theme.info}>{SPINNER_FRAMES[spinnerIdx]}</text>
                <text fg={focused ? theme.primary : theme.textMuted}>
                  {state.stream
                    ? `Receiving ${formatSize(state.stream.bytes)}`
                    : "Sending"}
                </text>
              </box>
            </box>
          ) : activeTab === "timeline" ? (
            <TimelineTab
              entries={timelineEntries ?? []}
              focused={focused}
              onOpenEntry={onOpenTimelineEntry}
              onPaneFocus={onPaneFocus}
              layout={layout}
              expanded={expanded}
            />
          ) : activeTab === "console" ? (
            <ScriptConsole
              key={responseKey}
              execution={consoleExecution}
              focused={focused}
            />
          ) : activeTab === "results" ? (
            state.status === "idle" ? (
              <Tips />
            ) : (
              <scrollbox
                id="response-results-scrollbox"
                ref={scrollRef}
                scrollY
                verticalScrollbarOptions={{
                  trackOptions: {
                    backgroundColor: theme.background,
                    foregroundColor: theme.borderActive,
                  },
                }}
                style={{ flexGrow: 1, minHeight: 0, flexBasis: 0 }}
              >
                <ResponseResults
                  showLogs={false}
                  execution={
                    state.status === "done" || state.status === "error"
                      ? state.execution
                      : undefined
                  }
                  request={state.status === "error" ? state.request : undefined}
                  scrollRef={scrollRef}
                  focused={focused && activeTab === "results"}
                  onPaneFocus={onPaneFocus}
                />
              </scrollbox>
            )
          ) : activeTab === "body" ? (
            state.status === "idle" ? (
              <Tips />
            ) : state.status === "error" ? (
              <box
                border={[...LeftBar.border]}
                customBorderChars={LeftBar.customBorderChars}
                borderColor={theme.error}
              >
                <text fg={theme.error}> {state.error.message}</text>
              </box>
            ) : isBinary && state.status === "done" ? (
              visible ? (
                <box
                  style={{ flexDirection: "column", flexGrow: 1, minHeight: 0 }}
                >
                  {truncationNotice}
                  <ResponseBinaryBody
                    key={binaryIdentity.current.key}
                    response={state.response}
                    requestName={requestName}
                    focused={focused}
                  />
                </box>
              ) : null
            ) : (
              <box
                style={{
                  flexDirection: "column",
                  flexGrow: 1,
                  flexShrink: 1,
                  flexBasis: 0,
                  minHeight: 0,
                  overflow: "hidden",
                }}
              >
                {truncationNotice}
                {ndjsonNotice}
                {largeValueNotice}
                {queryVisible && bodyView === "source" && (
                  <ResponseFilter
                    inputRef={queryInputRef}
                    value={query}
                    placeholder="$.data.items[*].id"
                    onInput={setQuery}
                    onMouseDown={() => setQueryEditing(true)}
                  >
                    {queryResult?.kind === "success" ? (
                      <text fg={theme.success}>
                        {`${queryResult.matchCount} match${queryResult.matchCount === 1 ? "" : "es"}`}
                      </text>
                    ) : parsedResponseBody?.kind === "invalid-json" ? (
                      <text fg={theme.warning}>
                        {parsedResponseBody.message}
                      </text>
                    ) : queryResult?.kind === "invalid-expression" ? (
                      <text fg={theme.warning}>Invalid query syntax</text>
                    ) : query.trim() === "" ? (
                      <text fg={theme.textMuted}>
                        Enter a JSONPath expression to filter this response
                      </text>
                    ) : null}
                  </ResponseFilter>
                )}
                {overRenderLimit ? (
                  <box
                    style={{
                      flexDirection: "column",
                      flexGrow: 1,
                      minHeight: 0,
                    }}
                  >
                    <box style={{ flexDirection: "column" }}>
                      <text
                        fg={theme.warning}
                      >{`Body is ${formatSize(bodySize)}, over the ${formatSize(AUTO_RENDER_LIMIT)} render limit, so none of it is shown. Press v to render it or ${displayKey(keybinds.response_copy_body)} to copy it.`}</text>
                      <box
                        onMouseDown={(event) => {
                          if (event.button !== MouseButton.LEFT) return
                          onPaneFocus?.()
                          setShowLargeBody(true)
                          event.stopPropagation()
                        }}
                        onMouseOver={() => setHoveringRawBody(true)}
                        onMouseOut={() => setHoveringRawBody(false)}
                        style={{
                          backgroundColor: hoveringRawBody
                            ? theme.backgroundElement
                            : undefined,
                        }}
                      >
                        <text fg={theme.textMuted}>v view body</text>
                      </box>
                    </box>
                  </box>
                ) : bodyView === "visual" && visualBody ? (
                  <ResponseVisualBody
                    key={responseKey}
                    parsed={visualBody}
                    resetKey={
                      eventStream || ndjson || bodyIdentity === "\u0000live"
                        ? bodyIdentity
                        : undefined
                    }
                    focused={focused && visible}
                    searchRef={visualSearchRef}
                    sessionRef={visualSessionRef}
                    onSearchFocusChange={setVisualSearchState}
                    onPaneFocus={onPaneFocus}
                  />
                ) : displayedBody === "" ? (
                  <text fg={theme.textMuted}>(no body)</text>
                ) : (
                  <box
                    style={{
                      flexDirection: "row",
                      flexGrow: 1,
                      flexShrink: 1,
                      flexBasis: 0,
                      minHeight: 0,
                      overflow: "hidden",
                    }}
                  >
                    <line-number
                      ref={setLineNumberRef}
                      minWidth={4}
                      paddingRight={1}
                      fg={theme.textMuted}
                      bg={theme.backgroundPanel}
                      lineSigns={RESERVED_FOLD_SIGN}
                      onMouseScroll={(event) => {
                        const editor = bodyEditorRef.current
                        if (!editor || !event.scroll) return
                        if (event.scroll.direction === "up") {
                          editor.scrollBy(-event.scroll.delta)
                        } else if (event.scroll.direction === "down") {
                          editor.scrollBy(event.scroll.delta)
                        } else {
                          return
                        }
                        event.preventDefault()
                        event.stopPropagation()
                      }}
                      onMouseDown={(event) => {
                        const editor = bodyEditorRef.current
                        if (event.button !== MouseButton.LEFT || !editor) return
                        if (event.x >= editor.x) {
                          setQueryEditing(false)
                          return
                        }
                        const displayLine =
                          editor.lineInfo.lineSources[
                            event.y - editor.y + editor.scrollY
                          ]
                        if (
                          displayLine === undefined ||
                          !editor.getFoldSigns().has(displayLine)
                        )
                          return
                        editor.toggleFold(displayLine)
                        event.preventDefault()
                        event.stopPropagation()
                      }}
                      style={{
                        flexGrow: 1,
                        flexShrink: 1,
                        flexBasis: 0,
                        minHeight: 0,
                        minWidth: 0,
                      }}
                    >
                      <code-editor
                        id="response-body-editor"
                        ref={setBodyEditorRef}
                        filetype={displayedBodyFiletype}
                        theme={theme}
                        value={shownBody.text}
                        readOnly
                        foldable
                        onFoldsChange={syncFoldSigns}
                        backgroundColor={theme.backgroundPanel}
                        focusedBackgroundColor={theme.backgroundPanel}
                        textColor={theme.text}
                        focusedTextColor={theme.text}
                        cursorColor={theme.primary}
                        scrollMargin={0}
                        style={{
                          flexGrow: 1,
                          flexShrink: 1,
                          flexBasis: 0,
                          minHeight: 0,
                        }}
                      />
                    </line-number>
                    <code-editor-scrollbar
                      id="response-body-scrollbar"
                      target={bodyEditor}
                      trackOptions={{
                        backgroundColor: theme.background,
                        foregroundColor: theme.borderActive,
                      }}
                      style={{ width: 1, flexShrink: 0, zIndex: 1 }}
                    />
                  </box>
                )}
              </box>
            )
          ) : activeTab === "cookies" ? (
            state.status === "done" ? (
              <scrollbox
                id="response-cookies-scrollbox"
                ref={scrollRef}
                scrollY
                verticalScrollbarOptions={{
                  trackOptions: {
                    backgroundColor: theme.background,
                    foregroundColor: theme.borderActive,
                  },
                }}
                style={{ flexGrow: 1, minHeight: 0, flexBasis: 0 }}
              >
                {cookieRows.length === 0 ? (
                  <text fg={theme.textMuted}>No cookies captured.</text>
                ) : (
                  <box style={{ flexDirection: "column", gap: 0 }}>
                    {cookieRows.map((row, idx) => {
                      const isSelected = idx === selectedCookieIdx
                      const isExpanded = idx === expandedCookieIdx
                      const deleted = row.kind === "received" && row.deleted
                      return (
                        <CookieRow
                          id={`response-cookie-${idx}`}
                          key={`${row.kind}:${row.name}:${idx}`}
                          kindLabel={row.kind.toUpperCase()}
                          kindColor={
                            row.kind === "sent" ? theme.info : theme.secondary
                          }
                          name={row.name}
                          value={row.value}
                          nameWidth={cookieNameColumnWidth}
                          selected={isSelected}
                          expanded={isExpanded}
                          hovered={hoveredCookieIdx === idx}
                          deleted={deleted}
                          valueColor={deleted ? theme.error : theme.textMuted}
                          details={
                            row.kind === "received"
                              ? [
                                  {
                                    label: "Value",
                                    value: row.deleted
                                      ? "Deleted"
                                      : row.value || "(empty)",
                                  },
                                  ...cookieDetails(row.cookie, row.deleted),
                                ]
                              : undefined
                          }
                          onSelect={() => setSelectedCookieIdx(idx)}
                          onToggleExpanded={() =>
                            setExpandedCookieIdx((prev) =>
                              prev === idx ? null : idx,
                            )
                          }
                          onHover={(isHovered) =>
                            setHoveredCookieIdx(isHovered ? idx : null)
                          }
                          onPaneFocus={onPaneFocus}
                        />
                      )
                    })}
                  </box>
                )}
              </scrollbox>
            ) : state.status === "error" ? (
              <text fg={theme.textMuted}>No cookies available.</text>
            ) : (
              <Tips />
            )
          ) : headerSource ? (
            <scrollbox
              id="response-headers-scrollbox"
              ref={scrollRef}
              scrollY
              verticalScrollbarOptions={{
                trackOptions: {
                  backgroundColor: theme.background,
                  foregroundColor: theme.borderActive,
                },
              }}
              style={{ flexGrow: 1, minHeight: 0, flexBasis: 0 }}
            >
              {sentHeaders ? <text fg={theme.text}>Received</text> : null}
              <HeaderTable entries={responseHeaders} theme={theme} />
              {sentHeaders ? (
                <box style={{ flexDirection: "column", marginTop: 1 }}>
                  <text fg={theme.text}>
                    {isDone && state.response.timings?.legs
                      ? "Sent (final request)"
                      : "Sent"}
                  </text>
                  <HeaderTable entries={sentHeaders} theme={theme} />
                </box>
              ) : null}
            </scrollbox>
          ) : state.status === "error" ? (
            <text fg={theme.textMuted}>No response headers available.</text>
          ) : (
            <Tips />
          )}
        </Tabs>
        {isDone &&
        isBinary &&
        state.response.bodyBytes &&
        activeTab === "body" &&
        fileActions ? (
          <box style={{ flexDirection: "column", flexShrink: 0 }}>
            <box
              style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 1 }}
            >
              <ActionButton
                label="Save file"
                shortcut={displayKey(keybinds.response_save_file)}
                mutedLabel
                onAction={() => fileActions.save()}
              />
              <ActionButton
                label="Open in default app"
                shortcut={displayKey(keybinds.response_open_file)}
                mutedLabel
                disabled={!fileActions.savedPath}
                onAction={() => fileActions.open()}
              />
              {fileActions.copyBase64 ? (
                <ActionButton
                  label="Copy base64"
                  shortcut={displayKey(keybinds.response_copy_body)}
                  mutedLabel
                  disabled={base64CopyError(sendState) !== undefined}
                  onAction={() => fileActions.copyBase64?.()}
                />
              ) : null}
              {fileActions.copyMetadata ? (
                <ActionButton
                  label="Copy metadata"
                  shortcut={displayKey(keybinds.response_copy_metadata)}
                  mutedLabel
                  onAction={() => fileActions.copyMetadata?.()}
                />
              ) : null}
            </box>
            {fileActions.savedPath ? (
              <text fg={theme.textMuted} wrapMode="word">
                {fileActions.savedPath}
              </text>
            ) : null}
          </box>
        ) : null}
      </box>
    </Frame>
  )
}
