import { useEffect, useRef, useState } from "react"
import { useKeymap } from "@opentui/keymap/react"
import type { Auth, Environment } from "../../schema"
import { defaultAuth } from "../../auth/defaults"
import { AuthEditor } from "../AuthEditor"
import {
  authFieldAtRow,
  authFieldValue,
  authRowCount,
  updateAuthField,
} from "../authRows"
import { useTheme } from "../theme"

export function CollectionAuth({
  auth,
  activeEnv,
  focused,
  onChange,
  onExit,
  onFocus,
  onTextInputFocusChange,
  onRowFocus,
}: {
  auth?: Auth
  activeEnv?: Environment | null
  onRowFocus?: (id: string) => void
  focused: boolean
  onChange: (auth: Auth | undefined) => boolean
  onExit: () => void
  onFocus: () => void
  onTextInputFocusChange?: (focused: boolean) => void
}) {
  const theme = useTheme()
  const keymap = useKeymap()
  const value = auth ?? { type: "none" }
  const [row, setRow] = useState(0)
  const [editing, setEditing] = useState(false)
  const [editValue, setEditValue] = useState("")
  // Mirrors editing so handlers in one event see a commit made earlier in it.
  const editingRef = useRef(editing)
  editingRef.current = editing
  const [selectOpen, setSelectOpen] = useState(false)
  const count = authRowCount(value)

  const save = (next: Auth) => onChange(next.type === "none" ? undefined : next)
  // Keep the editor open when the save is refused so the draft is not lost.
  const commit = () => {
    const definition = authFieldAtRow(value, row)
    // Only text rows take typed text; select and boolean rows save on change.
    if (
      (definition?.kind === "text" || definition?.kind === "parameters") &&
      !save(updateAuthField(value, definition.field, editValue))
    )
      return false
    editingRef.current = false
    setEditing(false)
    return true
  }
  // Apply the open text field before another field changes, so the second
  // save does not undo the first.
  const withDraft = (): Auth => {
    if (!editingRef.current) return value
    editingRef.current = false
    setEditing(false)
    const definition = authFieldAtRow(value, row)
    return definition?.kind === "text" || definition?.kind === "parameters"
      ? updateAuthField(value, definition.field, editValue)
      : value
  }
  const move = (next: number) => {
    if (next < 0 || next >= count) onExit()
    else setRow(next)
  }

  const rowFocus = useRef(onRowFocus)
  rowFocus.current = onRowFocus
  useEffect(() => {
    if (focused)
      rowFocus.current?.(`settings-auth-${row === 0 ? "field" : row}`)
  }, [focused, row])

  useEffect(() => {
    setRow((current) => Math.min(current, count - 1))
  }, [count])

  // Save the open field when focus leaves or the editor unmounts.
  const leave = useRef(() => {})
  leave.current = () => {
    if (editingRef.current) commit()
  }
  useEffect(() => {
    if (!focused) leave.current()
  }, [focused])
  useEffect(() => () => leave.current(), [])
  // Finish the open field before another row takes focus.
  const focusRow = (next: number) => {
    onFocus()
    if (next === row) return true
    if (editingRef.current && !commit()) return false
    setRow(next)
    return true
  }

  useEffect(() => {
    onTextInputFocusChange?.(focused && editing)
    return () => onTextInputFocusChange?.(false)
  }, [focused, editing, onTextInputFocusChange])

  useEffect(() => {
    if (!focused || selectOpen) return
    return keymap.intercept(
      "key",
      ({ event }) => {
        if (keymap.getData("app.overlay") !== "none") return
        if (editing) {
          if (event.name === "escape") {
            event.preventDefault()
            event.stopPropagation()
            setEditing(false)
          } else if (event.name === "return" && !event.shift) {
            event.preventDefault()
            event.stopPropagation()
            commit()
          } else if (event.name === "tab") {
            event.preventDefault()
            event.stopPropagation()
            if (commit()) move(row + (event.shift ? -1 : 1))
          }
          return
        }
        if (event.name === "escape") {
          event.preventDefault()
          event.stopPropagation()
          onExit()
          return
        }
        if (["up", "down", "home", "end"].includes(event.name)) {
          event.preventDefault()
          event.stopPropagation()
          setRow(
            event.name === "home"
              ? 0
              : event.name === "end"
                ? count - 1
                : Math.min(
                    count - 1,
                    Math.max(0, row + (event.name === "up" ? -1 : 1)),
                  ),
          )
          return
        }
        if (event.name === "tab") {
          event.preventDefault()
          event.stopPropagation()
          move(row + (event.shift ? -1 : 1))
          return
        }
        if ((event.name !== "return" && event.name !== "space") || event.ctrl)
          return
        const definition = authFieldAtRow(value, row)
        // The type row and select fields open through their Select.
        if (!definition || definition.kind === "select") return
        event.preventDefault()
        event.stopPropagation()
        if (definition.kind === "boolean") {
          save(
            updateAuthField(
              value,
              definition.field,
              authFieldValue(value, definition.field) !== "true",
            ),
          )
          return
        }
        setEditValue(authFieldValue(value, definition.field))
        setEditing(true)
      },
      { priority: 100 },
    )
  })

  return (
    <box style={{ flexDirection: "column", gap: 1 }}>
      <AuthEditor
        auth={value}
        editState={{
          mode: editing ? "editing" : "browsing",
          cursor: { field: "auth", row, addingRow: false },
          editingRow: row,
        }}
        inEdit={editing}
        browseActive={focused}
        editValue={editValue}
        setEditValue={setEditValue}
        theme={theme}
        activeEnv={activeEnv}
        idPrefix="settings-auth"
        onAuthTypeChange={(type) => {
          withDraft()
          save(defaultAuth(type))
        }}
        onApiKeyPlacementChange={(placement) =>
          save(updateAuthField(withDraft(), "placement", placement))
        }
        onAuthFieldChange={(_, field, next) =>
          save(updateAuthField(withDraft(), field, next))
        }
        onSelectOpenChange={setSelectOpen}
        onFocusRow={focusRow}
        onActivateRow={(next) => {
          if ((editing && next === row) || !focusRow(next)) return
          const definition = authFieldAtRow(value, next)
          if (
            definition &&
            (definition.kind === "text" || definition.kind === "parameters")
          ) {
            setEditValue(authFieldValue(value, definition.field))
            setEditing(true)
          }
        }}
      />
    </box>
  )
}
