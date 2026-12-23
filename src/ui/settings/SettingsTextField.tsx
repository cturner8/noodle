import type { TextareaRenderable } from "@opentui/core"
import { useKeymap } from "@opentui/keymap/react"
import {
  useContext,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
} from "react"
import { ScriptAuthoringContext } from "../editor/ScriptEditor"
import { useTheme } from "../theme"
import { VarInput } from "../VarInput"
import { SettingsField } from "./SettingsField"

export const SETTINGS_SECRET_MASK = "******"

// Settles the field being edited (only one can be) before an action that
// depends on it. commit returns false when the draft is invalid.
export const activeSettingsEdit: {
  commit: (() => boolean) | null
  discard: (() => void) | null
} = { commit: null, discard: null }

/**
 * Settings row that is browsed until Enter, Space, or a click starts an edit.
 * Enter, Tab, and leaving the field save the draft; Escape discards it.
 */
export function SettingsTextField({
  id,
  title,
  description,
  error,
  border,
  value = "",
  placeholder,
  active,
  secret = false,
  hasValue = value !== "",
  multiline = false,
  pathCompletion,
  onFocus,
  onCommit,
  onSubmit,
  onDraftChange,
  onEditingChange,
}: {
  id?: string
  title: string
  description?: string
  error?: string
  border?: boolean
  value?: string
  placeholder: string
  active: boolean
  secret?: boolean
  hasValue?: boolean
  multiline?: boolean
  pathCompletion?: ComponentProps<typeof VarInput>["pathCompletion"]
  onFocus: () => void
  /** Return false or an error message to keep the draft open. */
  onCommit: (value: string) => boolean | string | Promise<boolean>
  onSubmit?: (value: string) => void
  onDraftChange?: (value: string | null) => void
  onEditingChange?: (editing: boolean) => void
}) {
  const theme = useTheme()
  const keymap = useKeymap()
  // An overlay takes terminal focus; give it back when the overlay closes.
  const overlayActive = useContext(ScriptAuthoringContext)?.overlayActive
  const textareaRef = useRef<TextareaRenderable | null>(null)
  // null while browsing. The ref keeps handlers of one event in step.
  const [draft, setDraft] = useState<string | null>(null)
  const draftRef = useRef(draft)
  // A pending save can change `value` during an edit, so only a draft that
  // differs from where the edit began is a change.
  const startRef = useRef<string | null>(value)
  const rejectedRef = useRef(false)
  const saveRef = useRef(0)
  const [commitError, setCommitError] = useState<string>()
  const editing = active && draft !== null

  const change = (next: string | null) => {
    draftRef.current = next
    setDraft(next)
    onDraftChange?.(next)
  }
  const begin = () => {
    onFocus()
    if (draftRef.current !== null) return
    setCommitError(undefined)
    startRef.current = value
    change(value)
  }
  const commit = (): boolean => {
    const next = draftRef.current
    if (next === null) return true
    if (next !== startRef.current) {
      const result = onCommit(next)
      rejectedRef.current = typeof result === "string"
      if (typeof result === "string" || result === false) {
        setCommitError(result || undefined)
        return false
      }
      if (result !== true) {
        const save = ++saveRef.current
        const failed = (message: string) => {
          if (saveRef.current !== save) return
          // A field reopened on the unsaved value must still be able to save it.
          if (startRef.current === next) startRef.current = null
          setCommitError((current) => current ?? message)
        }
        void result.then(
          (saved) => {
            if (!saved) failed("Could not save")
          },
          (reason) =>
            failed(reason instanceof Error ? reason.message : String(reason)),
        )
      }
    }
    setCommitError(undefined)
    change(null)
    return true
  }
  const discard = () => {
    setCommitError(undefined)
    change(null)
  }
  const commitRef = useRef(commit)
  commitRef.current = commit
  const editingChangeRef = useRef(onEditingChange)
  editingChangeRef.current = onEditingChange

  useEffect(() => {
    // A rejected draft waits on the row, with its error, to be corrected.
    if (!active && !commitRef.current() && !rejectedRef.current) change(null)
  }, [active])
  useEffect(() => () => void commitRef.current(), [])

  useEffect(() => {
    if (!editing) return
    // Start at the end, as single-line inputs do.
    textareaRef.current?.gotoBufferEnd()
    const commitCurrent = () => commitRef.current()
    activeSettingsEdit.commit = commitCurrent
    activeSettingsEdit.discard = discard
    editingChangeRef.current?.(true)
    return () => {
      if (activeSettingsEdit.commit === commitCurrent) {
        activeSettingsEdit.commit = null
        activeSettingsEdit.discard = null
      }
      editingChangeRef.current?.(false)
    }
  }, [editing])

  useEffect(() => {
    if (!active) return
    return keymap.intercept(
      "key",
      ({ event }) => {
        if (keymap.getData("app.overlay") !== "none") return
        const enter = event.name === "return" && !event.ctrl
        if (!editing) {
          if (!enter && event.name !== "space") return
          begin()
        } else if (event.name === "escape") {
          discard()
        } else if (enter) {
          const next = draftRef.current ?? ""
          if (multiline) textareaRef.current?.insertText("\n")
          else if (commit()) onSubmit?.(next)
        } else if (event.name !== "tab" || commit()) {
          // The parent moves to the next row after Tab saves this one.
          return
        }
        event.preventDefault()
        event.stopPropagation()
      },
      { priority: 120 },
    )
  })

  const inputColors = {
    textColor: theme.text,
    cursorColor: theme.primary,
    placeholderColor: theme.textMuted,
  }
  const filled = draft === null ? hasValue : draft !== ""
  const display = secret
    ? filled
      ? SETTINGS_SECRET_MASK
      : ""
    : (draft ?? value)
  const inputId = id && `${id}-input`

  return (
    <SettingsField
      id={id}
      title={title}
      description={description}
      error={commitError ?? error}
      border={border}
      active={active}
      stacked={multiline}
      onMouseDown={begin}
    >
      {multiline ? (
        <box
          style={{
            flexGrow: 1,
            minWidth: 0,
            height: 4,
            paddingLeft: 1,
            paddingRight: 1,
            backgroundColor: active
              ? theme.borderSubtle
              : theme.backgroundElement,
          }}
        >
          {editing ? (
            <textarea
              id={inputId}
              ref={textareaRef}
              initialValue={value}
              placeholder={placeholder}
              onContentChange={() =>
                textareaRef.current && change(textareaRef.current.plainText)
              }
              focused={!overlayActive}
              height={4}
              backgroundColor="transparent"
              focusedBackgroundColor="transparent"
              {...inputColors}
            />
          ) : (
            <text fg={display ? theme.text : theme.textMuted} wrapMode="word">
              {display || placeholder}
            </text>
          )}
        </box>
      ) : editing && pathCompletion ? (
        <VarInput
          id={inputId}
          value={draft}
          env={null}
          variableAware={false}
          isEditing
          isFocused={!overlayActive}
          onChange={change}
          pathCompletion={pathCompletion}
          placeholder={placeholder}
          backgroundColor="transparent"
          focusedBackgroundColor="transparent"
          paddingX={0}
          style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0 }}
        />
      ) : editing ? (
        <input
          id={inputId}
          value={draft}
          placeholder={placeholder}
          focused={!overlayActive}
          onInput={change}
          backgroundColor="transparent"
          focusedBackgroundColor="transparent"
          {...inputColors}
          paddingX={0}
          style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0 }}
        />
      ) : (
        <text
          fg={display ? theme.text : theme.textMuted}
          wrapMode="none"
          truncate
          style={{ flexGrow: 1, flexShrink: 1, minWidth: 0 }}
        >
          {display || placeholder}
        </text>
      )}
    </SettingsField>
  )
}
