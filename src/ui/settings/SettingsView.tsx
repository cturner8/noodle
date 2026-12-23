import type { ScriptPhase } from "../../preRequestScript"
import {
  CollectionScripts,
  type SaveCollectionScripts,
} from "./CollectionScripts"
import type { PrepareScriptFields } from "../editor/codeFormatting"
import type { ScriptFields } from "../../schema"
import { MouseButton, ScrollBoxRenderable, TextAttributes } from "@opentui/core"
import { useKeymap } from "@opentui/keymap/react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type {
  AppProxySettings,
  Auth,
  CollectionProxySettings,
  CollectionSettings,
  CollectionTlsSettings,
  Environment,
  ProxyCredentials,
} from "../../schema"
import { DEFAULT_TIMELINE_MAX_ENTRIES } from "../../filestore"
import type { Focus } from "../focus"
import {
  Definitions,
  displayKey,
  findKeybindConflict,
  isScriptCompletionBinding,
  keyEventToBinding,
  type KeybindCategory,
  type KeybindName,
  type Keybinds,
} from "../keybind"
import { THEMES } from "../theme-data"
import { useTheme } from "../theme"
import { showToast } from "../Toast"
import { FullBorder, LeftBar } from "../borders"
import { Frame } from "../Frame"
import { Checkbox } from "../Checkbox"
import { Select } from "../Select"
import { Badge } from "../Badge"
import { JumpBadge, JUMP_BADGE_TOP_INDENT } from "../JumpBadge"
import { SIDEBAR_WIDTH } from "../Sidebar"
import {
  ProxySettingsForm,
  type ProxyCredentialQueue,
} from "./ProxySettingsForm"
import { SettingsField } from "./SettingsField"
import { activeSettingsEdit, SettingsTextField } from "./SettingsTextField"
import { TlsSettingsForm } from "./TlsSettingsForm"
import { CollectionAuth } from "./CollectionAuth"
import { moveRegisteredCollection } from "./collectionRegistry"
import type { ExternalEditor, ExternalEditorId } from "../../externalEditor"

export type SettingsScope = "global" | "collection"
export type GlobalSettingsCategory =
  | "appearance"
  | "behavior"
  | "network"
  | "collections"
  | "keyboard"
export type CollectionSettingsCategory =
  | "general"
  | "network"
  | "tls"
  | "scripts"
  | "auth"
export type SettingsCategory =
  | GlobalSettingsCategory
  | CollectionSettingsCategory

export const GLOBAL_CATEGORIES: readonly {
  id: GlobalSettingsCategory
  label: string
}[] = [
  { id: "appearance", label: "Appearance" },
  { id: "behavior", label: "Behavior" },
  { id: "network", label: "Proxy" },
  { id: "collections", label: "Collections" },
  { id: "keyboard", label: "Keyboard" },
]

export const COLLECTION_CATEGORIES: readonly {
  id: CollectionSettingsCategory
  label: string
}[] = [
  { id: "general", label: "General" },
  { id: "auth", label: "Auth" },
  { id: "scripts", label: "Scripts" },
  { id: "network", label: "Proxy" },
  { id: "tls", label: "Certificates" },
]

const KEYBIND_CATEGORIES: readonly KeybindCategory[] = [
  "Navigation",
  "Request",
  "Environment",
  "Cookies",
  "Workspace",
  "System",
]

/** Draft being edited: Enter saves a line and adds a new line to multiline. */
export type SettingsEditing = false | "line" | "multiline"

export function parseTimelineMaxEntries(
  rawValue: string,
): { value: number | undefined } | { error: string } {
  const raw = rawValue.trim()
  if (raw !== "" && !/^\d+$/.test(raw)) {
    return {
      error:
        "Timeline entries must be a non-negative integer, or blank for 50.",
    }
  }
  const value = raw === "" ? undefined : Number(raw)
  return value === undefined || Number.isSafeInteger(value)
    ? { value }
    : { error: "Timeline entries must be a non-negative safe integer." }
}

export function SettingsView({
  runLocked = false,
  scope,
  category,
  collectionAvailable,
  focus,
  jumpMode = false,
  activeThemeIndex,
  layout,
  confirmUndoAll,
  formatOnSave = false,
  onFormatOnSaveChange = () => {},
  externalEditors = [],
  externalEditor,
  appProxy,
  appProxyCredentials = {},
  collectionProxy,
  collectionProxyCredentials = {},
  collectionTls,
  collectionAuth,
  activeEnv,
  tlsPassphrases = {},
  collectionScripts,
  collectionScriptDraft,
  initialScriptPhase,
  scriptPhaseRequest,
  collectionHooks,
  hookRequests = [],
  collectionName,
  collectionDescription,
  timelineMaxEntries,
  cookiesEnabled = true,
  noProxy,
  insecure = false,
  envNames,
  activeEnvName,
  keybinds,
  collections,
  activeCollectionDir,
  onScopeChange,
  onCategoryChange,
  onPaneFocus,
  onClose,
  onThemeChange,
  onLayoutChange,
  onConfirmUndoAllChange,
  onExternalEditorChange = () => {},
  onAppProxyChange,
  onCollectionProxyChange,
  onAppProxyCredentialsChange = async () => false,
  onCollectionProxyCredentialsChange = async () => false,
  onProxyAuthDisable = async () => false,
  onTlsPassphraseChange = async () => false,
  onTlsProfileRemove = async () => false,
  onCollectionSettingsChange,
  onCollectionScriptsChange,
  onEnvironmentChange,
  onKeybindChange,
  onCollectionsChange,
  onCollectionUnregister,
  onRegisterCollection,
  onEditingChange,
  proxyCredentialQueues,
}: {
  runLocked?: boolean
  scope: SettingsScope
  category: SettingsCategory
  collectionAvailable: boolean
  focus: Focus
  jumpMode?: boolean
  activeThemeIndex: number
  layout: "stacked" | "side-by-side"
  confirmUndoAll: boolean
  formatOnSave?: boolean
  onFormatOnSaveChange?: (value: boolean) => void
  externalEditors?: ExternalEditor[]
  externalEditor?: ExternalEditor
  appProxy?: AppProxySettings
  appProxyCredentials?: ProxyCredentials
  collectionProxy?: CollectionProxySettings
  collectionProxyCredentials?: ProxyCredentials
  collectionTls?: CollectionTlsSettings
  collectionAuth?: Auth
  activeEnv?: Environment | null
  tlsPassphrases?: Record<string, string>
  collectionScripts?: ScriptFields
  initialScriptPhase?: ScriptPhase
  scriptPhaseRequest?: number
  collectionScriptDraft?: ScriptFields
  collectionHooks?: CollectionSettings["hooks"]
  hookRequests?: { id: string; name: string }[]
  collectionName?: string
  collectionDescription?: string
  timelineMaxEntries?: number
  cookiesEnabled?: boolean
  noProxy: boolean
  insecure?: boolean
  envNames: string[]
  activeEnvName: string | null
  keybinds: Keybinds
  collections: string[]
  activeCollectionDir: string
  onScopeChange: (scope: SettingsScope) => void
  onCategoryChange: (category: SettingsCategory) => void
  onPaneFocus: (focus: Focus) => void
  onClose: () => void
  onThemeChange: (index: number) => void
  onLayoutChange: (layout: "stacked" | "side-by-side") => boolean
  onConfirmUndoAllChange: (value: boolean) => void
  onExternalEditorChange?: (editor: ExternalEditorId) => void
  onAppProxyChange: (proxy: AppProxySettings) => boolean
  onCollectionProxyChange: (proxy: CollectionProxySettings) => boolean
  onAppProxyCredentialsChange?: (
    credentials: ProxyCredentials,
  ) => Promise<boolean>
  onCollectionProxyCredentialsChange?: (
    credentials: ProxyCredentials,
  ) => Promise<boolean>
  onProxyAuthDisable?: (scope: "app" | "collection") => Promise<boolean>
  onTlsPassphraseChange?: (index: number, value: string) => Promise<boolean>
  onTlsProfileRemove?: (index: number) => Promise<boolean>
  onCollectionScriptsChange: SaveCollectionScripts
  onCollectionSettingsChange: (
    patch: Pick<
      CollectionSettings,
      | "name"
      | "description"
      | "timelineMaxEntries"
      | "hooks"
      | "tls"
      | "cookies"
      | "scripts"
      | "tests"
      | "auth"
    >,
    prepare?: PrepareScriptFields,
  ) => boolean
  onEnvironmentChange: (name: string) => void
  onKeybindChange: (name: KeybindName, key: string) => boolean
  onCollectionsChange: (collections: string[]) => boolean
  onCollectionUnregister: (path: string) => void
  onRegisterCollection: (path: string) => string | null
  onEditingChange?: (editing: SettingsEditing) => void
  proxyCredentialQueues?: Record<"app" | "collection", ProxyCredentialQueue>
}) {
  const theme = useTheme()
  const contentLocked =
    runLocked && !(scope === "global" && category === "appearance")
  const section = contentLocked ? null : category
  const keymap = useKeymap()
  const scrollRef = useRef<ScrollBoxRenderable | null>(null)
  // A run that starts mid-edit drops the draft instead of saving it.
  const contentLockedRef = useRef(contentLocked)
  contentLockedRef.current = contentLocked
  const [contentIndex, setContentIndex] = useState(0)
  const [editing, setEditing] = useState<SettingsEditing>(false)
  const [selectOpen, setSelectOpen] = useState(false)
  const [captureName, setCaptureName] = useState<KeybindName | null>(null)
  const [message, setMessage] = useState<{
    text: string
    kind: "success" | "error"
  } | null>(null)
  const [pathInput, setPathInput] = useState("")
  const [hoveredCollectionIndex, setHoveredCollectionIndex] = useState<
    number | null
  >(null)
  const [hoveredCategory, setHoveredCategory] =
    useState<SettingsCategory | null>(null)
  const categories =
    scope === "global" ? GLOBAL_CATEGORIES : COLLECTION_CATEGORIES
  const categoryIndex = Math.max(
    0,
    categories.findIndex((item) => item.id === category),
  )
  const keybindNames = useMemo(
    () =>
      KEYBIND_CATEGORIES.flatMap((group) =>
        (Object.keys(Definitions) as KeybindName[]).filter(
          (name) =>
            Definitions[name].category === group && !Definitions[name].fixed,
        ),
      ),
    [],
  )
  const revealField = useCallback((id: string) => {
    scrollRef.current?.scrollChildIntoView(id)
  }, [])
  const revealProxyField = useCallback(
    (field: string) => revealField(`settings-proxy-${field}`),
    [revealField],
  )
  const setLineEditing = useCallback(
    (active: boolean) => setEditing(active && "line"),
    [],
  )

  const contentFocused = focus === "settings-content"
  const selectRow = (index: number) => {
    setContentIndex(index)
    onPaneFocus("settings-content")
  }
  const row = (index: number) => ({
    active: contentFocused && contentIndex === index,
    onMouseDown: () => selectRow(index),
  })
  const selectProps = (index: number) => ({
    fitContent: true,
    focused: contentFocused && contentIndex === index,
    onActivate: () => selectRow(index),
    onOpenChange: setSelectOpen,
  })
  const textField = (index: number) => ({
    active: contentFocused && contentIndex === index,
    onFocus: () => selectRow(index),
    onEditingChange: setLineEditing,
  })
  const saveGeneral = (
    patch: Parameters<typeof onCollectionSettingsChange>[0],
  ) => !contentLockedRef.current && onCollectionSettingsChange(patch)

  const textEditing = !contentLocked && contentFocused && editing
  useEffect(() => {
    keymap.setData("app.text-input", textEditing !== false)
    onEditingChange?.(textEditing)
    return () => {
      keymap.setData("app.text-input", false)
      onEditingChange?.(false)
    }
  }, [keymap, onEditingChange, textEditing])

  useEffect(() => {
    setContentIndex(0)
    setMessage(null)
    setCaptureName(null)
    setSelectOpen(false)
    setEditing(false)
    setHoveredCollectionIndex(null)
    setHoveredCategory(null)
    scrollRef.current?.scrollTo(0)
  }, [scope, category, contentLocked])

  useEffect(() => {
    if (category !== "collections") return
    setContentIndex((index) => Math.min(index, collections.length))
  }, [category, collections.length])

  useEffect(() => {
    if (focus !== "settings-content") return
    if (category === "keyboard") {
      const name = keybindNames[contentIndex]
      if (name) scrollRef.current?.scrollChildIntoView(`settings-key-${name}`)
    } else if (category === "appearance") {
      scrollRef.current?.scrollChildIntoView(
        ["settings-appearance-theme", "settings-appearance-layout"][
          contentIndex
        ]!,
      )
    } else if (scope === "global" && category === "behavior") {
      const id = [
        "settings-confirm-undo",
        "settings-behavior-external-editor",
        "settings-format-on-save",
      ][contentIndex]
      if (id) scrollRef.current?.scrollChildIntoView(id)
    } else if (category === "collections") {
      scrollRef.current?.scrollChildIntoView(
        contentIndex > 0 && contentIndex <= collections.length
          ? `settings-collection-${contentIndex - 1}`
          : "settings-collection-register",
      )
    } else if (scope === "collection" && category === "general") {
      const id = [
        "settings-collection-name",
        "settings-collection-description",
        "settings-timeline-max-entries",
        "settings-active-environment",
        "settings-cookies-enabled",
        "settings-hook-setup",
        "settings-hook-teardown",
      ][contentIndex]
      if (id) scrollRef.current?.scrollChildIntoView(id)
    }
  }, [category, contentIndex, collections, focus, keybindNames, message, scope])

  useEffect(() => {
    if (!captureName || contentLocked) return
    const dispose = keymap.intercept(
      "key",
      (ctx) => {
        ctx.event.preventDefault()
        ctx.event.stopPropagation()
        if (ctx.event.name === "escape") {
          setCaptureName(null)
          setMessage(null)
          return
        }
        const binding = keyEventToBinding(ctx.event)
        if (!binding) {
          setMessage({
            text: "That key cannot be assigned. Use Ctrl, Alt, Shift, or a documented key.",
            kind: "error",
          })
          return
        }
        if (
          captureName === "script_complete" &&
          !isScriptCompletionBinding(binding)
        ) {
          setMessage({
            text: "Script completion needs Ctrl, Alt, or a function key.",
            kind: "error",
          })
          return
        }
        const conflict = findKeybindConflict(captureName, binding, keybinds)
        if (conflict) {
          setMessage({
            text: `Already used by ${Definitions[conflict].description}`,
            kind: "error",
          })
          return
        }
        if (onKeybindChange(captureName, binding)) {
          setCaptureName(null)
          setMessage(null)
          showToast("Shortcut saved", "success")
        }
      },
      { priority: 220 },
    )
    return dispose
  }, [captureName, contentLocked, keybinds, keymap, onKeybindChange])

  useEffect(() => {
    if (captureName || selectOpen) return
    const dispose = keymap.intercept(
      "key",
      (ctx) => {
        if (keymap.getData("app.overlay") !== "none") return
        const event = ctx.event
        if (
          keyEventToBinding(event) === keybinds.runner_open &&
          keymap.getCommands({
            filter: { name: "collection.runner" },
            limit: 1,
          }).length > 0
        ) {
          if (activeSettingsEdit.commit?.() === false) {
            event.preventDefault()
            event.stopPropagation()
          }
          return
        }
        // The open editor owns every key; its row saves on Tab, then moves here.
        if (
          textEditing &&
          (event.name !== "tab" ||
            category === "scripts" ||
            category === "auth")
        )
          return
        if (event.name === "escape") {
          event.preventDefault()
          event.stopPropagation()
          onClose()
          return
        }
        if (focus === "settings-sidebar") {
          if (event.name === "left" || event.name === "right") {
            event.preventDefault()
            event.stopPropagation()
            if (scope === "global" && collectionAvailable) {
              onScopeChange("collection")
            } else if (scope === "collection") {
              onScopeChange("global")
            }
            return
          }
          if (["up", "down", "home", "end"].includes(event.name)) {
            event.preventDefault()
            event.stopPropagation()
            const next =
              event.name === "home"
                ? 0
                : event.name === "end"
                  ? categories.length - 1
                  : (categoryIndex +
                      (event.name === "up" ? -1 : 1) +
                      categories.length) %
                    categories.length
            onCategoryChange(categories[next]!.id)
          }
          return
        }
        if (focus !== "settings-content") return
        if (contentLocked) {
          if (event.name === "tab") {
            event.preventDefault()
            event.stopPropagation()
            onPaneFocus("settings-sidebar")
          }
          return
        }

        if (scope === "collection" && category === "general") {
          if (["up", "down", "home", "end"].includes(event.name)) {
            event.preventDefault()
            event.stopPropagation()
            const next =
              event.name === "home"
                ? 0
                : event.name === "end"
                  ? 6
                  : Math.min(
                      6,
                      Math.max(
                        0,
                        contentIndex + (event.name === "up" ? -1 : 1),
                      ),
                    )
            setContentIndex(next)
          } else if (event.name === "tab") {
            event.preventDefault()
            event.stopPropagation()
            const next = contentIndex + (event.shift ? -1 : 1)
            if (next < 0 || next >= 7) onPaneFocus("settings-sidebar")
            else setContentIndex(next)
          } else if (
            (event.name === "space" || event.name === "return") &&
            contentIndex === 4
          ) {
            event.preventDefault()
            event.stopPropagation()
            onCollectionSettingsChange({
              cookies: { enabled: !cookiesEnabled },
            })
          }
          return
        }

        if (category === "keyboard") {
          if (event.name === "up" || event.name === "down") {
            event.preventDefault()
            event.stopPropagation()
            setContentIndex(
              (index) =>
                (index + (event.name === "up" ? -1 : 1) + keybindNames.length) %
                keybindNames.length,
            )
          } else if (event.name === "return") {
            event.preventDefault()
            event.stopPropagation()
            const name = keybindNames[contentIndex]
            if (!name) return
            setCaptureName(name)
          } else if (keyEventToBinding(event) === keybinds.browse_delete) {
            event.preventDefault()
            event.stopPropagation()
            const name = keybindNames[contentIndex]
            if (name) {
              if (onKeybindChange(name, Definitions[name].default)) {
                setMessage(null)
                showToast("Shortcut reset", "success")
              }
            }
          }
          return
        }

        if (category === "collections") {
          if (event.name === "up" || event.name === "down") {
            event.preventDefault()
            event.stopPropagation()
            if (event.ctrl && contentIndex > 0) {
              const index = contentIndex - 1
              const delta = event.name === "up" ? -1 : 1
              const next = moveRegisteredCollection(collections, index, delta)
              if (next && onCollectionsChange(next)) {
                setContentIndex(index + delta + 1)
              }
            } else {
              setContentIndex(
                (index) =>
                  (index +
                    (event.name === "up" ? -1 : 1) +
                    collections.length +
                    1) %
                  (collections.length + 1),
              )
            }
            return
          }
          const path = collections[contentIndex - 1]
          if (path && keyEventToBinding(event) === keybinds.request_delete) {
            event.preventDefault()
            event.stopPropagation()
            onCollectionUnregister(path)
          }
          return
        }

        const fieldCount =
          category === "behavior" ? 3 : category === "appearance" ? 2 : 1
        if (["up", "down", "home", "end"].includes(event.name)) {
          event.preventDefault()
          event.stopPropagation()
          const next =
            event.name === "home"
              ? 0
              : event.name === "end"
                ? fieldCount - 1
                : Math.min(
                    fieldCount - 1,
                    Math.max(0, contentIndex + (event.name === "up" ? -1 : 1)),
                  )
          setContentIndex(next)
        } else if (event.name === "tab") {
          event.preventDefault()
          event.stopPropagation()
          const direction = event.shift ? -1 : 1
          const next = contentIndex + direction
          if (next < 0 || next >= fieldCount) {
            onPaneFocus("settings-sidebar")
          } else {
            setContentIndex(next)
          }
        } else if (
          (event.name === "space" || event.name === "return") &&
          category === "behavior" &&
          (contentIndex === 0 || contentIndex === 2)
        ) {
          event.preventDefault()
          event.stopPropagation()
          if (contentIndex === 0) onConfirmUndoAllChange(!confirmUndoAll)
          else onFormatOnSaveChange(!formatOnSave)
        }
      },
      { priority: 80 },
    )
    return dispose
  }, [
    captureName,
    categories,
    category,
    categoryIndex,
    collectionAvailable,
    collections,
    confirmUndoAll,
    formatOnSave,
    onFormatOnSaveChange,
    contentIndex,
    cookiesEnabled,
    contentLocked,
    focus,
    keybindNames,
    keybinds,
    keymap,
    onCategoryChange,
    onClose,
    onCollectionSettingsChange,
    onCollectionUnregister,
    onCollectionsChange,
    onConfirmUndoAllChange,
    onKeybindChange,
    onPaneFocus,
    onScopeChange,
    scope,
    selectOpen,
    textEditing,
  ])

  const paneTitle = (label: string, focused: boolean) =>
    jumpMode ? undefined : (
      <Badge
        bg={theme.backgroundPanel}
        fg={focused ? theme.primary : theme.textMuted}
      >
        {label}
      </Badge>
    )

  return (
    <box style={{ flexDirection: "row", flexGrow: 1, gap: 1, minHeight: 0 }}>
      <Frame
        style={{
          width: SIDEBAR_WIDTH,
          flexDirection: "column",
          flexShrink: 0,
          backgroundColor: theme.backgroundPanel,
          paddingTop: 0,
          paddingBottom: 0,
          paddingLeft: 1,
          paddingRight: 1,
        }}
        border={[...FullBorder.border]}
        customBorderChars={FullBorder.customBorderChars}
        borderColor={
          focus === "settings-sidebar" ? theme.primary : theme.borderSubtle
        }
        titleRight={paneTitle("Settings", focus === "settings-sidebar")}
        onPaneFocus={() => onPaneFocus("settings-sidebar")}
      >
        {jumpMode && <JumpBadge letter="s" style={JUMP_BADGE_TOP_INDENT} />}
        <box style={{ flexDirection: "row", gap: 0 }}>
          <ScopeButton
            id="settings-scope-global"
            label="Global"
            selected={scope === "global"}
            onSelect={() => onScopeChange("global")}
          />
          <ScopeButton
            id="settings-scope-collection"
            label="Collection"
            selected={scope === "collection"}
            disabled={!collectionAvailable}
            onSelect={() => onScopeChange("collection")}
          />
        </box>
        {!collectionAvailable && (
          <text fg={theme.textMuted} wrapMode="word">
            Initialize this directory to edit collection settings.
          </text>
        )}
        <box style={{ flexDirection: "column", flexGrow: 1 }}>
          {categories.map((item) => {
            const selected = item.id === category
            const hovered = hoveredCategory === item.id
            return (
              <box
                key={item.id}
                id={`settings-category-${item.id}`}
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  paddingLeft: 1,
                  backgroundColor:
                    selected || hovered ? theme.backgroundElement : undefined,
                }}
                border={[...LeftBar.border]}
                customBorderChars={LeftBar.customBorderChars}
                borderColor={selected ? theme.primary : theme.backgroundPanel}
                onMouseDown={(event) => {
                  if (event.button !== MouseButton.LEFT) return
                  onCategoryChange(item.id)
                  onPaneFocus("settings-sidebar")
                  event.stopPropagation()
                }}
                onMouseOver={() => setHoveredCategory(item.id)}
                onMouseOut={() => setHoveredCategory(null)}
              >
                <text fg={theme.text} wrapMode="none" truncate>
                  {item.label}
                </text>
              </box>
            )
          })}
        </box>
      </Frame>

      <Frame
        style={{
          flexDirection: "column",
          flexGrow: 1,
          minWidth: 0,
          minHeight: 0,
          backgroundColor: theme.backgroundPanel,
          paddingTop: 0,
          paddingBottom: 0,
          paddingLeft: 1,
          paddingRight: 1,
        }}
        border={[...FullBorder.border]}
        customBorderChars={FullBorder.customBorderChars}
        borderColor={
          focus === "settings-content" ? theme.primary : theme.borderSubtle
        }
        titleRight={paneTitle(categories[categoryIndex]!.label, contentFocused)}
        onPaneFocus={() => onPaneFocus("settings-content")}
      >
        {jumpMode && <JumpBadge letter="c" style={JUMP_BADGE_TOP_INDENT} />}
        <scrollbox
          ref={scrollRef}
          scrollY
          style={{ flexGrow: 1, minHeight: 0 }}
          verticalScrollbarOptions={{
            trackOptions: {
              backgroundColor: theme.background,
              foregroundColor: theme.borderActive,
            },
          }}
        >
          {contentLocked && (
            <text fg={theme.warning}>
              Stop the collection run to change these settings.
            </text>
          )}
          <box style={{ flexDirection: "column", gap: 1, paddingRight: 1 }}>
            {scope === "collection" && section === "scripts" && (
              <CollectionScripts
                key={activeCollectionDir}
                fields={collectionScripts ?? {}}
                initialPhase={initialScriptPhase}
                phaseRequest={scriptPhaseRequest}
                pendingFields={collectionScriptDraft}
                focused={focus === "settings-content"}
                onEditingChange={setLineEditing}
                onFocus={() => onPaneFocus("settings-content")}
                onChange={onCollectionScriptsChange}
              />
            )}
            {scope === "global" && section === "appearance" && (
              <>
                <SettingsSectionHeader description="Choose how Noodle looks and arranges request panes." />
                <SettingsField
                  id="settings-appearance-theme"
                  title="Theme"
                  description="Color palette used throughout Noodle."
                  {...row(0)}
                >
                  <Select
                    {...selectProps(0)}
                    items={THEMES.map((item, index) => ({
                      id: String(index),
                      label: item.name,
                    }))}
                    value={String(activeThemeIndex)}
                    onChange={(value) => onThemeChange(Number(value))}
                    maxDropdownHeight={12}
                  />
                </SettingsField>
                <SettingsField
                  id="settings-appearance-layout"
                  title="Layout"
                  description="Arrange request and response panes."
                  {...row(1)}
                >
                  <Select
                    {...selectProps(1)}
                    items={[
                      { id: "stacked", label: "Stacked" },
                      { id: "side-by-side", label: "Side by side" },
                    ]}
                    value={layout}
                    onChange={(value) => onLayoutChange(value as typeof layout)}
                  />
                </SettingsField>
              </>
            )}
            {scope === "global" && section === "behavior" && (
              <>
                <SettingsSectionHeader description="Control confirmation prompts, formatting, and external tools." />
                <SettingsField
                  id="settings-confirm-undo"
                  title="Confirm undo all"
                  description="Ask before discarding every unsaved request and folder change."
                  active={focus === "settings-content" && contentIndex === 0}
                  onMouseDown={() => {
                    selectRow(0)
                    onConfirmUndoAllChange(!confirmUndoAll)
                  }}
                >
                  <Checkbox checked={confirmUndoAll} theme={theme} />
                </SettingsField>
                <SettingsField
                  id="settings-behavior-external-editor"
                  title="External editor"
                  description="Editor used to open collection and application settings folders."
                  {...row(1)}
                >
                  <Select
                    {...selectProps(1)}
                    items={externalEditors.map((editor) => ({
                      id: editor.id,
                      label: editor.label,
                    }))}
                    value={externalEditor?.id}
                    placeholder="No supported editors found"
                    interactive={externalEditors.length > 0}
                    onChange={(value) =>
                      onExternalEditorChange(value as ExternalEditorId)
                    }
                  />
                </SettingsField>
                <SettingsField
                  id="settings-format-on-save"
                  title="Format on save"
                  description="Format inline scripts, tests, and JSON bodies when saved. Collection scripts save when you leave their editor."
                  active={focus === "settings-content" && contentIndex === 2}
                  onMouseDown={() => {
                    selectRow(2)
                    onFormatOnSaveChange(!formatOnSave)
                  }}
                >
                  <Checkbox checked={formatOnSave} theme={theme} />
                </SettingsField>
              </>
            )}
            {section === "network" && (
              <>
                <SettingsSectionHeader
                  description={
                    scope === "global"
                      ? "Configure proxy behavior for Noodle requests."
                      : "Override proxy behavior for this collection."
                  }
                />
                <ProxySettingsForm
                  // An open draft must save to the scope it was typed in.
                  key={scope}
                  credentialQueue={
                    proxyCredentialQueues?.[
                      scope === "global" ? "app" : "collection"
                    ]
                  }
                  scope={scope === "global" ? "app" : "collection"}
                  proxy={scope === "global" ? appProxy : collectionProxy}
                  credentials={
                    scope === "global"
                      ? appProxyCredentials
                      : collectionProxyCredentials
                  }
                  focused={focus === "settings-content"}
                  noProxy={noProxy}
                  onExit={() => onPaneFocus("settings-sidebar")}
                  onFieldFocus={revealProxyField}
                  onEditingChange={setLineEditing}
                  onFocus={() => onPaneFocus("settings-content")}
                  onChange={(proxy) =>
                    scope === "global"
                      ? onAppProxyChange(proxy as AppProxySettings)
                      : onCollectionProxyChange(
                          proxy as CollectionProxySettings,
                        )
                  }
                  onCredentialsChange={(credentials) =>
                    scope === "global"
                      ? onAppProxyCredentialsChange(credentials)
                      : onCollectionProxyCredentialsChange(credentials)
                  }
                  onAuthDisable={() =>
                    onProxyAuthDisable(
                      scope === "global" ? "app" : "collection",
                    )
                  }
                />
              </>
            )}
            {scope === "collection" && section === "auth" && (
              <>
                <SettingsSectionHeader description="Default authentication for every request in this collection. A folder or request set to None sends no auth." />
                <CollectionAuth
                  key={activeCollectionDir}
                  auth={collectionAuth}
                  activeEnv={activeEnv}
                  focused={focus === "settings-content"}
                  onRowFocus={revealField}
                  onExit={() => onPaneFocus("settings-sidebar")}
                  onFocus={() => onPaneFocus("settings-content")}
                  onTextInputFocusChange={setLineEditing}
                  onChange={(auth) => onCollectionSettingsChange({ auth })}
                />
              </>
            )}
            {scope === "collection" && section === "tls" && (
              <>
                <SettingsSectionHeader description="Configure certificate verification, trust roots, and mutual TLS for this collection." />
                <TlsSettingsForm
                  settings={collectionTls}
                  passphrases={tlsPassphrases}
                  focused={focus === "settings-content"}
                  insecure={insecure}
                  collectionDir={activeCollectionDir}
                  onExit={() => onPaneFocus("settings-sidebar")}
                  onEditingChange={setLineEditing}
                  onFocus={() => onPaneFocus("settings-content")}
                  onFieldFocus={revealField}
                  onChange={(tls) => onCollectionSettingsChange({ tls })}
                  onPassphraseChange={onTlsPassphraseChange}
                  onRemoveProfile={onTlsProfileRemove}
                />
              </>
            )}
            {scope === "global" && section === "collections" && (
              <>
                <SettingsSectionHeader description="Manage registered collection paths and their order." />
                <SettingsTextField
                  {...textField(0)}
                  id="settings-collection-register"
                  title="Register collection"
                  description="Add an initialized collection. Absolute paths and @/ home paths are supported."
                  value={pathInput}
                  placeholder="@/Projects/my-api"
                  pathCompletion={{ kind: "directory" }}
                  onCommit={(path) => {
                    setPathInput(path)
                    return true
                  }}
                  onSubmit={(path) => {
                    const error = onRegisterCollection(path)
                    setMessage({
                      text: error ?? "Collection registered",
                      kind: error ? "error" : "success",
                    })
                    if (!error) {
                      setPathInput("")
                      setContentIndex(collections.length + 1)
                    }
                  }}
                />
                <box style={{ flexDirection: "column", gap: 0 }}>
                  <text fg={theme.text}>Registered collections</text>
                  {collections.length === 0 ? (
                    <text fg={theme.textMuted}>No registered collections.</text>
                  ) : (
                    <box style={{ flexDirection: "column", gap: 0 }}>
                      {collections.map((path, index) => {
                        const selected =
                          focus === "settings-content" &&
                          contentIndex === index + 1
                        const hovered = hoveredCollectionIndex === index
                        return (
                          <box
                            key={path}
                            id={`settings-collection-${index}`}
                            border={[...LeftBar.border]}
                            customBorderChars={LeftBar.customBorderChars}
                            borderColor={
                              selected ? theme.primary : theme.borderSubtle
                            }
                            style={{
                              flexDirection: "row",
                              height: 1,
                              gap: 0,
                              width: "100%",
                              minWidth: 0,
                              paddingLeft: 1,
                              paddingRight: 1,
                              backgroundColor:
                                selected || hovered
                                  ? theme.backgroundElement
                                  : undefined,
                            }}
                            onMouseDown={(event) => {
                              if (event.button !== MouseButton.LEFT) return
                              setContentIndex(index + 1)
                              onPaneFocus("settings-content")
                              event.stopPropagation()
                            }}
                            onMouseOver={() => setHoveredCollectionIndex(index)}
                            onMouseOut={() => setHoveredCollectionIndex(null)}
                          >
                            <box
                              style={{
                                flexDirection: "row",
                                justifyContent: "space-between",
                                flexGrow: 1,
                                minWidth: 0,
                              }}
                            >
                              <text
                                fg={selected ? theme.text : theme.textMuted}
                                truncate
                              >
                                {path}
                              </text>
                              {path === activeCollectionDir && (
                                <text fg={theme.primary}> current</text>
                              )}
                            </box>
                          </box>
                        )
                      })}
                    </box>
                  )}
                </box>
              </>
            )}
            {scope === "global" && section === "keyboard" && (
              <>
                <SettingsSectionHeader description="Customize shortcuts for actions you use often." />
                <KeyboardRows
                  names={keybindNames}
                  selectedIndex={contentIndex}
                  active={focus === "settings-content"}
                  captureName={captureName}
                  message={message}
                  keybinds={keybinds}
                  onSelect={(index) => {
                    setContentIndex(index)
                    onPaneFocus("settings-content")
                  }}
                />
              </>
            )}
            {scope === "collection" && section === "general" && (
              <>
                <SettingsSectionHeader description="Describe this collection and control its local history." />
                <box id="settings-collection-name">
                  <SettingsTextField
                    {...textField(0)}
                    key={`name:${activeCollectionDir}`}
                    id="settings-collection-name-field"
                    title="Name"
                    description="Display name used in collection menus. The directory name is used when blank."
                    value={collectionName}
                    placeholder="Collection name"
                    onCommit={(name) =>
                      saveGeneral({ name: name.trim() || undefined })
                    }
                  />
                </box>
                <box id="settings-collection-description">
                  <SettingsTextField
                    {...textField(1)}
                    key={`description:${activeCollectionDir}`}
                    id="settings-collection-description-field"
                    title="Description"
                    description="Optional notes stored with this collection."
                    multiline
                    value={collectionDescription}
                    placeholder="What is this collection for?"
                    onEditingChange={(active) =>
                      setEditing(active && "multiline")
                    }
                    onCommit={(description) =>
                      saveGeneral({
                        description: description.trim() || undefined,
                      })
                    }
                  />
                </box>
                <box id="settings-timeline-max-entries">
                  <SettingsTextField
                    {...textField(2)}
                    key={`timeline:${activeCollectionDir}`}
                    id="settings-timeline-max-entries-field"
                    title="Timeline entries"
                    description="Maximum saved responses per request. Use 0 to disable history; blank resets to 50."
                    value={String(
                      timelineMaxEntries ?? DEFAULT_TIMELINE_MAX_ENTRIES,
                    )}
                    placeholder={String(DEFAULT_TIMELINE_MAX_ENTRIES)}
                    onCommit={(value) => {
                      const parsed = parseTimelineMaxEntries(value)
                      return "error" in parsed
                        ? parsed.error
                        : saveGeneral({ timelineMaxEntries: parsed.value })
                    }}
                  />
                </box>
                <box id="settings-active-environment">
                  <SettingsField
                    title="Active environment"
                    description="Used for variable substitution when sending requests."
                    {...row(3)}
                  >
                    <Select
                      {...selectProps(3)}
                      items={envNames.map((name) => ({
                        id: name,
                        label: name,
                      }))}
                      value={activeEnvName ?? undefined}
                      placeholder={
                        envNames.length === 0
                          ? "No environments"
                          : "Select environment"
                      }
                      interactive={envNames.length > 0}
                      onChange={onEnvironmentChange}
                    />
                  </SettingsField>
                </box>
                <box id="settings-cookies-enabled">
                  <SettingsField
                    title="Cookie jar"
                    description="Capture Set-Cookie responses and send them back to matching hosts. Toggle off to disable per collection."
                    active={focus === "settings-content" && contentIndex === 4}
                    onMouseDown={() => {
                      selectRow(4)
                      onCollectionSettingsChange({
                        cookies: { enabled: !cookiesEnabled },
                      })
                    }}
                  >
                    <Checkbox checked={cookiesEnabled} theme={theme} />
                  </SettingsField>
                </box>
                {(["setup", "teardown"] as const).map((stage, index) => (
                  <box key={stage} id={`settings-hook-${stage}`}>
                    <SettingsField
                      title={
                        stage === "setup" ? "Setup request" : "Teardown request"
                      }
                      description={
                        stage === "setup"
                          ? "Run before selected requests, once per data row."
                          : "Run after selected requests, including failures. Cancellation skips cleanup."
                      }
                      {...row(index + 5)}
                    >
                      <Select
                        {...selectProps(index + 5)}
                        items={[
                          { id: "", label: "None" },
                          ...hookRequests
                            .filter(
                              (request) =>
                                request.id !==
                                collectionHooks?.[
                                  stage === "setup" ? "teardown" : "setup"
                                ],
                            )
                            .map((request) => ({
                              id: request.id,
                              label: `${request.name} (${request.id})`,
                            })),
                        ]}
                        value={collectionHooks?.[stage] ?? ""}
                        placeholder="None"
                        onChange={(id) =>
                          onCollectionSettingsChange({
                            hooks: {
                              ...collectionHooks,
                              [stage]: id || undefined,
                            },
                          })
                        }
                      />
                    </SettingsField>
                  </box>
                ))}
              </>
            )}
            {message && section !== "keyboard" && (
              <text
                fg={message.kind === "success" ? theme.success : theme.error}
              >
                {message.text}
              </text>
            )}
          </box>
        </scrollbox>
      </Frame>
    </box>
  )
}

function ScopeButton({
  id,
  label,
  selected,
  disabled = false,
  onSelect,
}: {
  id: string
  label: string
  selected: boolean
  disabled?: boolean
  onSelect: () => void
}) {
  const theme = useTheme()
  const [hovered, setHovered] = useState(false)
  return (
    <box
      id={id}
      style={{
        flexDirection: "column",
        flexGrow: 1,
        flexBasis: 0,
        opacity: disabled ? 0.45 : 1,
      }}
      onMouseDown={(event) => {
        if (event.button !== MouseButton.LEFT || disabled) return
        onSelect()
        event.stopPropagation()
      }}
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
    >
      <box style={{ paddingLeft: 1, paddingRight: 1 }}>
        <text
          fg={selected ? theme.primary : hovered ? theme.text : theme.textMuted}
          wrapMode="none"
          truncate
        >
          {label}
        </text>
      </box>
      <box
        border={["bottom"]}
        borderColor={selected ? theme.primary : theme.borderSubtle}
      />
    </box>
  )
}

function SettingsSectionHeader({ description }: { description: string }) {
  const theme = useTheme()
  return (
    <text id="settings-section-header" fg={theme.textMuted} wrapMode="word">
      {description}
    </text>
  )
}

function KeyboardRows({
  names,
  selectedIndex,
  active,
  captureName,
  message,
  keybinds,
  onSelect,
}: {
  names: KeybindName[]
  selectedIndex: number
  active: boolean
  captureName: KeybindName | null
  message: { text: string; kind: "success" | "error" } | null
  keybinds: Keybinds
  onSelect: (index: number) => void
}) {
  const theme = useTheme()
  let previousCategory: KeybindCategory | null = null
  return (
    <box style={{ flexDirection: "column" }}>
      {names.map((name, index) => {
        const definition = Definitions[name]
        const showCategory = definition.category !== previousCategory
        previousCategory = definition.category
        const selected = active && index === selectedIndex
        const conflict = findKeybindConflict(name, keybinds[name], keybinds)
        return (
          <box
            key={name}
            id={`settings-key-${name}`}
            style={{
              flexDirection: "column",
              marginTop: showCategory && index > 0 ? 1 : 0,
            }}
          >
            {showCategory && (
              <text fg={theme.primary} attributes={TextAttributes.BOLD}>
                {definition.category}
              </text>
            )}
            <box
              id={`settings-key-${name}-row`}
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                backgroundColor: selected ? theme.backgroundElement : undefined,
                paddingLeft: 1,
                paddingRight: 1,
              }}
              onMouseDown={(event) => {
                if (event.button !== MouseButton.LEFT) return
                onSelect(index)
                event.stopPropagation()
              }}
            >
              <box
                style={{ flexDirection: "column", flexGrow: 1, minWidth: 0 }}
              >
                <text fg={selected ? theme.text : theme.textMuted}>
                  {definition.description}
                </text>
                {conflict && (
                  <text fg={theme.warning}>
                    Also used by {Definitions[conflict].description}
                  </text>
                )}
              </box>
              <text fg={theme.primary}>
                {captureName === name
                  ? "press keys…"
                  : `${displayKey(keybinds[name])}${keybinds[name] === definition.default ? "" : " · custom"}`}
              </text>
            </box>
            {captureName === name && message && (
              <text
                id="settings-key-message"
                fg={message.kind === "success" ? theme.success : theme.error}
                wrapMode="word"
              >
                {message.text}
              </text>
            )}
          </box>
        )
      })}
    </box>
  )
}
