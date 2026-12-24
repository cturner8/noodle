import { useKeymap } from "@opentui/keymap/react"
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import type {
  AppProxySettings,
  CollectionProxySettings,
  ProxyCredentials,
} from "../../schema"
import {
  buildStructuredProxyTemplate,
  normalizeBypass,
  parseStructuredProxyTemplate,
  validateProxyTemplate,
  type StructuredProxyFields,
} from "../../proxy"
import { Checkbox } from "../Checkbox"
import { Select, type SelectItem } from "../Select"
import { ScriptAuthoringContext } from "../editor/ScriptEditor"
import { useTheme } from "../theme"
import { SettingsField } from "./SettingsField"
import { activeSettingsEdit, SettingsTextField } from "./SettingsTextField"

type EditorMode = "fields" | "advanced"
type ProxyMode = "system" | "inherit" | "custom" | "off"
type Field =
  | "mode"
  | "editor"
  | "protocol"
  | "hostname"
  | "port"
  | "auth"
  | "username"
  | "password"
  | "proxy-url"
  | "bypass"

interface FormValues {
  mode: ProxyMode
  editor: EditorMode
  fields: StructuredProxyFields
  auth: boolean
  url: string
  bypass: string
}

function proxyErrorField(
  message: string | null,
  editor: EditorMode,
): Field | null {
  if (!message) return null
  if (message.startsWith("Proxy hostname")) return "hostname"
  if (message.startsWith("Proxy port")) return "port"
  if (message.startsWith("Username")) return "username"
  if (message.startsWith("Password")) return "password"
  if (message.startsWith("This URL needs Advanced mode")) return "editor"
  if (message.startsWith("Proxy URL")) {
    return editor === "advanced" ? "proxy-url" : "hostname"
  }
  return null
}

const EMPTY_FIELDS: StructuredProxyFields = {
  protocol: "http",
  hostname: "",
  port: "",
}

function valuesFor(
  proxy: AppProxySettings | CollectionProxySettings | undefined,
  fallback: "system" | "inherit",
): FormValues {
  if (!proxy || proxy.mode === "system" || proxy.mode === "inherit") {
    return {
      mode: fallback,
      editor: "fields",
      fields: EMPTY_FIELDS,
      auth: false,
      url: "",
      bypass: "",
    }
  }
  if (proxy.mode === "off") {
    return {
      mode: "off",
      editor: "fields",
      fields: EMPTY_FIELDS,
      auth: false,
      url: "",
      bypass: "",
    }
  }
  const fields = parseStructuredProxyTemplate(proxy.url)
  return {
    mode: "custom",
    editor: fields ? "fields" : "advanced",
    fields: fields ?? EMPTY_FIELDS,
    auth: proxy.auth === true,
    url: proxy.url,
    bypass: (proxy.bypass ?? []).join(", "),
  }
}

/** Credential saves in order. Owned outside the form, which can remount. */
export interface ProxyCredentialQueue {
  chain: Promise<void>
  pending: number
  saved: ProxyCredentials
}

export const createProxyCredentialQueue = (): ProxyCredentialQueue => ({
  chain: Promise.resolve(),
  pending: 0,
  saved: {},
})

export function ProxySettingsForm({
  scope,
  proxy,
  credentials = {},
  credentialQueue,
  focused,
  noProxy = false,
  onChange,
  onCredentialsChange = async () => false,
  onAuthDisable = async () => false,
  onExit,
  onFocus,
  onFieldFocus,
  onEditingChange,
}: {
  scope: "app" | "collection"
  proxy?: AppProxySettings | CollectionProxySettings
  credentials?: ProxyCredentials
  credentialQueue?: ProxyCredentialQueue
  focused: boolean
  noProxy?: boolean
  onChange: (proxy: AppProxySettings | CollectionProxySettings) => boolean
  onCredentialsChange?: (credentials: ProxyCredentials) => Promise<boolean>
  onAuthDisable?: () => Promise<boolean>
  onExit?: () => void
  onFocus?: () => void
  onFieldFocus?: (field: Field) => void
  onEditingChange?: (editing: boolean) => void
}) {
  const theme = useTheme()
  const keymap = useKeymap()
  const fallback = scope === "app" ? "system" : "inherit"
  const [values, setValues] = useState(() => valuesFor(proxy, fallback))
  const valuesRef = useRef(values)
  valuesRef.current = values
  const [field, setField] = useState<Field>("mode")
  const [error, setError] = useState<string | null>(null)
  const [usernameDraft, setUsernameDraft] = useState<string | null>(null)
  // Shown until the vault save finishes and `credentials` catches up.
  const [savingUsername, setSavingUsername] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [selectOpen, setSelectOpen] = useState(false)
  const lastPublishedRef = useRef<string | null>(null)
  const [ownQueue] = useState(createProxyCredentialQueue)
  const queue = credentialQueue ?? ownQueue
  const disablingAuthRef = useRef(false)
  const proxyFingerprint = `${scope}:${JSON.stringify(proxy)}`
  const proxyRef = useRef(proxy)
  proxyRef.current = proxy
  const credentialFingerprint = JSON.stringify(credentials)

  useEffect(() => {
    if (queue.pending === 0) {
      queue.saved = credentials
    }
  }, [credentialFingerprint, credentials, queue])

  useEffect(() => {
    if (lastPublishedRef.current === proxyFingerprint) return
    const next = valuesFor(proxyRef.current, fallback)
    valuesRef.current = next
    setValues(next)
    setError(null)
  }, [fallback, proxyFingerprint])

  const focusOrder = useMemo<Field[]>(
    () =>
      values.mode !== "custom"
        ? ["mode"]
        : values.editor === "advanced"
          ? [
              "mode",
              "editor",
              "proxy-url",
              "bypass",
              "auth",
              ...(values.auth ? (["username", "password"] as const) : []),
            ]
          : [
              "mode",
              "editor",
              "protocol",
              "hostname",
              "port",
              "bypass",
              "auth",
              ...(values.auth ? (["username", "password"] as const) : []),
            ],
    [values],
  )

  const publish = useCallback(
    // Returns false when saving failed, or the validation error.
    (next: FormValues): boolean | string => {
      if (next.mode !== "custom") {
        setError(null)
        const output = { mode: next.mode } as
          | AppProxySettings
          | CollectionProxySettings
        if (!onChange(output)) return false
        lastPublishedRef.current = `${scope}:${JSON.stringify(output)}`
        return true
      }
      let url = next.url.trim()
      if (next.editor === "fields") {
        const result = buildStructuredProxyTemplate(next.fields)
        if ("error" in result) {
          setError(result.error)
          return result.error
        }
        url = result.url
      } else {
        const validationError = validateProxyTemplate(url)
        if (validationError) {
          setError(validationError)
          return validationError
        }
      }
      setError(null)
      const bypass = normalizeBypass(next.bypass.split(","))
      const persistedAuth =
        proxyRef.current?.mode === "custom" && proxyRef.current.auth === true
      const output: AppProxySettings | CollectionProxySettings = {
        mode: "custom",
        url,
        ...(bypass.length > 0 ? { bypass } : {}),
        ...(next.auth && (persistedAuth || credentials.username)
          ? { auth: true }
          : {}),
      }
      if (!onChange(output)) return false
      lastPublishedRef.current = `${scope}:${JSON.stringify(output)}`
      return true
    },
    [credentials.username, onChange, scope],
  )

  const update = useCallback(
    (
      patch: Partial<FormValues>,
      persist = true,
      field?: Field,
    ): boolean | string => {
      const current = valuesRef.current
      const next = { ...current, ...patch }
      valuesRef.current = next
      setValues(next)
      let result = persist ? publish(next) : true
      if (field === "port" && typeof result === "string") {
        // A missing hostname is reported first, so check the port on its own.
        const port = buildStructuredProxyTemplate({
          ...next.fields,
          hostname: "localhost",
        })
        if ("error" in port) result = port.error
      }
      // An error in another field must not block this one.
      const rejected =
        typeof result === "string" &&
        proxyErrorField(result, next.editor) === field
      if (result !== false && !rejected) return true
      if (rejected) setError(error)
      valuesRef.current = current
      setValues(current)
      return result
    },
    [error, publish],
  )

  const updateFields = (patch: Partial<StructuredProxyFields>, field?: Field) =>
    update({ fields: { ...valuesRef.current.fields, ...patch } }, true, field)

  const saveCredentials = useCallback(
    (patch: Partial<ProxyCredentials>) => {
      queue.pending++
      const pending = queue.chain.then(async () => {
        const next = { ...queue.saved, ...patch }
        const saved = await onCredentialsChange(next)
        if (saved) queue.saved = next
        return saved
      })
      queue.chain = pending.then(
        () => {},
        () => {},
      )
      void pending.then(
        () => queue.pending--,
        () => queue.pending--,
      )
      return pending
    },
    [onCredentialsChange, queue],
  )

  const disableAuth = useCallback(async () => {
    if (disablingAuthRef.current) return false
    disablingAuthRef.current = true
    const current = valuesRef.current
    const disabled = {
      ...current,
      auth: false,
    }
    valuesRef.current = disabled
    setValues(disabled)
    setUsernameDraft(null)
    setError(null)
    try {
      const stored = proxyRef.current
      if (
        queue.pending === 0 &&
        (stored?.mode !== "custom" || stored.auth !== true)
      ) {
        return true
      }
      await queue.chain
      const saved = await onAuthDisable()
      if (saved) {
        queue.saved = {}
        return true
      }
      const latest = valuesRef.current
      const restored = {
        ...latest,
        auth: true,
      }
      valuesRef.current = restored
      setValues(restored)
      setError("Could not disable proxy authentication")
      return false
    } catch (error) {
      const latest = valuesRef.current
      const restored = {
        ...latest,
        auth: true,
      }
      valuesRef.current = restored
      setValues(restored)
      setError(error instanceof Error ? error.message : String(error))
      return false
    } finally {
      disablingAuthRef.current = false
    }
  }, [onAuthDisable, queue])

  const switchEditor = useCallback(
    (editor: EditorMode) => {
      if (editor === values.editor) return
      if (editor === "fields") {
        const fields = parseStructuredProxyTemplate(values.url)
        if (!fields) {
          if (values.url.trim()) {
            setError(
              "This URL needs Advanced mode. The fields editor supports an HTTP(S) host, optional port, and optional credentials.",
            )
            return
          }
          update({ editor }, false)
          setError(null)
        } else {
          update({
            editor,
            fields,
          })
        }
      } else {
        const result = buildStructuredProxyTemplate(values.fields)
        if ("error" in result) {
          update({ editor }, false)
          setError(null)
          return
        }
        update({ editor, url: result.url })
      }
      setField("editor")
    },
    [update, values],
  )

  useEffect(() => {
    if (!focused || selectOpen) return
    const dispose = keymap.intercept(
      "key",
      (ctx) => {
        if (keymap.getData("app.overlay") !== "none") return
        if (editing && ctx.event.name !== "tab") return
        if (["up", "down", "home", "end"].includes(ctx.event.name)) {
          ctx.event.preventDefault()
          ctx.event.stopPropagation()
          const index = focusOrder.indexOf(field)
          const next =
            ctx.event.name === "home"
              ? 0
              : ctx.event.name === "end"
                ? focusOrder.length - 1
                : Math.min(
                    focusOrder.length - 1,
                    Math.max(0, index + (ctx.event.name === "up" ? -1 : 1)),
                  )
          setField(focusOrder[next]!)
        } else if (ctx.event.name === "tab") {
          ctx.event.preventDefault()
          ctx.event.stopPropagation()
          const index = focusOrder.indexOf(field)
          const direction = ctx.event.shift ? -1 : 1
          const next = index + direction
          if (next < 0 || next >= focusOrder.length) onExit?.()
          else setField(focusOrder[next]!)
        } else if (
          (ctx.event.name === "space" || ctx.event.name === "return") &&
          field === "auth"
        ) {
          ctx.event.preventDefault()
          ctx.event.stopPropagation()
          if (values.auth) {
            void disableAuth()
          } else {
            update({ auth: true }, Boolean(credentials.username))
          }
        }
      },
      { priority: 100 },
    )
    return dispose
  }, [
    field,
    editing,
    focusOrder,
    focused,
    keymap,
    onExit,
    disableAuth,
    selectOpen,
    update,
    credentials.username,
    values.auth,
  ])

  useEffect(() => {
    if (focused) onFieldFocus?.(field)
  }, [field, focused, onFieldFocus])

  const selectField = (next: Field) => {
    setField(next)
    onFocus?.()
  }
  const textField = (name: Field) => ({
    id: `settings-proxy-${name}`,
    active: focused && field === name,
    error: fieldError(name),
    onFocus: () => selectField(name),
    onEditingChange: (next: boolean) => {
      setEditing(next)
      onEditingChange?.(next)
    },
  })

  const modeItems: SelectItem[] =
    scope === "app"
      ? [
          { id: "system", label: "Use system proxy" },
          { id: "custom", label: "Custom proxy" },
          { id: "off", label: "Off (direct connections)" },
        ]
      : [
          { id: "inherit", label: "Inherit app default" },
          { id: "custom", label: "Custom proxy" },
          { id: "off", label: "Off (direct connections)" },
        ]

  useEffect(() => {
    setUsernameDraft(null)
  }, [credentials.username, proxyFingerprint])
  const credentialDescription =
    "Credentials are stored securely and are revealed only while editing."
  const advancedCredentialDescription =
    "Enter only the proxy URL here. Configure credentials with the secret fields below."

  const displayedError =
    values.auth && !(usernameDraft ?? savingUsername ?? credentials.username)
      ? "Username is required when proxy authentication is enabled"
      : error
  const errorField = proxyErrorField(displayedError, values.editor)
  const fieldError = (target: Field) =>
    errorField === target ? (displayedError ?? undefined) : undefined

  return (
    <box style={{ flexDirection: "column", gap: 1 }}>
      {noProxy && (
        <text fg={theme.warning}>
          Proxy use is disabled for this session by --noproxy. Saved changes
          apply next time.
        </text>
      )}
      <SelectField
        id="settings-proxy-mode"
        label="Mode"
        hint={
          scope === "app"
            ? "Choose the system proxy, a custom proxy, or direct connections."
            : "Inherit the app proxy, configure a custom proxy, or use direct connections."
        }
        items={modeItems}
        value={values.mode}
        focused={focused && field === "mode"}
        onOpenChange={setSelectOpen}
        onActivate={() => selectField("mode")}
        onChange={(mode) => {
          const nextMode = mode as ProxyMode
          if (
            values.mode === "custom" &&
            nextMode !== "custom" &&
            values.auth
          ) {
            void disableAuth().then((saved) => {
              if (saved) update({ mode: nextMode })
            })
          } else update({ mode: nextMode })
        }}
      />
      {values.mode === "custom" && (
        <>
          <SelectField
            id="settings-proxy-editor"
            label="Editor"
            hint="Use structured fields or enter the complete proxy URL."
            items={[
              { id: "fields", label: "Fields" },
              { id: "advanced", label: "Advanced URL" },
            ]}
            value={values.editor}
            focused={focused && field === "editor"}
            error={fieldError("editor")}
            onOpenChange={setSelectOpen}
            onActivate={() => selectField("editor")}
            onChange={(value) => switchEditor(value as EditorMode)}
          />
          {values.editor === "fields" ? (
            <>
              <SelectField
                id="settings-proxy-protocol"
                label="Protocol"
                hint="Protocol used to connect to the proxy server."
                items={[
                  { id: "http", label: "HTTP" },
                  { id: "https", label: "HTTPS" },
                ]}
                value={values.fields.protocol}
                focused={focused && field === "protocol"}
                error={fieldError("protocol")}
                onOpenChange={setSelectOpen}
                onActivate={() => selectField("protocol")}
                onChange={(protocol) =>
                  updateFields({ protocol: protocol as "http" | "https" })
                }
              />
              <SettingsTextField
                {...textField("hostname")}
                title="Hostname"
                value={values.fields.hostname}
                placeholder="proxy.example or ::1"
                description="Hostname or IP address of the proxy server."
                onCommit={(hostname) => updateFields({ hostname }, "hostname")}
              />
              <SettingsTextField
                {...textField("port")}
                title="Port (optional)"
                value={values.fields.port}
                placeholder="8080"
                description="Uses the protocol default when empty."
                onCommit={(port) => updateFields({ port }, "port")}
              />
            </>
          ) : (
            <SettingsTextField
              {...textField("proxy-url")}
              title="Proxy URL"
              value={values.url}
              placeholder="http://proxy.example:8080"
              description={advancedCredentialDescription}
              onCommit={(url) => update({ url }, true, "proxy-url")}
            />
          )}
          <SettingsTextField
            {...textField("bypass")}
            title="Bypass hosts (optional)"
            value={values.bypass}
            placeholder="localhost, .internal.example, api.example:8443"
            description="Comma-separated; supports *, hosts, .domains, IPs, and ports."
            onCommit={(bypass) => update({ bypass })}
          />
          <>
            <SettingsField
              id="settings-proxy-auth"
              title="Proxy authentication (optional)"
              description={credentialDescription}
              active={focused && field === "auth"}
              onMouseDown={() => {
                selectField("auth")
                if (values.auth) {
                  if (field === "username" || field === "password")
                    activeSettingsEdit.discard?.()
                  void disableAuth()
                } else {
                  update({ auth: true }, Boolean(credentials.username))
                }
              }}
            >
              <Checkbox checked={values.auth} theme={theme} />
            </SettingsField>
            {values.auth && (
              <>
                <SettingsTextField
                  {...textField("username")}
                  title="Username"
                  secret
                  value={savingUsername ?? credentials.username}
                  placeholder="username"
                  description="Required when proxy authentication is enabled."
                  onDraftChange={setUsernameDraft}
                  onCommit={(username) => {
                    if (!username)
                      return "Username is required when proxy authentication is enabled"
                    setSavingUsername(username)
                    return saveCredentials({ username }).finally(() =>
                      setSavingUsername((current) =>
                        current === username ? null : current,
                      ),
                    )
                  }}
                />
                <SettingsTextField
                  {...textField("password")}
                  title="Password (optional)"
                  secret
                  value={credentials.password}
                  placeholder="password"
                  description="Clear the field to delete the stored password."
                  onCommit={(password) =>
                    saveCredentials({ password: password || undefined })
                  }
                />
              </>
            )}
          </>
        </>
      )}
      {displayedError && !errorField && (
        <text fg={theme.error}>{displayedError}</text>
      )}
    </box>
  )
}

function SelectField({
  id,
  label,
  items,
  value,
  focused,
  hint,
  error,
  onOpenChange,
  onActivate,
  onChange,
}: {
  id: string
  label: string
  items: SelectItem[]
  value: string
  focused: boolean
  hint?: string
  error?: string
  onOpenChange: (open: boolean) => void
  onActivate: () => void
  onChange: (value: string) => void
}) {
  const overlayActive = useContext(ScriptAuthoringContext)?.overlayActive
  return (
    <SettingsField
      id={id}
      title={label}
      description={hint}
      error={error}
      active={focused}
      onMouseDown={onActivate}
    >
      <Select
        items={items}
        value={value}
        fitContent
        onChange={onChange}
        focused={focused}
        onOpenChange={onOpenChange}
        onActivate={onActivate}
        triggerPriority={110}
        interactive={!overlayActive}
      />
    </SettingsField>
  )
}
