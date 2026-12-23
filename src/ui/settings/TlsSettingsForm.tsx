import { MouseButton } from "@opentui/core"
import { useKeymap } from "@opentui/keymap/react"
import { useCallback, useEffect, useState } from "react"
import type {
  ClientCertificateProfile,
  CollectionTlsSettings,
} from "../../schema"
import { isValidTlsHost } from "../../tls"
import { Checkbox } from "../Checkbox"
import { LeftBar } from "../borders"
import { useTheme } from "../theme"
import { SettingsField } from "./SettingsField"
import { activeSettingsEdit, SettingsTextField } from "./SettingsTextField"

const PROFILE_FIELD_COUNT = 7
const ADD_PROFILE_FIELD = 2
const PROFILE_START_FIELD = 3

export function TlsSettingsForm({
  settings,
  passphrases = {},
  focused,
  insecure,
  collectionDir,
  onChange,
  onPassphraseChange,
  onRemoveProfile = async () => false,
  onExit,
  onFocus,
  onFieldFocus,
  onEditingChange,
}: {
  settings?: CollectionTlsSettings
  passphrases?: Record<string, string>
  focused: boolean
  insecure: boolean
  collectionDir: string
  onChange: (settings: CollectionTlsSettings) => boolean
  onPassphraseChange?: (index: number, value: string) => Promise<boolean>
  onRemoveProfile?: (index: number) => Promise<boolean>
  onExit: () => void
  onFocus?: () => void
  onFieldFocus?: (id: string) => void
  onEditingChange?: (editing: boolean) => void
}) {
  const theme = useTheme()
  const keymap = useKeymap()
  const profiles = settings?.clientCertificates ?? []
  const [field, setField] = useState(0)
  const [editing, setEditing] = useState(false)
  // Each row keeps its key when an earlier one is removed, so a rejected draft
  // stays with its certificate.
  const [removedKeys, setRemovedKeys] = useState<number[]>([])
  const rowKeys: number[] = []
  for (let key = 0; rowKeys.length < profiles.length; key++) {
    if (!removedKeys.includes(key)) rowKeys.push(key)
  }
  const fieldCount =
    profiles.length === 0
      ? ADD_PROFILE_FIELD + 1
      : PROFILE_START_FIELD + profiles.length * PROFILE_FIELD_COUNT + 1

  useEffect(() => {
    setField((current) => Math.min(current, fieldCount - 1))
  }, [fieldCount])

  useEffect(() => {
    if (focused) onFieldFocus?.(tlsFieldId(field, fieldCount))
  }, [field, fieldCount, focused, onFieldFocus])

  const selectField = (next: number) => {
    setField(next)
    onFocus?.()
  }
  const textField = (index: number) => ({
    id: tlsFieldId(index, fieldCount),
    active: focused && field === index,
    onFocus: () => selectField(index),
    onEditingChange: (next: boolean) => {
      setEditing(next)
      onEditingChange?.(next)
    },
  })

  const save = useCallback(
    (patch: Partial<CollectionTlsSettings>) =>
      onChange({ ...(settings ?? {}), ...patch }),
    [onChange, settings],
  )

  const updateProfile = useCallback(
    (index: number, patch: Partial<ClientCertificateProfile>) => {
      const next = profiles.map((profile, current) =>
        current === index ? { ...profile, ...patch } : profile,
      )
      const candidate = next[index]
      if (
        candidate?.enabled !== false &&
        (!isValidTlsHost(candidate?.host ?? "") ||
          !candidate.certFile.trim() ||
          !candidate.keyFile.trim())
      ) {
        next[index] = { ...candidate, enabled: false }
      }
      return save({ clientCertificates: next })
    },
    [profiles, save],
  )

  const addProfile = useCallback(() => {
    const next = [
      ...profiles,
      { host: "", certFile: "", keyFile: "", enabled: false },
    ]
    if (save({ clientCertificates: next })) {
      setField(profiles.length === 0 ? PROFILE_START_FIELD : fieldCount - 1)
    }
  }, [fieldCount, profiles, save])

  const removeProfile = useCallback(
    (index: number) => {
      // Rows shift after a removal, so settle an open draft first.
      const editedProfile = Math.floor(
        (field - PROFILE_START_FIELD) / PROFILE_FIELD_COUNT,
      )
      if (editedProfile === index || activeSettingsEdit.commit?.() === false) {
        activeSettingsEdit.discard?.()
      }
      const key = rowKeys[index]!
      setRemovedKeys((keys) => [...keys, key])
      void onRemoveProfile(index).then((removed) => {
        if (!removed) setRemovedKeys((keys) => keys.filter((k) => k !== key))
      })
    },
    [field, onRemoveProfile, rowKeys],
  )

  useEffect(() => {
    if (!focused) return
    const dispose = keymap.intercept(
      "key",
      (ctx) => {
        if (keymap.getData("app.overlay") !== "none") return
        const event = ctx.event
        if (editing && event.name !== "tab") return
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
                    Math.max(0, field + (event.name === "up" ? -1 : 1)),
                  )
          setField(next)
          return
        }
        if (event.name === "tab") {
          event.preventDefault()
          event.stopPropagation()
          const next = field + (event.shift ? -1 : 1)
          if (next < 0 || next >= fieldCount) onExit()
          else setField(next)
          return
        }
        if (event.name !== "return" && event.name !== "space") return
        if (field === 0) {
          event.preventDefault()
          event.stopPropagation()
          save({ verify: !(settings?.verify ?? true) })
          return
        }
        if (
          field === ADD_PROFILE_FIELD ||
          (profiles.length > 0 && field === fieldCount - 1)
        ) {
          event.preventDefault()
          event.stopPropagation()
          addProfile()
          return
        }
        if (field < PROFILE_START_FIELD) return
        const profileIndex = Math.floor(
          (field - PROFILE_START_FIELD) / PROFILE_FIELD_COUNT,
        )
        const offset = (field - PROFILE_START_FIELD) % PROFILE_FIELD_COUNT
        const profile = profiles[profileIndex]
        if (!profile) return
        if (offset === 0) {
          event.preventDefault()
          event.stopPropagation()
          const complete =
            isValidTlsHost(profile.host) &&
            profile.certFile.trim() &&
            profile.keyFile.trim()
          if (complete || profile.enabled !== false) {
            updateProfile(profileIndex, {
              enabled: !(profile.enabled !== false),
            })
          }
        } else if (offset === 6) {
          event.preventDefault()
          event.stopPropagation()
          removeProfile(profileIndex)
        }
      },
      { priority: 100 },
    )
    return dispose
  }, [
    addProfile,
    editing,
    field,
    fieldCount,
    focused,
    keymap,
    onExit,
    profiles,
    removeProfile,
    save,
    settings?.verify,
    updateProfile,
  ])

  return (
    <box style={{ flexDirection: "column", gap: 1 }}>
      {insecure && (
        <text fg={theme.warning} wrapMode="word">
          TLS verification is disabled for this session by --insecure. Saved
          settings still apply next time.
        </text>
      )}
      <SettingsField
        id="settings-tls-verify"
        title="Verify TLS certificates"
        description="Reject servers whose certificate or hostname cannot be verified."
        active={focused && field === 0}
        onMouseDown={() => {
          selectField(0)
          save({ verify: !(settings?.verify ?? true) })
        }}
      >
        <Checkbox checked={settings?.verify ?? true} theme={theme} />
      </SettingsField>
      <SettingsTextField
        {...textField(1)}
        title="CA bundle (optional)"
        description="PEM bundle that replaces the default trusted roots. Relative paths resolve from the collection."
        value={settings?.caBundle}
        pathCompletion={{ kind: "file", relativeRoot: collectionDir }}
        placeholder="./certs/internal-roots.pem"
        onCommit={(value) => save({ caBundle: value || undefined })}
      />

      <box style={{ flexDirection: "column", gap: 0 }}>
        <text fg={theme.text} attributes={1}>
          Client certificates ({profiles.length})
        </text>
        <text fg={theme.textMuted} wrapMode="word">
          Add a certificate and private-key pair per host and port; the first
          enabled match wins.
        </text>
      </box>
      <AddCertificateButton
        id="settings-tls-add-top"
        active={focused && field === ADD_PROFILE_FIELD}
        onClick={() => {
          selectField(ADD_PROFILE_FIELD)
          addProfile()
        }}
      />
      {profiles.map((profile, index) => {
        const base = PROFILE_START_FIELD + index * PROFILE_FIELD_COUNT
        const complete = Boolean(
          isValidTlsHost(profile.host) &&
          profile.certFile.trim() &&
          profile.keyFile.trim(),
        )
        return (
          <box
            key={rowKeys[index]}
            id={`settings-tls-profile-${index}`}
            border={[...LeftBar.border]}
            customBorderChars={LeftBar.customBorderChars}
            borderColor={
              focused && field >= base && field <= base + 6
                ? theme.primary
                : theme.borderSubtle
            }
            style={{
              flexDirection: "column",
              gap: 0,
              marginLeft: 2,
              minWidth: 0,
            }}
          >
            <SettingsField
              title={`Certificate ${index + 1}`}
              description={
                complete
                  ? "Exact host and port match; the first enabled certificate wins."
                  : "Enter a bare host and complete the fields below to enable this certificate."
              }
              border={false}
              active={focused && field === base}
              id={tlsFieldId(base, fieldCount)}
              onMouseDown={() => {
                selectField(base)
                if (complete || profile.enabled !== false) {
                  updateProfile(index, { enabled: profile.enabled === false })
                }
              }}
            >
              <Checkbox checked={profile.enabled !== false} theme={theme} />
              <text
                fg={profile.enabled !== false ? theme.success : theme.textMuted}
              >
                {profile.enabled !== false ? " enabled" : " disabled"}
              </text>
            </SettingsField>
            <SettingsTextField
              {...textField(base + 1)}
              title="Host"
              description="Required. Bare hostname matched exactly for this certificate."
              border={false}
              value={profile.host}
              placeholder="api.internal.example"
              onCommit={(host) => updateProfile(index, { host })}
            />
            <SettingsTextField
              {...textField(base + 2)}
              title="Port (optional)"
              description="Port matched with the host; blank uses 443."
              border={false}
              value={profile.port === undefined ? "" : String(profile.port)}
              placeholder="443"
              onCommit={(value) => {
                if (value === "")
                  return updateProfile(index, { port: undefined })
                const port = /^\d+$/.test(value) ? Number(value) : 0
                return port >= 1 && port <= 65535
                  ? updateProfile(index, { port })
                  : "Port must be a number from 1 to 65535."
              }}
            />
            <SettingsTextField
              {...textField(base + 3)}
              title="Certificate chain"
              description="Required. PEM certificate chain used for client authentication."
              border={false}
              value={profile.certFile}
              pathCompletion={{ kind: "file", relativeRoot: collectionDir }}
              placeholder="./certs/client-chain.pem"
              onCommit={(certFile) => updateProfile(index, { certFile })}
            />
            <SettingsTextField
              {...textField(base + 4)}
              title="Private key"
              description="Required. Private key paired with the certificate chain."
              border={false}
              value={profile.keyFile}
              pathCompletion={{ kind: "file", relativeRoot: collectionDir }}
              placeholder="./certs/client-key.pem"
              onCommit={(keyFile) => updateProfile(index, { keyFile })}
            />
            <SettingsTextField
              {...textField(base + 5)}
              title="Passphrase (optional)"
              description="Stored securely and revealed only while editing."
              border={false}
              secret
              value={
                profile.secretId ? passphrases[profile.secretId] : undefined
              }
              hasValue={Boolean(profile.secretId)}
              placeholder="passphrase"
              onCommit={(passphrase) =>
                onPassphraseChange?.(index, passphrase) ?? false
              }
            />
            <RemoveCertificateButton
              id={`settings-tls-remove-${index}`}
              active={focused && field === base + 6}
              onClick={() => {
                selectField(base + 6)
                removeProfile(index)
              }}
            />
          </box>
        )
      })}
      {profiles.length > 0 && (
        <AddCertificateButton
          id="settings-tls-add-bottom"
          active={focused && field === fieldCount - 1}
          onClick={() => {
            selectField(fieldCount - 1)
            addProfile()
          }}
        />
      )}
    </box>
  )
}

function tlsFieldId(field: number, fieldCount: number): string {
  if (field === 0) return "settings-tls-verify"
  if (field === 1) return "settings-tls-ca-bundle"
  if (field === ADD_PROFILE_FIELD) return "settings-tls-add-top"
  if (field === fieldCount - 1) return "settings-tls-add-bottom"
  const index = Math.floor((field - PROFILE_START_FIELD) / PROFILE_FIELD_COUNT)
  const offset = (field - PROFILE_START_FIELD) % PROFILE_FIELD_COUNT
  return offset === PROFILE_FIELD_COUNT - 1
    ? `settings-tls-remove-${index}`
    : `settings-tls-${index}-${offset}`
}

function AddCertificateButton({
  id,
  active,
  onClick,
}: {
  id: string
  active: boolean
  onClick: () => void
}) {
  const theme = useTheme()
  const [hovered, setHovered] = useState(false)
  return (
    <box
      id={id}
      border={[...LeftBar.border]}
      customBorderChars={LeftBar.customBorderChars}
      borderColor={active ? theme.primary : theme.borderSubtle}
      style={{
        width: "100%",
        minWidth: 0,
        paddingLeft: 1,
        backgroundColor:
          active || hovered ? theme.backgroundElement : undefined,
      }}
      onMouseDown={(event) => {
        if (event.button !== MouseButton.LEFT) return
        onClick()
        event.stopPropagation()
      }}
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
    >
      <text fg={theme.primary} attributes={active || hovered ? 1 : 0}>
        + Add client certificate
      </text>
    </box>
  )
}

function RemoveCertificateButton({
  id,
  active,
  onClick,
}: {
  id: string
  active: boolean
  onClick: () => void
}) {
  const theme = useTheme()
  const [hovered, setHovered] = useState(false)
  const emphasized = active || hovered
  return (
    <box
      id={id}
      style={{
        width: "100%",
        minWidth: 0,
        paddingLeft: 1,
        backgroundColor: emphasized ? theme.backgroundElement : undefined,
      }}
      onMouseDown={(event) => {
        if (event.button !== MouseButton.LEFT) return
        onClick()
        event.stopPropagation()
      }}
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
    >
      <text fg={theme.error}>Remove certificate</text>
    </box>
  )
}
